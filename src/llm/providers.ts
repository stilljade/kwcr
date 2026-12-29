import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { CanonicalMessage, ModelClient, StopReason, ToolDefinition } from '../types.js';
import { redactPayload } from '../security/guard.js';
import { applyBilling, cleanOutbound, emptyUsage, readJsonBody, isLoopbackEndpoint, safeEndpoint, type ClientConfig } from './deepseek.js';
import { ModelError, retryDelay, createRateLimiter } from './errors.js';

const count = z.int().nonnegative();
const openaiResponseSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'function_call']).nullish(),
    message: z.object({
      role: z.literal('assistant').optional(), content: z.string().nullish(), reasoning_content: z.string().nullish(), reasoning: z.string().nullish(),
      tool_calls: z.array(z.object({
        id: z.string().min(1), type: z.literal('function').optional(), function: z.object({ name: z.string().min(1), arguments: z.string() }),
      })).nullish(),
    }),
  })).min(1),
  usage: z.object({
    prompt_tokens: count, completion_tokens: count, prompt_cache_hit_tokens: count.optional(),
    prompt_tokens_details: z.object({ cached_tokens: count.optional() }).nullish(),
    completion_tokens_details: z.object({ reasoning_tokens: count.optional() }).nullish(),
  }).nullish(),
});
const anthropicResponseSchema = z.object({
  content: z.array(z.object({
    type: z.string(), text: z.string().optional(), thinking: z.string().optional(),
    id: z.string().optional(), name: z.string().optional(), input: z.unknown().optional(),
  })),
  stop_reason: z.enum(['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal', 'pause_turn']).nullable(),
  usage: z.object({
    input_tokens: count, output_tokens: count, cache_read_input_tokens: count.optional(), cache_creation_input_tokens: count.optional(),
  }).nullish(),
});

async function postWithRetry(options: {
  limiter: ReturnType<typeof createRateLimiter>; onAttempts?: (sent: number) => void;
  endpoint: URL; headers: Record<string, string>; body: unknown; apiKey: string;
  fetchImpl: typeof fetch; timeoutMs: number; maxBytes: number; signal: AbortSignal; maxAttempts: number;
}): Promise<{ rawBody: unknown; attempt: number }> {
  const { limiter, endpoint, headers, body, apiKey, fetchImpl, timeoutMs, maxBytes, signal, maxAttempts } = options;
  options.onAttempts?.(0);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    await limiter.wait(signal, attempt - 1);
    signal.throwIfAborted();
    const attemptTimeout = AbortSignal.timeout(timeoutMs), requestSignal = AbortSignal.any([signal, attemptTimeout]);
    let response: Response | undefined;
    try {
      options.onAttempts?.(attempt);
      response = await fetchImpl(endpoint, {
        method: 'POST', redirect: 'error', signal: requestSignal, headers,
        body: JSON.stringify(redactPayload(cleanOutbound(body), [apiKey])),
      });
    } catch (error) {
      if (error instanceof ModelError) throw error;
      if (signal.aborted || attempt === maxAttempts) {
        throw new ModelError(signal.aborted ? 'Model request interrupted'
          : attemptTimeout.aborted ? 'Model request timed out' : 'Model network failure', attempt, true);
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
      try { await delay(wait, undefined, { signal }); } catch { throw new ModelError('Model retry interrupted', attempt); }
      continue;
    }
    try {
      return { rawBody: await readJsonBody(response, requestSignal, attempt, maxBytes), attempt };
    } catch (error) {
      if (error instanceof ModelError) throw error;
      if (signal.aborted || attempt === maxAttempts) {
        throw new ModelError(signal.aborted ? 'Model request interrupted' : 'Model request timed out', attempt, true);
      }
      try { await delay(retryDelay(null, attempt), undefined, { signal }); } catch { throw new ModelError('Model retry interrupted', attempt); }
    }
  }
  throw new ModelError('Model attempts exhausted', maxAttempts, true);
}

