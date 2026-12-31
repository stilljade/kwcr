import { setTimeout as delay } from 'node:timers/promises';
import { openCheckpoint } from '../checkpoint.js';
import { emptyUsage } from '../llm/deepseek.js';
import { renderDiff } from '../repo/diff.js';
import { findDeletedSymbolRefs, sourceDeletion, testOrDoc } from '../repo/symbols.js';
import { hash, redactPayload, redactText, sanitizeOutbound } from '../security/guard.js';
import { hasCoverageGap, type FileCoverage, type FileDiff, type Finding, type ModelClient, type ReviewEvent, type ReviewFn, type ReviewOptions, type ReviewResult, type SourceView } from '../types.js';
import { evidenceFor, registerEvidence, reviewBudget, reviewSignal, riskTier, runSingleReview, type Focus } from './loop.js';
import { fingerprint } from './prompt.js';
import { mergeUsage } from './protocol.js';
import { finishReReview, headLookup, inspectPriorSecrets, redactReview, type ResolutionDraft } from './rereview.js';
import { toolError, type Evidence, type Ledger } from './tools.js';
import { highRisk, routeForLightShard, selectReviewRoute, type ReviewRoute } from './routing.js';
import { referenceGraph, screen, type Decision } from './triage.js';
import { deduplicate, localFindings } from './verify.js';

const shardBytes = (tier: Tier) => tier === 2 ? 140_000 : 70_000;
const lightReview = 'Report concrete failures such as crashes, broken bindings or missing release locale keys. Skip wording, style, spacing and wide-screen preferences. '
  + 'For flagged code, check for missed P0/P1 risks and report lower-impact defects only with a reproducible consequence.';
export const exceedsShardThreshold = (count: number, bytes: number) => count > 18 || bytes > 100_000;
export type SizedDiff = { file: FileDiff; bytes: number };
type Tier = 0 | 1 | 2;
type Shard = { files: FileDiff[]; bytes: number; tier: Tier };
type SavedPlan = { clean: string[]; minor: string[]; suspects: [string, string][]; shards: { tier: Tier; files: { path: string; offset?: number; len?: number }[] }[] };
type Graph = ReturnType<typeof referenceGraph>;
type Deletions = Awaited<ReturnType<typeof findDeletedSymbolRefs>>;
type Unit = { result: ReviewResult; evidenceEntries: [string, Evidence][]; drafts?: ResolutionDraft[]; sent?: [string, Evidence][] };

export function sizeCheckedDiffs(files: readonly FileDiff[]) {
  const items = files.filter(file => file.status === 'checked').map(file => ({ file, bytes: Buffer.byteLength(redactText(renderDiff(file))) }));
  return { items, totalBytes: items.reduce((sum, item) => sum + item.bytes, 0) };
}

function moduleKey(path: string) {
  const localized = path.replace(/(^|\/)(?:[^/]+\.lproj|values(?:-[^/]+)?)\/(?=[^/]+$)/i, '$1');
  return localized === path ? path.slice(0, path.lastIndexOf('/') + 1) : localized;
}

