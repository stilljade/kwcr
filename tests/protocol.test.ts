import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deepseek, emptyUsage, fetchBalance, priceSchema } from '../src/llm/deepseek.js';
import { openaiClient, anthropicClient } from '../src/llm/providers.js';
import { retryDelay } from '../src/llm/errors.js';
import { mergeUsage } from '../src/review/protocol.js';
import { definitions } from '../src/review/tools.js';
import { redactPayload, sanitizeOutput } from '../src/security/guard.js';
import { synthetic } from '../eval/fixture.js';
import type { CanonicalMessage } from '../src/types.js';

const signal = () => new AbortController().signal;
const fixtureKey = 'fixture-api-value';
const balanceItem = (currency: string, total_balance: string) => ({ currency, total_balance });
const unavailable = { text: '暂不可用', tone: 'muted' };

test('balance GET derives safe URLs and sends the required headers without redirects', async () => {
  for (const [baseUrl, origin] of [
    [undefined, 'https://api.deepseek.com'],
    ['https://api.deepseek.com/v1', 'https://api.deepseek.com'],
    ['https://api.deepseek.com', 'https://api.deepseek.com'],
    ['https://proxy.example.com/ds/v1/chat/completions///', 'https://proxy.example.com/ds'],
    ['https://proxy.example.com/ds/v1', 'https://proxy.example.com/ds'],
    ['https://proxy.example.com:8443/v1', 'https://proxy.example.com:8443'],
    ...['localhost', '127.0.0.1', '[::1]'].map(host => [`http://${host}/v1`, `http://${host}`]),
  ]) {
    let called = 0;
    const balance = await fetchBalance({ apiKey: fixtureKey, baseUrl, fetchImpl: async (url, init) => {
      called++;
      assert.equal(String(url), `${origin}/user/balance`);
      assert.equal(init?.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(init.headers, { accept: 'application/json', authorization: `Bearer ${fixtureKey}` });
      assert(init.signal instanceof AbortSignal);
      return Response.json({ extra: true, is_available: true, balance_infos: [{ ...balanceItem('CNY', '123.45'), extra: 1 }] });
    } });
    assert.equal(called, 1);
    assert.deepEqual(balance, { text: '¥123.45', tone: 'ok' });
  }
});

test('balance formats zeros, insufficient funds, low thresholds and multiple currencies', async () => {
  const cny = (value: string) => balanceItem('CNY', value);
  const usd = (value: string) => balanceItem('USD', value);
  for (const [available, items, text, tone] of [
    [true, [cny('2.50')], '¥2.50', 'warn'],
    [true, [usd('0.99')], '$0.99', 'warn'],
    [true, [usd('1.00'), cny('5.00')], '$1.00 / ¥5.00', 'ok'],
    [true, [cny('0.00'), usd('7.50'), balanceItem('EUR', '4.00')], '$7.50 / EUR 4.00', 'ok'],
    [true, [cny('0.00'), usd('0.00')], '¥0.00（不足）', 'warn'],
    [true, [usd('-3.00')], '$-3.00（不足）', 'warn'],
    [false, [cny('25.00')], '余额不足', 'warn'],
    [false, [], '余额不足', 'warn'],
    [true, [], unavailable.text, unavailable.tone],
  ] as const) {
    assert.deepEqual(await fetchBalance({ apiKey: fixtureKey, fetchImpl: async () =>
      Response.json({ is_available: available, balance_infos: items }) }), { text, tone });
  }
});

test('balance failures use fixed safe messages and cancel HTTP error bodies', async () => {
  for (const status of [302, 401, 403, 503]) {
    let cancelled = false;
    const balance = await fetchBalance({ apiKey: fixtureKey, fetchImpl: async () =>
      new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status }) });
    assert(cancelled);
    assert.deepEqual(balance, status === 401 || status === 403 ? { text: '密钥无效', tone: 'warn' } : unavailable);
  }
  for (const fetchImpl of [
    async () => { throw new Error(fixtureKey); },
    async () => new Response(fixtureKey),
    async () => Response.json({ is_available: 'yes', balance_infos: [] }),
    async () => Response.json({ is_available: true, balance_infos: [balanceItem('CNY', fixtureKey)] }),
    async () => Response.json({ is_available: true, balance_infos: [balanceItem(`\x1b[31m${fixtureKey}`, '1.00')] }),
  ]) assert.deepEqual(await fetchBalance({ apiKey: fixtureKey, fetchImpl }), unavailable);

  const apiKey = '123.45';
  const redacted = await fetchBalance({ apiKey, fetchImpl: async () =>
    Response.json({ is_available: true, balance_infos: [balanceItem('CNY', apiKey)] }) });
  assert.match(redacted!.text, /REDACTED_SECRET/);
  assert(!redacted!.text.includes(apiKey));
});

