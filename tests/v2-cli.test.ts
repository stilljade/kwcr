import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture } from '../eval/fixture.js';

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const mock = `
  import { appendFileSync } from 'node:fs';
  let sent = 0;
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(init.body);
    if (body.tools.some(t => t.function.name === 'submit_triage')) process.exit(98);
    const packet = JSON.parse(body.messages[1].content.split('\\n').at(-2));
    const paths = packet.initial.map(item => item.path);
    appendFileSync(process.env.CALLS_FILE, JSON.stringify(paths) + '\\n');
    if (++sent === 2 && !process.argv.includes('--resume')) {
      process.emit('SIGINT');
      return new Promise(() => {});
    }
    const args = JSON.stringify({ findings: [], summary: 'Reviewed ' + paths[0] + ' ' + process.env.KWCR_API_KEY });
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [
      { id: 'done', type: 'function', function: { name: 'submit_review', arguments: args } },
    ] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
  };`;

test('V2 CLI bilingual help and interrupted --deep review resume only unfinished shards, without billing completed units twice', t => {
  const home = mkdtempSync(join(tmpdir(), 'kwcr-resume-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = Array.from({ length: 41 }, (_, i) => 'src/module-' + i + '.ts');
  const head = Object.fromEntries(paths.map((path, i) => [path, 'const n = ' + i + ';\n']));
  const { root } = initializeFixture({ base: {}, head }, home);
  const checkpoint = join(home, 'checkpoints'), calls = join(home, 'calls.jsonl'), key = 'kwcr-simulated-credential';
  const requestPaths = (): string[][] => readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), bin, 'check', ...args], {
    cwd: root, encoding: 'utf8',
    env: { ...fixtureEnvironment(home), KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost/v1', KWCR_API_KEY: key,
      KWCR_CHECKPOINT_DIR: checkpoint, CALLS_FILE: calls },
  });
  for (const lang of ['zh', 'en']) {
    const help = run('--help', '--lang', lang);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, lang === 'zh' ? /--deep.*深审/ : /--deep.*screening/i);
    assert.match(help.stdout, lang === 'zh' ? /--resume.*继续审查/ : /--resume.*resume/i);
  }

  const args = ['--staged', '--no-save', '--lang', 'en', '--deep', '--max-tokens', '500000'];
  const partial = run(...args);
  assert.equal(partial.status, 2, partial.stderr + partial.stdout);
  assert.match(partial.stderr, /Shard 1\/5 COMPLETE/);
  assert.match(partial.stdout.trim().split('\n').at(-1)!, /kwcr check .*--deep .*--resume$/);
  const [first, interrupted] = requestPaths();
  assert.equal(requestPaths().length, 2);
  const saved = readdirSync(checkpoint);
  assert.equal(saved.length, 1);
  const stored = readFileSync(join(checkpoint, saved[0]), 'utf8');
  assert(!stored.includes(key));
  const units = JSON.parse(stored).units;
  assert.deepEqual([units.length, units[0].id], [2, 'plan-v2']);
  assert.match(units[1].id, /^deep-/);

  const resumed = run(...args, '--resume', '--json');
  assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
  const report = JSON.parse(resumed.stdout);
  assert.equal(report.status, 'COMPLETE');
  assert.equal(report.coverage.length, paths.length);
  assert(report.coverage.every((c: { status: string }) => c.status === 'checked'));
  const fresh = requestPaths().slice(2);
  assert.deepEqual([...first, ...fresh.flat()].sort(), paths.sort());
  assert(fresh.some(batch => batch.includes(interrupted[0])));
  assert.equal(report.usage.requests, fresh.length);
  assert.equal(report.usage.promptTokens, 100 * fresh.length);
  assert.equal(report.usage.completionTokens, 20 * fresh.length);
  assert(report.summary.includes(first[0]));
  assert(!resumed.stdout.includes(key));
  assert.deepEqual(readdirSync(checkpoint), []);
});
