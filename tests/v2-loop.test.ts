import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deepseek, emptyUsage } from '../src/llm/deepseek.js';
import { anthropicClient, openaiClient } from '../src/llm/providers.js';
import { evidenceFor, review, riskTier, runSingleReview } from '../src/review/loop.js';
import { closeInstruction } from '../src/review/prompt.js';
import { schemas, toolError } from '../src/review/tools.js';
import type { FileDiff, ModelClient, SourceView } from '../src/types.js';

function added(path: string, ...rows: string[]): FileDiff {
  return { path, status: 'checked', deleted: false, lines: rows.map((text, i) => ({ text, head: i + 1, kind: '+' })) };
}
function view(files: FileDiff[]): SourceView {
  return {
    diff: async () => files, limitations: [], listFingerprintPaths: async () => files.map(f => f.path),
    search: async () => ({ matches: [], searchedScope: { side: 'head' }, totalMatches: 0, truncated: false, unavailablePaths: [] }),
    read: async path => files.find(f => f.path === path)!.lines.map(r => r.text).join('\n'),
    checkFreshness: async () => true,
  };
}
const answer = { findings: [], summary: '完成' };
const reply = (name: string, input: unknown, id = name) => ({
  message: { role: 'assistant' as const, content: null, toolCalls: [{ id, name, arguments: JSON.stringify(input) }] },
  usage: { ...emptyUsage(), requests: 1, promptTokens: 150, completionTokens: 30 }, stopReason: 'tool_calls' as const,
});
const path = 'gin.go', file = added(path, 'func (e *Engine) Run() {}', 'func (e *Engine) RunUnix() {}');

for (const provider of [deepseek, openaiClient, anthropicClient]) {
  for (const outcome of ['submit', 'length', 'read_file', 'stop']) {
    test(`V2-R2 ${provider.name} preserves the final tool prefix and handles ${outcome}`, async () => {
      const bodies: {
        tools: { name?: string; function?: { name: string } }[]; messages: unknown[];
        thinking?: { type: string }; reasoning_effort?: string;
      }[] = [];
      const model = provider({ apiKey: 'fixture-only', effort: 'high', fetchImpl: async (_url, init) => {
        const n = bodies.push(JSON.parse(String(init?.body)));
        const action = n === 1 ? 'read_file' : n === 2 ? outcome : 'submit';
        const id = 'call-' + n, reasoning = n === 3 ? undefined : 'thinking-' + n;
        const name = action === 'read_file' ? action : 'submit_review';
        const input = action === 'read_file' ? { path, side: 'head', startLine: n, endLine: n }
          : n === 3 && outcome === 'read_file' ? { findings: [] } : answer;
        const clipped = action === 'length', stop = action === 'stop', output = clipped ? 32_768 : 100;
        if (provider === anthropicClient) return Response.json({
          stop_reason: clipped ? 'max_tokens' : stop ? 'end_turn' : 'tool_use', content: [
            ...(reasoning ? [{ type: 'thinking', thinking: reasoning, signature: 'valid' }] : []),
            ...(clipped || stop ? [] : [{ type: 'tool_use', name, input, id }]),
          ], usage: { input_tokens: 1200, output_tokens: output },
        });
        return Response.json({ choices: [{ finish_reason: clipped ? 'length' : stop ? 'stop' : 'tool_calls', message: {
          reasoning_content: reasoning, tool_calls: clipped || stop ? [] : [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }],
        } }], usage: { prompt_tokens: 1200, completion_tokens: output } });
      } });
      const result = await review(view([file]), model, { maxSteps: 2 });
      assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
      const count = outcome === 'submit' ? 2 : outcome === 'read_file' ? 4 : 3;
      assert.deepEqual([bodies.length, result.usage.requests], [count, count]);
      assert.equal(result.usage.completionTokens, outcome === 'length' ? 32_968 : 100 * count);
      assert.deepEqual([...evidenceFor(result).keys()], ['D1', 'R1']);
      assert.equal(bodies[0].tools.length, 5);
      assert.deepEqual(bodies[1].tools, bodies[0].tools);
      for (const [i, body] of bodies.entries()) {
        const force = i === 2, repair = i === 3;
        assert(!('tool_choice' in body));
        assert.equal(JSON.stringify(body.messages).includes(closeInstruction), i > 0);
        if (i) {
          assert.match(JSON.stringify(body.messages), /R1/);
          assert.match(JSON.stringify(body.messages), /thinking-1/);
        }
        if (force || repair) assert.deepEqual(body.tools.map(t => t.name ?? t.function?.name), ['submit_review']);
        if (provider === anthropicClient) assert.deepEqual(body.thinking, force ? undefined : { type: 'enabled', budget_tokens: repair ? 1024 : 16_384 });
        else {
          if (provider === deepseek) assert.equal(body.thinking?.type, force ? 'disabled' : 'enabled');
          assert.equal(body.reasoning_effort, force ? undefined : repair ? 'low' : 'high');
        }
      }
      if (outcome === 'length') assert.doesNotMatch(JSON.stringify(bodies[2].messages), /thinking-2/);
      if (outcome === 'read_file') {
        assert.match(JSON.stringify(bodies[2].messages), /exploration disabled/);
        assert.match(JSON.stringify(bodies[3].messages), /summary/);
      }
    });
  }
}