function openaiWire(message: CanonicalMessage) {
  if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: message.content ?? '' };
  if (message.role !== 'assistant') return { role: message.role, content: message.content ?? '' };
  const tool_calls = message.toolCalls?.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: args } }));
  return {
    role: 'assistant', content: message.content ?? null, ...(tool_calls?.length ? { tool_calls } : {}),
    ...(message.reasoningContent !== undefined ? { reasoning_content: message.reasoningContent } : {}),
  };
}

export function openaiClient(config: ClientConfig): ModelClient {
  const limiter = createRateLimiter();
  const fetchImpl = config.fetchImpl ?? fetch, model = config.model ?? 'gpt-5';
  const timeoutMs = config.timeoutMs ?? 150_000, maxBytes = config.maxResponseBytes ?? 4 * 1024 * 1024;
  const endpoint = safeEndpoint(config.baseUrl, 'https://api.openai.com/v1');
  const apiKey = config.apiKey.trim();
  if ((!apiKey && !isLoopbackEndpoint(endpoint)) || !model.trim()) throw new Error('Missing API key or model');
  const headers = { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
  const firstParty = endpoint.origin === 'https://api.openai.com';
  const reasoningModel = /^(?:gpt-5(?:$|[.-])|(?:o1|o3|o4)(?:$|-))/i.test(model);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/+$/, '') + '/chat/completions';
  return {
    async complete(messages, tools, signal, maxOutputTokens, maxAttempts = 3, onAttempts) {
      const tokenLimit = firstParty ? { max_completion_tokens: maxOutputTokens } : { max_tokens: maxOutputTokens };
      const effort = config.thinking !== false && config.effort && firstParty
        ? { reasoning_effort: config.effort === 'max' ? 'high' : config.effort } : {};
      const body = {
        model, messages: messages.map(openaiWire), ...(tools.length ? { tools } : {}), stream: false,
        ...tokenLimit, ...effort, ...(config.thinking === false && !reasoningModel ? { temperature: 0 } : {}),
      };
      const { rawBody, attempt } = await postWithRetry({
        limiter, endpoint, headers, body, apiKey, fetchImpl, timeoutMs, maxBytes, signal, maxAttempts, onAttempts,
      });
      const parsed = openaiResponseSchema.safeParse(rawBody);
      if (!parsed.success) throw new ModelError('Invalid model response schema', attempt);
      const { choices: [{ finish_reason, message }], usage: reported } = parsed.data;
      const stopReason: StopReason = finish_reason === 'function_call' ? 'tool_calls' : finish_reason ?? (message.tool_calls?.length ? 'tool_calls' : 'stop');
      const usage = emptyUsage();
      usage.requests = attempt;
      usage.unknownBilling = !reported;
      if (reported) {
        usage.promptTokens = reported.prompt_tokens;
        const cachedTokens = reported.prompt_tokens_details?.cached_tokens ?? reported.prompt_cache_hit_tokens ?? 0;
        usage.unknownBilling = cachedTokens > usage.promptTokens;
        usage.cacheHitTokens = Math.min(usage.promptTokens, cachedTokens);
        usage.cacheMissTokens = usage.promptTokens - usage.cacheHitTokens;
        usage.completionTokens = reported.completion_tokens;
        usage.reasoningTokens = reported.completion_tokens_details?.reasoning_tokens ?? 0;
      }
      applyBilling(usage, config.prices, model, 'USD');
      return { stopReason, usage, message: {
        role: 'assistant', content: message.content ?? null, reasoningContent: message.reasoning_content ?? message.reasoning ?? undefined,
        toolCalls: message.tool_calls?.map(call => ({ id: call.id, name: call.function.name, arguments: call.function.arguments })),
      } };
    },
  };
}