test('balance skips empty keys, invalid endpoints and pre-aborted requests', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(); };
  assert.equal(await fetchBalance({ apiKey: ' \t', fetchImpl }), undefined);
  assert.deepEqual(await fetchBalance({ apiKey: fixtureKey, fetchImpl }, AbortSignal.abort()), unavailable);
  for (const baseUrl of ['invalid', 'http://example.com/v1', 'https://user@example.com', 'https://user:pass@example.com',
    'https://example.com/v1?secret=x', 'https://example.com/v1#', 'https://example.com/v1?']) {
    assert.deepEqual(await fetchBalance({ apiKey: fixtureKey, baseUrl, fetchImpl }), unavailable);
  }
  assert.equal(calls, 0);
});

test('balance timeout and external abort bound stalled requests and response bodies', { timeout: 1000 }, async () => {
  for (const stallBody of [false, true]) {
    let requestSignal: AbortSignal | null | undefined;
    const fetchImpl: typeof fetch = async (_url, init) => {
      requestSignal = init?.signal;
      return stallBody ? new Response(new ReadableStream()) : new Promise<Response>(() => {});
    };
    assert.deepEqual(await fetchBalance({ apiKey: fixtureKey, fetchImpl }, undefined, 15), unavailable);
    assert(requestSignal?.aborted);
    const external = new AbortController();
    const pending = fetchBalance({ apiKey: fixtureKey, fetchImpl }, external.signal, 3000);
    external.abort();
    assert.deepEqual(await pending, unavailable);
    assert(requestSignal?.aborted);
  }
});

const answer = (finish_reason = 'stop') => ({
  choices: [{ finish_reason, message: { role: 'assistant', content: 'done', reasoning_content: 'retained exactly' } }],
  usage: { prompt_tokens: 12, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 2, completion_tokens: 5,
    completion_tokens_details: { reasoning_tokens: 4 } },
});

