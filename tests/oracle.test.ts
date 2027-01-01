import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture, synthetic } from '../eval/fixture.js';
import { prepareReviewInputs } from '../src/policy.js';
import { runStaticChecks } from '../src/repo/oracle.js';
import { createSource } from '../src/repo/view.js';

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const windows = process.platform === 'win32';
const tsc = 'node_modules/.bin/tsc';
function put(root: string, path: string, text = '', mode = 0o600) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode });
  return file;
}

function sandbox(t: TestContext, paths: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-oracle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of paths) put(root, path);
  return root;
}

test('check help describes the opt-in tools in both languages', () => {
  for (const [lang, pattern] of [['en', /--checks .*tsc.*ruff.*go vet.*default: off/], ['zh', /--checks .*tsc.*ruff.*go vet.*默认关闭/]] as const) {
    const result = spawnSync(process.execPath, [bin, 'check', '--help', '--lang', lang], { encoding: 'utf8', env: fixtureEnvironment() });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, pattern);
  }
});

test('oracle runs matching tools concurrently, bounds arguments and rejects deleted, sensitive, unsafe and linked paths', async t => {
  const py = Array.from({ length: 55 }, (_, i) => `src/name ${i}.py`);
  const go = Array.from({ length: 22 }, (_, i) => `pkg${i}/main.go`);
  const paths = ['app.mts', 'app.ctsx', '-dash.pyi', ...py, 'main.go', 'pkg0/helper.go', ...go];
  const root = sandbox(t, [...paths, 'go.mod', 'tsconfig.json', '.env.py']);
  if (!windows) {
    symlinkSync(join(root, 'src'), join(root, 'linked'), 'dir');
    symlinkSync(join(root, '-dash.pyi'), join(root, 'link.py'));
  }
  const calls: [string, readonly string[]][] = [];
  const pending = runStaticChecks(root, ['../outside.py', join(root, '-dash.pyi'), 'gone.py', '.env.py',
    'link.py', 'linked/name 0.py', ...paths], undefined, { runner: async (file, args, options) => {
    assert.equal(options.cwd, root);
    assert.equal(options.maxBytes, 65_536);
    calls.push([file, args]);
    return { code: 0 };
  } });
  assert.deepEqual(calls, [
    ['tsc', ['--noEmit', '--pretty', 'false']],
    ['ruff', ['check', '--output-format=concise', '--no-fix', '--', '-dash.pyi', ...py.slice(0, 49)]],
    ['go', ['vet', '.', ...go.slice(0, 19).map((_, i) => './pkg' + i)]],
  ]);
  const { rawText, summary } = await pending;
  assert.equal(rawText, '');
  assert.deepEqual(summary.map(s => s.status), ['ok', 'ok', 'ok']);
});

test('oracle skips unmatched projects, missing executables and failed launches without disclosing errors', async t => {
  const paths = ['lib.tsx', 'lib.go', 'README.md'];
  const root = sandbox(t, paths);
  assert.deepEqual(await runStaticChecks(root, paths), { rawText: '', summary: [] });
  put(root, 'lib.py');
  put(root, 'tsconfig.json', '{}');
  const out = await runStaticChecks(root, [...paths, 'lib.py'], undefined, { runner: async file => {
    throw Object.assign(new Error(synthetic.secret), { code: file === 'ruff' ? 'ENOENT' : 'EACCES' });
  } });
  assert.deepEqual(out.summary.map(s => [s.tool, s.status, s.lines]), [['tsc', 'error', 0], ['ruff', 'skipped', 0]]);
  assert.equal(out.rawText, '');
});

test('oracle prioritizes long output by changed path and keeps bounded cross-file errors when no line matches', async t => {
  const root = sandbox(t, ['app.py']);
  const run = (stderr: string) => runStaticChecks(root, ['app.py'], undefined, {
    runner: async () => ({ code: 1, stderr }),
  });
  const noise = 'other.py:1: warning\n'.repeat(20);
  assert.equal((await run(noise + 'app.py:2: error')).rawText, 'app.py:2: error');
  assert.equal((await run(noise + 'consumer.py:2: error')).summary[0].lines, 21);
  assert.equal((await run('other.py:1: warning\napp.py:2: error')).summary[0].lines, 2);
  assert.equal((await run('')).summary[0].status, 'error');
});

