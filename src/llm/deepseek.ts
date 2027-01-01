import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { CanonicalMessage, ModelClient, ModelOverride, Usage } from '../types.js';
import { displayText, redactPayload, sanitizeOutbound } from '../security/guard.js';
import { within } from '../review/protocol.js';
import { ModelError, retryDelay, createRateLimiter } from './errors.js';

export type BillingCurrency = 'CNY' | 'USD';
export const priceSchema = z.record(z.string(), z.strictObject({
  hit: z.number().nonnegative(), miss: z.number().nonnegative(), output: z.number().nonnegative(),
  currency: z.enum(['CNY', 'USD']).optional(),
}));
export type Prices = z.infer<typeof priceSchema>;
// Official peak CNY rates per million tokens for the first-party endpoint. Off-peak rates are half price.
const defaultPrices: Prices = {
  'deepseek-flash': { hit: 0.04, miss: 2.00, output: 8.00 },
  'deepseek-v4-pro': { hit: 0.30, miss: 9.00, output: 27.00 },
};
export type ProviderName = 'deepseek' | 'openai' | 'anthropic';
export type ClientConfig = ModelOverride & {
  provider?: ProviderName; apiKey: string; baseUrl?: string;
  prices?: Prices; fetchImpl?: typeof fetch; timeoutMs?: number; idleTimeoutMs?: number; maxResponseBytes?: number;
};
const count = z.int().nonnegative();
const finish = z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'insufficient_system_resource', 'aborted']);
const toolCall = z.object({
  id: z.string().min(1), type: z.literal('function'),
  function: z.object({ name: z.string().min(1), arguments: z.string() }),
});
const assistant = z.object({
  role: z.literal('assistant').optional(), content: z.string().nullish(), reasoning_content: z.string().nullish(),
});
const usageSchema = z.object({
  prompt_tokens: count, prompt_cache_hit_tokens: count.optional(), completion_tokens: count,
  completion_tokens_details: z.object({ reasoning_tokens: count.optional() }).nullish(),
});
const responseSchema = z.object({
  choices: z.array(z.object({
    finish_reason: finish, message: assistant.extend({ tool_calls: z.array(toolCall).nullish() }),
  })).min(1),
  usage: usageSchema.extend({ prompt_cache_miss_tokens: count.optional() }).nullish(),
});
const openaiResponseSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'function_call']).nullish(),
    message: assistant.extend({
      reasoning: z.string().nullish(), tool_calls: z.array(toolCall.partial({ type: true })).nullish(),
    }),
  })).min(1),
  usage: usageSchema.extend({ prompt_tokens_details: z.object({ cached_tokens: count.optional() }).nullish() }).nullish(),
});

export function emptyUsage(): Usage {
  return { requests: 0, promptTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, completionTokens: 0,
    reasoningTokens: 0, estimatedCostCny: null, estimatedCostUsd: null, unknownBilling: false };
}

export function applyBilling(usage: Usage, prices: Prices | undefined, model: string, defaultCurrency: BillingCurrency): void {
  const price = prices && Object.hasOwn(prices, model) ? prices[model] : undefined;
  usage.unknownBilling ||= !price || usage.reasoningTokens > usage.completionTokens
    || usage.cacheHitTokens + usage.cacheMissTokens !== usage.promptTokens;
  usage.estimatedCostCny = usage.estimatedCostUsd = null;
  delete usage.knownCostCny;
  delete usage.knownCostUsd;
  if (usage.unknownBilling || !price) return;
  const cost = (usage.cacheHitTokens * price.hit + usage.cacheMissTokens * price.miss
    + usage.completionTokens * price.output) / 1_000_000;
  const cny = (price.currency ?? defaultCurrency) === 'CNY';
  // A retry makes the total ambiguous, but the final successful attempt is still priced.
  if (usage.requests > 1) {
    usage.unknownBilling = true;
    usage[cny ? 'knownCostCny' : 'knownCostUsd'] = cost;
  } else usage[cny ? 'estimatedCostCny' : 'estimatedCostUsd'] = cost;
}

function wire(message: CanonicalMessage, openai: boolean) {
  const { role, content, reasoningContent: reasoning_content, toolCallId: tool_call_id } = message;
  if (openai && role === 'tool') return { role, tool_call_id, content: content ?? '' };
  if (openai && role !== 'assistant') return { role, content: content ?? '' };
  const tool_calls = message.toolCalls?.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: args } }));
  return openai ? { role, content: content ?? null, tool_calls: tool_calls?.length ? tool_calls : undefined, reasoning_content }
    : { role, content, reasoning_content, tool_call_id, tool_calls };
}