test('wire protocol preserves reasoning in every assistant turn and 1:1 tool replies', async () => {
  const calls: { url: string; request: RequestInit }[] = [];
  const client = deepseek({ apiKey: fixtureKey, effort: 'max', prices: { 'deepseek-flash': { hit: 1, miss: 2, output: 3 } },
    fetchImpl: async (url, request) => {
      calls.push({ url: String(url), request: request! });
      return Response.json(answer());
    } });
  const messages: CanonicalMessage[] = [
    { role: 'assistant', content: null, reasoningContent: ' verbatim \n text ',
      toolCalls: [{ id: 'id-1', name: 'get_diff', arguments: '{"path":"sample.ts"}' }] },
    { role: 'tool', content: `value ${synthetic.access} ${fixtureKey}`, toolCallId: 'id-1' },
    { role: 'assistant', content: 'done', reasoningContent: 'second turn' },
    { role: 'user', content: synthetic.secret },
  ];
  const result = await client.complete(messages, definitions, signal(), 400);
  assert.equal(result.message.reasoningContent, 'retained exactly');
  assert.equal(result.usage.estimatedCostCny, 29 / 1e6);
  assert.equal(result.usage.estimatedCostUsd, null);
  assert.equal(result.usage.reasoningTokens, 4);
  assert.equal(result.usage.unknownBilling, false);
  const [{ url, request }] = calls;
  assert.equal(url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(request.redirect, 'error');
  assert.equal((request.headers as Record<string, string>).authorization, `Bearer ${fixtureKey}`);
  const body = String(request.body);
  const payload = JSON.parse(body);
  assert.equal(payload.model, 'deepseek-flash');
  assert.equal(payload.max_tokens, 400);
  assert.deepEqual(payload.thinking, { type: 'enabled' });
  assert.equal(payload.reasoning_effort, 'max');
  assert(!('temperature' in payload) && !('tool_choice' in payload));
  assert.equal(payload.messages[0].reasoning_content, messages[0].reasoningContent);
  assert.equal(payload.messages[2].reasoning_content, 'second turn');
  assert.equal(payload.messages[0].tool_calls[0].id, payload.messages[1].tool_call_id);
  for (const secret of [...Object.values(synthetic), fixtureKey]) assert(!body.includes(secret));
  assert.match(body, /REDACTED_SECRET/);
});

test('explicit non-thinking temperature, configurable endpoint, missing or unknown billing and stop classifications', async () => {
  let reason = 'length';
  const client = deepseek({ apiKey: fixtureKey, thinking: false, model: 'custom', baseUrl: 'http://localhost/v1/',
    fetchImpl: async (url, req) => {
      assert.equal(String(url), 'http://localhost/v1/chat/completions');
      const payload = JSON.parse(String(req?.body));
      assert.deepEqual(payload.thinking, { type: 'disabled' });
      assert.equal(payload.temperature, 0);
      const data = answer(reason);
      if (reason === 'aborted') return Response.json({ choices: data.choices });
      return Response.json(data);
    } });
  for (reason of ['length', 'content_filter', 'insufficient_system_resource', 'aborted']) {
    const result = await client.complete([], definitions, signal(), 100);
    assert.equal(result.stopReason, reason);
    assert.equal(result.usage.estimatedCostCny, null);
    assert.equal(result.usage.estimatedCostUsd, null);
    assert.equal(result.usage.unknownBilling, true);
  }
  reason = 'unexpected';
  await assert.rejects(client.complete([], definitions, signal(), 100), /Invalid model response schema/);
  assert.throws(() => deepseek({ apiKey: fixtureKey, baseUrl: 'http://example.invalid/v1' }), /Invalid model endpoint/);
});

test('network and 429/5xx retries, Retry-After and aborts are bounded', async () => {
  let requests = 0;
  const client = deepseek({ apiKey: fixtureKey, fetchImpl: async (_url, req) => {
    const payload = JSON.parse(String(req?.body));
    assert.equal(payload.reasoning_effort, 'high');
    if (++requests <= 4) return new Response(null, { status: requests === 1 ? 429 : 503, headers: { 'Retry-After': '0' } });
    return Response.json(answer());
  } });
  const result = await client.complete([], definitions, signal(), 100);
  assert.equal(requests, 5);
  assert.equal(result.usage.requests, 5);
  assert.equal(result.usage.estimatedCostCny, null);
  assert.equal(result.usage.estimatedCostUsd, null);
  assert.equal(result.usage.unknownBilling, true);
  assert.equal(retryDelay('2', 1), 2000);
  assert.equal(retryDelay(new Date(2000).toUTCString(), 1, 0), 2000);
  const controller = new AbortController();
  const interrupted = deepseek({ apiKey: fixtureKey, fetchImpl: async () => {
    controller.abort();
    throw new Error('irrelevant detail');
  } });
  await assert.rejects(interrupted.complete([], definitions, controller.signal, 100), /interrupted/);
  const retryBlocked = deepseek({ apiKey: fixtureKey, fetchImpl: async () =>
    new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }) });
  await assert.rejects(retryBlocked.complete([], definitions, signal(), 100), /HTTP 429/);
});

test('sanitizes terminal control characters and redacts nested names and values', () => {
  const escape = String.fromCharCode(27);
  assert.equal(sanitizeOutput(escape + '[31mred' + escape + '[0m' + '\u202e' + ' ok'), 'red ok');
  const clean = JSON.stringify(redactPayload({ [synthetic.secret]: [synthetic.secret, synthetic.access] }));
  assert(!clean.includes(synthetic.secret) && !clean.includes(synthetic.access));
  assert.equal(clean.match(/REDACTED_SECRET/g)?.length, 3);
});

test('assignment redaction preserves references and names while catching actual literals', async () => {
  const { redactText, secrets } = await import('../src/security/guard.js');
  const examples = [
    'apiKey = process.env.SERVICE_V2_API_KEY_PRIMARY',
    'refresh_token = existingSession.auth_v2.refresh_token',
    'token = "/api/v2/users/password-reset-token"',
    'secretName: payment-service-tls-v1-cert',
    'secretName: "payment-service-tls-v1-cert"',
    'token = "xJ8sN2pT9wK4qL7yH1cR8tAb',
  ];
  for (const text of examples) {
    assert.deepEqual(secrets(text), []);
    assert.equal(redactText(text), text);
  }
  const simulated = ['Q7mxK2', 'pT9wL4sH6cN8rE1y'].join('');
  for (const line of [`apiKey = "${simulated}"`, `token = '${simulated}'`, `SECRET=${simulated}`]) {
    assert.deepEqual(secrets(line), [simulated]);
    assert(!redactText(line).includes(simulated));
  }
});

