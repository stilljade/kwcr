import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture } from '../eval/fixture.js';
import { configSecrets } from '../src/security/guard.js';
import { runKey } from '../src/checkpoint.js';
import { checkpointModel, loadConfig, saveConfig } from '../src/config.js';
import { cycleThinking, selectAction } from '../src/interactive.js';
import { deepseek, emptyUsage } from '../src/llm/deepseek.js';
import { ModelError } from '../src/llm/errors.js';
import { anthropicClient, fetchModels, openaiClient } from '../src/llm/providers.js';
import { review } from '../src/review/loop.js';
import { routeForLightShard, routeForTriage, selectReviewRoute } from '../src/review/routing.js';
import type { CanonicalMessage, FileDiff, ModelClient, ModelOverride, ModelRouting, PriorFinding, SourceView, ToolDefinition } from '../src/types.js';

const signal = new AbortController().signal;
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
const frame = (type: string, fields = {}, named = false) => named
  ? 'event: ' + type + '\r\ndata: ' + JSON.stringify(fields) + '\r\n\r\n'
  : 'data: ' + JSON.stringify({ type, ...fields }) + '\n\n';
const block = (index: number, content_block: object, ...deltas: object[]) => [
  frame('content_block_start', { index, content_block }, true),
  ...deltas.map(delta => frame('content_block_delta', { index, delta })),
  frame('content_block_stop', { index }),
].join('');
const end = frame('message_delta', { delta: { stop_reason: 'end_turn' } }) + frame('message_stop', {}, true);
const ping = frame('ping');
const tools: ToolDefinition[] = ['read_file', 'search_code'].map(name => ({
  type: 'function', function: { name, description: name, parameters: { type: 'object' } },
}));
const prompt: CanonicalMessage[] = [{ role: 'system', content: 'review' }, { role: 'user', content: 'start' }];
const signed = { type: 'thinking', thinking: 'initial分析', signature: 'signed' };
const redacted = { type: 'redacted_thinking', data: 'opaque' };
const price = { hit: 1, miss: 2, output: 3 };

test('Anthropic SSE assembles indexed blocks, bills cumulative usage and pins the first user block across signed history', async () => {
  const data = frame('message_start', { message: { usage: {
    input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 5,
  } } }, true) + ping
    + block(0, { type: 'thinking', thinking: 'initial', signature: 's' },
      { type: 'thinking_delta', thinking: '分析' }, { type: 'signature_delta', signature: 'ig' }, { type: 'signature_delta', signature: 'ned' })
    + block(1, redacted)
    + block(2, { type: 'text', text: 'a' }, { type: 'text_delta', text: 'b' }, { type: 'text_delta', text: 'c' })
    + block(4, { type: 'tool_use', name: 'search_code', id: 'b' }, { type: 'input_json_delta', partial_json: '{"query":"x"}' })
    + block(3, { type: 'tool_use', name: 'read_file', id: 'a', input: {} },
      { type: 'input_json_delta', partial_json: '{"path":' }, { type: 'input_json_delta', partial_json: '"a.ts"}' })
    + block(5, { type: 'tool_use', name: 'read_file', id: 'c', input: { path: 'c.ts' } }, { type: 'input_json_delta', partial_json: ' ' })
    + frame('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })
    + frame('message_delta', { delta: { stop_reason: null }, usage: { output_tokens: 9 } }) + frame('message_stop', {}, true);
  const bodies: Record<string, any>[] = [];
  const client = anthropicClient({ apiKey: randomUUID(), prices: { 'claude-opus-4-5': price }, fetchImpl: async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length > 1) return Response.json({ stop_reason: 'end_turn', content: [signed, redacted] });
    return new Response(new ReadableStream({ start(controller) {
      for (const byte of Buffer.from(data)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } }), { headers });
  } });
  const model = 'claude-opus-4-5';
  const first = await client.complete(prompt, tools, signal, 8192, 1, undefined, { model: ' ' + model + ' ', effort: 'medium' });
  assert.equal(first.stopReason, 'tool_calls');
  assert.deepEqual(first.message, { role: 'assistant', reasoningContent: signed.thinking, content: 'abc', toolCalls: [
    { id: 'a', name: 'read_file', arguments: '{"path":"a.ts"}' },
    { id: 'b', name: 'search_code', arguments: '{"query":"x"}' },
    { id: 'c', name: 'read_file', arguments: '{"path":"c.ts"}' },
  ] });
  assert.deepEqual(first.usage, { ...emptyUsage(), requests: 1, promptTokens: 35, cacheHitTokens: 20, cacheMissTokens: 15,
    completionTokens: 9, estimatedCostUsd: 77 / 1e6 });
  const history: CanonicalMessage[] = [...prompt, first.message, ...['a', 'b', 'c'].map(toolCallId =>
    ({ role: 'tool' as const, toolCallId, content: 'ok' })), { role: 'user', content: '' }];
  const second = await client.complete(history, tools, signal, 8192, 1, undefined, { model, thinking: false });
  await client.complete([...history, second.message, { role: 'user', content: 'next' }], [], signal, 8192, 1);
  assert.equal(bodies[0].model, model);
  assert.equal(bodies[0].stream, true);
  assert.deepEqual(bodies[0].thinking, { type: 'enabled', budget_tokens: 4096 });
  assert.deepEqual(bodies[0].output_config, { effort: 'medium' });
  assert.equal(bodies[1].temperature, 0);
  assert(!('thinking' in bodies[1]) && !('output_config' in bodies[1]));
  assert.deepEqual(bodies[1].messages[1].content.slice(0, 2), [signed, redacted]);
  assert.deepEqual(bodies[2].messages.at(-2).content, [signed, redacted]);
  const cache_control = { type: 'ephemeral' };
  assert.equal(JSON.stringify(bodies[0]).match(/"cache_control":/g)?.length, 3);
  assert.deepEqual(bodies[0].messages[0].content, [{ type: 'text', text: 'start', cache_control }]);
  for (const body of bodies.slice(1)) assert.deepEqual(body.messages[0], bodies[0].messages[0]);
  assert.deepEqual(bodies[1].system, [{ type: 'text', text: 'review', cache_control }]);
  assert.deepEqual(bodies[1].tools[1].cache_control, cache_control);
  assert.deepEqual(bodies[1].messages.at(-1).content[2], { type: 'tool_result', tool_use_id: 'c', content: 'ok', cache_control });
  assert.equal(JSON.stringify(bodies[1]).match(/"cache_control":/g)?.length, 4);
  assert.equal(JSON.stringify(bodies[2]).match(/"cache_control":/g)?.length, 3);
  assert.deepEqual(bodies[2].messages.at(-1).content, [{ type: 'text', text: 'next', cache_control }]);
});