type ChatResponse = z.infer<typeof responseSchema> | z.infer<typeof openaiResponseSchema>;
function parseToolCalls(calls: ChatResponse['choices'][number]['message']['tool_calls']) {
  return calls?.map(({ id, function: fn }) => ({ id, name: fn.name, arguments: fn.arguments }));
}

function populateUsage(reported: ChatResponse['usage'], attempt: number, openai: boolean): Usage {
  const usage = emptyUsage();
  usage.requests = attempt;
  usage.unknownBilling = !reported;
  if (!reported) return usage;
  usage.promptTokens = reported.prompt_tokens;
  usage.completionTokens = reported.completion_tokens;
  usage.reasoningTokens = reported.completion_tokens_details?.reasoning_tokens ?? 0;
  if (openai) {
    const details = 'prompt_tokens_details' in reported ? reported.prompt_tokens_details : undefined;
    const cached = details?.cached_tokens ?? reported.prompt_cache_hit_tokens ?? 0;
    usage.unknownBilling = cached > usage.promptTokens;
    usage.cacheHitTokens = Math.min(usage.promptTokens, cached);
    usage.cacheMissTokens = usage.promptTokens - usage.cacheHitTokens;
  } else {
    const misses = 'prompt_cache_miss_tokens' in reported ? reported.prompt_cache_miss_tokens : undefined;
    usage.cacheHitTokens = reported.prompt_cache_hit_tokens ?? 0;
    usage.cacheMissTokens = misses ?? 0;
    usage.unknownBilling = reported.prompt_cache_hit_tokens === undefined || misses === undefined;
  }
  return usage;
}

export function cleanOutbound<T>(value: T): T {
  if (typeof value === 'string') return sanitizeOutbound(value) as T;
  if (Array.isArray(value)) return value.map(cleanOutbound) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [sanitizeOutbound(k), cleanOutbound(v)])) as T;
  }
  return value;
}

const oversized = (attempt: number) => new ModelError('Model response exceeded size limit', attempt);

export async function* chunks(response: Response, signal: AbortSignal, attempt: number, maxBytes: number, idleMs?: number) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw oversized(attempt);
  }
  if (!response.body) return;
  const reader = response.body.getReader();
  const idle = new AbortController();
  const timer = idleMs === undefined ? undefined : setTimeout(() => idle.abort(), idleMs);
  const readSignal = timer ? AbortSignal.any([signal, idle.signal]) : signal;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await within(reader.read(), readSignal);
      if (done) break;
      if (!value.byteLength) continue;
      timer?.refresh();
      total += value.byteLength;
      if (total > maxBytes) throw oversized(attempt);
      yield value;
    }
    if (total < declared && !response.headers.has('content-encoding')) throw new ModelError('Model stream interrupted', attempt, true);
  } catch (error) {
    if (error instanceof ModelError || signal.aborted) throw error;
    throw new ModelError('Model stream interrupted', attempt, true);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseJson(text: string, attempt: number, malformed = 'Malformed JSON response'): unknown {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new ModelError(malformed, attempt, true); }
  if (value === null) throw new ModelError('Invalid model response schema', attempt);
  return value;
}

export async function readJsonBody(response: Response, signal: AbortSignal, attempt: number, maxBytes: number): Promise<unknown> {
  const buffers: Uint8Array[] = [];
  for await (const chunk of chunks(response, signal, attempt, maxBytes)) buffers.push(chunk);
  return parseJson(Buffer.concat(buffers).toString('utf8'), attempt);
}

const streamFrame = z.object({
  choices: z.array(z.object({
    index: count.optional(), finish_reason: finish.nullish(),
    delta: z.object({
      role: z.literal('assistant').optional(), content: z.string().nullish(), reasoning_content: z.string().nullish(),
      tool_calls: z.array(z.object({
        index: count, id: z.string().nullish(), type: z.literal('function').nullish(),
        function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
      })).nullish(),
    }).nullish(),
  })).optional(),
  usage: responseSchema.shape.usage,
});

export function streamAppender(maxBytes: number, attempt: number) {
  let payloadBytes = 0;
  return (current: string, fragment?: string | null) => {
    if (!fragment) return current;
    payloadBytes += Buffer.byteLength(fragment);
    if (payloadBytes > maxBytes) throw oversized(attempt);
    return current + fragment;
  };
}

