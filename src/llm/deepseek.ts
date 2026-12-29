import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { CanonicalMessage, ModelClient, Usage } from '../types.js';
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
export type ClientConfig = {
  provider?: ProviderName; apiKey: string; model?: string; baseUrl?: string; thinking?: boolean;
  effort?: 'low' | 'high' | 'max'; prices?: Prices; fetchImpl?: typeof fetch; timeoutMs?: number; maxResponseBytes?: number;
};
type Config = ClientConfig;
const count = z.int().nonnegative();
const finish = z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'insufficient_system_resource', 'aborted']);
const responseSchema = z.object({
  choices: z.tuple([z.object({
    finish_reason: finish,
    message: z.object({
      role: z.literal('assistant').optional(),
      content: z.string().nullish(),
      reasoning_content: z.string().nullish(),
      tool_calls: z.array(z.object({
        id: z.string().min(1), type: z.literal('function'),
        function: z.object({ name: z.string().min(1), arguments: z.string() }),
      })).nullish(),
    }),
  })]),
  usage: z.object({
    prompt_tokens: count, prompt_cache_hit_tokens: count.optional(), prompt_cache_miss_tokens: count.optional(),
    completion_tokens: count, completion_tokens_details: z.object({ reasoning_tokens: count.optional() }).nullish(),
  }).nullish(),
});

export function emptyUsage(): Usage {
  return { requests: 0, promptTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, completionTokens: 0,
    reasoningTokens: 0, estimatedCostCny: null, estimatedCostUsd: null, unknownBilling: false };
}

export function applyBilling(usage: Usage, prices: Prices | undefined, model: string, defaultCurrency: BillingCurrency): void {
  const price = prices && Object.hasOwn(prices, model) ? prices[model] : undefined;
  usage.unknownBilling ||= !price || usage.requests > 1 || usage.reasoningTokens > usage.completionTokens
    || usage.cacheHitTokens + usage.cacheMissTokens !== usage.promptTokens;
  usage.estimatedCostCny = usage.estimatedCostUsd = null;
  if (usage.unknownBilling || !price) return;
  const cost = (usage.cacheHitTokens * price.hit + usage.cacheMissTokens * price.miss
    + usage.completionTokens * price.output) / 1_000_000;
  if ((price.currency ?? defaultCurrency) === 'CNY') usage.estimatedCostCny = cost;
  else usage.estimatedCostUsd = cost;
}

function wire(message: CanonicalMessage) {
  return {
    role: message.role, content: message.content,
    reasoning_content: message.reasoningContent,
    tool_call_id: message.toolCallId,
    tool_calls: message.toolCalls?.map(({ id, name, arguments: args }) =>
      ({ id, type: 'function', function: { name, arguments: args } })),
  };
}

export function cleanOutbound<T>(value: T): T {
  if (typeof value === 'string') return sanitizeOutbound(value) as T;
  if (Array.isArray(value)) return value.map(cleanOutbound) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [sanitizeOutbound(k), cleanOutbound(v)])) as T;
  }
  return value;
}