test('Anthropic active streams outlive the default request deadline, observe external abort, idle expiry and explicit timeout', async t => {
  const scheduled: number[] = [], schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    scheduled.push(ms);
    return schedule(callback, ms === 600_000 ? 1 : ms);
  });
  let body: ReadableStreamDefaultController<Uint8Array>, cancellations = 0;
  const config = { apiKey: randomUUID(), fetchImpl: async () => new Response(new ReadableStream({
    start(controller) { body = controller; controller.enqueue(Buffer.from(ping)); },
    cancel() { cancellations++; },
  }), { headers }) };
  const client = anthropicClient(config);
  const live = client.complete([], [], signal, 128, 1);
  await delay(10);
  assert.deepEqual(scheduled, [600_000, 180_000]);
  body!.enqueue(Buffer.from(ping + end));
  assert.equal((await live).stopReason, 'stop');
  const controller = new AbortController();
  const cancelled = assert.rejects(client.complete([], [], controller.signal, 128, 1), /request interrupted/);
  await delay(10);
  controller.abort();
  await cancelled;
  await assert.rejects(anthropicClient({ ...config, idleTimeoutMs: 1 }).complete([], [], signal, 128, 1), /stream interrupted/);
  await assert.rejects(anthropicClient({ ...config, timeoutMs: 1 }).complete([], [], signal, 128, 1), /timed out/);
  assert.equal(cancellations, 4);
});

test('Anthropic rejects incomplete streams and malformed tools, limits UTF-8 and wire bytes and retries transient errors only', async () => {
  const error = (type: string) => frame('error', { error: { type } });
  const invalid = block(0, { type: 'tool_use', id: 'a', name: 'read_file' }, { type: 'input_json_delta', partial_json: '{' });
  const mismatched = block(0, { type: 'text' }, { type: 'input_json_delta', partial_json: '{}' });
  const run = (data: string, maxResponseBytes?: number) => anthropicClient({ apiKey: randomUUID(), maxResponseBytes,
    fetchImpl: async () => new Response(data, { headers }) }).complete([], [], signal, 1024, 1);
  for (const data of [ping, frame('message_stop'), frame('message_delta', { delta: { stop_reason: 'end_turn' } }), invalid + end, mismatched + end, 'data: {\n\n']) {
    await assert.rejects(run(data), { message: 'Model stream interrupted', retryable: true, attempts: 1 });
  }
  for (const type of ['overloaded_error', 'rate_limit_error', 'api_error', 'invalid_request_error']) {
    await assert.rejects(run(error(type)), e => e instanceof ModelError && e.retryable === (type !== 'invalid_request_error'));
  }
  const text = block(0, { type: 'text' }, { type: 'text_delta', text: '中'.repeat(12) }) + end;
  assert.equal((await run(text, 36)).message.content, '中'.repeat(12));
  for (const data of [text, ping.repeat(60) + end]) await assert.rejects(run(data, 35), /size limit/);
  let attempts = 0;
  const client = anthropicClient({ apiKey: randomUUID(), fetchImpl: async () => new Response(attempts++ ? end : error('overloaded_error'), { headers }) });
  assert.equal((await client.complete([], [], signal, 128, 2)).usage.requests, 2);
});

test('DeepSeek and OpenAI use the selected model for effort, temperature and price on the same client', async () => {
  for (const create of [deepseek, openaiClient]) {
    const bodies: Record<string, any>[] = [];
    const model = create === deepseek ? 'deepseek-v4-pro' : 'gpt-6';
    const fetchImpl: typeof fetch = async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
        usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 7, completion_tokens: 4 } });
    };
    const client = create({ apiKey: randomUUID(), model: create === deepseek ? 'deepseek-flash' : 'gpt-4o', prices: { [model]: price }, fetchImpl });
    const turn = await client.complete([], [], signal, 1024, 1, undefined, { model, effort: 'medium' });
    assert.equal(bodies[0].model, model);
    assert.equal(bodies[0].reasoning_effort, create === deepseek ? 'high' : 'medium');
    assert.equal(turn.usage.estimatedCostCny ?? turn.usage.estimatedCostUsd, 29 / 1e6);
    if (create === deepseek) continue;
    for (const name of ['gpt-9.1', 'o3-mini', '   ']) await client.complete([], [], signal, 1024, 1, undefined, { model: name, thinking: false });
    assert.deepEqual(bodies.slice(1).map(b => b.temperature), [undefined, undefined, 0]);
    assert.equal(bodies.at(-1)?.model, 'gpt-4o');
    await client.complete([], [], signal, 1024, 1, undefined, { model, effort: 'max' });
    assert.equal(bodies.at(-1)?.reasoning_effort, 'high');
    await openaiClient({ apiKey: '', baseUrl: 'http://localhost', fetchImpl }).complete([], [], signal, 1024, 1, undefined, { model, effort: 'medium' });
    assert(!('reasoning_effort' in bodies.at(-1)!));
  }
});

const routing = {
  fast: { model: 'gpt-5-nano', thinking: true, effort: 'low' },
  standard: { model: 'gpt-5-mini', thinking: true, effort: 'medium' },
  deep: { model: 'gpt-5', thinking: true, effort: 'max' },
} satisfies ModelRouting;

