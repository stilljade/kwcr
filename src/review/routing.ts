import { riskTier, testOrDoc } from '../repo/symbols.js';
import type { FileDiff, ModelOverride, ModelRouting, ReviewOptions } from '../types.js';

const invariants = /mutex|semaphore|\batomic(?:s|_\w+)?\b|synchronized|CompareAndSwap|WeakKeyDictionary|WeakMap|WeakRef|WeakSet|postponed|__annotations__|\b(?:FOR\s+(?:UPDATE|SHARE)|SERIALIZABLE|REPEATABLE\s+READ)\b/i;
const primitives = /\bAtomic[A-Z]\w*|\b(?:R?Lock|RwLock|ReentrantLock|StampedLock|CountDownLatch|Barrier|CondVar|asyncio\.Lock|threading\.Lock|os_unfair_lock|NSCondition|withLock|DispatchQueue|CoroutineScope)\b|@MainActor\b/;
const lockConstant = /(?<![A-Z0-9_])[A-Z0-9]*_[A-Z0-9_]*LOCK\b(?<!_BLOCK|_CLOCK|_UNLOCK)/;
const critical = /billing|payment|ledger|wallet|oauth|jwt|authz|authn|proguard|CREATE\s+INDEX|ALTER\s+TABLE|DROP\s+COLUMN|\b(?:hmac|verifySignature|timingSafeEqual|dangerouslySetInnerHTML|rawQuery|execFile|execSync|child_process|csrf|xsrf|rbac|acl)\b/i;
const comment = /^\s*(?:\/\/|#|\/\*|\*|--\s)/;
const changedCode = (file: FileDiff, matches: (text: string) => boolean) => !testOrDoc(file.path)
  && file.lines.some(row => row.kind !== '=' && !comment.test(row.text) && matches(row.text));
export const changesSharedState = (file: FileDiff) => changedCode(file, text => invariants.test(text) || primitives.test(text) || lockConstant.test(text));
const changesCritical = (file: FileDiff) => changedCode(file, text => critical.test(text));
export const highRisk = (file: FileDiff, dangling = false) => riskTier(file.path) === 0 || (file.deleted && dangling)
  || changesSharedState(file) || changesCritical(file);

export type RouteTier = 'fast' | 'standard' | 'deep';
export type RouteReason = 'cli_deep' | 'prior_p0' | 'tier0_path' | 'dangling_delete' | 'shared_state' | 'critical_pattern' | 'triage_blocker' | 'tier2_only' | 'default';
export type ReviewRoute = { tier: RouteTier; reason: RouteReason; override?: ModelOverride };

export function routeForTriage(routing?: ModelRouting): ModelOverride {
  return { thinking: false, ...routing?.fast };
}

export function routeForLightShard(routing?: ModelRouting): ModelOverride | undefined {
  if (!routing?.fast) return;
  return { thinking: false, ...(routing.fast.model && { model: routing.fast.model }) };
}

export function selectReviewRoute(
  files: readonly FileDiff[], options: Pick<ReviewOptions, 'deep' | 'routing' | 'reReview'>, danglingPaths?: ReadonlySet<string>,
  blockerSuspectPaths?: ReadonlySet<string>,
): ReviewRoute {
  const checked = files.filter(f => f.status === 'checked');
  const prior = options.reReview?.priorFindings;
  let reason: RouteReason;
  if (options.deep) reason = 'cli_deep';
  else if (prior?.some(p => p.severity === 'P0')) reason = 'prior_p0';
  else if (checked.some(f => riskTier(f.path) === 0)) reason = 'tier0_path';
  else if (checked.some(f => f.deleted && danglingPaths?.has(f.path))) reason = 'dangling_delete';
  else if (checked.some(changesSharedState)) reason = 'shared_state';
  else if (checked.some(changesCritical)) reason = 'critical_pattern';
  else if (checked.some(f => blockerSuspectPaths?.has(f.path))) reason = 'triage_blocker';
  else if (checked.length && !prior?.length && checked.every(f => riskTier(f.path) === 2)) reason = 'tier2_only';
  else reason = 'default';
  const tier = reason === 'tier2_only' ? 'fast' : reason === 'default' ? 'standard' : 'deep';
  const route = options.routing?.[tier] ?? options.routing?.standard;
  if (!route) return { tier, reason, override: undefined };
  const { model, thinking, effort } = route;
  return { tier, reason, override: {
    ...(model !== undefined && { model }), ...(thinking !== undefined && { thinking }), ...(effort !== undefined && { effort }),
  } };
}