function components(items: readonly SizedDiff[], graph?: Graph) {
  const remaining = new Map(items.map(item => [item.file.path, item]));
  const groups = new Map<string, SizedDiff[]>();
  for (const { file } of items) {
    if (!remaining.has(file.path)) continue;
    const part: SizedDiff[] = [], queue = new Set([file.path]);
    for (const path of queue) {
      const item = remaining.get(path);
      if (!item) continue;
      remaining.delete(path);
      part.push(item);
      for (const next of graph?.get(path) ?? []) if (remaining.has(next)) queue.add(next);
    }
    const key = part.length > 1 ? '\0' + file.path : Number(file.deleted) + ':' + riskTier(file.path) + ':' + moduleKey(file.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(...part);
  }
  return [...groups.values()];
}

function pack(groups: SizedDiff[][], tier: Tier, count: number, bytes: number): Shard[] {
  const bins: Shard[] = [];
  for (const group of groups) {
    const width = Math.ceil(group.length / Math.ceil(group.length / count));
    for (let start = 0; start < group.length;) {
      let size = 0, end = start;
      do { size += group[end++].bytes; }
      while (end < group.length && end - start < width && size + group[end].bytes <= bytes);
      let target = bins.find(b => b.files.length + end - start <= count && b.bytes + size <= bytes);
      if (!target) bins.push(target = { files: [], tier, bytes: 0 });
      target.files.push(...group.slice(start, end).map(i => i.file));
      target.bytes += size;
      start = end;
    }
  }
  return bins;
}

function splitLarge(shard: Shard): Shard[] {
  const { files: [file], tier, bytes } = shard, limit = shardBytes(tier);
  if (bytes <= limit) return [shard];
  const pages: Shard[] = [];
  const total = file.lines.length;
  for (let offset = 0; offset < total;) {
    let end = offset, size = 0;
    while (end < total) {
      const line = redactText(renderDiff({ ...file, lines: [file.lines[end]] }));
      const next = size + Number(end > offset) + Buffer.byteLength(line);
      if (next > limit) break;
      size = next;
      end++;
    }
    if (end === offset) break;
    pages.push({ tier, bytes: size, files: [{ ...file, fragment: { offset, total }, lines: file.lines.slice(offset, end) }] });
    offset = end;
  }
  return pages;
}

export function planShards(items: readonly SizedDiff[], graph?: Graph, promoted = new Set<string>(), minor = new Set<string>()): Shard[] {
  const tierOf = (f: FileDiff): Tier => minor.has(f.path) ? 2 : promoted.has(f.path) ? 1 : riskTier(f.path);
  const core = items.filter(i => tierOf(i.file) !== 2), tail = items.filter(i => tierOf(i.file) === 2);
  const links = graph ?? referenceGraph(core.map(i => i.file));
  const groups = [...components(core, links), ...components(tail)].map(group => ({
    group, tier: Math.min(...group.map(i => tierOf(i.file))) as Tier,
    deleted: Number(group.every(i => i.file.deleted)),
  })).sort((a, b) => a.tier - b.tier || a.deleted - b.deleted);
  return ([0, 1, 2] as const).flatMap(tier => {
    const batches = groups.filter(g => g.tier === tier).map(g => g.group);
    return pack(batches, tier, tier === 2 ? 50 : 9, shardBytes(tier));
  }).flatMap(splitLarge);
}

function restorePlan(plan: SavedPlan | undefined, rest: SizedDiff[]) {
  if (!plan || ![plan.clean, plan.minor, plan.suspects, plan.shards].every(Array.isArray)) return;
  const pending = new Map(rest.map(item => [item.file.path, item])), shards: Shard[] = [];
  if (plan.clean.some(p => !pending.delete(p)) || plan.suspects.some(s => !Array.isArray(s) || s.length !== 2 || !pending.has(s[0]) || typeof s[1] !== 'string')) return;
  const suspects = new Map(plan.suspects), minor = new Set(plan.minor);
  if (suspects.size !== plan.suspects.length || minor.size !== plan.minor.length || plan.minor.some(p => !suspects.has(p))) return;
  let pages: Shard[] = [];
  for (const bin of plan.shards) {
    if (!bin || ![0, 1, 2].includes(bin.tier) || !Array.isArray(bin.files) || !bin.files.length) return;
    if (!pages.length) {
      const items = bin.files.map(ref => pending.get(ref?.path)!);
      if (bin.files.some(ref => !pending.delete(ref?.path))) return;
      const bytes = items.reduce((n, item) => n + item.bytes, 0);
      if (items.length > 1 && bytes > shardBytes(bin.tier)) return;
      pages = splitLarge({ files: items.map(i => i.file), bytes, tier: bin.tier });
    }
    const shard = pages.shift();
    if (!shard || shard.tier !== bin.tier || shard.files.length !== bin.files.length || shard.files.some(({ path, fragment, lines }, i) =>
      path !== bin.files[i]?.path || fragment?.offset !== bin.files[i].offset || (fragment && lines.length) !== bin.files[i].len)) return;
    shards.push(shard);
  }
  if (!pending.size && !pages.length) return { clean: new Set(plan.clean), suspects, minor, shards };
}

const unitId = (lane: string, files: FileDiff[]) => lane + '-' + hash(JSON.stringify(files.map(f => [f.path, f.fragment?.offset])));
const checked = (path: string): FileCoverage => ({ path, status: 'checked' });
const light = (f: FileDiff) => riskTier(f.path) === 2;

export async function executeShardedReview(
  source: SourceView, model: ModelClient, options: ReviewOptions,
  emit?: (event: ReviewEvent) => void, external?: AbortSignal,
  prepared?: { started: number; signal: AbortSignal; files: FileDiff[]; shards?: Shard[]; focus?: Focus },
): Promise<ReviewResult> {
  const started = prepared?.started ?? Date.now();
  const { maxDurationMs, valid } = reviewBudget(options);
  if (!valid) return runSingleReview(source, model, { ...options, shard: false }, emit, external);
  const deadline = maxDurationMs === undefined ? Infinity : started + maxDurationMs;
  const signal = prepared?.signal ?? reviewSignal(external, maxDurationMs);
  const interrupted = () => signal.aborted || Date.now() >= deadline;
  const event = (value: ReviewEvent) => emit?.(redactPayload(value, [], true));
  const focus = prepared?.focus, prior = options.reReview, usage = emptyUsage(), en = options.lang === 'en';
  const ledger: Ledger = new Map(), delivered: Ledger = new Map(), drafts: ResolutionDraft[] = [];
  const covered = new Map<string, FileCoverage>(), limitations = new Set(source.limitations), summaries = new Set<string>();
  const results = new Map<number, Unit>();
  let files = prepared?.files ?? [], fpPaths: string[] = [], shards: Shard[] = [], findings: Finding[] = [], deletions: Deletions = [];
  let checkpoint: ReturnType<typeof openCheckpoint>, fatal = false, budgetGap = false, completed = 0;
  const totalBudget = options.maxTokens ?? Infinity;
  let totalSpent = 0, inFlightReserved = 0, dedupHits = 0;
  async function schedule(batches: Shard[], concurrency: number, task: (batch: Shard, index: number, limit: number) => Promise<number>, screening = false) {
    const remaining = Math.max(0, totalBudget - totalSpent);
    const slots = Math.min(concurrency, batches.length, Math.max(1, Math.floor(remaining / (screening ? 80_000 : 125_000))));
    let cursor = 0, active = 0;
    const waiters = new Set<() => void>();
    const wakeWorkers = () => {
      for (const wake of waiters) wake();
      waiters.clear();
    };
    const worker = async (workerIndex: number) => {
      if (!screening && workerIndex && !options.resume) await delay(workerIndex * 100, undefined, { signal }).catch(() => {});
      while (cursor < batches.length && !interrupted() && !fatal) {
        const available = Math.max(0, totalBudget - totalSpent - inFlightReserved);
        if (available === 0) {
          if (active > 0) {
            await new Promise<void>(resolve => waiters.add(resolve));
            continue;
          }
          if (!options.resume || !checkpoint) {
            budgetGap = true;
            return;
          }
        }
        const shard = batches[cursor];
        const cap = screening ? 80_000 : shard.files.length >= 12 || shard.bytes > 50_000 ? 800_000 : 600_000;
        const pendingSlots = Math.min(slots - active, batches.length - cursor);
        const reserved = Math.min(cap, Math.ceil(available / pendingSlots));
        let spent = 0;
        active++;
        inFlightReserved += reserved;
        try {
          spent = await task(shard, cursor++, reserved);
        } catch (error) {
          fatal = true;
          limitations.add(toolError(error));
        } finally {
          inFlightReserved -= reserved;
          totalSpent += spent;
          active--;
          wakeWorkers();
        }
      }
    };
    signal.addEventListener('abort', wakeWorkers, { once: true });
    try {
      await Promise.all(Array.from({ length: slots }, (_, i) => worker(i)));
      if (totalSpent > totalBudget) budgetGap = true;
    } finally {
      signal.removeEventListener('abort', wakeWorkers);
    }
  }
  const cache = new Map<string, Promise<string>>();
  const credentialPaths = new Set(prior?.priorFindings.filter(p => p.category === 'secret_leak').map(p => p.impactAnchor.path));
  const read: SourceView['read'] = (path, side, sig) => {
    if (side !== 'head' || !credentialPaths.has(path)) return source.read(path, side, sig);
    if (!cache.has(path)) cache.set(path, source.read(path, side, sig));
    return cache.get(path)!;
  };
  try {
    files = prepared?.files ?? await source.diff(signal);
    for (const f of files) if (f.oldPath && credentialPaths.has(f.oldPath)) credentialPaths.add(f.path);
    const { items } = sizeCheckedDiffs(files);
    if (!prepared?.shards && options.resume) checkpoint = openCheckpoint(focus?.all ?? files, options);
    const savedPlan = checkpoint?.get<SavedPlan>('plan-v2');
    if (!savedPlan && !prepared?.shards && items.length <= 18 && !items.some(i => light(i.file))
      && ((!options.shard && items.length === 1) || planShards(items).length <= 1)) {
      return runSingleReview(source, model, { ...options, shard: false }, emit, external, { focus, precomputedFiles: files, started, sharedSignal: signal });
    }
    findings = localFindings(focus?.all ?? files, ledger);
    signal.throwIfAborted();
    checkpoint ??= openCheckpoint(focus?.all ?? files, options);
    fpPaths = await source.listFingerprintPaths(signal);
    event({ stage: 'fingerprint', detail: fingerprint(fpPaths) });
    const priorPaths = new Set(prior?.priorFindings.concat(prior.overflowPrior ?? []).flatMap(p => [p.triggerAnchor.path, p.impactAnchor.path]));
    const promoted = new Set<string>();
    const bulk = items.length > 25 && !prepared?.shards;
    for (const { file: { path, oldPath } } of items) {
      if (oldPath && priorPaths.has(oldPath)) priorPaths.add(path);
      if (options.deep && riskTier(path) === 2 && /\.(?:[cm]?[jt]sx?|kts?|java|swift|go|py|rs|rb|php|cs|cpp|cc|[ch]|scala|dart|vue|svelte|mm?)$/i.test(path)) promoted.add(path);
      if (!testOrDoc(path)) continue;
      if (options.deep || priorPaths.has(path) || (oldPath && !testOrDoc(oldPath))) promoted.add(path);
      else if (bulk) covered.set(path, checked(path));
    }
    const local = covered.size;
    if (local) summaries.add(en ? `Local secret scan cleared ${local} test/doc file(s).` : `本地密钥扫描核销 ${local} 个测试/文档文件。`);
    const removed = items.filter(({ file: f }) => sourceDeletion(f) && riskTier(f.path) !== 0 && !covered.has(f.path)).map(i => i.file);
    if (removed.length) {
      const id = unitId('static-r3', removed);
      const saved = checkpoint?.get<{ deletions: Deletions }>(id);
      deletions = saved?.deletions ?? await findDeletedSymbolRefs(removed, source, signal);
      for (const deletion of deletions) if (bulk && deletion.verifiedClean && !options.deep && !priorPaths.has(deletion.path)) covered.set(deletion.path, checked(deletion.path));
      for (const d of deletions) if (!covered.has(d.path) && (bulk || d.danglingRefs.length)) promoted.add(d.path);
      if (!saved) checkpoint?.save(id, { deletions, coverage: [...covered.values()], usage: emptyUsage(), findings: [], summary: '', evidenceEntries: [] });
    }
    const cleared = covered.size - local;
    if (cleared) summaries.add(en ? `Static checks cleared ${cleared} deletion(s).` : `本地静态检查核销 ${cleared} 个删除文件。`);
    const rest = items.filter(i => !covered.has(i.file.path));
    const core = rest.filter(i => !light(i.file) || promoted.has(i.file.path)).map(i => i.file);
    const active = rest.filter(({ file }) => !file.deleted && riskTier(file.path) === 1);
    const { shards: frozen, clean = new Set<string>(), suspects = new Map<string, string>(), minor = new Set<string>() } = restorePlan(savedPlan, rest) ?? {};
    const lightMinor = active.length > 100 ? minor : new Set<string>();
    const screening = active.length > 40 && !options.deep && !prepared?.shards;
    if (screening && !frozen) {
      const candidates = active.filter(i => !priorPaths.has(i.file.path) && i.bytes <= 70_000 && !highRisk(i.file));
      const batches = pack(components(candidates), 1, 25, 70_000);
      await schedule(batches, 8, async ({ files }, _, limit) => {
        const id = unitId('screen', files);
        let decision = checkpoint?.get<{ decision: Decision }>(id)?.decision, spent = 0;
        if (!decision && limit > 0) {
          const response = await screen(files, model, options, signal, limit);
          mergeUsage(usage, response.usage);
          spent = response.spent;
          decision = response.decision;
          if (decision) checkpoint?.save(id, { decision, coverage: decision.clean.map(checked), usage: response.usage, findings: [], summary: '', evidenceEntries: [] });
        }
        if (decision) {
          for (const path of decision.clean) clean.add(path);
          for (const { path, reason, severity } of decision.suspects) {
            suspects.set(path, reason);
            if (severity === 'minor') minor.add(path);
          }
        }
        return spent;
      }, true);
      if (suspects.size > lightMinor.size && clean.size) {
        const direct = referenceGraph(core, true);
        for (const path of suspects.keys()) if (!lightMinor.has(path)) for (const neighbor of direct.get(path) ?? []) clean.delete(neighbor);
      }
    }
    if (screening) {
      for (const path of clean) covered.set(path, checked(path));
      summaries.add(en ? `Fast screening cleared ${clean.size} file(s).` : `快速批筛核销 ${clean.size} 个文件。`);
    }
    const graph = referenceGraph(core.filter(f => !clean.has(f.path) && !lightMinor.has(f.path)));
    shards = prepared?.shards ?? frozen ?? planShards(rest.filter(i => !clean.has(i.file.path)), graph, promoted, lightMinor);
    if (!prepared?.shards && !frozen && !interrupted() && !fatal) checkpoint?.save('plan-v2', {
      clean: [...clean], minor: [...minor], suspects: [...suspects],
      shards: shards.map(({ tier, files }) => ({ tier, files: files.map(({ path, fragment, lines }) => ({ path, offset: fragment?.offset, len: fragment && lines.length })) })),
    } satisfies SavedPlan);
    event({ stage: 'diff', detail: { shards: shards.length, files: files.map(({ path, status }) => ({ path, status })), localFindings: findings.length } });
    const broadcast = new Set<string>();
    const siblings = bulk ? rest.map(i => i.file.path) : files.map(f => f.path);
    const danglingPaths = new Set(deletions.filter(d => d.danglingRefs.length).map(d => d.path));
    const blockerSuspectPaths = new Set([...suspects.keys()].filter(p => !minor.has(p)));
    const owners = new Map(shards.flatMap((shard, i) => shard.files.map(f => [f.path, i] as const)));
    for (const [i, shard] of shards.entries()) for (const f of shard.files) if (f.oldPath && !owners.has(f.oldPath)) owners.set(f.oldPath, i);
    await schedule(shards, 8, async ({ files: subset, tier }, index, limit) => {
      const id = unitId(tier === 2 ? 'light-r3' : 'deep', subset);
      let unit = checkpoint?.get<Unit>(id), spent = 0;
      const prefix = `S${index + 1}-`;
      const reused = !!unit;
      if (unit) unit.result.usage = emptyUsage();
      else {
        if (!limit) { budgetGap = true; return 0; }
        const paths = new Set(subset.map(f => f.path));
        const neighbors = new Set(subset.flatMap(f => [...(graph.get(f.path) ?? [])]));
        const siblingPaths = tier === 2 && bulk ? [] : [...new Set([...neighbors, ...siblings])].filter(p => !paths.has(p)).slice(0, 200).map(p => redactText(sanitizeOutbound(p)));
        const priorFindings = prior?.priorFindings.filter(p => (owners.get(p.triggerAnchor.path) ?? owners.get(p.impactAnchor.path) ?? 0) === index);
        const reReview = prior ? { ...prior, priorFindings: priorFindings! } : undefined;
        const route: ReviewRoute = tier === 2
          ? { tier: 'fast', reason: 'tier2_only', override: routeForLightShard(options.routing) }
          : selectReviewRoute(subset, { ...options, reReview }, danglingPaths, blockerSuspectPaths);
        const shardSource: SourceView = { ...source, limitations: [], read, diff: async () => subset, checkFreshness: async () => true };
        const shardEmit = (ev: ReviewEvent) => {
          const detail = ev.detail as Record<string, unknown>;
          if (ev.stage === 'final') {
            if (typeof detail.dedupHits === 'number') dedupHits += detail.dedupHits;
            return;
          }
          if (ev.stage === 'diff') {
            if (detail.contextSlices) event({ stage: 'diff', detail: { shard: index + 1, contextSlices: detail.contextSlices } });
            return;
          }
          if (!['route', 'turn', 'tool', 'verifier'].includes(ev.stage)) return;
          event({ stage: ev.stage, detail: { ...detail, shard: index + 1, ...(typeof detail.evidenceId === 'string' && { evidenceId: prefix + detail.evidenceId }) } });
        };
        let answers: ResolutionDraft[] | undefined, sent: [string, Evidence][] | undefined;
        const result = await runSingleReview(shardSource, model, { ...options, shard: false,
          ...(tier === 2 && bulk && { context: [lightReview, options.context].filter(Boolean).join('\n') }),
          maxDurationMs: maxDurationMs === undefined ? undefined : Math.max(1, deadline - Date.now()),
          reReview }, shardEmit, signal, {
          route, skipLocal: true, precomputedFiles: subset, allDiffFiles: focus?.all ?? files, precomputedFingerprintPaths: fpPaths,
          shardLimit: limit, sharedBudget: options.maxTokens !== undefined, singleShotNoTools: tier === 2, forceReview: tier !== 2, siblingPaths,
          danglingRefs: deletions.filter(d => paths.has(d.path)).flatMap(d => d.danglingRefs),
          suspects: subset.filter(f => suspects.has(f.path)).map(f => ({ path: f.path, reason: suspects.get(f.path)! })),
          capture: prior ? (drafts, ledger) => { answers = drafts.filter(d => priorFindings?.some(p => p.id === d.prevId)); sent = [...ledger]; } : undefined,
          onSpent: amount => { spent = amount; },
        });
        unit = { result, evidenceEntries: [...evidenceFor(result)], drafts: answers, sent };
        results.set(index, unit);
        if (result.status === 'COMPLETE') checkpoint?.save(id, unit);
      }
      results.set(index, unit);
      const fresh = [...(completed ? [] : findings), ...(reused ? [] : unit.result.findings)].filter(f => {
        if (f.status !== 'verified' || f.severity === 'P2' || broadcast.has(f.id)) return false;
        broadcast.add(f.id);
        return true;
      });
      event({ stage: 'shard', detail: { shard: index + 1, total: shards.length, completed: ++completed, status: unit.result.status,
        verifiedFindings: fresh
          .map(f => ({ severity: f.severity, title: f.title, path: f.impactAnchor.path, line: f.impactAnchor.startLine })) } });
      return spent;
    });
  } catch (error) { fatal = !interrupted(); if (fatal) limitations.add(toolError(error)); }

  const acceptedRows = new Map<string, number>();
  for (const [index, unit] of [...results].sort(([a], [b]) => a - b)) {
    const prefix = `S${index + 1}-`, remap = (id: string) => prefix + id;
    for (const [id, entry] of unit.evidenceEntries) ledger.set(remap(id), entry);
    for (const [id, entry] of unit.sent ?? []) delivered.set(remap(id), entry);
    for (const answer of unit.drafts ?? []) drafts.push({ ...answer, evidenceIds: answer.evidenceIds.map(remap) });
    const res = unit.result;
    for (const f of res.findings) findings.push({ ...f, evidenceIds: f.evidenceIds.map(remap), guardCheck: { ...f.guardCheck, evidenceIds: f.guardCheck.evidenceIds.map(remap) } });
    const [first] = shards[index].files;
    if (first.fragment) {
      if (res.status === 'COMPLETE' && res.coverage[0]?.status === 'checked') {
        const n = (acceptedRows.get(first.path) ?? 0) + first.lines.length;
        acceptedRows.set(first.path, n);
        if (n === first.fragment.total) covered.set(first.path, checked(first.path));
      }
    } else for (const cov of res.coverage) covered.set(cov.path, cov);
    mergeUsage(usage, res.usage);
    if (res.summary.trim()) summaries.add(res.summary.trim());
    for (const limitation of res.limitations) limitations.add(limitation);
  }
  const coverage: FileCoverage[] = files.map(({ path, status }) => covered.get(path) ?? { path, status: status === 'checked' ? 'skipped_budget' : status });
  if (interrupted()) limitations.add('Review interrupted or time budget expired.');
  if (budgetGap) limitations.add(en ? 'Global token budget exhausted.' : '全局 Token 预算已耗尽。');
  if (coverage.some(hasCoverageGap)) limitations.add('Some changed files were unavailable for full review.');
  const failed = (fatal && !results.size) || (shards.length && results.size === shards.length && [...results.values()].every(u => u.result.status === 'FAILED'));
  let status: ReviewResult['status'] = failed ? 'FAILED' : interrupted() || fatal || budgetGap || coverage.some(hasCoverageGap)
    || [...results.values()].some(u => u.result.status !== 'COMPLETE') ? 'PARTIAL' : 'COMPLETE';
  const headKeys = prior && await inspectPriorSecrets({ ...source, read }, prior.priorFindings, focus?.all ?? files, coverage, signal);
  try {
    if (!await source.checkFreshness(AbortSignal.any([signal, AbortSignal.timeout(30_000)]))) {
      status = 'STALE';
      limitations.add('Workspace changed during review.');
    }
  } catch {
    if (status !== 'FAILED') status = 'PARTIAL';
    limitations.add('Could not confirm workspace freshness.');
  }
  const unique = deduplicate(findings);
  const blocked = unique.some(f => f.status === 'verified' && (f.severity === 'P0' || f.severity === 'P1' && options.failOn === 'p1'));
  const raw: ReviewResult = { status, exitCode: status === 'COMPLETE' ? (blocked ? 1 : 0) : status === 'FAILED' ? 3 : 2,
    findings: unique, summary: [...summaries].join(en ? '; ' : '；'), coverage, limitations: [...limitations], usage, ...(shards.length && { shards: shards.length }) };
  finishReReview(raw, options, focus?.all ?? files, drafts, delivered, focus?.carried, headLookup(source, fpPaths), source.isExcluded?.bind(source), headKeys);
  const result = redactReview(raw, prior);
  registerEvidence(result, ledger);
  checkpoint?.finish(result);
  event({ stage: 'final', detail: { status: result.status, exitCode: result.exitCode, shards: shards.length, coverage: raw.coverage, limitations: raw.limitations, dedupHits } });
  return result;
}

export const shardedReview: ReviewFn = (source, model, options, emit, external) =>
  executeShardedReview(source, model, { ...options, shard: true }, emit, external);