test('optional tiers round-trip, reject invalid effort and invalidate checkpoints independently', t => {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'settings');
  const config = (env: NodeJS.ProcessEnv) => loadConfig(path, env);
  const standard = { KWCR_PROVIDER: 'openai', KWCR_MODEL: routing.standard.model, KWCR_REASONING_EFFORT: 'medium' };
  assert.equal(config(standard).routing, undefined);
  assert.equal(checkpointModel(config(standard)), JSON.stringify(['openai', routing.standard.model, undefined, true, 'medium']));
  assert.equal(checkpointModel(config({})), JSON.stringify(['deepseek', 'deepseek-flash', undefined, true, undefined]));
  assert.equal(config(standard).effort, 'medium');
  for (const [key, value] of Object.entries({ KWCR_FAST_EFFORT: 'quick', KWCR_DEEP_EFFORT: 'off',
    KWCR_REASONING_EFFORT: 'off', DEEPSEEK_REASONING_EFFORT: 'medium' })) {
    assert.throws(() => config({ [key]: value }), new RegExp(key));
  }
  assert.deepEqual(config({ KWCR_FAST_MODEL: routing.fast.model }).routing, {
    fast: { model: routing.fast.model, thinking: false }, standard: { thinking: true },
  });
  assert.deepEqual(config({ KWCR_FAST_EFFORT: 'off', KWCR_THINKING: 'disabled' }).routing, {
    fast: { thinking: false }, standard: { thinking: false },
  });
  assert.deepEqual(config({ KWCR_DEEP_EFFORT: 'medium' }).routing, {
    deep: { thinking: true, effort: 'medium' }, standard: { thinking: true },
  });
  saveConfig({ ...standard, KWCR_FAST_MODEL: routing.fast.model, KWCR_FAST_EFFORT: 'low',
    KWCR_DEEP_MODEL: routing.deep.model, KWCR_DEEP_EFFORT: 'max' }, path);
  assert.deepEqual(config({}).routing, routing);
  const key = (env: NodeJS.ProcessEnv) => runKey([], {
    checkpoint: { repoHash: 'a'.repeat(16), policyHash: 'policy', model: checkpointModel(config(env)) },
  });
  const keys = [key({}), ...['KWCR_FAST_MODEL', 'KWCR_DEEP_MODEL', 'KWCR_MODEL'].map(name => key({ [name]: 'gpt-4o' })),
    ...['KWCR_FAST_EFFORT', 'KWCR_DEEP_EFFORT', 'KWCR_REASONING_EFFORT'].map(name => key({ [name]: 'high' }))];
  assert.equal(new Set(keys).size, keys.length);
});

test('OpenAI and Anthropic menus persist medium immediately and cycle through all five levels', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-presets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const provider of ['openai', 'anthropic'] as const) {
    const path = join(root, provider), reload = () => loadConfig(path, {});
    saveConfig({ KWCR_PROVIDER: provider, KWCR_BASE_URL: 'http://localhost', KWCR_LANG: 'en',
      KWCR_THINKING: 'disabled', KWCR_REASONING_EFFORT: 'max' }, path);
    const answers = ['7', '2', 'q'], output: string[] = [];
    await selectAction(reload(), async () => { assert(answers.length); return answers.shift()!; },
      changes => saveConfig(changes, path), { reload, write: text => output.push(text) });
    assert.equal(reload().effort, 'medium');
    assert.equal(reload().thinking, true);
    assert.match(output.join(''), /High[\s\S]*Medium[\s\S]*Max[\s\S]*Low[\s\S]*Off[\s\S]*on · medium/);
    assert.equal(cycleThinking({ provider, effort: 'low' }, 1), 'medium');
    assert.equal(cycleThinking(reload(), 1), 'high');
    saveConfig({ KWCR_FAST_MODEL: routing.fast.model, KWCR_DEEP_MODEL: routing.deep.model, DEEPSEEK_REASONING_EFFORT: 'low' }, path);
    const back = ['6', '1', '1', 'q'];
    await selectAction(reload(), async () => { assert(back.length); return back.shift()!; }, changes => saveConfig(changes, path), { reload });
    assert.equal(reload().provider, undefined);
    assert.equal(reload().effort, 'low');
    assert.equal(reload().routing, undefined);
  }
});

const file = (path: string, text = 'value = 1'): FileDiff => ({
  path, status: 'checked', deleted: false, lines: [{ kind: '+', head: 1, text }],
});
const view = (files: FileDiff[]): SourceView => ({
  limitations: [], diff: async () => files, checkFreshness: async () => true, listFingerprintPaths: async () => files.map(f => f.path),
  read: async path => files.find(f => f.path === path)!.lines[0].text,
  search: async () => ({ matches: [], totalMatches: 0, unavailablePaths: [], truncated: false, searchedScope: { side: 'head' } }),
});
const answer = { findings: [], summary: 'ok' };
const submit = (input: object = answer, name = 'submit_review') => ({
  stopReason: 'tool_calls' as const, message: { role: 'assistant' as const, content: null,
    toolCalls: [{ id: 'call', name, arguments: JSON.stringify(input) }] },
  usage: { ...emptyUsage(), requests: 1, promptTokens: 100, completionTokens: 10 },
});
const source = file('src/main.ts'), sql = file('db.sql'), tail = file('locales/en.json'), lock = file('sync/item.ts', 'new WeakMap()');

