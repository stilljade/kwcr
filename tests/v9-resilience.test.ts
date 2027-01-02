import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { saveReviewReport } from '../src/archive.js';
import { configuredModel } from '../src/config.js';
import { deepseek, emptyUsage, readJsonBody } from '../src/llm/deepseek.js';
import { ModelError } from '../src/llm/errors.js';
import { anthropicClient, openaiClient } from '../src/llm/providers.js';
import { formatArchiveMarkdown, formatReport, formatSavedPath } from '../src/report.js';
import { review } from '../src/review/loop.js';
import { closeInstruction } from '../src/review/prompt.js';
import { mergeUsage } from '../src/review/protocol.js';
import { definitions, invoke, type Draft } from '../src/review/tools.js';
import { createProgress } from '../src/trace.js';
import type { CodeAnchor, FileDiff, ModelClient, ReviewResult, SourceView, ToolCall } from '../src/types.js';
import { displayWidth } from '../src/ui.js';

const apiKey = 'fixture-only';
const signal = () => new AbortController().signal;
const added = (path: string, text = 'run();'): FileDiff =>
  ({ path, status: 'checked', deleted: false, lines: [{ kind: '+', head: 1, text }] });
const source = (files: FileDiff[] = [added('app.ts')]): SourceView => ({
  limitations: [], diff: async () => files, listFingerprintPaths: async () => files.map(file => file.path),
  read: async (path, side) => files.find(file => file.path === path)!.lines.filter(line => line[side]).map(line => line.text).join('\n'),
  search: async (query, _prefix, _signal, options) => {
    const side = options?.side ?? 'head';
    const matches = files.flatMap(file => {
      const lines = file.lines.flatMap(row => row[side] && row.text.includes(query) ? [{ line: row[side], text: row.text }] : []);
      return lines.length ? [{ path: file.path, lines, count: lines.length }] : [];
    });
    return { matches, totalMatches: matches.reduce((n, m) => n + m.count, 0), searchedScope: { side }, truncated: false, unavailablePaths: [] };
  },
  checkFreshness: async () => true,
});
const call = (id: string, name: string, args: unknown): ToolCall => ({ id, name, arguments: JSON.stringify(args) });
const submit = (findings: Draft[] = []) => call('done', 'submit_review', { findings, summary: '已核对变更。' });
const turn = (...toolCalls: ToolCall[]) => ({
  message: { role: 'assistant' as const, content: null, toolCalls }, stopReason: 'tool_calls' as const,
  usage: { ...emptyUsage(), requests: 1, estimatedCostCny: 0.125 },
});
const usage = { prompt_tokens: 1200, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 200,
  completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 400 } };
const cost = (1000 * 0.04 + 200 * 2 + 500 * 8) / 1_000_000;
function response(tool = submit(), finish_reason = 'tool_calls') {
  return Response.json({ choices: [{ finish_reason, message: { reasoning_content: 'ok',
    tool_calls: [{ id: tool.id, type: 'function', function: { name: tool.name, arguments: tool.arguments } }] } }], usage });
}
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' };
const event = (payload: unknown) => 'data: ' + JSON.stringify(payload) + '\r\n\r\n';
const choice = (delta: object, finish_reason: string | null = null) => event({ choices: [{ index: 0, delta, finish_reason }] });
const done = 'data: [DONE]\r\n\r\n';
const sse = (body: string) => new Response(body, { headers });
const broken = () => {
  let started = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (started) controller.error(new Error('connection reset'));
      else controller.enqueue(Buffer.from('{"choices":'));
      started = true;
    },
  }));
};

const faults: [string, () => Response, string][] = [
  ['truncated JSON', () => new Response('{'), 'Malformed JSON response'],
  ['empty JSON', () => new Response(null), 'Malformed JSON response'],
  ['broken body', broken, 'Model stream interrupted'],
  ['SSE without a finish reason', () => sse(choice({ content: 'partial' }) + done), 'Model stream interrupted'],
  ['SSE without DONE', () => sse(choice({}, 'stop')), 'Model stream interrupted'],
  ['SSE without choices', () => sse(event({ usage, choices: [] }) + done), 'Model stream interrupted'],
];
for (const [name, fault, message] of faults) {
  test(`V9 retries ${name} and reports a retryable failure on exhaustion`, async () => {
    let attempts = 0;
    const result = await review(source(), deepseek({ apiKey, fetchImpl: async () => ++attempts === 1 ? fault() : response() }), {});
    assert.deepEqual([result.status, attempts, result.usage.requests, result.coverage[0].status], ['COMPLETE', 2, 2, 'checked']);
    assert.deepEqual([result.usage.unknownBilling, result.usage.estimatedCostCny, result.usage.estimatedCostUsd,
      result.usage.knownCostCny], [true, null, null, cost]);
    const failed = deepseek({ apiKey, fetchImpl: async () => fault() });
    await assert.rejects(failed.complete([], [], signal(), 1024, 2), error =>
      error instanceof ModelError && error.retryable && error.attempts === 2 && error.message === message);
  });
}

