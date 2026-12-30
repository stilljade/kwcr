import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture } from '../eval/fixture.js';
import { createSource } from '../src/repo/view.js';
import { diffEvidence, invoke, type Ledger } from '../src/review/tools.js';
import { verify } from '../src/review/verify.js';

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const mock = `globalThis.fetch = async (_, init) => {
  const n = JSON.parse(init.body).messages.filter(m => m.role === 'tool').length;
  const args = process.env.REPAIR && n < 3 ? { findings: [] } : { findings: [], summary: 'ok' };
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [
    { id: 'submit-' + n, type: 'function', function: { name: 'submit_review', arguments: JSON.stringify(args) } },
  ] } }], usage: { prompt_tokens: 100, completion_tokens: 3258 } });
}`;

test('V2-R5 sharded CLI distinguishes implicit checkpoints, --no-save and explicit overrides', async t => {
  const home = mkdtempSync(join(tmpdir(), 'kwcr-r5-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const head = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`src/f${i}.ts`, `export const n = ${i};\n`]));
  const { root } = initializeFixture({ base: {}, head }, home);
  const run = (dir: string, args: string[], env: NodeJS.ProcessEnv = {}, exit = 0) => {
    const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), bin, 'check', '--staged', '--json', ...args], {
      cwd: root, encoding: 'utf8', env: { ...fixtureEnvironment(dir), KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost/v1', ...env },
    });
    assert.equal(child.status, exit, child.stderr + child.stdout);
    const report = JSON.parse(child.stdout);
    assert.equal(report.status, exit ? 'FAILED' : 'COMPLETE');
    if (!exit) assert(report.shards > 1 && report.coverage.length === 19);
    return report;
  };
  await t.test('HOME in the worktree skips both default directories', () => {
    run(root, []);
    assert(!existsSync(join(root, '.kwcr')));
  });
  await t.test('--no-save creates no implicit checkpoint, including a blank override', () => {
    run(home, ['--no-save']);
    run(home, ['--no-save'], { KWCR_CHECKPOINT_DIR: '   ' });
    assert(!existsSync(join(home, '.kwcr')));
    assert(!existsSync(join(root, '   ')));
  });
  await t.test('an explicit worktree checkpoint fails before any model call even with --no-save', () => {
    const target = join(root, 'forbidden');
    const result = run(home, ['--no-save'], { KWCR_CHECKPOINT_DIR: target }, 3);
    assert.equal(result.usage.requests, 0);
    assert(!existsSync(target));
  });
  if (process.platform !== 'win32') await t.test('a group-writable HOME is skipped, an explicit unsafe directory fails', () => {
    const unsafe = join(home, 'unsafe');
    mkdirSync(unsafe);
    chmodSync(unsafe, 0o775);
    run(unsafe, []);
    run(home, ['--no-save'], { KWCR_CHECKPOINT_DIR: unsafe }, 3);
    assert.deepEqual(readdirSync(unsafe), []);
  });
  await t.test('non-light shards can finish on the second repair and --resume still enables checkpoints', () => {
    const result = run(home, ['--no-save', '--resume', '--max-steps', '1'], { REPAIR: '1' });
    assert.equal(result.usage.requests, 4 * result.shards);
    assert.deepEqual(readdirSync(join(home, '.kwcr', 'checkpoints')), []);
    assert(!existsSync(join(home, '.kwcr', 'reports')));
  });
});

test('V2-R5 a cited same-directory sibling can overlap line numbers across files only', async t => {
  const path = 'pkg/run.ts', peer = 'pkg/socket.ts', guard = 'serve(deadline);', missed = 'serve();';
  const base = { [peer]: missed };
  const repo = initializeFixture({ base, head: { ...base, [path]: guard } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' }), files = await source.diff();
  const ledger: Ledger = new Map(), diff = diffEvidence(ledger, files[0]);
  const span = { side: 'head' as const, startLine: 1, endLine: 1 };
  const triggerAnchor = { ...span, path, code: guard };
  for (const target of [peer, path]) {
    const { data } = await invoke('read_file', { ...span, path: target }, source, files, ledger);
    const [finding] = await verify([{
      triggerAnchor, impactAnchor: { ...span, path: target, code: target === peer ? missed : guard },
      evidenceIds: [diff, (data as { evidenceId: string }).evidenceId], attribution: 'pre_existing', severity: 'P1',
      category: 'io_timeout_resource_leak', symbolOrKey: 'serve', title: 'Missing deadline', change: 'Added deadline',
      trigger: 'Open socket', impact: 'Stalled request', regression: 'Partial fix', recommendation: 'Set timeout',
      guardCheck: { checked: true, evidenceIds: [], note: 'Checked peer' },
    }], files, source, ledger, () => {});
    assert.equal(finding.status, target === peer ? 'verified' : 'suspected');
  }
});