test('route precedence ignores skipped files, respects prior findings and dangling deletions, and preserves single-model defaults', () => {
  assert.deepEqual(routeForTriage(), { thinking: false });
  assert.equal(routeForLightShard(), undefined);
  assert.deepEqual(routeForTriage(routing), routing.fast);
  assert.deepEqual(routeForLightShard(routing), { model: routing.fast.model, thinking: false });
  assert.deepEqual(selectReviewRoute([sql], {}), { tier: 'deep', reason: 'tier0_path', override: undefined });
  assert.deepEqual(selectReviewRoute([tail, { ...sql, status: 'skipped_binary' }], { routing }), { tier: 'fast', reason: 'tier2_only', override: routing.fast });
  assert.equal(selectReviewRoute([], { routing }).tier, 'standard');
  assert.equal(selectReviewRoute([{ ...source, deleted: true }], { routing }, new Set([source.path])).tier, 'deep');
  const suspects = new Set([source.path]);
  assert.deepEqual(selectReviewRoute([source], { routing }, undefined, suspects), { tier: 'deep', reason: 'triage_blocker', override: routing.deep });
  assert.equal(selectReviewRoute([source], { deep: true }, undefined, suspects).reason, 'cli_deep');
  assert.equal(selectReviewRoute([source, lock], {}, undefined, suspects).reason, 'shared_state');
  assert.equal(selectReviewRoute([file(source.path, 'verifySignature(data)')], {}, undefined, suspects).reason, 'critical_pattern');
  assert.equal(selectReviewRoute([source, lock, sql], {}).reason, 'tier0_path');
  assert.equal(selectReviewRoute([source], {}, undefined, new Set()).reason, 'default');
  assert.equal(selectReviewRoute([tail, { ...source, status: 'skipped_binary' }], {}, undefined, suspects).tier, 'fast');
  for (const path of ['README.md', 'docs/locks.md', 'cache.test.ts', 'test_cache.py']) {
    const doc = file(path, 'oauth wallet mutex');
    assert.equal(selectReviewRoute([doc], {}).tier, 'fast');
    assert.equal(selectReviewRoute([source, doc], {}).tier, 'standard');
    assert.equal(selectReviewRoute([{ ...doc, deleted: true }], {}, new Set([path])).reason, 'dangling_delete');
  }
  const anchor = { path: tail.path, side: 'head' as const, startLine: 1, endLine: 1 };
  for (const severity of ['P0', 'P1'] as const) {
    const prior: PriorFinding = { id: 'f', category: 'logic_null_bounds', severity, symbolOrKey: 'f', triggerAnchor: anchor, impactAnchor: anchor };
    const route = selectReviewRoute([tail], { routing, reReview: { strategy: 'full_with_prior', priorFindings: [prior] } });
    assert.equal(route.tier, severity === 'P0' ? 'deep' : 'standard');
    assert.equal(route.reason, severity === 'P0' ? 'prior_p0' : 'default');
  }
  for (const f of [tail, sql]) assert.deepEqual(selectReviewRoute([f], {
    routing: { standard: { model: undefined, thinking: false, effort: undefined } },
  }).override, { thinking: false });
});

test('CLI explains the chosen route and traces it separately from the 1.4 JSON report', t => {
  const home = mkdtempSync(join(tmpdir(), 'kwcr-route-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
  const response = { choices: [{ finish_reason: 'tool_calls', message: { reasoning_content: 'Fixture review', tool_calls: [
    { id: 'fixture', type: 'function', function: { name: 'submit_review', arguments: JSON.stringify(answer) } },
  ] } }] };
  const mock = 'globalThis.fetch = async () => Response.json(' + JSON.stringify(response) + ');';
  for (const [line, tier, reason, effort] of [
    ['_LEDGER_CACHE_LOCK = make_lock()', 'deep', 'shared_state', 'max'],
    ['# wallet mutex', 'standard', 'default', 'high'],
  ]) {
    const repo = initializeFixture({ base: {}, head: { 'sync.py': line + '\n' } });
    t.after(repo.cleanup);
    const trace = join(home, tier + '.jsonl');
    const env = { ...fixtureEnvironment(home), DEEPSEEK_API_KEY: randomUUID(), KWCR_DEEP_EFFORT: 'max' };
    const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), bin, 'check',
      '--staged', '--json', '--trace', trace, '--explain', '--no-save'], { cwd: repo.root, encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout), detail = { tier, reason, model: 'deepseek-flash', effort, thinking: true };
    assert.equal(report.schemaVersion, '1.4');
    assert(!Object.hasOwn(report, 'route'));
    assert.deepEqual(run.stderr.split('\n').filter(line => line.startsWith('[route]')), ['[route] ' + JSON.stringify(detail)]);
    const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.filter(e => e.stage === 'route'), [{ stage: 'route', detail }]);
  }
});

test('small reviews select a single tier from the entire checked diff', async () => {
  for (const [files, expected] of [
    [[tail], routing.fast], [[source], routing.standard], [[tail, source], routing.standard],
    [[source, sql], routing.deep], [[source, lock], routing.deep],
  ] as const) {
    const calls: (ModelOverride | undefined)[] = [];
    const result = await review(view([...files]), { complete: async (...args) => { calls.push(args[6]); return submit(); } }, { routing });
    assert.equal(result.status, 'COMPLETE');
    assert.deepEqual(calls, [expected]);
  }
});

