import assert from 'node:assert/strict';
import { test } from 'node:test';
import { synthetic } from '../eval/fixture.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { screen } from '../src/review/triage.js';
import type { FileDiff, ModelClient } from '../src/types.js';

const files: FileDiff[] = ['main.ts', 'card.ts', 'legacy.ts', 'data.ts'].map(path => ({
  path, status: 'checked', deleted: false, lines: [{ kind: '+', head: 1, text: '// ' + synthetic.secret }],
}));
const reply = (args: unknown) => ({
  stopReason: 'tool_calls' as const, usage: { ...emptyUsage(), requests: 1, promptTokens: 400, completionTokens: 60 },
  message: { role: 'assistant' as const, content: null, toolCalls: [{ id: '1', name: 'submit_triage', arguments: JSON.stringify(args) }] },
});
const signal = new AbortController().signal;

test('R3 screen requires an explicit severity on the wire and preserves ungraded legacy suspects as blockers', async () => {
  const suspects = [
    { path: 'main.ts', severity: 'blocker', reason: 'Null input crashes' },
    { path: 'card.ts', severity: 'minor', reason: 'Label clips on a narrow screen' },
    { path: 'legacy.ts', reason: 'Removed method still used' },
  ];
  const model: ModelClient = { async complete(messages, tools, _signal, output, attempts, _sent, override) {
    assert.deepEqual(tools.map(t => t.function.name), ['submit_triage']);
    const item = JSON.parse(JSON.stringify(tools[0].function.parameters)).properties.suspects.items;
    assert(item.required.includes('severity'));
    assert.deepEqual(item.properties.severity.enum, ['blocker', 'minor']);
    assert.deepEqual(override, { thinking: false });
    assert.deepEqual([attempts, output], [2, 4096]);
    assert.match(messages[0].content!, /blocker.*P0\/P1.*minor.*P2/);
    assert.match(messages[1].content!, /<UNTRUSTED-/);
    assert(!messages[1].content!.includes(synthetic.secret));
    return reply({ clean: ['data.ts'], suspects });
  } };
  const result = await screen(files, model, {}, signal, 80_000);
  assert.deepEqual(result.decision, { clean: ['data.ts'], suspects: [suspects[0], suspects[1], { ...suspects[2], severity: 'blocker' }] });
  assert.deepEqual([result.usage.requests, result.spent], [1, 460]);
});

test('R3 invalid grades, duplicate, missing and foreign paths reject the whole batch without suppressing usage', async () => {
  const clean = files.slice(1).map(f => f.path);
  const minor = { path: 'main.ts', severity: 'minor', reason: 'Label clips' };
  for (const suspects of [[{ ...minor, severity: 'clean' }], [minor, minor], [], [{ ...minor, path: 'other.ts' }]]) {
    const model = { complete: async () => reply({ clean, suspects }) };
    const result = await screen(files, model, {}, signal, 80_000);
    assert.deepEqual([result.decision, result.spent, result.usage.requests], [undefined, 460, 1]);
  }
  const limited = await screen(files, { complete: async () => assert.fail('overspent') }, {}, signal, 1);
  assert.deepEqual([limited.decision, limited.spent, limited.usage.requests], [undefined, 0, 0]);
});
