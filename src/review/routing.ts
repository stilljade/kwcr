import { riskTier } from '../repo/symbols.js';
import type { FileDiff, ModelOverride, ModelRouting, ReviewOptions } from '../types.js';

const invariants = /mutex|semaphore|\batomic(?:s|_\w+)?\b|synchronized|CompareAndSwap|WeakKeyDictionary|WeakMap|WeakRef|WeakSet|postponed|__annotations__/i;
const critical = /billing|payment|ledger|wallet|oauth|jwt|authz|authn|proguard|CREATE\s+INDEX|ALTER\s+TABLE|DROP\s+COLUMN/i;
export const changesSharedState = (file: FileDiff) => file.lines.some(row => row.kind !== '=' && (invariants.test(row.text) || /\bAtomic[A-Z]\w*/.test(row.text)));
export const highRisk = (file: FileDiff, dangling = false) => riskTier(file.path) === 0 || (file.deleted && dangling)
  || changesSharedState(file) || file.lines.some(row => row.kind !== '=' && critical.test(row.text));

export type RouteTier = 'fast' | 'standard' | 'deep';

export function routeForTriage(routing?: ModelRouting): ModelOverride {
  return { thinking: false, ...routing?.fast };
}

export function routeForLightShard(routing?: ModelRouting): ModelOverride | undefined {
  if (!routing?.fast) return;
  return { thinking: false, ...(routing.fast.model && { model: routing.fast.model }) };
}

export function selectReviewRoute(
  files: readonly FileDiff[], options: Pick<ReviewOptions, 'deep' | 'routing' | 'reReview'>, danglingPaths?: ReadonlySet<string>,
): { tier: RouteTier; override?: ModelOverride } {
  const checked = files.filter(f => f.status === 'checked');
  const prior = options.reReview?.priorFindings;
  let tier: RouteTier = 'standard';
  if (options.deep || prior?.some(p => p.severity === 'P0') || checked.some(f => highRisk(f, !!danglingPaths?.has(f.path)))) {
    tier = 'deep';
  } else if (checked.length && !prior?.length && checked.every(f => riskTier(f.path) === 2)) {
    tier = 'fast';
  }
  const route = options.routing?.[tier] ?? options.routing?.standard;
  if (!route) return { tier, override: undefined };
  const { model, thinking, effort } = route;
  return { tier, override: {
    ...(model !== undefined && { model }), ...(thinking !== undefined && { thinking }), ...(effort !== undefined && { effort }),
  } };
}