test('large mixed diffs route screening, light, regular and high-risk shards separately, deep bypasses code screening', async () => {
  const files = [...Array.from({ length: 45 }, (_, i) => file('app/item' + i + '.ts')), sql, file('auth/check.ts'), lock, tail];
  for (const deep of [false, true]) {
    const calls = new Map<string, ModelOverride | undefined>(), screens: (ModelOverride | undefined)[] = [];
    const model: ModelClient = { async complete(messages, definitions, _signal, _limit, _tries, _sent, override) {
      const data = JSON.parse(messages[1].content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
      if (definitions[0].function.name === 'submit_triage') {
        screens.push(override);
        return submit({ clean: [], suspects: data.files.map(({ path }: FileDiff) => ({ path, reason: 'inspect' })) }, 'submit_triage');
      }
      for (const f of data.initial) calls.set(f.path, override);
      return submit();
    } };
    const routes: unknown[] = [];
    const result = await review(view(files), model, { routing, deep }, e => { if (e.stage === 'route') routes.push(e.detail); });
    assert.equal(routes.length, result.shards);
    assert.equal(result.usage.requests, routes.length + screens.length);
    assert(routes.some(r => (r as { reason: string }).reason === (deep ? 'cli_deep' : 'triage_blocker')));
    assert(routes.every(r => Object.hasOwn(r as object, 'shard')));
    assert.equal(result.status, 'COMPLETE', result.limitations.join());
    assert.equal(screens.length > 0, !deep);
    for (const screen of screens) assert.deepEqual(screen, routing.fast);
    assert.equal(calls.size, files.length);
    assert.deepEqual(calls.get(tail.path), { model: routing.fast.model, thinking: false });
    for (const path of [sql.path, 'auth/check.ts', lock.path]) assert.deepEqual(calls.get(path), routing.deep);
    assert.deepEqual(calls.get('app/item0.ts'), routing.deep);
    if (deep) for (const f of files.slice(0, -1)) assert.deepEqual(calls.get(f.path), routing.deep);
  }
});

test('explore, close, force and repair keep the model and its price while changing effort', async () => {
  const bodies: Record<string, any>[] = [];
  const client = openaiClient({ apiKey: randomUUID(), model: routing.standard.model, prices: { [routing.deep.model]: price },
    fetchImpl: async (_, init) => {
      const n = bodies.push(JSON.parse(String(init?.body)));
      const name = n <= 2 ? 'read_file' : 'submit_review';
      const input = n <= 2 ? { path: sql.path, side: 'head', startLine: 1, endLine: 1 } : n === 3 ? { findings: [] } : answer;
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: {
        tool_calls: [{ id: 'c' + n, function: { name, arguments: JSON.stringify(input) } }],
      } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    } });
  const result = await review(view([sql]), client, { maxSteps: 2, routing });
  assert.equal(result.status, 'COMPLETE', result.limitations.join());
  assert.deepEqual(bodies.map(b => b.model), Array(4).fill(routing.deep.model));
  assert.deepEqual(bodies.map(b => b.reasoning_effort), ['high', 'high', undefined, 'low']);
  assert.deepEqual(bodies.map(b => b.tools.length), [5, 5, 1, 1]);
  assert.equal(result.usage.estimatedCostUsd, 140 / 1e6);
});

test('a prior P0 escalates only its owning shard while unrelated files stay standard', async () => {
  const files = Array.from({ length: 20 }, (_, i) => file('module/item' + i + '.ts'));
  const anchor = { path: files[0].path, side: 'head' as const, startLine: 1, endLine: 1 };
  const prior: PriorFinding = { id: 'prior', severity: 'P0', category: 'logic_null_bounds', symbolOrKey: 'f',
    triggerAnchor: anchor, impactAnchor: anchor };
  const overrides: (ModelOverride | undefined)[] = [];
  const result = await review(view(files), { async complete(messages, _tools, _signal, _limit, _tries, _sent, override) {
    const data = JSON.parse(messages[1].content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
    overrides.push(override);
    const owner = data.initial.find((f: FileDiff) => f.path === anchor.path);
    if (owner) {
      assert.deepEqual(override, routing.deep);
      return submit({ ...answer, resolutions: [
        { prevId: prior.id, status: 'fixed', evidenceIds: [owner.evidenceId], note: 'Value is initialized.' },
      ] });
    }
    assert.deepEqual(override, routing.standard);
    return submit();
  } }, { routing, reReview: { strategy: 'full_with_prior', priorFindings: [prior] } });
  assert.equal(result.status, 'COMPLETE', result.limitations.join());
  assert.equal(overrides.filter(o => o?.model === routing.deep.model).length, 1);
  assert(overrides.length > 1);
});

test('model discovery normalizes endpoint paths, authenticates per protocol and accepts ordered unique IDs', async () => {
  const apiKey = randomUUID();
  for (const [provider, baseUrl, expected] of [
    ['openai', undefined, 'https://api.openai.com/v1/models'],
    ['deepseek', undefined, 'https://api.deepseek.com/v1/models'],
    ['anthropic', undefined, 'https://api.anthropic.com/v1/models'],
    ['openai', 'https://gateway.example', 'https://gateway.example/v1/models'],
    ['openai', 'https://gateway.example/v1///', 'https://gateway.example/v1/models'],
    ['openai', 'https://gateway.example/tools//chat/completions/', 'https://gateway.example/tools/models'],
    ['anthropic', 'https://gateway.example/messages', 'https://gateway.example/v1/models'],
    ['anthropic', 'https://gateway.example/v1/models///', 'https://gateway.example/v1/models'],
  ] as const) {
    const items = [' gpt-5 ', { id: 'gpt-5' }, { name: 'claude' }, { id: null, name: 'other' },
      {}, null, false, 1, { id: 1 }, 'a b', 'a\x00b', '"quoted"', "'quoted'", '', apiKey, 'echo-' + apiKey];
    for (const body of [items, { data: items }, { models: items }]) {
      const result = await fetchModels({ provider, baseUrl, apiKey, async fetchImpl(url, init) {
        assert.equal(String(url), expected);
        assert.equal(init?.redirect, 'error');
        assert.equal(init?.method, 'GET');
        assert(init?.signal instanceof AbortSignal);
        assert.deepEqual(init?.headers, provider === 'anthropic'
          ? { accept: 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
          : { accept: 'application/json', authorization: 'Bearer ' + apiKey });
        return Response.json(body);
      } });
      assert.deepEqual(result, { ok: true, models: ['gpt-5', 'claude', 'other'] });
    }
  }
  for (const provider of ['anthropic', 'openai'] as const) {
    const result = await fetchModels({ provider, apiKey: '', baseUrl: 'http://localhost', async fetchImpl(_, init) {
      const headers = new Headers(init?.headers);
      assert(!headers.has('authorization') && !headers.has('x-api-key'));
      return Response.json(['local']);
    } });
    assert.deepEqual(result, { ok: true, models: ['local'] });
  }
});

test('model discovery bounds body and request, suppresses secrets and classifies failures', async () => {
  const apiKey = randomUUID();
  const network = { ok: false, reason: 'network' }, invalid = { ok: false, reason: 'invalid' };
  for (const status of [401, 403, 404, 405, 501, 429, 500]) {
    const reason = [401, 403].includes(status) ? 'auth' : [404, 405, 501].includes(status) ? 'unsupported' : 'network';
    assert.deepEqual(await fetchModels({ apiKey, fetchImpl: async () => new Response(apiKey, { status }) }), { ok: false, reason, status });
  }
  for (const body of ['{', 'null', '{}', '[]', '{"data":[]}', JSON.stringify([apiKey]), JSON.stringify(['x'.repeat(1_048_576)])]) {
    assert.deepEqual(await fetchModels({ apiKey, fetchImpl: async () => new Response(body) }), invalid);
  }
  for (const baseUrl of ['http://gateway.example', 'bad', 'https://gateway.example?key=' + apiKey]) {
    let calls = 0;
    assert.deepEqual(await fetchModels({ apiKey, baseUrl, fetchImpl: async () => { calls++; throw Error(); } }), invalid);
    assert.equal(calls, 0);
  }
  assert.deepEqual(await fetchModels({ apiKey, fetchImpl: async () => { throw Error(apiKey); } }), network);
  const stalled = { apiKey, fetchImpl: () => new Promise<Response>(() => {}) };
  assert.deepEqual(await fetchModels(stalled, undefined, 10), network);
  assert.deepEqual(await fetchModels({ apiKey, fetchImpl: async () => new Response(new ReadableStream()) }, undefined, 10), network);
  const controller = new AbortController();
  const pending = fetchModels(stalled, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, network);
});

test('switching to DeepSeek isolates saved profiles, checkpoints and credentials until explicit reactivation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-roundtrip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const provider of ['openai', 'anthropic'] as const) {
    const path = join(root, provider), reload = () => loadConfig(path, {}, true);
    const apiKey = randomUUID(), vendor = randomUUID();
    const save = (updates: Parameters<typeof saveConfig>[0]) => saveConfig(updates, path);
    save({ DEEPSEEK_API_KEY: vendor, DEEPSEEK_REASONING_EFFORT: 'low', DEEPSEEK_MODEL: 'deepseek-flash' });
    const clean = reload();
    save({ KWCR_PROVIDER: provider, KWCR_BASE_URL: 'https://gateway.example/v1', KWCR_API_KEY: apiKey,
      KWCR_MODEL: 'primary', KWCR_THINKING: 'disabled', KWCR_REASONING_EFFORT: 'medium',
      KWCR_FAST_MODEL: 'screen', KWCR_FAST_EFFORT: 'off', KWCR_DEEP_MODEL: 'reason', KWCR_DEEP_EFFORT: 'max' });
    const menu = async (...answers: string[]) => {
      await selectAction(reload(), async () => { assert(answers.length); return answers.shift()!; }, save,
        { reload, write(text) { assert(!text.includes(apiKey) && !text.includes(vendor)); } });
      assert.deepEqual(answers, []);
    };
    const custom = provider === 'openai' ? '3' : '2';
    await menu('m', custom, '1', '4', 'updated', provider === 'openai' ? '3' : '5', '\x1b', '\x1b', 'q');
    const original = reload();
    assert.equal(original.model, 'updated');
    assert.equal(original.thinking, provider === 'openai');
    assert.equal(original.effort, provider === 'openai' ? 'max' : 'medium');
    await menu('m', '1', '1', 'q');
    const { savedCustom, ...active } = reload();
    assert.deepEqual(active, clean);
    assert.equal(active.provider, undefined);
    assert.equal(active.routing, undefined);
    assert.equal(active.effort, 'low');
    assert(savedCustom && !('apiKey' in savedCustom));
    assert(!JSON.stringify(savedCustom).includes(apiKey));
    assert.deepEqual(configSecrets(reload()), [vendor, apiKey]);
    assert.equal(checkpointModel(reload()), checkpointModel(clean));
    assert.deepEqual(configSecrets(loadConfig(path, { KWCR_CUSTOM_API_KEY: vendor })), [vendor, vendor]);
    await menu('m', provider === 'openai' ? '3' : '2', '1', 'q');
    assert.deepEqual(reload(), original);
    assert.equal(checkpointModel(reload()), checkpointModel(original));
    for (const profile of ['{', { provider, apiKey }, { provider, extra: 1 }, { provider, thinking: 'yes' },
      { provider, deepEffort: 'off' }, { provider, baseUrl: 'http://gateway.example' }]) {
      assert.throws(() => save({ KWCR_CUSTOM_PROFILE: typeof profile === 'string' ? profile : JSON.stringify(profile) }), /KWCR_CUSTOM_PROFILE/);
    }
    assert.throws(() => save({ KWCR_CUSTOM_API_KEY: 'bad key' }));
    assert.deepEqual(reload(), original);
    save({ KWCR_API_KEY: undefined, KWCR_CUSTOM_API_KEY: vendor });
    save({ KWCR_PROVIDER: undefined, KWCR_BASE_URL: undefined, KWCR_MODEL: undefined, DEEPSEEK_MODEL: 'deepseek-flash' });
    assert.deepEqual(configSecrets(reload()), [vendor]);
  }
});

test('model discovery trims padded credentials and omits whitespace-only authentication', async () => {
  for (const provider of ['anthropic', 'openai'] as const) for (const apiKey of ['  fixture-key  ', '   ']) {
    let headers: Headers | undefined;
    const result = await fetchModels({ provider, apiKey, async fetchImpl(_, init) {
      headers = new Headers(init?.headers);
      return Response.json(['model', ...(apiKey.trim() ? ['echo-fixture-key'] : [])]);
    } });
    assert.equal(headers?.get('authorization'), provider === 'openai' && apiKey.trim() ? 'Bearer fixture-key' : null);
    assert.equal(headers?.get('x-api-key'), provider === 'anthropic' && apiKey.trim() ? 'fixture-key' : null);
    assert.deepEqual(result, { ok: true, models: ['model'] });
  }
});

test('legacy custom fields cannot prevent a clean DeepSeek switch', t => {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'config');
  const back = { KWCR_PROVIDER: undefined, DEEPSEEK_MODEL: 'deepseek-flash' };
  const baseUrl = 'https://api.openai.com/v1';
  saveConfig({ KWCR_PROVIDER: 'openai', KWCR_MODEL: 'my model', KWCR_BASE_URL: baseUrl }, file);
  assert.equal(loadConfig(file, {}).model, 'my model');
  saveConfig(back, file);
  assert.deepEqual(loadConfig(file, {}, true).savedCustom, { provider: 'openai', baseUrl });
  writeFileSync(file, ['KWCR_PROVIDER=anthropic', 'KWCR_BASE_URL=http://gateway.example', 'KWCR_MODEL=',
    'KWCR_FAST_MODEL=bad name', 'KWCR_DEEP_MODEL=valid', 'KWCR_THINKING=invalid', 'KWCR_FAST_EFFORT=',
    'KWCR_DEEP_EFFORT=off', 'KWCR_REASONING_EFFORT=unknown'].join('\n'));
  saveConfig(back, file);
  const config = loadConfig(file, {}, true);
  assert.equal(config.provider, undefined);
  assert.equal(config.routing, undefined);
  assert.deepEqual(config.savedCustom, { provider: 'anthropic', deepModel: 'valid' });
});