test('V9 separates premature EOF and invalid schemas from valid multi-choice JSON', async () => {
  await assert.rejects(readJsonBody(new Response('{}', { headers: { 'content-length': '20' } }), signal(), 1, 50), /stream interrupted/);
  await assert.rejects(readJsonBody(new Response('null'), signal(), 1, 50), /Invalid model response schema/);
  for (const bad of [() => response(submit(), 'unexpected'), () => sse(choice({}, 'unexpected') + done)]) {
    let count = 0;
    const client = deepseek({ apiKey, fetchImpl: async () => { count++; return bad(); } });
    await assert.rejects(client.complete([], [], signal(), 1024, 3), error =>
      error instanceof ModelError && !error.retryable && error.message === 'Invalid model response schema');
    assert.equal(count, 1);
  }
  const choices = ['first', 'second'].map(content => ({ message: { content }, finish_reason: 'stop' }));
  const client = deepseek({ apiKey, fetchImpl: async () => Response.json({ choices }) });
  assert.equal((await client.complete([], [], signal(), 100)).message.content, 'first');
});

test('V9 compatible providers retry body failures and apply per-call thinking overrides', async () => {
  for (const factory of [openaiClient, anthropicClient]) {
    const payloads: Record<string, any>[] = [];
    const client = factory({ apiKey, effort: 'max', fetchImpl: async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      if (payloads.length === 1) return factory === openaiClient ? broken() : new Response('{');
      return factory === openaiClient ? response() : Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    } });
    const first = await client.complete([], [], signal(), 4096, 2, undefined, { effort: 'low' });
    assert.equal(first.usage.requests, 2);
    assert.deepEqual(payloads[0], payloads[1]);
    if (factory === openaiClient) assert.equal(payloads[0].reasoning_effort, 'low');
    else assert.equal(payloads[0].thinking.budget_tokens, 1024);
    await client.complete([], [], signal(), 4096, 1, undefined, { thinking: false });
    assert(!('reasoning_effort' in payloads[2] || 'thinking' in payloads[2]));
  }
});

async function assertSseOverflow(maxResponseBytes: number, ...chunks: Buffer[]) {
  let attempts = 0, cancellations = 0;
  const client = deepseek({ apiKey, maxResponseBytes, fetchImpl: async () => {
    attempts++;
    return new Response(new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(chunk); },
      cancel() { cancellations++; },
    }), { headers });
  } });
  await assert.rejects(client.complete([], [], signal(), 1024, 3), error =>
    error instanceof ModelError && !error.retryable && error.attempts === 1 && error.message === 'Model response exceeded size limit');
  assert.deepEqual([attempts, cancellations], [1, 1]);
}

test('V9 SSE accepts 8,000 reasoning frames above 4 MiB on the wire at the default limit', async () => {
  const frame = event({ metadata: 'x'.repeat(460), choices: [{ index: 0, delta: { reasoning_content: '思' } }] });
  const body = frame.repeat(8000) + choice({ content: 'ok' }, 'stop') + done;
  const length = Buffer.byteLength(body);
  assert(length > 4 * 1024 * 1024);
  const client = deepseek({ apiKey, fetchImpl: async () => new Response(body, { headers: { ...headers, 'content-length': String(length) } }) });
  const result = await client.complete([], [], signal(), 8192);
  assert.equal(result.message.reasoningContent, '思'.repeat(8000));
  assert.equal(result.message.content, 'ok');
  assert.equal(result.usage.requests, 1);
});

test('V9 SSE caps raw bytes at 32 times the logical limit including ignored keepalives', async () => {
  const maxResponseBytes = 64;
  const frame = Buffer.from(choice({ content: 'ok' }, 'stop') + done);
  const padding = ':'.padEnd(maxResponseBytes * 32 - frame.length - 2, ' ');
  const body = padding + '\n\n' + frame.toString();
  assert.equal(Buffer.byteLength(body), maxResponseBytes * 32);
  const client = deepseek({ apiKey, maxResponseBytes, fetchImpl: async () => sse(body) });
  assert.equal((await client.complete([], [], signal(), 1024)).message.content, 'ok');
  await assertSseOverflow(maxResponseBytes, Buffer.from(padding + ' \n\n'), frame);
});

test('V9 SSE assembles interleaved indexed tools and counts every UTF-8 delta at the logical limit', async () => {
  const frame = ': keepalive\r\n\r\n' + choice({ role: 'assistant', reasoning_content: '思' })
    + choice({ reasoning_content: '考', content: '审', tool_calls: [
      { index: 1, type: 'function', id: 'c', function: { name: 'submit_', arguments: '{"findings":' } },
      { index: 0, type: 'function', id: 'read', function: { name: 'read_file', arguments: '{"path":' } },
    ] })
    + choice({ content: '查', tool_calls: [
      { index: 0, function: { arguments: '"a.ts"}' } },
      { index: 1, id: '1', function: { name: 'review', arguments: '[],"summary":"好"}' } },
    ] }) + choice({}, 'tool_calls') + event({ choices: [], usage }) + done;
  const bytes = Buffer.from(frame);
  const toolCalls = [call('read', 'read_file', { path: 'a.ts' }), call('c1', 'submit_review', { findings: [], summary: '好' })];
  const logicalBytes = Buffer.byteLength('审查思考' + toolCalls.map(tool => tool.id + tool.name + tool.arguments).join(''));
  assert(bytes.length > logicalBytes && bytes.length <= (logicalBytes - 1) * 32);
  let payload: Record<string, any> = {};
  const client = configuredModel({ apiKey, maxResponseBytes: logicalBytes, fetchImpl: async (_url, init) => {
    payload = JSON.parse(String(init?.body));
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
      controller.close();
    } }), { headers });
  } });
  const result = await client.complete([], definitions, signal(), 8192, 1, undefined, { effort: 'low' });
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(payload.reasoning_effort, 'low');
  assert.equal(result.stopReason, 'tool_calls');
  assert.deepEqual(result.message, { role: 'assistant', content: '审查', reasoningContent: '思考', toolCalls });
  assert.deepEqual(result.usage, { ...emptyUsage(), requests: 1, promptTokens: 1200, cacheHitTokens: 1000,
    cacheMissTokens: 200, completionTokens: 500, reasoningTokens: 400, estimatedCostCny: cost });
  await assertSseOverflow(logicalBytes - 1, bytes);
});