export async function readJsonBody(response: Response, requestSignal: AbortSignal, attempt: number, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ModelError('Model response exceeded size limit', attempt, false);
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await within(reader.read(), requestSignal);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ModelError('Model response exceeded size limit', attempt, false);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch (error) {
    if (error instanceof ModelError || requestSignal.aborted) throw error;
    return null;
  } finally {
    if (requestSignal.aborted) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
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
  config: Pick<ClientConfig, 'provider' | 'apiKey' | 'baseUrl' | 'fetchImpl'>, signal?: AbortSignal, timeoutMs = 3000,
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

export function deepseek(config: Config): ModelClient {
  const limiter = createRateLimiter();
  const fetchImpl = config.fetchImpl ?? fetch;
  const model = config.model ?? 'deepseek-flash';
  const thinking = config.thinking ?? true;
  const timeoutMs = config.timeoutMs ?? 150_000;
  const maxBytes = config.maxResponseBytes ?? 4 * 1024 * 1024;
  if (!config.apiKey.trim() || !model.trim()) throw new Error('Missing API key or model');
  const endpoint = safeEndpoint(config.baseUrl);
  const prices = config.prices ?? (endpoint.origin === 'https://api.deepseek.com' ? defaultPrices : undefined);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/+$/, '') + '/chat/completions';
  return {
    async complete(messages, tools, signal, maxOutputTokens, maxAttempts = 3, onAttempts) {
      onAttempts?.(0);
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        signal.throwIfAborted();
        await limiter.wait(signal, attempt - 1);
        signal.throwIfAborted();
        const attemptTimeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = AbortSignal.any([signal, attemptTimeout]);
        const body = {
          model, messages: messages.map(wire), tools, stream: false, max_tokens: maxOutputTokens,
          thinking: { type: thinking ? 'enabled' : 'disabled' },
          reasoning_effort: thinking ? (config.effort ?? 'high') : undefined,
          temperature: thinking ? undefined : 0,
        };
        let response: Response | undefined;
        try {
          onAttempts?.(attempt);
          response = await fetchImpl(endpoint, {
            method: 'POST', redirect: 'error', signal: requestSignal,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
            body: JSON.stringify(redactPayload(cleanOutbound(body), [config.apiKey])),
          });
        } catch (error) {
          if (error instanceof ModelError) throw error;
          if (signal.aborted || attempt === maxAttempts) {
            const reason = signal.aborted ? 'Model request interrupted'
              : attemptTimeout.aborted ? 'Model request timed out' : 'Model network failure';
            throw new ModelError(reason, attempt, true);
          }
        }
        if (!response?.ok) {
          const status = response?.status;
          await response?.body?.cancel().catch(() => undefined);
          const header = response?.headers.get('retry-after') ?? null;
          const wait = status === 429 ? limiter.backoff(header, attempt) : retryDelay(header, attempt);
          const retryable = status === undefined || status === 429 || status >= 500;
          if (!retryable || attempt === maxAttempts || wait > 30_000) {
            const reason = status ? `Model HTTP ${status}` : attemptTimeout.aborted ? 'Model request timed out' : 'Model network failure';
            throw new ModelError(reason, attempt, retryable);
          }
          try {
            await delay(wait, undefined, { signal });
          } catch {
            throw new ModelError('Model retry interrupted', attempt);
          }
          continue;
        }

        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(response, requestSignal, attempt, maxBytes);
        } catch (error) {
          if (error instanceof ModelError) throw error;
          if (signal.aborted || attempt === maxAttempts) {
            throw new ModelError(signal.aborted ? 'Model request interrupted' : 'Model request timed out', attempt, true);
          }
          try {
            await delay(retryDelay(null, attempt), undefined, { signal });
          } catch {
            throw new ModelError('Model retry interrupted', attempt);
          }
          continue;
        }
        const parsed = responseSchema.safeParse(rawBody);
        if (!parsed.success) throw new ModelError('Invalid model response schema', attempt);
        const { choices: [{ finish_reason: stopReason, message }], usage: reported } = parsed.data;
        if (thinking && tools.length && message.reasoning_content == null && ['tool_calls', 'stop'].includes(stopReason)) {
          throw new ModelError('Missing assistant reasoning content', attempt);
        }
        const usage = emptyUsage();
        usage.requests = attempt;
        usage.unknownBilling = !reported;
        if (reported) {
          usage.promptTokens = reported.prompt_tokens;
          usage.cacheHitTokens = reported.prompt_cache_hit_tokens ?? 0;
          usage.cacheMissTokens = reported.prompt_cache_miss_tokens ?? 0;
          usage.completionTokens = reported.completion_tokens;
          usage.reasoningTokens = reported.completion_tokens_details?.reasoning_tokens ?? 0;
          usage.unknownBilling = reported.prompt_cache_hit_tokens === undefined || reported.prompt_cache_miss_tokens === undefined;
        }
        applyBilling(usage, prices, model, 'CNY');
        return { stopReason, usage, message: {
          role: 'assistant', content: message.content ?? null, reasoningContent: message.reasoning_content ?? undefined,
          toolCalls: message.tool_calls?.map(call =>
            ({ id: call.id, name: call.function.name, arguments: call.function.arguments })),
        } };
      }
      throw new ModelError('Model attempts exhausted', maxAttempts, true);
    },
  };
}