test('V2-R2 changing tools invalidates cache discounts and preserves the shard effort override', async () => {
  for (const maxTokens of [55_000, 65_000]) {
    const funded = maxTokens === 65_000;
    let requests = 0;
    const result = await runSingleReview(view([file]), { complete: async (messages, tools, _signal, limit, _retries, _sent, override) => {
      if (++requests === 1) {
        assert.equal(messages.at(-1)?.content, closeInstruction);
        assert.equal(tools.length, 5);
        assert.deepEqual(override, { effort: 'low', thinking: true });
        return { message: { role: 'assistant', content: null }, stopReason: 'length',
          usage: { ...emptyUsage(), requests: 1, promptTokens: 50_000, cacheHitTokens: 50_000, completionTokens: 1_000 } };
      }
      assert.deepEqual(override, { effort: 'low', thinking: false });
      assert.deepEqual(tools.map(t => t.function.name), ['submit_review']);
      assert(limit > 0 && limit <= maxTokens - 6_000 - 50_000);
      return reply('submit_review', answer);
    } }, { maxSteps: 1, maxTokens }, undefined, undefined, { modelOverride: { effort: 'low', thinking: true } });
    assert.deepEqual([requests, result.status], funded ? [2, 'COMPLETE'] : [1, 'PARTIAL']);
    if (!funded) assert.match(result.limitations.join(' '), /could not fund/);
  }
});

test('V2-R4 repair uses only the latest redacted submit error outside the tool fence and stops on length', async () => {
  const secret = 'sk-' + 'syntheticFixture9271048635';
  const invalid = { ...answer, [secret]: 1, ['x'.repeat(3500)]: 2 };
  const error = toolError(schemas.submit_review.safeParse(invalid).error);
  assert.match(error, /REDACTED_SECRET/);
  assert.equal(error.length, 3000);
  for (const clipped of [false, true]) {
    let n = 0;
    const result = await runSingleReview(view([file]), { async complete(messages, tools, _signal, _output, _attempts, _sent, override) {
      if (++n === 1) return reply('submit_review', { findings: [] }, 'missing-summary');
      assert.deepEqual(tools.map(t => t.function.name), ['submit_review']);
      if (n === 2) {
        assert.equal(override?.thinking, false);
        return reply('submit_review', invalid, 'extra-keys');
      }
      assert.equal(n, 3);
      assert.deepEqual(override, { thinking: true, effort: 'low' });
      const [tool, correction] = messages.slice(-2);
      assert.equal(tool.role, 'tool');
      assert.match(tool.content!, /^<UNTRUSTED-/);
      assert.equal(correction.role, 'user');
      assert.doesNotMatch(correction.content!, /UNTRUSTED|summary|syntheticFixture/);
      assert(correction.content!.includes(error));
      return { ...reply('submit_review', answer, 'fixed'), stopReason: clipped ? 'length' : 'tool_calls' };
    } }, { maxSteps: 1 }, undefined, undefined, { modelOverride: { effort: 'high' } });
    assert.deepEqual([n, result.status], [3, clipped ? 'PARTIAL' : 'COMPLETE'], result.limitations.join('\n'));
  }
});

test('V2-R6 light shards can correct three rejected submissions with low reasoning and no exploration', async () => {
  for (const fixed of [true, false]) {
    let n = 0;
    const result = await runSingleReview(view([file]), { async complete(messages, tools, _signal, _output, _attempts, _sent, override) {
      assert(++n <= 4);
      assert.deepEqual(override, n === 1 ? { thinking: false } : { thinking: true, effort: 'low' });
      assert.deepEqual(tools.map(t => t.function.name), ['submit_review']);
      if (n > 1) {
        const correction = messages.at(-1)!;
        assert.equal(correction.role, 'user');
        assert.doesNotMatch(correction.content!, /UNTRUSTED/);
        assert.match(correction.content!, n === 2 ? /summary: Invalid input/ : /findings: Invalid input/);
      }
      return reply('submit_review', n === 1 ? { findings: [] } : n === 4 && fixed ? answer : { summary: '' }, 'light-' + n);
    } }, {}, undefined, undefined, { singleShotNoTools: true });
    assert.deepEqual([n, result.status], [4, fixed ? 'COMPLETE' : 'PARTIAL'], result.limitations.join('\n'));
  }
});