test('V9 SSE idle watchdog cancels a stalled reader and retries inside the request deadline', { timeout: 5000 }, async () => {
  let cancelled = false, attempts = 0;
  const client = deepseek({ apiKey, idleTimeoutMs: 25, timeoutMs: 3000, fetchImpl: async () =>
    ++attempts === 1 ? new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(': ping\n\n')); },
      cancel() { cancelled = true; },
    }), { headers }) : sse(choice({ content: 'ok' }, 'stop') + done) });
  const result = await client.complete([], definitions, signal(), 1024, 2, undefined, { thinking: false });
  assert.deepEqual([cancelled, attempts, result.message.content], [true, 2, 'ok']);
  const idle = deepseek({ apiKey, idleTimeoutMs: 25, timeoutMs: 3000, fetchImpl: async () =>
    new Response(new ReadableStream(), { headers }) });
  await assert.rejects(idle.complete([], [], signal(), 1024, 1), error =>
    error instanceof ModelError && error.retryable && error.message === 'Model stream interrupted');
  const stalled = deepseek({ apiKey, idleTimeoutMs: 3000, timeoutMs: 25, fetchImpl: async () =>
    new Response(new ReadableStream(), { headers }) });
  await assert.rejects(stalled.complete([], [], signal(), 1024, 1), /Model request timed out/);
});

test('V2 long code exploration and lightweight single-shot reviews both honor an explicit deadline', async t => {
  let now = 0;
  const timers = new Map<AbortController, number>();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const timer = new AbortController();
    timers.set(timer, now + ms);
    return timer.signal;
  });
  t.mock.method(Date, 'now', () => now);
  const tail = Array.from({ length: 24 }, (_, i) => added(`docs/${i}.md`, 'x'.repeat(2825)));
  for (const files of [[added('main.ts')], tail]) for (const maxDurationMs of [undefined, 45_000]) {
    now = 0;
    timers.clear();
    let step = 0;
    const external = signal();
    const result = await review(source(files), { complete: async (messages, _tools, signal, _output, _attempts, _sent, override) => {
      assert.deepEqual(override, files === tail ? { thinking: false } : undefined);
      if (maxDurationMs === undefined && files !== tail) assert.equal(signal, external);
      assert.equal(messages.some(m => m.content === closeInstruction), files === tail);
      if (files === tail) assert.deepEqual(_tools.map(t => t.function.name), ['submit_review']);
      now = ++step === 1 && files !== tail ? 10_158 : maxDurationMs ?? 600_001;
      for (const [timer, deadline] of timers) if (deadline <= now) timer.abort();
      signal.throwIfAborted();
      return files === tail || step === 3 ? turn(submit()) : turn(call('read-' + step, 'read_file', { path: files[0].path, side: 'head', startLine: 1, endLine: step }));
    } }, { maxDurationMs }, undefined, external);
    const expired = maxDurationMs !== undefined;
    assert.deepEqual([result.status, result.exitCode], expired ? ['PARTIAL', 2] : ['COMPLETE', 0], result.limitations.join('\n'));
    assert.equal(result.usage.requests, files === tail ? 1 : expired ? 2 : 3);
    assert([...timers.values()].every(deadline => deadline === now + 30_000 || deadline === maxDurationMs));
    assert.equal(result.coverage.filter(file => file.status === (expired ? 'skipped_budget' : 'checked')).length, files.length);
  }
});

test('V10-P1 shared deadline includes preflight and earlier shards, with no timer overflow', async t => {
  let now = 0;
  const timers: number[] = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { timers.push(ms); return signal(); });
  const view = source([added('auth.ts'), added('app.ts'), added('docs/start.md')]);
  view.listFingerprintPaths = async () => { now += 10; return []; };
  const client: ModelClient = { complete: async () => { now += 35; return turn(submit()); } };
  for (const maxDurationMs of [0, -1, 1.5, NaN, Infinity, 2 ** 31]) {
    const result = await review(view, client, { maxDurationMs, shard: true });
    assert.deepEqual([result.status, result.usage.requests], ['FAILED', 0]);
  }
  const result = await review(view, client, { maxDurationMs: 80, shard: true });
  assert.deepEqual(timers.filter(ms => ms !== 30_000), [80, 70, 35]);
  assert.deepEqual([result.status, result.usage.requests], ['PARTIAL', 2]);
  assert.deepEqual(result.coverage.map(f => f.status), ['checked', 'skipped_budget', 'skipped_budget']);
});