test('DeepSeek mixed models are validated, routed and checkpointed independently of custom profiles', t => {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-mixed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'settings'), read = (env = {}) => loadConfig(path, env);
  const flash = 'deepseek-flash', pro = 'deepseek-v4-pro', key = randomUUID();
  saveConfig({ DEEPSEEK_API_KEY: key }, path);
  assert.equal(read({ KWCR_PROVIDER: 'openai' }).savedDeepSeek, undefined);
  assert.equal(read({ KWCR_PROVIDER: 'openai', DEEPSEEK_THINKING: 'disabled' }).savedDeepSeek?.thinking, false);
  saveConfig({ DEEPSEEK_MODEL: flash, DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'high',
    DEEPSEEK_FAST_MODEL: flash, DEEPSEEK_FAST_EFFORT: 'low', DEEPSEEK_DEEP_MODEL: pro, DEEPSEEK_DEEP_EFFORT: 'max' }, path);
  const config = read();
  assert.deepEqual(config.routing, { fast: { model: flash, thinking: true, effort: 'low' },
    standard: { model: flash, thinking: true, effort: 'high' }, deep: { model: pro, thinking: true, effort: 'max' } });
  assert.deepEqual([tail, source, sql].map(f => selectReviewRoute([f], config).override),
    [config.routing?.fast, config.routing?.standard, config.routing?.deep]);
  for (const KWCR_PROVIDER of ['openai', 'anthropic']) {
    const custom = read({ KWCR_PROVIDER });
    assert.equal(custom.routing, undefined);
    assert.deepEqual(custom.savedDeepSeek, { model: flash, thinking: true, effort: 'high',
      fastModel: flash, fastEffort: 'low', deepModel: pro, deepEffort: 'max' });
    assert(!('apiKey' in custom.savedDeepSeek!) && !JSON.stringify(custom.savedDeepSeek).includes(key));
    for (const role of ['fast', 'deep'] as const) {
      const field = 'DEEPSEEK_' + role.toUpperCase() + '_MODEL', generic = field.replace('DEEPSEEK', 'KWCR');
      assert.throws(() => read({ KWCR_PROVIDER, [field]: 'bad name', [generic]: 'primary' }), new RegExp(field));
      assert.throws(() => saveConfig({ [field]: 'bad name' }, path), new RegExp(field));
      assert.equal(read({ [generic]: 'override' }).routing?.[role]?.model, 'override');
      assert.notEqual(checkpointModel(config), checkpointModel(read({ [field]: 'changed' })));
      assert.equal(checkpointModel(custom), checkpointModel(read({ KWCR_PROVIDER, [field]: 'changed' })));
    }
  }
});

