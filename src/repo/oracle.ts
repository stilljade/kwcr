import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { devNull } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { within } from '../review/protocol.js';
import { redactPayload, sensitive } from '../security/guard.js';
import { hasLink } from '../security/paths.js';
import { gitEnvironment } from './git.js';
import { safePath } from './search.js';

type Summary = { tool: string; status: 'ok' | 'findings' | 'skipped' | 'timeout' | 'error'; ms: number; lines: number };
type Command = { tool: string; file: string; args: string[] };
type Runner = (file: string, args: readonly string[], options: { cwd: string; signal: AbortSignal; maxBytes: number }) =>
  Promise<{ code: number | null; stdout?: string; stderr?: string }>;
type CheckOptions = { timeoutMs?: number; maxBytes?: number; runner?: Runner; includeLine?: (line: string) => boolean };

function regular(root: string, path: string) {
  const file = join(root, path);
  try { return !hasLink(file, root) && statSync(file).isFile(); }
  catch { return false; }
}

function typescript(root: string): Command {
  const local = join(root, 'node_modules', '.bin', 'tsc');
  let file = 'tsc';
  try {
    accessSync(local, constants.X_OK);
    if (statSync(local).isFile()) file = local;
  } catch {}
  const args = ['--noEmit', '--pretty', 'false'];
  const config = join(root, 'tsconfig.json');
  let mayWriteBuildInfo = true;
  try {
    mayWriteBuildInfo = statSync(config).size > 65_536 || /incremental|composite|extends|\\u|\0/i.test(readFileSync(config, 'utf8'));
  } catch {}
  if (mayWriteBuildInfo) args.push('--tsBuildInfoFile', devNull);
  return { tool: 'tsc', file, args };
}

function commands(root: string, paths: readonly string[]): Command[] {
  const tools: Command[] = [];
  if (paths.some(p => /\.[cm]?tsx?$/i.test(p)) && regular(root, 'tsconfig.json')) {
    tools.push(typescript(root));
  }
  const python = paths.filter(p => /\.pyi?$/i.test(p)).slice(0, 50);
  if (python.length) tools.push({ tool: 'ruff', file: 'ruff', args: ['check', '--output-format=concise', '--no-fix', '--', ...python] });
  const dirs = new Set(paths.filter(p => /\.go$/i.test(p)).map(p => posix.dirname(p)));
  if (dirs.size && regular(root, 'go.mod')) {
    tools.push({ tool: 'go vet', file: 'go', args: ['vet', ...[...dirs].slice(0, 20).map(dir => dir === '.' ? '.' : './' + dir)] });
  }
  return tools;
}

const execute: Runner = (file, args, { cwd, signal, maxBytes }) => new Promise((resolve, reject) => {
  const env = { ...gitEnvironment(), HOME: process.env.HOME, RUFF_NO_CACHE: 'true',
    GOFLAGS: '-mod=readonly', GOWORK: 'off', GOPROXY: 'off', GOTOOLCHAIN: 'local' };
  let bytes = 0, overflow = false, escalation: NodeJS.Timeout | undefined;
  const child = execFile(file, args, { cwd, env, shell: false, encoding: 'buffer', maxBuffer: maxBytes }, (error, out, err) => {
    clearTimeout(escalation);
    signal.removeEventListener('abort', stop);
    if (error && typeof error.code !== 'number' && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && !overflow) return reject(error);
    const decode = (buffer: Buffer) => new TextDecoder().decode(buffer, { stream: true });
    resolve({ code: error ? 1 : 0, stdout: decode(out), stderr: decode(err.subarray(0, maxBytes - out.length)) });
  });
  function stop() {
    if (escalation) return;
    child.kill('SIGTERM');
    child.stdout?.destroy();
    child.stderr?.destroy();
    escalation = setTimeout(() => child.kill('SIGKILL'), 250);
  }
  const count = (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxBytes) { overflow = true; stop(); }
  };
  child.stdout?.on('data', count);
  child.stderr?.on('data', count);
  child.stdin?.end();
  signal.addEventListener('abort', stop, { once: true });
});

function bounded(text: string, bytes: number) {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  return new TextDecoder().decode(buffer.subarray(0, bytes), { stream: true });
}

export async function runStaticChecks(repoRoot: string, changedPaths: readonly string[], signal?: AbortSignal,
  { timeoutMs = 15_000, maxBytes = 65_536, runner, includeLine }: CheckOptions = {}): Promise<{ rawText: string; summary: Summary[] }> {
  signal?.throwIfAborted();
  const cwd = resolve(repoRoot);
  const paths = [...new Set(changedPaths)].filter(path => safePath(path) && !sensitive(path) && regular(cwd, path));
  const results = await Promise.all(commands(cwd, paths).map(async ({ tool, file, args }) => {
    const start = Date.now(), deadline = new AbortController();
    const active = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const result = (status: Summary['status'], text = '') => ({
      text, summary: { tool, status, ms: Date.now() - start, lines: text ? text.split('\n').length : 0 },
    });
    try {
      const options = { cwd, signal: active, maxBytes };
      const output = await (runner ? within(runner(file, args, options), active) : execute(file, args, options));
      if (active.aborted) return result('timeout');
      if (output.code === null) return result('error');
      if (output.code === 0) return result('ok');
      const raw = [output.stdout, output.stderr].filter(Boolean).join('\n').replace(/\r\n?/g, '\n');
      const clean = bounded(redactPayload(raw, [], true), maxBytes);
      const lines = clean.split('\n').filter(line => line.trim() && (!includeLine || includeLine(line)));
      const relevant = lines.length > 20 ? lines.filter(line => {
        const normalized = line.replaceAll('\\', '/');
        return paths.some(path => normalized.includes(path));
      }) : [];
      return raw.trim() ? result('findings', (relevant.length ? relevant : lines).join('\n')) : result('error');
    } catch (error) {
      if (active.aborted) return result('timeout');
      return result((error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'skipped' : 'error');
    } finally { clearTimeout(timer); }
  }));
  signal?.throwIfAborted();
  return { rawText: results.map(r => r.text).filter(Boolean).join('\n'), summary: results.map(r => r.summary) };
}