test('DeepSeek peak CNY prices and explicit USD overrides bill the reported token split', async () => {
  const fetchImpl = async () => Response.json(answer());
  for (const [model, expectedCny] of [['deepseek-flash', 44.4 / 1e6], ['deepseek-v4-pro', 156 / 1e6]] as const) {
    const { usage } = await deepseek({ apiKey: fixtureKey, model, fetchImpl }).complete([], [], signal(), 100);
    assert.equal(usage.estimatedCostCny, expectedCny);
    assert.equal(usage.estimatedCostUsd, null);
    assert.equal(usage.unknownBilling, false);
  }
  const prices = priceSchema.parse({ 'deepseek-flash': { hit: 1, miss: 2, output: 3, currency: 'USD' } });
  const client = deepseek({ apiKey: fixtureKey, prices, fetchImpl });
  const { usage } = await client.complete([], [], signal(), 100);
  assert.equal(usage.estimatedCostUsd, 29 / 1e6);
  assert.equal(usage.estimatedCostCny, null);
  assert.equal(usage.unknownBilling, false);
});

test('usage merging preserves known costs across empty shards and clears ambiguous billing', () => {
  const total = emptyUsage();
  mergeUsage(total, emptyUsage());
  assert.deepEqual(total, emptyUsage());
  const cny = { ...emptyUsage(), requests: 1, promptTokens: 12, cacheHitTokens: 10, cacheMissTokens: 2,
    completionTokens: 5, reasoningTokens: 4, estimatedCostCny: 0.125 };
  mergeUsage(total, cny);
  mergeUsage(total, emptyUsage());
  mergeUsage(total, cny);
  assert.deepEqual(total, { ...cny, requests: 2, promptTokens: 24, cacheHitTokens: 20, cacheMissTokens: 4,
    completionTokens: 10, reasoningTokens: 8, estimatedCostCny: 0.25 });
  for (const next of [
    { ...emptyUsage(), requests: 1, estimatedCostUsd: 0 },
    { ...cny, estimatedCostUsd: 0.25 },
    { ...cny, unknownBilling: true },
    { ...emptyUsage(), requests: 1 },
  ]) {
    const merged: ReturnType<typeof emptyUsage> = { ...total };
    mergeUsage(merged, next);
    mergeUsage(merged, cny);
    assert.equal(merged.unknownBilling, true);
    assert.equal(merged.estimatedCostCny, null);
    assert.equal(merged.estimatedCostUsd, null);
  }
});

for (const factory of [deepseek, openaiClient, anthropicClient]) {
  test(`${factory.name} shares 429 cooldown only within one client`, async () => {
    const config = { apiKey: fixtureKey, baseUrl: 'https://proxy.example.com/v1' };
    let calls = 0;
    const a = factory({ ...config, fetchImpl: async () =>
      new Response(null, { status: 429, headers: { 'Retry-After': ++calls === 1 ? '0.01' : '180' } }) });
    const b = factory({ ...config, fetchImpl: async () => new Response(null, { status: 403 }) });
    // The longer cooldown from the second call must block the first call's short retry.
    const retry = assert.rejects(a.complete([], [], AbortSignal.timeout(150), 100, 2), /retry interrupted/);
    await assert.rejects(a.complete([], [], signal(), 100), /HTTP 429/);
    await Promise.all([retry, assert.rejects(b.complete([], [], AbortSignal.timeout(500), 100), /HTTP 403/)]);
    assert.equal(calls, 2);
  });
}

test('OpenAI reserves completion and reasoning fields for the official HTTPS origin', async () => {
  for (const port of [443, 8443]) {
    let body: Record<string, unknown> = {};
    const client = openaiClient({
      apiKey: fixtureKey, baseUrl: `https://api.openai.com:${port}/v1`, thinking: true, effort: 'high',
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] });
      },
    });
    await client.complete([], [], signal(), 100);
    if (port === 443) {
      assert.equal(body.max_completion_tokens, 100);
      assert.equal(body.reasoning_effort, 'high');
      assert(!('max_tokens' in body));
    } else {
      assert.equal(body.max_tokens, 100);
      assert(!('max_completion_tokens' in body || 'reasoning_effort' in body));
    }
  }
});
