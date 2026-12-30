import type { CanonicalMessage, ModelClient, ModelOverride, ToolDefinition, Usage } from '../types.js';
import { ModelError } from '../llm/errors.js';

// A mixed total and a total with no receipts look identical on the wire. Only the latter can gain a lower bound later.
const mixed = new WeakSet<Usage>();
export function copyBillingState(from: Usage, to: Usage) {
  if (mixed.has(from)) mixed.add(to);
}

function markUnknown(total: Usage) {
  total.unknownBilling = true;
  if (mixed.has(total)) {
    delete total.knownCostCny;
    delete total.knownCostUsd;
  } else {
    if (total.estimatedCostCny !== null) total.knownCostCny = total.estimatedCostCny;
    if (total.estimatedCostUsd !== null) total.knownCostUsd = total.estimatedCostUsd;
  }
  total.estimatedCostCny = total.estimatedCostUsd = null;
}

export function mergeUsage(total: Usage, next: Usage): void {
  for (const key of ['requests', 'promptTokens', 'cacheHitTokens', 'cacheMissTokens', 'completionTokens', 'reasoningTokens'] as const) {
    total[key] += next[key];
  }
  const cny = next.unknownBilling ? next.knownCostCny : next.estimatedCostCny;
  const usd = next.unknownBilling ? next.knownCostUsd : next.estimatedCostUsd;
  const hasCny = cny != null || total.estimatedCostCny != null || total.knownCostCny != null;
  const hasUsd = usd != null || total.estimatedCostUsd != null || total.knownCostUsd != null;
  if (mixed.has(next) || (hasCny && hasUsd)) mixed.add(total);
  if (mixed.has(total) || next.unknownBilling || (next.requests > 0 && cny == null && usd == null)) markUnknown(total);
  if (mixed.has(total)) return;
  const cnyField = total.unknownBilling ? 'knownCostCny' : 'estimatedCostCny';
  const usdField = total.unknownBilling ? 'knownCostUsd' : 'estimatedCostUsd';
  if (cny != null) total[cnyField] = (total[cnyField] ?? 0) + cny;
  if (usd != null) total[usdField] = (total[usdField] ?? 0) + usd;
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
  tools: readonly ToolDefinition[], signal: AbortSignal, maxOutput: number, maxAttempts: number, modelOverride?: ModelOverride) {
  // The abort race can settle before a retrying adapter returns its final attempt count.
  let sent: number | undefined;
  try {
    const pending = model.complete(messages, tools, signal, maxOutput, maxAttempts, n => { sent = n; }, modelOverride);
    sent ??= 1; // Clients without retry reporting still made one attempt.
    const turn = await within(pending, signal);
    if (!turn.usage.requests) signal.throwIfAborted();
    mergeUsage(total, turn.usage);
    return turn;
  } catch (error) {
    const attempts = Math.max(sent ?? (signal.aborted ? 1 : 0), error instanceof ModelError ? error.attempts : 0);
    if (attempts) {
      total.requests += attempts;
      markUnknown(total);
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