test('V10-P1 fifteen distinct reads precede submission and a 600-line window still obeys 160 KB', async () => {
  const view = source();
  view.read = async () => Array.from({ length: 627 }, (_, i) => 'line ' + (i + 1)).join('\n');
  let step = 0;
  const result = await review(view, { async complete(messages, _tools, _signal, _output, attempts) {
    assert(!messages.some(m => m.content === closeInstruction));
    assert(attempts! >= 3 && attempts! <= 5);
    if (++step === 2) {
      const first = messages.at(-1)!.content!;
      assert.match(first, /"startLine":27,"endLine":626,"totalLines":627,"truncated":true/);
      assert(first.includes('L626| line 626') && !first.includes('L627|'));
      assert.equal(first.match(/L\d+\| line /g)?.length, 600);
    }
    const next = step === 16 ? submit() : call('r' + step, 'read_file',
      { path: 'app.ts', side: 'head', startLine: step, endLine: step === 1 ? 627 : step });
    const reply = turn(next);
    return { ...reply, usage: { ...reply.usage, promptTokens: 20_000, completionTokens: 100 } };
  } }, { maxSteps: 32 });
  assert.deepEqual([result.status, result.usage.requests, step], ['COMPLETE', 16, 16]);
  view.read = async () => ('字'.repeat(90) + '\n').repeat(600);
  await assert.rejects(invoke('read_file', { path: 'app.ts', side: 'head', startLine: 1, endLine: 600 }, view, [], new Map()), /Read exceeds tool budget/);
});

test('V10-P1 all 26 shards run and report consecutive completions without truncation', async () => {
  const files = Array.from({ length: 26 * 9 }, (_, i) => added(`src/item-${i}.ts`));
  const events: { shard: number }[] = [];
  let release!: () => void, first = true;
  const waitForSecond = new Promise<void>(resolve => { release = resolve; });
  const result = await review(source(files), { async complete() {
    if (first) { first = false; await waitForSecond; }
    return turn(submit());
  } }, { deep: true }, event => {
    if (event.stage !== 'shard') return;
    events.push(event.detail as { shard: number });
    release();
  });
  assert.deepEqual([result.status, result.shards, result.usage.requests], ['COMPLETE', 26, 26]);
  assert.deepEqual(result.coverage, files.map(({ path, status }) => ({ path, status })));
  assert.equal(events[0].shard, 2);
  assert.deepEqual(events.map(e => e.shard).sort((a, b) => a - b), Array.from({ length: 26 }, (_, i) => i + 1));
  assert.deepEqual(events.map(({ shard: _shard, ...rest }) => rest), Array.from({ length: 26 }, (_, i) => ({
    total: 26, completed: i + 1, status: 'COMPLETE', verifiedFindings: [],
  })));
});

test('V9 no submission means no checked files even after delivery or a tool round trip', async t => {
  const binary: FileDiff = { ...added('image.png'), status: 'skipped_binary', lines: [] };
  const files = [added('a.ts'), added('b.ts'), binary];
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const read = call('read', 'read_file', { path: 'a.ts', side: 'head', startLine: 1, endLine: 1 });
  const cases: [string, ModelClient['complete'], { maxSteps?: number; maxTokens?: number; maxDurationMs?: number }, number][] = [
    ['timeout', () => new Promise(() => {}), { maxDurationMs: 30 }, 2],
    ['schema', async () => { throw new ModelError('Invalid model response schema'); }, {}, 3],
    ['exception', async () => { throw new Error('unavailable'); }, {}, 3],
    ['steps', async () => ({ ...turn(), stopReason: 'length' }), { maxSteps: 1 }, 2],
    ['tokens', async () => assert.fail('unfunded request'), { maxTokens: 10 }, 2],
    ['invalid submission', async messages => turn(call(String(messages.length), 'submit_review', {})), { maxSteps: 2 }, 2],
    ['stop', async () => ({ ...turn(), message: { role: 'assistant', content: 'done' }, stopReason: 'stop' }), {}, 2],
    ['after read', async messages => {
      if (!messages.some(m => m.role === 'tool')) return turn(read);
      throw new ModelError('Model stream interrupted', 2, true);
    }, {}, 2],
  ];
  for (const [name, complete, options, expected] of cases) {
    const result = await review(source(files), { complete }, options);
    assert.equal(result.exitCode, expected, name);
    assert.deepEqual(result.coverage.map(f => f.status), ['skipped_budget', 'skipped_budget', 'skipped_binary'], name);
    if (name === 'after read') {
      assert.deepEqual([result.usage.requests, result.usage.unknownBilling, result.usage.estimatedCostCny,
        result.usage.estimatedCostUsd, result.usage.knownCostCny], [3, true, null, null, 0.125]);
    }
  }
  for (const benign of [[], [binary]]) {
    const empty = await review(source(benign), { complete: async () => assert.fail('no readable diff') }, {});
    assert.deepEqual([empty.status, empty.exitCode, empty.usage.requests], ['COMPLETE', 0, 0]);
  }
});

const anchor = (path: string, code: string, side: 'head' | 'base' = 'head'): CodeAnchor =>
  ({ path, code, side, startLine: 1, endLine: 1 });