test('native DeepSeek tiers validate even when shadowed, route by risk and survive custom profile switches', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-native-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const provider of ['openai', 'anthropic']) {
    const path = join(root, provider), read = (env = {}) => loadConfig(path, env);
    const save = (values: Parameters<typeof saveConfig>[0]) => saveConfig(values, path);
    const native = { DEEPSEEK_MODEL: 'deepseek-v4-pro', DEEPSEEK_FAST_MODEL: 'deepseek-flash', DEEPSEEK_DEEP_MODEL: 'deepseek-v4-pro', DEEPSEEK_REASONING_EFFORT: 'high',
      DEEPSEEK_FAST_EFFORT: 'low', DEEPSEEK_DEEP_EFFORT: 'max', DEEPSEEK_API_KEY: randomUUID() };
    const original = checkpointModel(read());
    save(native);
    const config = read();
    assert.notEqual(checkpointModel(config), original);
    assert.deepEqual(config.routing, { fast: { model: 'deepseek-flash', thinking: true, effort: 'low' },
      deep: { model: 'deepseek-v4-pro', thinking: true, effort: 'max' },
      standard: { model: 'deepseek-v4-pro', thinking: true, effort: 'high' } });
    assert.deepEqual(routeForTriage(config.routing), config.routing.fast);
    assert.deepEqual(routeForLightShard(config.routing), { model: 'deepseek-flash', thinking: false });
    assert.deepEqual([tail, source, lock, sql, file('src/pay.ts', 'payment()'), file('src/user.ts', 'jwt.verify()'),
      file('src/store.ts', 'ALTER TABLE orders')].map(f => selectReviewRoute([f], config).override?.effort),
    ['low', 'high', 'max', 'max', 'max', 'max', 'max']);
    assert.deepEqual(read({ DEEPSEEK_FAST_EFFORT: 'off' }).routing?.fast, { model: 'deepseek-flash', thinking: false });
    for (const key of ['DEEPSEEK_FAST_EFFORT', 'DEEPSEEK_DEEP_EFFORT']) {
      assert.notEqual(checkpointModel(config), checkpointModel(read({ [key]: 'high' })));
      assert.throws(() => read({ [key]: 'medium', KWCR_PROVIDER: provider, KWCR_FAST_EFFORT: 'off', KWCR_DEEP_EFFORT: 'high' }), new RegExp(key));
    }
    assert.throws(() => save({ DEEPSEEK_DEEP_EFFORT: 'off' }), /DEEPSEEK_DEEP_EFFORT/);
    assert.equal(read({ KWCR_FAST_EFFORT: 'medium' }).routing?.fast?.effort, 'medium');
    assert.equal(read({ KWCR_DEEP_EFFORT: 'low' }).routing?.deep?.effort, 'low');
    assert.equal(read({ KWCR_PROVIDER: provider }).routing, undefined);
    save({ KWCR_PROVIDER: provider, KWCR_API_KEY: randomUUID(), KWCR_MODEL: 'primary', KWCR_REASONING_EFFORT: 'medium',
      KWCR_FAST_MODEL: 'screen', KWCR_FAST_EFFORT: 'off', KWCR_DEEP_MODEL: 'reason', KWCR_DEEP_EFFORT: 'high' });
    const custom = read();
    assert.equal(checkpointModel(custom), checkpointModel(read({ DEEPSEEK_FAST_EFFORT: 'max', DEEPSEEK_DEEP_EFFORT: 'low' })));
    const menu = async (...steps: string[]) => {
      await selectAction(read(), async () => { assert(steps.length); return steps.shift()!; }, save, { reload: read });
      assert.deepEqual(steps, []);
    };
    await menu('m', '1', '1', 'q');
    assert.deepEqual(read().routing, config.routing);
    assert.equal(checkpointModel(read()), checkpointModel(config));
    await menu('m', provider === 'openai' ? '3' : '2', '1', 'q');
    assert.deepEqual(read(), custom);
    await menu('m', '1', '1', 'q');
    assert.deepEqual(read().routing, config.routing);
  }
});