test('V2-R4 only default budgets fund force and repair for a 188k context, including scheduled shards', async () => {
  const bulk = [file, ...Array.from({ length: 26 }, (_, i) => added('docs/' + i + '.md', 'doc'))];
  for (const { sharded, maxTokens, sharedBudget } of [
    {}, { maxTokens: 600_000, sharedBudget: false }, { sharedBudget: true }, { sharded: true }, { sharded: true, maxTokens: 600_000 },
  ]) {
    const outputs: number[] = [];
    const options = { maxSteps: 2, maxTokens };
    const model: ModelClient = { async complete(_messages, _tools, _signal, output) {
      const turn = outputs.push(output);
      const response = turn === 1 ? reply('list_files', {}) : reply('submit_review', turn === 4 ? answer : { findings: [] }, 'call-' + turn);
      const promptTokens = turn === 1 ? 186_000 : 188_000, completionTokens = [16_000, 19_000, 1_000, 100][turn - 1];
      return { ...response, usage: { ...response.usage, promptTokens, cacheMissTokens: promptTokens, completionTokens } };
    } };
    const result = sharded ? await review(view(bulk), model, options)
      : await runSingleReview(view([file]), model, options, undefined, undefined, { sharedBudget });
    if (sharded) assert.equal(result.shards, 1);
    assert.deepEqual(outputs.slice(0, 2), [65_536, 65_536]);
    if (sharedBudget || maxTokens !== undefined) {
      assert.equal(outputs.length, 3);
      assert(outputs[2] > 0 && outputs[2] < 3_000);
      assert.equal(result.status, 'PARTIAL');
      assert.match(result.limitations.join(' '), /Token budget could not fund/);
    } else {
      assert.deepEqual(outputs.slice(2), [16_384, 16_384]);
      assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
      assert.doesNotMatch(result.limitations.join(' '), /Token budget could not fund/);
    }
  }
});

test('V2 lightweight mode disables reasoning, tool execution, sibling preflight and a third turn after attempted exploration', async () => {
  for (const malformed of [false, true]) {
    let n = 0, reads = 0, spent = 0;
    const source = view([added('tests/example.ts', 'export const checkSomething = 1;'.repeat(400))]);
    source.read = async () => { reads++; return 'no'; };
    source.search = async () => { reads++; throw new Error('unexpected'); };
    const result = await runSingleReview(source, { complete: async (messages, tools, _sig, _limit, _attempts, _sent, override) => {
      assert.deepEqual(override, { thinking: false });
      assert.deepEqual(tools.map(t => t.function.name), ['submit_review']);
      assert.match(messages[1].content!, /checkSomething/);
      n++;
      if (malformed && n === 1) return reply('read_file', { path, side: 'head', startLine: 1, endLine: 1 });
      return reply('submit_review', malformed ? {} : answer);
    } }, {}, undefined, undefined, { singleShotNoTools: true, modelOverride: { thinking: true }, onSpent: total => { spent = total; } });
    assert.deepEqual([result.status, n, reads, spent], malformed ? ['PARTIAL', 2, 0, 360] : ['COMPLETE', 1, 0, 180]);
  }
});

test('V2 oversized tests leave production siblings visible, still get a local P0 scan, and cannot leak credentials', async () => {
  const secret = ['sk', '-', 'syntheticFixture9271048635'].join('');
  const test = added('gin_test.go', ...Array(947).fill('func testCall() {} // ' + 'test data '.repeat(10)), secret);
  const source = view([test, file]);
  assert.equal(riskTier(test.path), 2);
  const result = await review(source, { complete: async messages => {
    const user = messages[1].content!;
    assert(!user.includes(secret));
    const snapshot = JSON.parse(user.match(/<UNTRUSTED-[a-f0-9]+>\n(.*)\n</)![1]);
    assert.deepEqual(snapshot.siblingOutline, [{ path, declarations: [{ name: 'Run', line: 1 }, { name: 'RunUnix', line: 2 }] }]);
    assert.deepEqual(snapshot.deferred, [{ path: test.path, lines: 948 }]);
    assert.deepEqual(snapshot.pending, []);
    assert.equal(snapshot.initial.length, 1);
    assert.equal(snapshot.initial[0].path, path);
    return reply('submit_review', answer);
  } }, {});
  assert.deepEqual([result.status, result.exitCode, result.findings[0]?.category], ['COMPLETE', 1, 'secret_leak'], result.limitations.join('\n'));
  assert(result.coverage.every(c => c.status === 'checked'));
  assert(!JSON.stringify(result).includes(secret));
  const incomplete = await review(source, { complete: async () => reply('submit_review', answer) }, { maxTokens: 10 });
  assert.equal(incomplete.status, 'PARTIAL');
  assert(incomplete.coverage.every(c => c.status === 'skipped_budget'));
  const unreadCore = await review(view([test, added(path, 'x'.repeat(50_000))]), {
    complete: async () => reply('submit_review', answer),
  }, { maxTokens: 40_000 });
  assert.equal(unreadCore.status, 'PARTIAL');
  assert(unreadCore.coverage.every(c => c.status === 'skipped_budget'));
});
