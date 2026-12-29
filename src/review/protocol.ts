import type { CanonicalMessage, ModelClient, ToolDefinition, Usage } from '../types.js';
import { ModelError } from '../llm/errors.js';

export function mergeUsage(total: Usage, next: Usage): void {
  for (const key of ['requests', 'promptTokens', 'cacheHitTokens', 'cacheMissTokens', 'completionTokens', 'reasoningTokens'] as const) {
    total[key] += next[key];
  }
  const { estimatedCostCny: cny, estimatedCostUsd: usd } = next;
  total.unknownBilling ||= next.unknownBilling
    || (cny === null && usd === null && next.requests > 0)
    || ((total.estimatedCostCny !== null || cny !== null) && (total.estimatedCostUsd !== null || usd !== null));
  if (total.unknownBilling) {
    total.estimatedCostCny = total.estimatedCostUsd = null;
    return;
  }
  if (cny !== null) total.estimatedCostCny = (total.estimatedCostCny ?? 0) + cny;
  if (usd !== null) total.estimatedCostUsd = (total.estimatedCostUsd ?? 0) + usd;
}

export async function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let rejectAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(signal.reason);
    if (signal.aborted) rejectAbort();
    else signal.addEventListener('abort', rejectAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', rejectAbort);
  }
}

export async function requestTurn(total: Usage, model: ModelClient, messages: readonly CanonicalMessage[],
  tools: readonly ToolDefinition[], signal: AbortSignal, maxOutput: number, maxAttempts: number) {
  // The abort race can settle before a retrying adapter returns its final attempt count.
  let sent: number | undefined;
  try {
    const pending = model.complete(messages, tools, signal, maxOutput, maxAttempts, n => { sent = n; });
    sent ??= 1; // Clients without retry reporting still made one attempt.
    const turn = await within(pending, signal);
    if (!turn.usage.requests) signal.throwIfAborted();
    mergeUsage(total, turn.usage);
    return turn;
  } catch (error) {
    const attempts = Math.max(sent ?? (signal.aborted ? 1 : 0), error instanceof ModelError ? error.attempts : 0);
    if (attempts) {
      total.requests += attempts;
      total.unknownBilling = true;
      total.estimatedCostCny = total.estimatedCostUsd = null;
    }
    throw error;
  }
}

function messageBytes(messages: readonly CanonicalMessage[]): number {
  let bytes = 0;
  for (const message of messages) {
    bytes += Buffer.byteLength(message.content ?? '') + Buffer.byteLength(message.reasoningContent ?? '') + 32;
    for (const call of message.toolCalls ?? []) bytes += Buffer.byteLength(call.arguments) + Buffer.byteLength(call.name) + 32;
  }
  return bytes;
}

export function deltaEstimate(messages: readonly CanonicalMessage[]): number {
  return Math.ceil(messageBytes(messages) / 2);
}

// Estimate content directly. HTTP JSON escaping does not add model input tokens.
export function inputEstimate(messages: readonly CanonicalMessage[], definitions: readonly ToolDefinition[]): number {
  return Math.ceil((Buffer.byteLength(JSON.stringify(definitions)) + messageBytes(messages)) / 2) + 64;
}

export const validCacheSplit = (usage: Usage) => usage.promptTokens > 0 &&
  usage.cacheHitTokens >= 0 && usage.cacheMissTokens >= 0 && usage.cacheHitTokens + usage.cacheMissTokens === usage.promptTokens;

export function chargedTokens(usage: Usage, rawInput: number, output: number, split = validCacheSplit(usage)): number {
  const requestBound = rawInput + output;
  return usage.promptTokens + usage.completionTokens > 0
    ? (split ? usage.cacheMissTokens + Math.ceil(usage.cacheHitTokens * 0.1) : usage.promptTokens) + usage.completionTokens
    : requestBound;
}