const accepted = () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
const rejected = (message: string) => Response.json({ error: { type: 'invalid_request_error', message } }, { status: 400 });
const enumError = 'invalid_enum_value: output_config.effort mapped to reasoning_effort, expected "low", "medium", "high", "xhigh"';

test('Anthropic negotiates max once per client and preserves the original thinking budget', async () => {
  for (const [errors, expected, normal] of [
    [[], ['max'], 'low'],
    [[enumError], ['max', 'xhigh'], 'low'],
    [["reasoning_effort must be 'low', 'medium' or 'high'"], ['max', 'high'], 'low'],
    [['output_config: extra inputs are not permitted'], ['max', undefined], undefined],
    [['unknown field output_config, received {"effort":"max"}'], ['max', undefined], undefined],
    [[enumError, 'unsupported effort', 'invalid effort'], ['max', 'xhigh', 'high', undefined], 'low'],
  ] as const) {
    const sent: number[] = [], efforts: (string | undefined)[] = [], budgets: number[] = [];
    const client = anthropicClient({ apiKey: randomUUID(), effort: 'max', fetchImpl: async (_, init) => {
      const { output_config, thinking } = JSON.parse(String(init?.body));
      efforts.push(output_config?.effort);
      budgets.push(thinking.budget_tokens);
      return efforts.length <= errors.length ? rejected(errors[efforts.length - 1]) : accepted();
    } });
    const first = await client.complete(prompt, [], signal, 65536, undefined, n => sent.push(n));
    assert.deepEqual(efforts, expected);
    assert.deepEqual(sent, Array.from({ length: expected.length + 1 }, (_, i) => i));
    assert.equal(first.usage.requests, expected.length);
    assert.equal((await client.complete(prompt, [], signal, 65536)).usage.requests, 1);
    assert.deepEqual(efforts, [...expected, expected.at(-1)]);
    assert.deepEqual(budgets, efforts.map(() => 32768));
    await client.complete(prompt, [], signal, 65536, 1, undefined, { effort: 'low' });
    assert.equal(efforts.at(-1), normal);
    assert.equal(budgets.at(-1), 1024);
  }
});

test('late max rejections from eight parallel shards neither promote nor double-demote the negotiated effort', async () => {
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const client = anthropicClient({ apiKey: randomUUID(), effort: 'max', fetchImpl: async (_, init) => {
    const depth = JSON.parse(String(init?.body)).output_config?.effort;
    sent.push(depth);
    if (depth === 'max') {
      if (sent.length > 1) await delayed;
      return rejected(enumError);
    }
    if (depth === 'xhigh') return rejected('unsupported effort');
    return accepted();
  } });
  const calls = Array.from({ length: 8 }, () => client.complete(prompt, [], signal, 65536));
  try { assert.equal((await calls[0]).usage.requests, 3); }
  finally { release(); }
  assert.deepEqual((await Promise.all(calls)).map(turn => turn.usage.requests), [3, 2, 2, 2, 2, 2, 2, 2]);
  await client.complete(prompt, [], signal, 65536);
  assert.deepEqual(sent, [...Array(8).fill('max'), 'xhigh', ...Array(9).fill('high')]);
});

test('Anthropic reads only 8192 bytes, cancels streams and hides unrelated or unreadable HTTP failures', async () => {
  let cancelled = 0, calls = 0;
  const failures = [
    () => rejected('damaged request or invalid model name'),
    () => rejected('invalid_enum_value: model must match an allowed name'),
    () => new Response(new ReadableStream({ start(c) { c.error(new Error('private response')); } }), { status: 400 }),
    () => new Response(new ReadableStream({
      start(c) { c.enqueue(Buffer.from('界'.repeat(2730) + '  effort')); },
      cancel() { cancelled++; },
    }), { status: 400 }),
    () => new Response(new ReadableStream({
      type: 'bytes', start(c) { c.enqueue(Buffer.from('x'.repeat(8192) + enumError)); },
      cancel() { cancelled++; },
    }), { status: 400 }),
  ];
  const client = anthropicClient({ apiKey: randomUUID(), effort: 'max', fetchImpl: async () => failures[calls++]() });
  for (let i = 0; i < failures.length; i++) {
    await assert.rejects(client.complete(prompt, [], signal, 65536), { message: 'Model HTTP 400', attempts: 1, retryable: false });
    assert.equal(calls, i + 1);
  }
  assert.equal(cancelled, 2);
});

test('Anthropic reports cumulative transport and negotiation attempts even when the final request fails', async () => {
  const sent: number[] = [];
  const responses = [new Response(null, { status: 503, headers: { 'retry-after': '0' } }), rejected(enumError), rejected('bad model')];
  const client = anthropicClient({ apiKey: randomUUID(), effort: 'max', fetchImpl: async () => responses.shift()! });
  await assert.rejects(client.complete(prompt, [], signal, 65536, 2, n => sent.push(n)), { message: 'Model HTTP 400', attempts: 3 });
  assert.deepEqual(sent, [0, 1, 2, 3]);
});