export async function* sseEvents(stream: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let partial = '', event = '', previousCR = false;
  const data: string[] = [];
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    if (!text) continue;
    const lines = (previousCR && text.startsWith('\n') ? text.slice(1) : text).split(/\r\n|[\r\n]/);
    previousCR = text.endsWith('\r');
    lines[0] = partial + lines[0];
    partial = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (!line) {
        if (data.length) yield { event, data: data.join('\n').trim() };
        data.length = 0;
        event = '';
      }
    }
  }
  if (partial.startsWith('data:')) data.push(partial.slice(5));
  if (data.length) yield { event, data: data.join('\n').trim() };
}

async function readStream(response: Response, signal: AbortSignal, attempt: number, maxBytes: number, idleMs: number) {
  // SSE repeats metadata per token. Bound the wire separately and charge only appended UTF-8 text.
  const wireLimit = maxBytes * 32;
  const append = streamAppender(maxBytes, attempt);
  const calls = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>();
  let content: string | null = null, reasoning: string | undefined;
  let reason: z.infer<typeof finish> | undefined, usage: z.infer<typeof streamFrame>['usage'];
  for await (const { data: event } of sseEvents(chunks(response, signal, attempt, wireLimit, idleMs))) {
    if (!event) continue;
    if (event === '[DONE]') {
      if (!reason) break;
      const tool_calls = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
      const message = { content, reasoning_content: reasoning, tool_calls: calls.size ? tool_calls : undefined };
      return { choices: [{ finish_reason: reason, message }], usage };
    }
    const frame = streamFrame.safeParse(parseJson(event, attempt, 'Model stream interrupted'));
    if (!frame.success) throw new ModelError('Invalid model response schema', attempt);
    usage = frame.data.usage ?? usage;
    const choice = frame.data.choices?.find(item => !item.index);
    if (!choice) continue;
    reason = choice.finish_reason ?? reason;
    const { delta } = choice;
    if (delta?.content != null) content = append(content ?? '', delta.content);
    if (delta?.reasoning_content != null) reasoning = append(reasoning ?? '', delta.reasoning_content);
    for (const part of delta?.tool_calls ?? []) {
      const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      call.id = append(call.id, part.id);
      call.function.name = append(call.function.name, part.function?.name);
      call.function.arguments = append(call.function.arguments, part.function?.arguments);
      calls.set(part.index, call);
    }
  }
  throw new ModelError('Model stream interrupted', attempt, true);
}

export async function postWithRetry(options: {
  limiter: ReturnType<typeof createRateLimiter>; onAttempts?: (sent: number) => void;
  endpoint: URL; headers: Record<string, string>; body: unknown; apiKey: string;
  fetchImpl: typeof fetch; timeoutMs?: number; maxBytes: number; signal: AbortSignal; maxAttempts: number; idleTimeoutMs?: number;
  inspectError?: (status: number, response: Response, signal: AbortSignal) => Promise<void>;
  parseStream?: (response: Response, signal: AbortSignal, attempt: number, maxBytes: number, idleMs: number) => Promise<unknown>;
}) {
  const { limiter, endpoint, headers, apiKey, fetchImpl, timeoutMs, maxBytes, signal, maxAttempts, idleTimeoutMs } = options;
  options.onAttempts?.(0);
  const body = JSON.stringify(redactPayload(cleanOutbound(options.body), [apiKey]));
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    await limiter.wait(signal, attempt - 1);
    signal.throwIfAborted();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs ?? 600_000);
    const requestSignal = AbortSignal.any([signal, timeout.signal]);
    let wait = Math.min(120_000, retryDelay(null, attempt));
    try {
      options.onAttempts?.(attempt);
      const response = await within(fetchImpl(endpoint, { method: 'POST', redirect: 'error', signal: requestSignal, headers, body }), requestSignal);
      if (!response.ok) {
        const { status } = response, header = response.headers.get('retry-after');
        if (options.inspectError) {
          try { await options.inspectError(status, response, requestSignal); }
          catch { void response.body?.cancel().catch(() => {}); }
        } else void response.body?.cancel().catch(() => {});
        wait = status === 429 ? limiter.backoff(header, attempt) : retryDelay(header, attempt);
        throw new ModelError(`Model HTTP ${status}`, attempt, status === 429 || status >= 500);
      }
      if (idleTimeoutMs !== undefined && /text\/event-stream/i.test(response.headers.get('content-type') ?? '')) {
        // The idle watchdog takes over for SSE unless the caller set an explicit request deadline.
        if (timeoutMs === undefined) clearTimeout(timer);
        return { rawBody: await (options.parseStream ?? readStream)(response, requestSignal, attempt, maxBytes, idleTimeoutMs), attempt };
      }
      return { rawBody: await readJsonBody(response, requestSignal, attempt, maxBytes), attempt };
    } catch (error) {
      if (signal.aborted) throw new ModelError('Model request interrupted', attempt, true);
      const failure = error instanceof ModelError ? error
        : new ModelError(timeout.signal.aborted ? 'Model request timed out' : 'Model network failure', attempt, true);
      if (!failure.retryable || attempt === maxAttempts || wait > 120_000) throw failure;
    } finally {
      clearTimeout(timer);
    }
    try { await delay(wait, undefined, { signal }); } catch { throw new ModelError('Model retry interrupted', attempt, true); }
  }
  throw new ModelError('Model attempts exhausted', maxAttempts, true);
}

