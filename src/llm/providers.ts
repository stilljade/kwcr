import { z } from 'zod';
import type { CanonicalMessage, ModelClient, StopReason, ToolDefinition } from '../types.js';
import { applyBilling, chunks, emptyUsage, postWithRetry, readJsonBody, sseEvents, streamAppender, isLoopbackEndpoint, safeEndpoint, type ClientConfig } from './deepseek.js';
import { ModelError, createRateLimiter } from './errors.js';
import { within } from '../review/protocol.js';
import { displayText } from '../security/guard.js';

export type ModelListResult =
  | { ok: true; models: string[] }
  | { ok: false; reason: 'auth' | 'unsupported' | 'network' | 'invalid'; status?: number };

export const customModels = { openai: 'gpt-5', anthropic: 'claude-sonnet-4-5' };
export const defaultUrls = {
  openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com/v1', deepseek: 'https://api.deepseek.com/v1',
};
export const validInput = (value: string) => Boolean(value) && !/[\s\p{Control}]/u.test(value) && !/^(['"]).*\1$/.test(value);

export async function fetchModels(
  config: Pick<ClientConfig, 'provider' | 'apiKey' | 'baseUrl' | 'fetchImpl'>, signal?: AbortSignal, timeoutMs = 5_000,
): Promise<ModelListResult> {
  const { provider = 'deepseek', fetchImpl = fetch } = config;
  const apiKey = config.apiKey.trim();
  const invalid = { ok: false, reason: 'invalid' } as const;
  let endpoint: URL;
  try { endpoint = safeEndpoint(config.baseUrl, defaultUrls[provider]); } catch { return invalid; }
  const base = endpoint.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|messages|models)$/, '').replace(/\/+$/, '');
  endpoint.pathname = (base || '/v1') + '/models';
  const headers: Record<string, string> = { accept: 'application/json' };
  if (provider === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (apiKey) headers.authorization = 'Bearer ' + apiKey;
  const timeout = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  try {
    requestSignal.throwIfAborted();
    const response = await within(fetchImpl(endpoint, { method: 'GET', redirect: 'error', signal: requestSignal, headers }), requestSignal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const { status } = response;
      const reason = [401, 403].includes(status) ? 'auth' : [404, 405, 501].includes(status) ? 'unsupported' : 'network';
      return { ok: false, reason, status };
    }
    let body: unknown;
    try { body = await readJsonBody(response, requestSignal, 1, 1_048_576); }
    catch (error) {
      if (requestSignal.aborted || error instanceof ModelError && error.message === 'Model stream interrupted') throw error;
      return invalid;
    }
    const envelope = body as { data?: unknown; models?: unknown };
    const items = Array.isArray(body) ? body : Array.isArray(envelope.data) ? envelope.data : envelope.models;
    if (!Array.isArray(items)) return invalid;
    const models = new Set<string>();
    for (const item of items) {
      const value = typeof item === 'string' ? item : item?.id ?? item?.name;
      if (typeof value !== 'string') continue;
      const id = value.trim();
      if (validInput(id) && (!apiKey || !id.includes(apiKey)) && displayText(id, apiKey) === id) models.add(id);
    }
    return models.size ? { ok: true, models: [...models] } : invalid;
  } catch { return { ok: false, reason: 'network' }; }
  finally { clearTimeout(timer); }
}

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
const anthropicBlock = z.object({
  type: z.string(), text: z.string().optional(), thinking: z.string().optional(), signature: z.string().optional(), data: z.string().optional(),
  id: z.string().optional(), name: z.string().optional(), input: z.unknown().optional(),
});
const anthropicUsage = z.object({
  input_tokens: count, output_tokens: count, cache_read_input_tokens: count.optional(), cache_creation_input_tokens: count.optional(),
});
const anthropicResponseSchema = z.object({
  content: z.array(anthropicBlock),
  stop_reason: z.enum(['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal', 'pause_turn']).nullable(),
  usage: anthropicUsage.nullish(),
});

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
  const fetchImpl = config.fetchImpl ?? fetch, model = config.model ?? customModels.openai;
  const timeoutMs = config.timeoutMs, maxBytes = config.maxResponseBytes ?? 4 * 1024 * 1024;
  const endpoint = safeEndpoint(config.baseUrl, defaultUrls.openai);
  const apiKey = config.apiKey.trim();
  if ((!apiKey && !isLoopbackEndpoint(endpoint)) || !model.trim()) throw new Error('Missing API key or model');
  const headers = { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
  const firstParty = endpoint.origin === 'https://api.openai.com';
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/+$/, '') + '/chat/completions';
  return {
    async complete(messages, tools, signal, maxOutputTokens, maxAttempts = 3, onAttempts, override) {
      const activeModel = override?.model?.trim() || model;
      const useThinking = override?.thinking ?? config.thinking ?? true;
      const depth = override?.effort ?? config.effort;
      const reasoningModel = /^(?:gpt-[5-9](?:$|[.-])|(?:o1|o3|o4)(?:$|-))/i.test(activeModel);
      const tokenLimit = firstParty ? { max_completion_tokens: maxOutputTokens } : { max_tokens: maxOutputTokens };
      const effort = useThinking && depth && firstParty
        ? { reasoning_effort: depth === 'max' ? 'high' : depth } : {};
      const body = {
        model: activeModel, messages: messages.map(openaiWire), ...(tools.length ? { tools } : {}), stream: false,
        ...tokenLimit, ...effort, ...(!useThinking && !reasoningModel ? { temperature: 0 } : {}),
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
      applyBilling(usage, config.prices, activeModel, 'USD');
      return { stopReason, usage, message: {
        role: 'assistant', content: message.content ?? null, reasoningContent: message.reasoning_content ?? message.reasoning ?? undefined,
        toolCalls: message.tool_calls?.map(call => ({ id: call.id, name: call.function.name, arguments: call.function.arguments })),
      } };
    },
  };
}

const streamUsage = anthropicUsage.partial();
const anthropicFrame = z.object({
  type: z.string().optional(), index: count.optional(), content_block: anthropicBlock.optional(),
  message: z.object({ usage: streamUsage.nullish() }).optional(), usage: streamUsage.nullish(),
  error: z.object({ type: z.string() }).optional(),
  delta: z.object({
    type: z.string().optional(), text: z.string().optional(), thinking: z.string().optional(),
    signature: z.string().optional(), partial_json: z.string().optional(), stop_reason: z.string().nullish(),
  }).optional(),
});

async function readAnthropicStream(response: Response, signal: AbortSignal, attempt: number, maxBytes: number, idleMs: number) {
  const append = streamAppender(maxBytes, attempt);
  const interrupted = () => new ModelError('Model stream interrupted', attempt, true);
  const blocks = new Map<number, z.infer<typeof anthropicBlock>>();
  const pending = new Map<number, string>();
  let stop_reason: string | undefined, usage: z.infer<typeof streamUsage> | undefined;
  const parse = (data: string): unknown => {
    try { return JSON.parse(data); } catch { throw interrupted(); }
  };
  for await (const { event, data } of sseEvents(chunks(response, signal, attempt, maxBytes * 32, idleMs))) {
    if (!data) continue;
    const frame = anthropicFrame.safeParse(parse(data));
    if (!frame.success) throw interrupted();
    const { type, message, delta, index, content_block: block, error } = frame.data;
    switch (type ?? event) {
      case 'ping': break;
      case 'error': {
        const retryable = ['overloaded_error', 'rate_limit_error', 'api_error'].includes(error?.type ?? '');
        throw new ModelError('Model stream error', attempt, retryable);
      }
      case 'message_start':
        usage = message?.usage ?? undefined;
        break;
      case 'content_block_start': {
        if (index === undefined || !block || blocks.has(index)) throw interrupted();
        for (const value of [block.text, block.thinking, block.signature, block.data, block.id, block.name]) append('', value);
        if (block.input != null) append('', JSON.stringify(block.input));
        blocks.set(index, block);
        pending.set(index, '');
        break;
      }
      case 'content_block_delta': {
        if (index === undefined || !pending.has(index) || !delta) throw interrupted();
        const current = blocks.get(index)!;
        switch (delta.type) {
          case 'text_delta':
            if (current.type !== 'text' || delta.text === undefined) throw interrupted();
            current.text = append(current.text ?? '', delta.text);
            break;
          case 'thinking_delta':
            if (current.type !== 'thinking' || delta.thinking === undefined) throw interrupted();
            current.thinking = append(current.thinking ?? '', delta.thinking);
            break;
          case 'signature_delta':
            if (current.type !== 'thinking' || delta.signature === undefined) throw interrupted();
            current.signature = append(current.signature ?? '', delta.signature);
            break;
          case 'input_json_delta':
            if (current.type !== 'tool_use' || delta.partial_json === undefined) throw interrupted();
            pending.set(index, append(pending.get(index)!, delta.partial_json));
            break;
        }
        break;
      }
      case 'content_block_stop': {
        if (index === undefined || !pending.has(index)) throw interrupted();
        const current = blocks.get(index)!, json = pending.get(index)!;
        if (current.type === 'tool_use') current.input = json.trim() ? parse(json) : current.input ?? {};
        pending.delete(index);
        break;
      }
      case 'message_delta':
        stop_reason = delta?.stop_reason ?? stop_reason;
        if (frame.data.usage) usage = { ...usage, ...frame.data.usage };
        break;
      case 'message_stop':
        if (!stop_reason || pending.size) throw interrupted();
        return { content: [...blocks].sort(([a], [b]) => a - b).map(([, value]) => value), stop_reason, usage };
    }
  }
  throw interrupted();
}

type ThinkingHistory = WeakMap<CanonicalMessage, Record<string, unknown>[]>;
function anthropicWire(messages: readonly CanonicalMessage[], tools: readonly ToolDefinition[], history: ThinkingHistory) {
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
      const blocks = [...(history.get(m) ?? [])];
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
  const cache_control = { type: 'ephemeral' };
  const lastUser = converted.findLast(m => m.role === 'user');
  const pin = (message: typeof converted[number]) => {
    const block = message.content.findLast(b => b.type === 'text' ? b.text : b.type === 'tool_result' && b.content);
    if (block) block.cache_control = cache_control;
  };
  if (lastUser) pin(lastUser);
  if (converted.length > 1 && converted[0].role === 'user' && converted[0] !== lastUser) pin(converted[0]);
  return {
    system: system ? [{ type: 'text', text: system, cache_control }] : undefined,
    messages: converted,
    tools: tools.length ? tools.map(({ function: tool }, index) => ({
      name: tool.name, description: tool.description, input_schema: tool.parameters,
      ...(index === tools.length - 1 && { cache_control }),
    })) : undefined,
  };
}

async function errorPrefix(response: Response, signal: AbortSignal): Promise<string> {
  const stream = response.body;
  if (!stream) return '';
  const bytes = new Uint8Array(8192);
  let reader: ReadableStreamBYOBReader | ReadableStreamDefaultReader<Uint8Array>;
  try { reader = stream.getReader({ mode: 'byob' }); }
  catch { reader = stream.getReader(); }
  let size = 0;
  try {
    while (size < bytes.length) {
      const remaining = bytes.length - size;
      const next = reader instanceof ReadableStreamBYOBReader ? reader.read(new Uint8Array(remaining)) : reader.read();
      const { done, value } = await within(next, signal);
      if (done) break;
      const part = value.subarray(0, remaining);
      bytes.set(part, size);
      size += part.length;
    }
    return new TextDecoder().decode(bytes.subarray(0, size));
  } catch { return ''; }
  finally { void reader.cancel().catch(() => {}); }
}

function effortRejection(detail: string) {
  if (/output_config/i.test(detail)
      && /unknown|unexpected|unrecognized|extra|additional|not permitted|forbidden|\binvalid\b/i.test(detail)
      && !/invalid_enum_value|reasoning_effort|\benum\b|output_config\.effort/i.test(detail)
      && (!/\beffort\b/i.test(detail) || /extra_forbidden|extra inputs are not permitted|unknown field/i.test(detail))) {
    return 'field';
  }
  if (/output_config|reasoning_effort|\beffort\b/i.test(detail)
      || (/invalid_enum_value/i.test(detail) && !/\bmodel\b/i.test(detail))) return 'effort';
}

export function anthropicClient(config: ClientConfig): ModelClient {
  const limiter = createRateLimiter();
  const fetchImpl = config.fetchImpl ?? fetch, model = config.model ?? customModels.anthropic;
  const timeoutMs = config.timeoutMs, maxBytes = config.maxResponseBytes ?? 4 * 1024 * 1024;
  const endpoint = safeEndpoint(config.baseUrl, defaultUrls.anthropic);
  const apiKey = config.apiKey.trim();
  if ((!apiKey && !isLoopbackEndpoint(endpoint)) || !model.trim()) throw new Error('Missing API key or model');
  const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(apiKey ? { 'x-api-key': apiKey } : {}) };
  // Preserve signed thinking blocks across tool results without putting them in logs or the public message schema.
  const history: ThinkingHistory = new WeakMap();
  let maxEffort: 'max' | 'xhigh' | 'high' | 'omit' = 'max';
  let outputConfig = true;
  const basePath = endpoint.pathname.replace(/\/+$/, '').replace(/\/messages$/, '').replace(/\/+$/, '');
  endpoint.pathname = (basePath || '/v1') + '/messages';
  return {
    async complete(messages, tools, signal, maxOutputTokens, maxAttempts = 3, onAttempts, override) {
      const activeModel = override?.model?.trim() || model;
      const useThinking = override?.thinking ?? config.thinking ?? true;
      const depth = override?.effort ?? config.effort;
      const { system, messages: wireMessages, tools: wireTools } = anthropicWire(messages, tools, history);
      const budget = Math.min(maxOutputTokens - 1, { low: 1024, medium: 4096, high: 16_384, max: 32_768 }[depth ?? 'high']);
      const thinking = useThinking && budget >= 1024 ? { type: 'enabled', budget_tokens: budget } : undefined;
      const body = {
        model: activeModel, stream: true, ...(system ? { system } : {}), messages: wireMessages, ...(wireTools ? { tools: wireTools } : {}),
        max_tokens: maxOutputTokens, thinking, ...(!useThinking ? { temperature: 0 } : {}),
      };
      let rawBody: unknown, attempt = 0, remaining = maxAttempts;
      for (;;) {
        const effort = depth === 'max' ? maxEffort : depth ?? 'high';
        const sendEffort = thinking && outputConfig && effort !== 'omit';
        let detail = '';
        try {
          const result = await postWithRetry({
            idleTimeoutMs: config.idleTimeoutMs ?? 180_000, parseStream: readAnthropicStream,
            limiter, endpoint, headers, apiKey, fetchImpl, timeoutMs, maxBytes, signal, maxAttempts: remaining,
            body: sendEffort ? { ...body, output_config: { effort } } : body,
            onAttempts: sent => { if (!attempt || sent) onAttempts?.(attempt + sent); },
            inspectError: async (status, response, requestSignal) => {
              if (status === 400 && sendEffort) detail = await errorPrefix(response, requestSignal);
              else void response.body?.cancel().catch(() => {});
            },
          });
          attempt += result.attempt;
          rawBody = result.rawBody;
          break;
        } catch (error) {
          if (!(error instanceof ModelError)) throw error;
          attempt += error.attempts;
          const failure = attempt === error.attempts ? error : new ModelError(error.message, attempt, error.retryable);
          if (error.message !== 'Model HTTP 400' || !sendEffort || signal.aborted) throw failure;
          const rejection = effortRejection(detail);
          if (!rejection) throw failure;
          if (rejection === 'field') outputConfig = false;
          else if (depth !== 'max') throw failure;
          else if (effort === maxEffort) {
            const offersXhigh = /["']xhigh["']/i.test(detail.replaceAll('\\"', '"'));
            if (effort === 'max') maxEffort = offersXhigh ? 'xhigh' : 'high';
            else maxEffort = effort === 'xhigh' ? 'high' : 'omit';
          }
          remaining -= error.attempts - 1;
        }
      }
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
      applyBilling(usage, config.prices, activeModel, 'USD');
      const message: CanonicalMessage = {
        role: 'assistant', content: texts.length ? texts.join('\n') : null,
        reasoningContent: thinkings.length ? thinkings.join('\n') : undefined, ...(toolCalls.length ? { toolCalls } : {}),
      };
      history.set(message, content.filter(b => (b.type === 'thinking' && b.signature) || b.type === 'redacted_thinking'));
      return { stopReason, usage, message };
    },
  };
}
