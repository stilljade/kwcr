import { execFile } from 'node:child_process';

export const gitLimit = 4 * 1024 * 1024;
export const inventoryLimit = 32 * 1024 * 1024;
export type GitOptions = { maxBuffer?: number; timeout?: number; input?: string };
const queue = new Set<() => void>();
let running = 0;
const maxGitProcesses = 6;

function releaseGitSlot(): void {
  running--;
  queue.values().next().value?.();
}

async function acquireGitSlot(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (running < maxGitProcesses) {
    running++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      queue.delete(start);
      reject(signal!.reason);
    };
    const start = () => {
      queue.delete(start);
      signal?.removeEventListener('abort', abort);
      running++;
      resolve();
    };
    queue.add(start);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
const isWin = process.platform === 'win32';
const nullPath = isWin ? 'NUL' : '/dev/null';
export const gitOrderArgs = isWin ? [] : ['-O/dev/null'];
const prefix = [
  '-c', 'log.showSignature=false',
  ...(isWin ? [] : ['-c', 'gpg.program=/bin/false', '-c', 'gpg.openpgp.program=/bin/false',
    '-c', 'gpg.ssh.program=/bin/false', '-c', 'gpg.x509.program=/bin/false']),
  '--no-pager', '--no-optional-locks', '--no-lazy-fetch', '--no-replace-objects', '--literal-pathspecs',
  '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', `core.hooksPath=${nullPath}`,
  '-c', 'core.checkStat=default', '-c', 'core.trustctime=true', '-c', 'core.ignoreStat=false',
  '-c', 'diff.suppressBlankEmpty=false', '-c', 'diff.autoRefreshIndex=false',
  '-c', 'protocol.file.allow=never', '-c', `core.excludesFile=${nullPath}`, '-c', 'diff.renameLimit=5000',
];
export const gitDiff = [
  'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '-M', '-C', ...gitOrderArgs,
];
export function gitEnvironment(platform = process.platform, source = process.env): NodeJS.ProcessEnv {
  const windows = platform === 'win32';
  const env: NodeJS.ProcessEnv = {
    LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PROTOCOL_FROM_USER: '0',
    GIT_ALLOW_PROTOCOL: '', GIT_ATTR_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: '',
  };
  if (windows) {
    const keys = new Map(Object.keys(source).map(key => [key.toUpperCase(), key]));
    for (const key of ['PATH', 'SystemDrive', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'PATHEXT', 'HOME']) {
      const value = source[keys.get(key.toUpperCase()) ?? key];
      if (value !== undefined) env[key] = value;
    }
  } else if (source.PATH !== undefined) env.PATH = source.PATH;
  return env;
}

export async function gitBytes(
  root: string, args: readonly string[], signal?: AbortSignal, allowEmpty = false, options: GitOptions = {},
): Promise<Buffer> {
  signal?.throwIfAborted();
  const command = args[0] === 'show' && !args.includes('--no-show-signature') ? ['show', '--no-show-signature', ...args.slice(1)] : args;
  await acquireGitSlot(signal);
  try {
    signal?.throwIfAborted();
    const { maxBuffer = gitLimit, timeout = 30_000, input } = options;
    return await new Promise<Buffer>((resolve, reject) => {
      const child = execFile('git', [...prefix, ...command], {
        cwd: root, env: gitEnvironment(), timeout, maxBuffer, encoding: 'buffer',
      }, (error, stdout) => {
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else if (signal?.aborted) reject(signal.reason);
        else resolve(stdout);
      });
      const abort = () => { child.kill(); };
      signal?.addEventListener('abort', abort, { once: true });
      child.stdin?.on('error', () => { /* Process failure is reported by execFile. */ });
      child.stdin?.end(input);
    });
  } catch (error) {
    signal?.throwIfAborted();
    const { code, killed } = error as { code?: string | number; killed?: boolean };
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new RangeError('Git output exceeded budget');
    if (allowEmpty && code === 1 && !killed) return Buffer.alloc(0);
    throw new Error(`Git ${args[0]} failed (${killed ? 'timeout' : code ?? 'execution error'})`);
  } finally {
    releaseGitSlot();
  }
}

export async function git(
  root: string, args: readonly string[], signal?: AbortSignal, allowEmpty = false, options?: GitOptions,
): Promise<string> {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await gitBytes(root, args, signal, allowEmpty, options));
}