test('oracle redacts before returning diagnostics and limits the combined UTF-8 bytes of both streams', async t => {
  const root = sandbox(t, ['app.py']);
  const { rawText, summary } = await runStaticChecks(root, ['app.py'], undefined, {
    maxBytes: 80, runner: async () => ({ code: 1, stdout: 'app.py:1: \u202e' + synthetic.secret, stderr: '界'.repeat(80) }),
  });
  assert.match(rawText, /REDACTED_SECRET/);
  assert.match(rawText, /界/);
  assert(!rawText.includes(synthetic.secret) && !/[\u202e\ufffd]/.test(rawText));
  assert(Buffer.byteLength(rawText) <= 80);
  assert.equal(summary[0].status, 'findings');
});

test('oracle deadlines bound unresponsive runners and external cancellation interrupts the review', async t => {
  const root = sandbox(t, ['app.py']);
  const runner = () => new Promise<never>(() => {});
  const out = await runStaticChecks(root, ['app.py'], undefined, { runner, timeoutMs: 10 });
  assert.equal(out.summary[0].status, 'timeout');
  const controller = new AbortController();
  const pending = runStaticChecks(root, ['app.py'], controller.signal, { runner });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(runStaticChecks(root, ['app.py'], controller.signal), { name: 'AbortError' });
});

test('real incremental tsc reports a cross-file type error without creating build metadata', { skip: windows }, async t => {
  const root = sandbox(t);
  put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { incremental: true, skipLibCheck: true, types: [] } }));
  put(root, 'api.ts', 'export const value = 2;');
  put(root, 'consumer.ts', 'import { value } from "./api"; const name: string = value;');
  mkdirSync(dirname(join(root, tsc)), { recursive: true });
  symlinkSync(fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)), join(root, tsc));
  const before = readdirSync(root);
  const result = await runStaticChecks(root, ['api.ts']);
  assert.equal(result.summary[0].status, 'findings');
  assert.match(result.rawText, /consumer\.ts.*TS2322/);
  assert.deepEqual(readdirSync(root), before);
});

test('a child ignoring SIGTERM is reaped on timeout', { skip: windows }, async t => {
  const root = sandbox(t, ['app.ts', 'tsconfig.json']);
  put(root, tsc, `#!/usr/bin/env node
process.on('SIGTERM', () => {});
require('node:fs').writeFileSync('child.pid', String(process.pid));
setInterval(() => {}, 1000);
`, 0o700);
  const result = await runStaticChecks(root, ['app.ts'], undefined, { timeoutMs: 1000 });
  assert.equal(result.summary[0].status, 'timeout');
  assert.equal(result.rawText, '');
  assert.throws(() => process.kill(Number(readFileSync(join(root, 'child.pid'))), 0), { code: 'ESRCH' });
});

