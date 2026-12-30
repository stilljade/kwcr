import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deepseek } from '../src/llm/deepseek.js';
import { anthropicClient, openaiClient } from '../src/llm/providers.js';

test('V10 active SSE outlives the default request deadline and still observes external cancellation', async t => {
  const scheduled: number[] = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    scheduled.push(ms);
    // Compress only the request deadline. The stream continues after it would have fired.
    return schedule(callback, ms === 600_000 ? 1 : ms);
  });
  let body: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const client = deepseek({ apiKey: 'fixture', fetchImpl: async () => new Response(new ReadableStream({
    start(controller) {
      body = controller;
      controller.enqueue(Buffer.from(': ping\n\n'));
    },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }) });
  const controller = new AbortController();
  const pending = client.complete([], [], controller.signal, 128, 1);
  await delay(10);
  assert.deepEqual(scheduled, [600_000, 180_000]);
  body!.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  assert.equal((await pending).message.content, 'ok');

  cancelled = false;
  const interrupted = assert.rejects(client.complete([], [], controller.signal, 128, 1), /Model request interrupted/);
  await delay(10);
  controller.abort();
  await interrupted;
  assert.equal(cancelled, true);
});

test('V10 JSON bodies remain bounded by provider request deadlines', async t => {
  const scheduled: number[] = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    scheduled.push(ms);
    return schedule(callback, 1);
  });
  for (const factory of [deepseek, openaiClient, anthropicClient]) {
    const client = factory({ apiKey: 'fixture', fetchImpl: async () => new Response(new ReadableStream()) });
    await assert.rejects(client.complete([], [], new AbortController().signal, 128, 1), /Model request timed out/);
  }
  assert.deepEqual(scheduled, [600_000, 600_000, 600_000]);
});

test('Anthropic thinking stays below max_tokens and respects its minimum budget', async () => {
  const budgets: (number | undefined)[] = [];
  const client = anthropicClient({ apiKey: 'fixture', fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.thinking) assert(body.thinking.budget_tokens < body.max_tokens);
    budgets.push(body.thinking?.budget_tokens);
    return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
  } });
  for (const effort of ['low', 'high', 'max'] as const) {
    for (const output of [1024, 2048, 65_536]) {
      await client.complete([], [], new AbortController().signal, output, 1, undefined, { effort });
    }
  }
  assert.deepEqual(budgets, [undefined, 1024, 1024, undefined, 2047, 16_384, undefined, 2047, 32_768]);
});