function draft(triggerAnchor: CodeAnchor, impactAnchor = triggerAnchor): Draft {
  return { category: 'logic_null_bounds', severity: 'P1', attribution: 'introduced', symbolOrKey: 'items', triggerAnchor, impactAnchor,
    title: '空数组访问越界', change: '删除长度校验', trigger: '传入空数组', impact: '访问首项失败',
    regression: '此前已检查长度', recommendation: '恢复长度检查', evidenceIds: ['D1'],
    guardCheck: { checked: false, evidenceIds: [], note: '未检查长度' } };
}
const archive = (result: ReviewResult) => formatArchiveMarkdown(result, {
  repo: 'fixture', mode: 'staged', target: 'HEAD', model: 'mock', verdict: result.status, now: new Date(0), elapsedMs: 50,
}, '');

test('V10-P1 external cancellation preserves the completed shard and only broadcasts verified blockers', async () => {
  const controller = new AbortController(), code = 'return items[0].trim();';
  const files = ['a.ts', 'b.ts', 'c.ts', 'docs/start.md'].map(path => added(path, code));
  const issue = draft(anchor('a.ts', code));
  const events: unknown[] = [];
  const result = await review(source(files), { complete: async () => turn(submit([issue,
    { ...draft(anchor('b.ts', code)), severity: 'P2', evidenceIds: ['D2'] },
    { ...draft(anchor('c.ts', 'incorrect();')), severity: 'P0', evidenceIds: ['D3'] },
  ])) }, { shard: true }, event => {
    if (event.stage === 'shard') {
      events.push(event.detail);
      controller.abort();
    }
  }, controller.signal);
  assert.deepEqual(events, [{ shard: 1, total: 2, completed: 1, status: 'COMPLETE',
    verifiedFindings: [{ severity: 'P1', title: issue.title, path: 'a.ts', line: 1 }] }]);
  assert.deepEqual([result.status, result.usage.requests, result.findings.length], ['PARTIAL', 1, 3]);
  assert.deepEqual(result.coverage.map(f => f.status), ['checked', 'checked', 'checked', 'skipped_budget']);
});

test('V10-P1 TTY prints verified P0/P1 before redrawing completed shards and stays silent when disabled', () => {
  for (const lang of ['zh', 'en'] as const) for (const enabled of [true, false]) {
    const output: string[] = [];
    const stream = { isTTY: true, write: (line: string) => output.push(line) };
    let now = 0;
    const progress = createProgress({ stream, enabled, lang, color: false, now: () => now });
    progress.update({ stage: 'diff', detail: { files: Array(103).fill({ status: 'checked' }), shards: 12 } });
    now = 48_000;
    progress.update({ stage: 'shard', detail: { shard: 9, total: 12, completed: 7, verifiedFindings: [
      { severity: 'P0', title: '越界', path: 'a.ts', line: 44 }, { severity: 'P1', title: '遗漏检查', path: 'b.ts', line: 9 },
      { severity: 'P2', title: 'omit', path: 'c.ts', line: 1 }, { severity: 'P0', status: 'suspected', title: 'omit', path: 'd.ts', line: 1 },
    ] } });
    progress.stop();
    if (!enabled) { assert.deepEqual(output, []); continue; }
    const clear = '\r\x1b[2K';
    assert.deepEqual(output.filter(s => s.endsWith('\n')), [clear + '  [P0] 越界 · a.ts:44\n', clear + '  [P1] 遗漏检查 · b.ts:9\n']);
    assert(output.at(-2)!.endsWith(lang === 'zh' ? '正在深度审查 103 个文件（已完成 7/12 片） · 48s' : 'Analyzing 103 files (7/12 shards done) · 48s'));
  }
});

test('V9 mixed shards retain verified findings, usage and summary on both stream and fatal protocol failures', async () => {
  const path = 'app.ts', code = 'return items[0].trim();';
  const files = [added(path, code), ...Array.from({ length: 18 }, (_, i) => added(`docs/${i}.md`))];
  for (const failure of ['interrupted', 'invalid', 'all invalid']) {
    const client = configuredModel({ apiKey, fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (failure !== 'all invalid' && body.thinking.type === 'enabled') return response(submit([draft(anchor(path, code))]));
      return failure === 'interrupted' ? broken() : response(submit(), 'unexpected');
    } });
    const result = await review(source(files), client, { failOn: 'p1' });
    assert.equal(result.shards, 2);
    if (failure === 'all invalid') {
      assert.deepEqual([result.status, result.exitCode], ['FAILED', 3]);
      assert(result.coverage.every(file => file.status === 'skipped_budget'));
      assert(!('knownCostCny' in result.usage));
      continue;
    }
    assert.deepEqual([result.status, result.exitCode, result.summary], ['PARTIAL', 2, '已核对变更。']);
    assert.deepEqual(result.findings.map(f => [f.status, f.evidenceIds]), [['verified', ['S1-D1']]]);
    assert.deepEqual(result.coverage.filter(f => f.status === 'checked'), [{ path, status: 'checked' }]);
    assert.equal(result.coverage.filter(f => f.status === 'skipped_budget').length, 18);
    const json = JSON.parse(formatReport(result, 0, true));
    assert.equal(json.schemaVersion, '1.4');
    assert.deepEqual(json.usage, { ...emptyUsage(), requests: failure === 'interrupted' ? 6 : 2, promptTokens: 1200,
      cacheHitTokens: 1000, cacheMissTokens: 200, completionTokens: 500, reasoningTokens: 400, unknownBilling: true, knownCostCny: cost });
    for (const text of [formatReport(result, 50, false), archive(result)]) {
      assert(text.includes('未知（已记账 ≥ ¥0.0044，含重试或中断请求）'));
      assert(text.includes(failure === 'interrupted' ? '模型响应流中断。' : '模型响应结构不符合约定。'));
      assert.doesNotMatch(text, /Model stream|Some changed files|Invalid model response/);
    }
    assert.match(formatReport(result, 50, false, '', false, 80, 'en'), /Unknown \(billed >= ¥0\.0044; includes retry\/interrupted requests\)/);
  }
});