function anthropicWire(messages: readonly CanonicalMessage[], tools: readonly ToolDefinition[]) {
  const system = messages.filter(m => m.role === 'system' && m.content).map(m => m.content!).join('\n\n') || undefined;
  const converted: { role: 'user' | 'assistant'; content: Record<string, unknown>[] }[] = [];
  const push = (role: 'user' | 'assistant', blocks: Record<string, unknown>[]) => {
    const prev = converted.at(-1);
    if (prev?.role === role) prev.content.push(...blocks); else converted.push({ role, content: [...blocks] });
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') push('user', [{ type: 'text', text: m.content ?? '' }]);
    else if (m.role === 'tool') push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content ?? '' }]);
    else {
      const blocks: Record<string, unknown>[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      let input: unknown = {};
      for (const call of m.toolCalls ?? []) {
        input = {};
        try {
          const parsed = JSON.parse(call.arguments);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed;
        } catch { /* retain empty object */ }
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input });
      }
      push('assistant', blocks.length ? blocks : [{ type: 'text', text: '' }]);
    }
  }
  const mappedTools = tools.length ? tools.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters })) : undefined;
  return { system, messages: converted, tools: mappedTools };
}

export function anthropicClient(config: ClientConfig): ModelClient {
  const limiter = createRateLimiter();
  const fetchImpl = config.fetchImpl ?? fetch, model = config.model ?? 'claude-sonnet-4-5';
  const timeoutMs = config.timeoutMs ?? 150_000, maxBytes = config.maxResponseBytes ?? 4 * 1024 * 1024;
  const endpoint = safeEndpoint(config.baseUrl, 'https://api.anthropic.com/v1');
  const apiKey = config.apiKey.trim();
  if ((!apiKey && !isLoopbackEndpoint(endpoint)) || !model.trim()) throw new Error('Missing API key or model');
  const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(apiKey ? { 'x-api-key': apiKey } : {}) };
  const basePath = endpoint.pathname.replace(/\/+$/, '').replace(/\/messages$/, '').replace(/\/+$/, '');
  endpoint.pathname = (basePath || '/v1') + '/messages';
  return {
    async complete(messages, tools, signal, maxOutputTokens, maxAttempts = 3, onAttempts) {
      const { system, messages: wireMessages, tools: wireTools } = anthropicWire(messages, tools);
      const body = {
        model, ...(system ? { system } : {}), messages: wireMessages, ...(wireTools ? { tools: wireTools } : {}),
        max_tokens: maxOutputTokens, ...(config.thinking === false ? { temperature: 0 } : {}),
      };
      const { rawBody, attempt } = await postWithRetry({
        limiter, endpoint, headers, body, apiKey, fetchImpl, timeoutMs, maxBytes, signal, maxAttempts, onAttempts,
      });
      const parsed = anthropicResponseSchema.safeParse(rawBody);
      if (!parsed.success || parsed.data.stop_reason === null) throw new ModelError('Invalid model response schema', attempt);
      const { content, stop_reason, usage: reported } = parsed.data;
      const texts: string[] = [], thinkings: string[] = [], toolCalls: NonNullable<CanonicalMessage['toolCalls']> = [];
      for (const block of content) {
        if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
        else if (block.type === 'thinking' && typeof block.thinking === 'string') thinkings.push(block.thinking);
        else if (block.type === 'tool_use') {
          if (!block.id?.trim() || !block.name?.trim()) throw new ModelError('Invalid model response schema', attempt);
          toolCalls.push({ id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
        }
      }
      const stopReason: StopReason = stop_reason === 'tool_use' ? 'tool_calls'
        : stop_reason === 'max_tokens' ? 'length' : stop_reason === 'refusal' ? 'content_filter'
        : stop_reason === 'pause_turn' ? 'pause_turn' : toolCalls.length ? 'tool_calls' : 'stop';
      const usage = emptyUsage();
      usage.requests = attempt;
      usage.unknownBilling = !reported;
      if (reported) {
        usage.cacheHitTokens = reported.cache_read_input_tokens ?? 0;
        usage.cacheMissTokens = reported.input_tokens + (reported.cache_creation_input_tokens ?? 0);
        usage.promptTokens = usage.cacheHitTokens + usage.cacheMissTokens;
        usage.completionTokens = reported.output_tokens;
      }
      applyBilling(usage, config.prices, model, 'USD');
      return { stopReason, usage, message: {
        role: 'assistant', content: texts.length ? texts.join('\n') : null,
        reasoningContent: thinkings.length ? thinkings.join('\n') : undefined, ...(toolCalls.length ? { toolCalls } : {}),
      } };
    },
  };
}