export function isLoopbackEndpoint(endpoint: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
}

export function safeEndpoint(baseUrl?: string, defaultUrl = 'https://api.deepseek.com/v1'): URL {
  let endpoint: URL;
  try { endpoint = new URL(baseUrl ?? defaultUrl); } catch { throw new Error('Invalid model endpoint'); }
  if ((endpoint.protocol !== 'https:' && !(isLoopbackEndpoint(endpoint) && endpoint.protocol === 'http:')) ||
      endpoint.username || endpoint.password || /[?#]/.test(endpoint.href)) throw new Error('Invalid model endpoint');
  return endpoint;
}

export type BalanceInfo = { text: string; tone: 'ok' | 'warn' | 'muted' };
const amount = z.string().regex(/^-?\d+(?:\.\d+)?$/).refine(value => Number.isFinite(Number(value)));
const balanceSchema = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(z.object({
    currency: z.string().regex(/^[A-Z]{3}$/), total_balance: amount,
    granted_balance: amount.optional(), topped_up_balance: amount.optional(),
  })),
});

export async function fetchBalance(
  config: Pick<ClientConfig, 'provider' | 'apiKey' | 'baseUrl' | 'fetchImpl'>, signal?: AbortSignal, timeoutMs = 5_000,
): Promise<BalanceInfo | undefined> {
  if (config.provider && config.provider !== 'deepseek') return undefined;
  if (!config.apiKey.trim()) return;
  const result = (text: string, tone: BalanceInfo['tone']): BalanceInfo => ({ text: displayText(text, config.apiKey), tone });
  const unavailable = () => result('暂不可用', 'muted');
  const timeout = new AbortController();
  const requestSignal = AbortSignal.any(signal ? [timeout.signal, signal] : [timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  let detach = () => {};
  try {
    const endpoint = safeEndpoint(config.baseUrl);
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/v1$/, '') + '/user/balance';
    requestSignal.throwIfAborted();
    // Bound both the fetch and the response body, including injected clients that ignore abort.
    const aborted = new Promise<BalanceInfo>(resolve => {
      const stop = () => resolve(unavailable());
      requestSignal.addEventListener('abort', stop, { once: true });
      detach = () => requestSignal.removeEventListener('abort', stop);
    });
    const query = async () => {
      const response = await (config.fetchImpl ?? fetch)(endpoint, {
        method: 'GET', redirect: 'error', signal: requestSignal,
        headers: { accept: 'application/json', authorization: `Bearer ${config.apiKey}` },
      });
      if (!response.ok || requestSignal.aborted) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) return result('密钥无效', 'warn');
        return unavailable();
      }
      const { is_available, balance_infos } = balanceSchema.parse(await response.json());
      if (!is_available) return result('余额不足', 'warn');
      if (!balance_infos.length) return unavailable();
      const nonzero = balance_infos.filter(item => Number(item.total_balance) !== 0);
      const shown = nonzero.length ? nonzero : balance_infos.slice(0, 1);
      const text = shown.map(({ currency, total_balance }) =>
        `${currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `}${total_balance === config.apiKey ? '[REDACTED_SECRET]' : total_balance}`).join(' / ');
      if (shown.every(item => Number(item.total_balance) <= 0)) return result(`${text}（不足）`, 'warn');
      const low = shown.some(({ currency, total_balance }) =>
        (currency === 'CNY' && Number(total_balance) < 5) || (currency === 'USD' && Number(total_balance) < 1));
      return result(text, low ? 'warn' : 'ok');
    };
    return await Promise.race([aborted, query().catch(() => unavailable())]);
  } catch {
    return unavailable();
  } finally {
    clearTimeout(timer);
    detach();
  }
}

function chatEndpoint(baseUrl?: string, defaultUrl?: string) {
  const endpoint = safeEndpoint(baseUrl, defaultUrl);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/+$/, '') + '/chat/completions';
  return endpoint;
}

export function deepseek(config: ClientConfig): ModelClient {
  return chatClient(config, 'deepseek', 'deepseek-flash');
}

export function chatClient(config: ClientConfig, provider: 'deepseek' | 'openai', defaultModel: string, defaultUrl?: string): ModelClient {
  const openai = provider === 'openai', limiter = createRateLimiter();
  const fetchImpl = config.fetchImpl ?? fetch, model = config.model ?? defaultModel;
  const timeoutMs = config.timeoutMs, maxBytes = config.maxResponseBytes ?? 4 * 1024 * 1024;
  if (!openai && (!config.apiKey.trim() || !model.trim())) throw new Error('Missing API key or model');
  const endpoint = chatEndpoint(config.baseUrl, defaultUrl);
  const openaiKey = openai ? config.apiKey.trim() : undefined;
  if (openai && ((!openaiKey && !isLoopbackEndpoint(endpoint)) || !model.trim())) throw new Error('Missing API key or model');
  const firstParty = endpoint.origin === 'https://api.openai.com';
  const prices = openai ? undefined : config.prices ?? (endpoint.origin === 'https://api.deepseek.com' ? defaultPrices : undefined);
  const schema = openai ? openaiResponseSchema : responseSchema;
  return {
    async complete(messages, tools, signal, maxOutputTokens, maxAttempts = openai ? 3 : 5, onAttempts, override) {
      const activeModel = override?.model?.trim() || model;
      const depth = override?.effort ?? config.effort;
      const useThinking = override?.thinking ?? config.thinking ?? true;
      const common = { model: activeModel, messages: messages.map(message => wire(message, openai)) };
      const body = openai ? {
        ...common, ...(tools.length ? { tools } : {}), stream: false,
        [firstParty ? 'max_completion_tokens' : 'max_tokens']: maxOutputTokens,
        reasoning_effort: useThinking && depth && firstParty ? (depth === 'max' ? 'high' : depth) : undefined,
        temperature: !useThinking && !/^(?:gpt-[5-9](?:$|[.-])|(?:o1|o3|o4)(?:$|-))/i.test(activeModel) ? 0 : undefined,
      } : {
        ...common, tools, stream: true, stream_options: { include_usage: true }, max_tokens: maxOutputTokens,
        thinking: { type: useThinking ? 'enabled' : 'disabled' },
        reasoning_effort: useThinking ? (depth === 'medium' ? 'high' : depth ?? 'high') : undefined,
        temperature: useThinking ? undefined : 0,
      };
      const apiKey = openaiKey ?? config.apiKey;
      const { rawBody, attempt } = await postWithRetry({
        limiter, endpoint, body, apiKey, fetchImpl, timeoutMs, maxBytes, signal, maxAttempts, onAttempts,
        headers: { 'content-type': 'application/json', ...(!openai || apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        idleTimeoutMs: openai ? undefined : config.idleTimeoutMs ?? 180_000,
      });
      const parsed = schema.safeParse(rawBody);
      if (!parsed.success) throw new ModelError('Invalid model response schema', attempt);
      const { choices: [{ finish_reason, message }], usage: reported } = parsed.data;
      const stopReason = finish_reason === 'function_call' ? 'tool_calls' : finish_reason ?? (message.tool_calls?.length ? 'tool_calls' : 'stop');
      if (!openai && useThinking && tools.length && message.reasoning_content == null && ['tool_calls', 'stop'].includes(stopReason)) {
        throw new ModelError('Missing assistant reasoning content', attempt);
      }
      const usage = populateUsage(reported, attempt, openai);
      applyBilling(usage, openai ? config.prices : prices, activeModel, openai ? 'USD' : 'CNY');
      return { stopReason, usage, message: {
        role: 'assistant', content: message.content ?? null,
        reasoningContent: message.reasoning_content ?? ('reasoning' in message ? message.reasoning : undefined) ?? undefined,
        toolCalls: parseToolCalls(message.tool_calls),
      } };
    },
  };
}
