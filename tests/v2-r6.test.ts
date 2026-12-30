import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { canResume, openCheckpoint } from '../src/checkpoint.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { ModelError } from '../src/llm/errors.js';
import { review, runSingleReview } from '../src/review/loop.js';
import { inputEstimate } from '../src/review/protocol.js';
import { screen } from '../src/review/triage.js';
import type { CanonicalMessage, FileDiff, ModelClient, ModelOverride, SourceView } from '../src/types.js';

const files = (n: number): FileDiff[] => Array.from({ length: n }, (_, i) => ({
  path: 'mod/item' + i + '.ts', status: 'checked', deleted: false, lines: [{ kind: '+', head: 1, text: 'value = ' + i }],
}));
const view = (input: FileDiff[]): SourceView => ({
  limitations: [], diff: async () => input, checkFreshness: async () => true, listFingerprintPaths: async () => input.map(f => f.path),
  read: async () => '', search: async () => ({ matches: [], totalMatches: 0, unavailablePaths: [], truncated: false, searchedScope: { side: 'head' } }),
});
const paths = (items: { path: string }[]) => items.map(f => f.path);
const payload = (messages: readonly CanonicalMessage[]) => JSON.parse(messages[1].content!.split('\n').at(-2)!);
const reply = (data: object = { findings: [], summary: 'ok' }, name = 'submit_review', id = 'call') => ({
  stopReason: 'tool_calls' as const, message: { role: 'assistant' as const, content: null, toolCalls: [{ name, id, arguments: JSON.stringify(data) }] },
  usage: { ...emptyUsage(), requests: 1, promptTokens: 100 },
});
const options = { maxTokens: 80_000, lang: 'en' as const }, resume = { ...options, resume: true };
function fixture(t: TestContext) {
  const old = process.env.KWCR_CHECKPOINT_DIR, dir = mkdtempSync(join(tmpdir(), 'kwcr-r6-'));
  process.env.KWCR_CHECKPOINT_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.KWCR_CHECKPOINT_DIR;
    else process.env.KWCR_CHECKPOINT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('V2-R6 resume freezes a failed screen batch and replays only the unfinished deep shard', async t => {
  const dir = fixture(t), input = files(105);
  const blockers = paths(input.slice(89, 104)), blocker = blockers.at(-1)!, minor = input[104].path;
  const screens: string[][] = [], deep: string[][] = [], light: string[][] = [], reasons: unknown[] = [];
  let resuming = false;
  const model: ModelClient = { async complete(messages, tools, _signal, _output, attempts) {
    const data = payload(messages);
    if (tools[0].function.name === 'submit_triage') {
      const batch = paths(data.files);
      screens.push(batch);
      if (!resuming && batch.includes(input[0].path)) throw new ModelError('network', attempts, true);
      const suspects = resuming ? [] : batch.filter(p => p === minor || blockers.includes(p))
        .map(path => ({ path, severity: path === minor ? 'minor' : 'blocker', reason: 'Check this change' }));
      return reply({ clean: batch.filter(p => !suspects.some(s => s.path === p)), suspects }, 'submit_triage');
    }
    const batch = paths(data.initial);
    (tools.length === 1 ? light : deep).push(batch);
    if (batch.includes(blocker)) {
      reasons.push(data.suspects);
      if (!resuming) return { ...reply(), stopReason: 'content_filter' };
    }
    return reply();
  } };
  const first = await review(view(input), model, options);
  assert.deepEqual([first.status, canResume(first), screens.length], ['PARTIAL', true, 5]);
  assert.deepEqual(light, [[minor]]);
  assert(deep.length > 1 && screens[0].every(p => deep.flat().includes(p)));
  const failed = deep.find(batch => batch.includes(blocker))!;
  assert.deepEqual(first.coverage.filter(c => c.status !== 'checked').map(c => c.path), failed);
  resuming = true;
  screens.length = deep.length = light.length = 0;
  const next = await review(view(input), model, resume);
  assert.deepEqual([screens, deep, light], [[], [failed], []]);
  assert.deepEqual(reasons, Array(2).fill(failed.map(path => ({ path, reason: 'Check this change' }))));
  assert.deepEqual([next.status, next.usage.requests, next.shards, next.limitations], ['COMPLETE', 1, first.shards, []]);
  assert(next.coverage.every(c => c.status === 'checked'));
  assert.match(next.summary, /Fast screening cleared 68 file/);
  assert.deepEqual(readdirSync(dir), []);
});

test('V2-R6 interruption during screening keeps completed batches and freezes the plan only before review', async t => {
  const dir = fixture(t), input = files(60), controller = new AbortController();
  const saved = () => openCheckpoint(input, resume)!.get('plan-v2');
  const batches: string[][] = [];
  let frozen: unknown;
  const model: ModelClient = { async complete(messages, tools) {
    if (tools[0].function.name !== 'submit_triage') {
      frozen = saved();
      return reply();
    }
    const batch = paths(payload(messages).files);
    batches.push(batch);
    if (batches.length === 2) { controller.abort(); throw controller.signal.reason; }
    return reply({ clean: batch.slice(1), suspects: [{ path: batch[0], reason: 'check' }] }, 'submit_triage');
  } };
  const first = await review(view(input), model, options, undefined, controller.signal);
  assert.deepEqual([first.status, canResume(first), batches.length, saved()], ['PARTIAL', true, 2, undefined]);
  const second = await review(view(input), model, resume);
  assert.deepEqual(batches.slice(2).flat(), paths(input).slice(batches[0].length));
  assert.deepEqual([second.status, second.usage.requests], ['COMPLETE', 3]);
  assert(frozen);
  assert.deepEqual(readdirSync(dir), []);
});

test('V2-R6 plans store only page coordinates and reject foreign paths or inconsistent boundaries', async t => {
  const dir = fixture(t), input = files(42), [large] = input;
  large.lines = Array.from({ length: 100 }, (_, i) => ({ kind: '+', head: i + 1, text: 'x'.repeat(900) }));
  const pages: { path: string; offset: number; len: number }[] = [];
  let screens = 0;
  const model: ModelClient = { async complete(messages, tools) {
    const data = payload(messages);
    if (tools[0].function.name === 'submit_triage') {
      screens++;
      return reply({ clean: paths(data.files), suspects: [] }, 'submit_triage');
    }
    const [{ path, fragment, diff }] = data.initial;
    pages.push({ path, offset: fragment.offset, len: diff.split('\n').length });
    return pages.length === 2 ? { ...reply(), stopReason: 'content_filter' } : reply();
  } };
  const first = await review(view(input), model, options);
  assert.deepEqual([first.status, screens, pages.length], ['PARTIAL', 2, 2]);
  const saved = openCheckpoint(input, resume)!;
  const plan = { clean: paths(input.slice(1)), minor: [], suspects: [], shards: pages.map(page => ({ tier: 1, files: [page] })) };
  assert.deepEqual(saved.get('plan-v2'), plan);
  const reversed = view([...input].reverse());
  const second = await review(reversed, model, resume);
  assert.deepEqual([second.status, screens, pages.slice(2)], ['COMPLETE', 2, [pages[1]]]);
  for (const change of [{ path: 'foreign.ts' }, { offset: 1 }, { len: 101 }, { len: pages[0].len - 1 }]) {
    const broken = structuredClone(plan);
    Object.assign(broken.shards[0].files[0], change);
    if (change.len === pages[0].len - 1) {
      broken.shards[1].files[0].offset--;
      broken.shards[1].files[0].len++;
    }
    saved.save('plan-v2', broken);
    screens = 0;
    const result = await review(reversed, model, resume);
    assert.deepEqual([result.status, screens], ['COMPLETE', 2]);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('V2-R6 a light shard repairs a rejected submission with low reasoning', async () => {
  const overrides: (ModelOverride | undefined)[] = [];
  const result = await runSingleReview(view(files(1)), { async complete(_messages, _tools, _signal, _output, _attempts, _sent, override) {
    overrides.push(override);
    return overrides.length === 1 ? reply({ findings: [] }) : reply(undefined, 'submit_review', 'fixed');
  } }, {}, undefined, undefined, { singleShotNoTools: true });
  assert.deepEqual(overrides, [{ thinking: false }, { thinking: true, effort: 'low' }]);
  assert.equal(result.status, 'COMPLETE');
});

test('V2-R6 screening reserves each retry within the budget even without a usage receipt', async () => {
  const input = files(1), signal = new AbortController().signal, attempts: (number | undefined)[] = [];
  let bound = 0;
  const model: ModelClient = { async complete(messages, tools, _signal, output, limit) {
    bound = inputEstimate(messages, tools) + output;
    attempts.push(limit);
    if (attempts.length === 3) throw new ModelError('network', limit, true);
    const result = reply({ clean: paths(input), suspects: [] }, 'submit_triage');
    result.usage.requests = limit!;
    return result;
  } };
  const success = await screen(input, model, options, signal, 80_000);
  assert.deepEqual([success.decision?.clean, success.spent], [paths(input), bound + 100]);
  const tight = await screen(input, model, options, signal, 2 * bound - 1);
  const exhausted = await screen(input, model, options, signal, 2 * bound);
  assert.deepEqual(attempts, [2, 1, 2]);
  assert.deepEqual([tight.spent, exhausted.spent, exhausted.decision], [100, 2 * bound, undefined]);
});