test('V9 known subtotals survive either merge order, stay absent for mixed currencies and never replace estimates', () => {
  const failed = { ...emptyUsage(), requests: 1, unknownBilling: true };
  const usd = { ...emptyUsage(), requests: 1, estimatedCostUsd: 0.25 };
  const retry = { ...failed, requests: 2, knownCostUsd: 0.125 };
  const cny = { ...emptyUsage(), requests: 1, estimatedCostCny: 0.5 };
  for (const order of [[failed, usd, retry], [usd, failed, retry], [retry, usd, failed]]) {
    const total = emptyUsage();
    for (const item of order) mergeUsage(total, item);
    assert.deepEqual(total, { ...failed, requests: 4, knownCostUsd: 0.375 });
    const result: ReviewResult = { status: 'PARTIAL', exitCode: 2, findings: [], summary: '', coverage: [], limitations: [], usage: total };
    assert.match(formatReport(result, 0, false), /未知（已记账 ≥ USD 0\.375000/);
    assert.match(formatReport(result, 0, false, '', false, 80, 'en'), /Unknown \(billed >= USD 0\.375000/);
    mergeUsage(total, cny);
    mergeUsage(total, usd);
    assert.deepEqual(total, { ...failed, requests: 6 });
    assert(!formatReport(result, 0, false).includes('已记账'));
  }
  const complete = emptyUsage();
  mergeUsage(complete, cny);
  assert.deepEqual(complete, cny);
});

test('V9 a shard with mixed receipts cannot regain a single-currency subtotal during aggregation', async () => {
  const files = [added('app.ts'), added('docs/start.md')];
  const result = await review(source(files), { async complete(messages, _tools, _signal, _output, _attempts, _sent, override) {
    if (override?.thinking === false) return turn(submit());
    if (messages.some(m => m.role === 'tool')) return { ...turn(submit()), usage: { ...emptyUsage(), requests: 1, estimatedCostUsd: 0.01 } };
    return turn(call('read', 'read_file', { path: 'app.ts', side: 'head', startLine: 1, endLine: 1 }));
  } }, { shard: true });
  assert.deepEqual([result.status, result.shards], ['COMPLETE', 2]);
  assert.deepEqual(result.usage, { ...emptyUsage(), requests: 3, unknownBilling: true });
});

test('V9 caller reads, head-only hits and empty dependency searches cannot verify an external API claim', async () => {
  for (const [path, code, symbol] of [['sample.ts', 'export const field = z.string();', 'z.string()'],
    ['layout.kt', 'llCard.maxHeight = height', 'llCard.maxHeight']]) {
    const location = anchor(path, code);
    for (const guards of [['R1'], ['S1'], ['S2'], ['D1', 'R1', 'S1', 'S2']]) {
      const claim: Draft = { ...draft(location), category: 'contract_ref_break', symbolOrKey: symbol, title: '依赖缺少成员',
        evidenceIds: ['D1', 'R1'], guardCheck: { checked: true, evidenceIds: guards, note: '检查调用位置和依赖声明' } };
      const result = await review(source([added(path, code)]), { complete: async messages =>
        messages.some(m => m.role === 'tool') ? turn(submit([claim])) : turn(
          call('read', 'read_file', { path, side: 'head', startLine: 1, endLine: 1 }),
          call('hit', 'search_code', { query: symbol.split('.')[1].replace('()', ''), side: 'head' }),
          call('miss', 'search_code', { query: 'ExternalTypes', side: 'head' })) }, { failOn: 'p1' });
      assert.deepEqual([result.status, result.exitCode, result.findings[0]?.status], ['COMPLETE', 0, 'suspected']);
    }
  }
});

async function checkContractRead(extension: string, symbol: string, text: string, declared: boolean) {
  const caller = anchor('app.ts', 'consume(api.' + symbol + ');');
  const path = 'api.' + extension;
  const view = source([added(caller.path, caller.code)]);
  view.read = async name => name === path ? text : caller.code;
  const claim: Draft = { ...draft(caller), category: 'contract_ref_break', symbolOrKey: symbol,
    title: '调用与声明不匹配', evidenceIds: ['D1', 'R2'], guardCheck: { checked: true, evidenceIds: ['R2'], note: '已核对仓内声明' } };
  let checks;
  const result = await review(view, { complete: async messages => messages.some(m => m.role === 'tool') ? turn(submit([claim]))
    : turn(call('read', 'read_file', { path, side: 'head', startLine: 1, endLine: text.split('\n').length })) }, { failOn: 'p1' }, event => {
    if (event.stage === 'verifier') {
      const { physical, guards } = event.detail as { physical: boolean; guards: boolean };
      checks = [physical, guards];
    }
  });
  assert.deepEqual(checks, [true, declared], path + ' / ' + symbol + ' / ' + text);
  assert.deepEqual([result.status, result.exitCode, result.findings[0]?.status],
    ['COMPLETE', declared ? 1 : 0, declared ? 'verified' : 'suspected'], path + ' / ' + symbol + ' / ' + text);
}

test('V9 contract guards recognize multiline methods, typed fields and callback signatures', async () => {
  for (const [ext, symbol, text] of [
    ['ts', 'chargeOrder', 'async chargeOrder(\n  orderId: string,\n): Promise<void> {'],
    ['ts', 'chargeOrder', 'chargeOrder(\n  orderId: string,\n): Promise<void>;'],
    ['ts', 'userId', 'interface User {\n  userId: string;\n}'],
    ['ts', 'userId', 'type User = {\n  userId?: string;\n}'],
    ['ts', 'userId', 'class User {\n  userId: string;\n}'],
    ['py', 'user_id', '@dataclass\nclass User:\n    user_id: str'],
    ['py', 'user_id', 'class User(BaseModel):\n    user_id: str = Field()'],
    ['ts', 'formatName', 'interface User {\n  formatName(cb: () => void): string;\n}'],
  ]) await checkContractRead(ext, symbol, text, true);
});

test('V9 contract guards recognize generics, Go members and language-specific modifiers', async () => {
  for (const [ext, symbol, text] of [
    ['kt', 'parseRecord', 'fun <T> parseRecord(raw: String): T'],
    ['ts', 'parseRecord', 'parseRecord<T>(raw: string): T'],
    ['rs', 'parseRecord', 'pub(crate) unsafe extern "C" fn parseRecord<T>(raw: T) -> T {'],
    ['swift', 'parseRecord', 'public class func parseRecord<T>(raw: String) -> T {'],
    ['java', 'parseRecord', 'public <T> Response<T> parseRecord(String raw) {'],
    ['go', 'GetUser', 'type Store interface {\n  GetUser(ctx context.Context, id string) (*User, error)\n}'],
    ['go', 'MaxRetries', 'type Options struct {\n  MaxRetries int\n}'],
    ['rs', 'load', 'pub(super) fn load() {'],
    ['rs', 'load', 'pub const fn load() {'],
    ['swift', 'load', 'nonisolated func load() {'],
    ['swift', 'update', 'mutating func update() {'],
    ['swift', 'init', 'required convenience init() {'],
    ['swift', 'items', 'lazy var items = []'],
    ['kt', 'items', 'lateinit var items: List<Item>'],
    ['kt', 'get', 'inline operator fun get(i: Int): Item'],
    ['kt', 'merge', 'infix fun merge(other: Item): Item'],
  ]) await checkContractRead(ext, symbol, text, true);
});

test('V9 contract guards reject calls, object literals, control flow and modifier tokens outside the caller', async () => {
  for (const [ext, symbol, text] of [
    ['kt', 'maxHeight', 'binding.llCard.maxHeight = maxCardHeight'],
    ['ts', 'string', 'z.string()'],
    ['ts', 'chargeOrder', 'chargeOrder(orderId);'],
    ['ts', 'chargeOrder', 'chargeOrder(\n  orderId,\n);'],
    ['ts', 'parseRecord', 'parseRecord<T>(raw);'],
    ['ts', 'formatName', 'formatName(() => { log(); });'],
    ['ts', 'userId', 'const user = { userId: value };'],
    ['ts', 'userId', 'const user = {\n  userId: value,\n};'],
    ['ts', 'userId', 'const user = {\n  userId: current.id\n};'],
    ['ts', 'userId', 'userId = value;'],
    ['go', 'GetUser', 'GetUser(ctx, id)'],
    ['rs', 'fn', 'pub const fn load() {'],
    ['swift', 'func', 'public class func load() {'],
  ]) await checkContractRead(ext, symbol, text, false);
  for (const keyword of 'if for while switch catch return throw new super this await yield import from case'.split(' ')) {
    await checkContractRead('ts', 'load', keyword + ' load();', false);
    await checkContractRead('ts', keyword, keyword + ' (ready) {', false);
  }
});

test('V9 deleting a repository export still blocks with a cited diff and a read of the unchanged caller', async () => {
  const before = anchor('module.ts', 'export function parseRecord() {}', 'base'), caller = anchor('app.ts', 'parseRecord();');
  const removed: FileDiff = { path: before.path, deleted: true, status: 'checked', lines: [{ kind: '-', base: 1, text: before.code }] };
  const view = source([removed]);
  view.read = async (path, side) => {
    if (path === before.path && side === 'base') return before.code;
    if (path === caller.path && side === 'head') return caller.code;
    throw new Error('missing file');
  };
  const claim: Draft = { ...draft(before, caller), category: 'contract_ref_break', symbolOrKey: 'parseRecord',
    title: '导出删除后仍有调用方', change: '删除导出', trigger: '加载调用方', impact: '找不到导出',
    regression: '原有导出已删除', recommendation: '迁移调用方', evidenceIds: ['D1', 'R1'],
    guardCheck: { checked: true, evidenceIds: ['D1'], note: '已核对删除的声明' } };
  const result = await review(view, { complete: async messages => messages.some(m => m.role === 'tool') ? turn(submit([claim]))
    : turn(call('read', 'read_file', { path: caller.path, side: 'head', startLine: 1, endLine: 1 })) }, { failOn: 'p1' });
  assert.deepEqual([result.status, result.exitCode, result.findings[0]?.status], ['COMPLETE', 1, 'verified']);
});

test('V9 80-column terminal keeps paths intact, drops empty fragments and translates limitations while the archive retains the full SHA', t => {
  const { TERM, NO_COLOR } = process.env;
  t.after(() => {
    if (TERM === undefined) delete process.env.TERM; else process.env.TERM = TERM;
    if (NO_COLOR === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = NO_COLOR;
  });
  process.env.TERM = 'xterm-256color';
  delete process.env.NO_COLOR;
  const path = 'src/' + '嵌套目录/'.repeat(12) + 'reader.ts';
  const limitations = ['Model HTTP 429', 'Model stream interrupted', 'Model request timed out', 'Model request interrupted',
    'Model retry interrupted', 'Model attempts exhausted', 'Malformed JSON response', 'Invalid model response schema',
    'Missing assistant reasoning content', 'Review ended without a validated submission.', 'Token budget could not fund a submission request.',
    'Workspace changed during review.', 'Could not confirm workspace freshness.', 'Model response exceeded size limit'];
  const result: ReviewResult = { status: 'PARTIAL', exitCode: 2, findings: [], summary: 'findings []；边界检查通过。；findings []。; []',
    coverage: [{ path, status: 'skipped_budget' }], limitations, usage: { ...emptyUsage(), unknownBilling: true, knownCostCny: 0.01 } };
  const ansi = formatReport(result, 0, false, '', true, 80);
  const text = stripVTControlCharacters(ansi);
  assert.notEqual(ansi, text);
  for (const row of text.split('\n')) assert(displayWidth(row) < 80, row);
  assert(text.replace(/\n +/g, '').includes(path));
  assert(text.includes('边界检查通过。'));
  assert.doesNotMatch(text, /findings|\[\]|…/);
  for (const noise of ['findings []', 'findings []。', '[]']) {
    assert.equal(formatReport({ ...result, summary: noise }, 0, false), formatReport({ ...result, summary: '' }, 0, false));
  }
  for (const localized of [text, archive(result)]) {
    assert(localized.includes('模型服务返回 HTTP 429 错误。'));
    assert(localized.includes('模型响应体积超过安全上限。'));
    for (const message of limitations) assert(!localized.includes(message), message);
  }
  const root = mkdtempSync(join(tmpdir(), 'kwcr-resilience-')), repoRoot = join(root, 'repo');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(repoRoot, { mode: 0o700 });
  const sha = '93639ff892bd4048705dc135282e898e503517eb';
  const saved = saveReviewReport({ root: join(root, 'archive'), explicit: true, repoRoot,
    targetLabel: sha + '..HEAD', mode: 'range', model: 'mock', result, elapsedMs: 0, apiKey, protectedDirs: [] });
  assert(!('skipped' in saved));
  assert.match(basename(saved.dir), /__93639ff\.\.HEAD__range__partial$/);
  const display = stripVTControlCharacters(formatSavedPath(saved.dir, apiKey, 'zh', true, 80));
  for (const row of display.split('\n')) assert(displayWidth(row) < 80, row);
  assert(display.includes(basename(saved.dir)));
  assert.equal(display.replaceAll('\n', ''), '报告已保存 ' + saved.dir);
  assert(readFileSync(saved.markdownPath, 'utf8').includes(sha + '..HEAD'));
  assert.deepEqual(JSON.parse(readFileSync(saved.jsonPath, 'utf8')), { schemaVersion: '1.4', ...result });
});

test('V9 retries HTTP 500 on turn seven with a large cached prefix and less than two full request budgets', async () => {
  const files = Array.from({ length: 6 }, (_, i) => added(`security/check-${i}.ts`));
  const cached = { ...usage, prompt_tokens: 48_000, prompt_cache_hit_tokens: 42_000, prompt_cache_miss_tokens: 6_000 };
  const maxTokens = 200_000, requests: string[] = [];
  const client = deepseek({ apiKey, fetchImpl: async (_url, init) => {
    const n = requests.push(String(init?.body));
    if (n === 7) return new Response(null, { status: 500, headers: { 'Retry-After': '0' } });
    if (n > 7) return response();
    const { id, name, arguments: args } = call(`read-${n}`, 'read_file', { path: files[n - 1].path, side: 'head', startLine: 1, endLine: 1 });
    const tool_calls = [{ index: 0, id, type: 'function', function: { name, arguments: args } }];
    return sse(choice({ reasoning_content: 'ok', tool_calls }, 'tool_calls') + event({ choices: [], usage: cached }) + done);
  } });
  const result = await review(source(files), client, { maxTokens });
  const spent = 6 * (cached.prompt_cache_miss_tokens + cached.prompt_cache_hit_tokens / 10 + cached.completion_tokens);
  assert(maxTokens - spent < 2 * (cached.prompt_tokens + JSON.parse(requests[6]).max_tokens));
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
  assert.deepEqual([result.exitCode, requests.length, result.usage.requests], [0, 8, 8]);
  assert.equal(requests[7], requests[6]);
  assert.deepEqual([result.usage.unknownBilling, result.usage.estimatedCostCny, result.usage.estimatedCostUsd], [true, null, null]);
  assert((result.usage.knownCostCny ?? 0) > 0);
});