test('policy.exclude removes paths before analyzer selection and strips excluded references from every diagnostics source', async t => {
  const home = sandbox(t);
  const base = { '.kwcr.json': JSON.stringify({ exclude: ['hidden/**', '**/*.skip.ts', 'secret dir/', 'k.py'] }), 'removed.py': 'pass' };
  const repo = initializeFixture({ base, head: { '.kwcr.json': '{}', 'ok.py': 'x = 1', 'hidden/a.py': 'a = 1',
    'src/a.skip.ts': 'const a = 1', 'tsconfig.json': '{}', 'secret dir/x.py': 'x = 2', 'k.py': 'x = 3' } }, home);
  put(repo.root, 'removed.py', 'pass');
  const source = await createSource(repo.root, { mode: 'staged' });
  const diagnosticsPath = put(home, 'diagnostics.log', 'ok.py:3: supplied\nok.py:4: see hidden/a.py\nsecret dir/unmodified.py:1: hidden');
  const calls: string[][] = [];
  const prepared = await prepareReviewInputs({ source, diagnosticsPath, extraDiagnostics: 'extra\n./hidden/more.ts:1: hidden\nk.py:1: hidden',
    collectDiagnostics: async (paths, includeLine) => {
      assert.deepEqual(paths, ['.kwcr.json', 'ok.py', 'tsconfig.json']);
      const result = await runStaticChecks(repo.root, paths, undefined, { includeLine, runner: async (file, args) => {
        calls.push([file, ...args]);
        return { code: 1, stdout: 'ok.py:1: oracle\n' + join(repo.root, 'hidden/a.py') + ':1: hidden\n' +
          'ok.py:1: see src\\a.skip.ts\nconsumer.py:2: cross-file\n./src/other.skip.ts(1,2): hidden' };
      } });
      assert.equal(result.summary[0].lines, 2);
      return result.rawText;
    },
  });
  assert.deepEqual(calls, [['ruff', 'check', '--output-format=concise', '--no-fix', '--', 'ok.py']]);
  assert.equal(prepared.context, prepared.diagnostics);
  assert.equal(prepared.diagnostics, 'Trusted static diagnostics (verify against source):\nok.py:3: supplied\nok.py:1: oracle\nextra\nconsumer.py:2: cross-file');
  const clean = await prepareReviewInputs({ source, extraDiagnostics: 'ok.py:3: supplied\nok.py:1: oracle\nextra\nconsumer.py:2: cross-file' });
  assert.equal(clean.policyHash, prepared.policyHash);
  assert.notEqual(clean.policyHash, (await prepareReviewInputs({ source })).policyHash);
});

test('CLI --checks is opt-in, filters analyzer arguments and diagnostics, and traces only summary data outside JSON 1.4', { skip: windows }, t => {
  const home = sandbox(t);
  const base = { '.kwcr.json': JSON.stringify({ exclude: ['hidden/'] }) };
  const repo = initializeFixture({ base, head: { ...base, 'src/app.py': 'x = 1', 'hidden/secret.py': 'y = 2' } }, home);
  const argsFile = join(home, 'args.json'), promptFile = join(home, 'prompt'), trace = join(home, 'trace.jsonl');
  const diagnostics = put(home, 'diagnostics', 'src/app.py:1: manual\nhidden/secret.py:1: forbidden');
  put(home, 'ruff', `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
console.error('src/app.py:1: analyzer');
console.error('hidden/secret.py:1: forbidden');
process.exitCode = 1;
`, 0o700);
  const mock = `import { writeFileSync } from 'node:fs';
    globalThis.fetch = async (_, request) => {
      writeFileSync(${JSON.stringify(promptFile)}, JSON.parse(request.body).messages[1].content);
      const call = { id: 'done', type: 'function', function: { name: 'submit_review',
        arguments: JSON.stringify({ findings: [], summary: 'done' }) } };
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] });
    };`;
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
    bin, 'check', '--repo', join(repo.root, 'src'), '--staged', '--explain', '--no-save', '--json', '--diagnostics', diagnostics, ...args], {
    cwd: home, encoding: 'utf8', env: { ...fixtureEnvironment(home), PATH: home + delimiter + process.env.PATH,
      KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost/v1' },
  });
  const off = run();
  assert.equal(off.status, 0, off.stderr);
  assert(!existsSync(argsFile));
  assert.doesNotMatch(off.stderr, /\[oracle\]/);
  const on = run('--checks', '--trace', trace);
  assert.equal(on.status, 0, on.stderr);
  assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), ['check', '--output-format=concise', '--no-fix', '--', 'src/app.py']);
  const prompt = readFileSync(promptFile, 'utf8');
  assert.match(prompt, /manual\nsrc\/app\.py:1: analyzer/);
  assert.equal(prompt.match(/Trusted static diagnostics/g)?.length, 1);
  assert.doesNotMatch(prompt, /forbidden|hidden\/secret/);
  const report = JSON.parse(on.stdout);
  assert.equal(report.schemaVersion, '1.4');
  assert(!Object.hasOwn(report, 'oracle'));
  const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(e => e.stage === 'oracle');
  assert.equal(events.length, 1);
  const { detail } = events[0];
  assert.deepEqual(detail, { tools: [{ tool: 'ruff', status: 'findings', ms: detail.tools[0].ms, lines: 1 }], bytes: Buffer.byteLength('src/app.py:1: analyzer') });
  assert(on.stderr.includes('[oracle] ' + JSON.stringify(detail)));
});
