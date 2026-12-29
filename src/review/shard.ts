import { setTimeout as delay } from 'node:timers/promises';
import { hasCoverageGap, type FileCoverage, type FileDiff, type Finding, type ModelClient, type ReviewEvent, type ReviewFn, type ReviewOptions, type ReviewResult, type SourceView } from '../types.js';
import { emptyUsage } from '../llm/deepseek.js';
import { renderDiff } from '../repo/diff.js';
import { redactPayload, redactText, sanitizeOutbound } from '../security/guard.js';
import { evidenceFor, registerEvidence, riskTier, runSingleReview, type Focus } from './loop.js';
import { finishReReview, headLookup, inspectPriorSecrets, redactReview, type ResolutionDraft } from './rereview.js';
import { fingerprint } from './prompt.js';
import { mergeUsage } from './protocol.js';
import { toolError, type Ledger } from './tools.js';
import { deduplicate, localFindings } from './verify.js';

const MAX_SHARD_FILES = 18, MAX_SHARD_BYTES = 95_000, CONCURRENCY = 3, MAX_SHARDS = 18;
export const exceedsShardThreshold = (count: number, bytes: number): boolean => count > MAX_SHARD_FILES || bytes > 100_000;
export type SizedDiff = { file: FileDiff; bytes: number };
const moduleKey = (path: string): string => {
  const parts = path.split('/');
  return parts.length <= 1 ? '.' : parts.length === 2 ? parts[0] : `${parts[0]}/${parts[1]}`;
};

export function sizeCheckedDiffs(files: readonly FileDiff[]): { items: SizedDiff[]; totalBytes: number } {
  let totalBytes = 0;
  const items: SizedDiff[] = [];
  for (const file of files) {
    if (file.status !== 'checked') continue;
    const bytes = Buffer.byteLength(redactText(renderDiff(file)));
    totalBytes += bytes;
    items.push({ file, bytes });
  }
  return { items, totalBytes };
}

function tailKey(path: string): string {
  const normalized = path.replace(/(^|\/)(?:[^/]+\.lproj|values(?:-[^/]+)?)\/(?=[^/]+$)/i, '$1');
  return normalized === path ? moduleKey(path) : normalized;
}
type Bin = { files: FileDiff[]; bytes: number };

function groupByPath(items: SizedDiff[], keyFor: (path: string) => string): SizedDiff[][] {
  const groups = new Map<string, SizedDiff[]>();
  for (const item of items) {
    const key = keyFor(item.file.path);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

function packShards(first: SizedDiff[], groups: SizedDiff[][], limit = Infinity): Bin[] {
  const bins: Bin[] = [];
  const put = (bin: Bin, item: SizedDiff) => { bin.files.push(item.file); bin.bytes += item.bytes; };
  for (const item of first) {
    const last = bins.at(-1);
    if (!last || last.files.length >= MAX_SHARD_FILES || last.bytes + item.bytes > MAX_SHARD_BYTES) {
      if (bins.length === limit) break;
      bins.push({ files: [], bytes: 0 });
    }
    put(bins.at(-1)!, item);
  }
  for (const group of groups) {
    const groupBytes = group.reduce((sum, item) => sum + item.bytes, 0);
    if (group.length <= MAX_SHARD_FILES && groupBytes <= MAX_SHARD_BYTES) {
      const candidate = bins
        .filter(bin => bin.files.length + group.length <= MAX_SHARD_FILES && bin.bytes + groupBytes <= MAX_SHARD_BYTES)
        .sort((a, b) => a.bytes - b.bytes || a.files.length - b.files.length)[0];
      const target = candidate ?? (bins.push({ files: [], bytes: 0 }), bins.at(-1)!);
      for (const item of group) put(target, item);
      continue;
    }
    const groupCap = Math.min(MAX_SHARD_FILES, Math.ceil(group.length / Math.max(1, Math.ceil(group.length / MAX_SHARD_FILES))));
    let current: Bin | undefined;
    for (const item of group) {
      if (!current || current.files.length >= groupCap || (current.files.length > 0 && current.bytes + item.bytes > MAX_SHARD_BYTES)) {
        current = { files: [], bytes: 0 };
        bins.push(current);
      }
      put(current, item);
    }
  }
  return bins;
}

export function planShards(items: readonly SizedDiff[]): FileDiff[][] {
  const tiers: [SizedDiff[], SizedDiff[], SizedDiff[]] = [[], [], []];
  for (const item of items) tiers[riskTier(item.file.path)].push(item);
  const [hot, code, tail] = tiers;
  let codeBins = packShards(hot, groupByPath(code, moduleKey));
  // Repack in risk order if code alone exceeds the shard budget.
  if (codeBins.length > MAX_SHARDS) codeBins = packShards([...hot, ...code], [], MAX_SHARDS);
  const tailBins = packShards([], groupByPath(tail, tailKey));
  return [...codeBins, ...tailBins.slice(0, MAX_SHARDS - codeBins.length)].map(bin => bin.files);
}

function failResult(
  error: unknown, external: AbortSignal | undefined, deadline: number, source: SourceView,
  event: (ev: ReviewEvent) => void, ledger: Ledger, options: ReviewOptions, files?: FileDiff[], focus?: Focus,
  findings: Finding[] = [], coverage: FileCoverage[] = [], shards?: number,
): ReviewResult {
  const interrupted = external?.aborted || Date.now() >= deadline
    || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
  const status: ReviewResult['status'] = interrupted ? 'PARTIAL' : 'FAILED';
  const exitCode: ReviewResult['exitCode'] = status === 'FAILED' ? 3 : 2;
  const limitations = [...source.limitations, interrupted ? 'Review interrupted or time budget expired.' : toolError(error)];
  const raw: ReviewResult = { status, exitCode, findings, summary: '', coverage, limitations, usage: emptyUsage(), ...(shards ? { shards } : {}) };
  finishReReview(raw, options, focus?.all ?? files, [], new Map(), focus?.carried, headLookup(source), source.isExcluded?.bind(source));
  const result = redactReview(raw, options.reReview);
  registerEvidence(result, ledger);
  event({ stage: 'final', detail: { status, exitCode, ...(shards ? { shards } : {}), coverage, limitations } });
  return result;
}

export async function executeShardedReview(
  source: SourceView, model: ModelClient, options: ReviewOptions,
  emit: ((event: ReviewEvent) => void) | undefined, external: AbortSignal | undefined,
  prepared?: { started: number; signal: AbortSignal; files: FileDiff[]; shards: FileDiff[][]; focus?: Focus },
): Promise<ReviewResult> {
  const started = prepared?.started ?? Date.now();
  const { maxSteps = 12, maxTokens = 200_000, maxDurationMs = 180_000, failOn = 'p0' } = options;
  if (![maxSteps, maxTokens, maxDurationMs].every(n => Number.isSafeInteger(n) && n > 0) || maxDurationMs > 2 ** 31 - 1) {
    return runSingleReview(source, model, { ...options, shard: false }, emit, external);
  }
  let deadline = started + maxDurationMs;
  const deadlineSignal = () => {
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    return external ? AbortSignal.any([external, timeout]) : timeout;
  };
  let signal = prepared?.signal ?? deadlineSignal();
  const event = (value: ReviewEvent) => emit?.(redactPayload(value, [], true));

  let files: FileDiff[], shards: FileDiff[][];
  try {
    signal.throwIfAborted();
    files = prepared?.files ?? await source.diff(signal);
    shards = prepared?.shards ?? planShards(sizeCheckedDiffs(files).items);
  } catch (error) { return failResult(error, external, deadline, source, event, new Map(), options); }
  if (shards.length <= 1) {
    return runSingleReview(source, model, { ...options, shard: false }, emit, external, { precomputedFiles: files, started, sharedSignal: signal });
  }

  if (signal.aborted) return failResult(signal.reason, external, deadline, source, event, new Map(), options, files, prepared?.focus);
  const capped = shards.flat().length < files.filter(file => file.status === 'checked').length;
  const shardDurationMs = options.maxDurationMs ?? 300_000;
  if (options.maxDurationMs === undefined) {
    const effectiveDurationMs = Math.min(1_200_000, Math.max(shardDurationMs, Math.ceil(shards.length / CONCURRENCY) * shardDurationMs));
    deadline = started + effectiveDurationMs;
    signal = deadlineSignal();
  }

  const mergedLedger: Ledger = new Map();
  const focus = prepared?.focus, prior = options.reReview;
  const globalLocal = localFindings(focus?.all ?? files, mergedLedger);
  const drafts: ResolutionDraft[] = [], delivered: Ledger = new Map();
  const owners = new Map(prior ? shards.flatMap((shard, i) => shard.map(f => [f.path, i] as const)) : []);
  let fpPaths: string[];
  try {
    fpPaths = await source.listFingerprintPaths(signal);
  } catch (error) {
    const cov = files.map(({ path, status: st }) => ({ path, status: st === 'checked' ? 'skipped_budget' as const : st }));
    return failResult(error, external, deadline, source, event, mergedLedger, options, files, focus, deduplicate(globalLocal), cov, shards.length);
  }

  event({ stage: 'fingerprint', detail: fingerprint(fpPaths) });
  event({ stage: 'diff', detail: { shards: shards.length, files: files.map(({ path, status }) => ({ path, status })), localFindings: globalLocal.length } });

  const shardResults = new Array<ReviewResult>(shards.length);
  let cursor = 0;
  const runWorker = async (workerIndex: number) => {
    if (workerIndex && !signal.aborted) await delay(workerIndex * 300, undefined, { signal }).catch(() => undefined);
    while (cursor < shards.length) {
      const index = cursor++;
      const shardFiles = shards[index];
      const shardStarted = Date.now();
      const remainingMs = deadline - shardStarted;
      if (signal.aborted || remainingMs <= 0) {
        shardResults[index] = {
          status: 'PARTIAL', exitCode: 2, findings: [], summary: '',
          coverage: shardFiles.map(f => ({ path: f.path, status: 'skipped_budget' })),
          limitations: ['Review interrupted or time budget expired.'], usage: emptyUsage(),
        };
        continue;
      }
      const shardPaths = new Set(shardFiles.map(f => f.path));
      const siblingPaths = files.filter(f => !shardPaths.has(f.path)).slice(0, 80).map(f => redactText(sanitizeOutbound(f.path)));
      const shardSource: SourceView = {
        limitations: [], diff: async () => shardFiles,
        read: (path, side, sig) => source.read(path, side, sig),
        search: (query, prefix, sig, opts) => source.search(query, prefix, sig, opts),
        listFingerprintPaths: async () => fpPaths, checkFreshness: async () => true,
      };
      const prefix = `S${index + 1}-`;
      const shardEmit = emit ? (ev: ReviewEvent) => {
        if (ev.stage !== 'turn' && ev.stage !== 'tool' && ev.stage !== 'verifier') return;
        const base: Record<string, unknown> = ev.detail && typeof ev.detail === 'object'
          ? { ...(ev.detail as Record<string, unknown>) } : { value: ev.detail };
        if (ev.stage === 'tool' && typeof base.evidenceId === 'string') base.evidenceId = prefix + base.evidenceId;
        event({ stage: ev.stage, detail: { shard: index + 1, ...base } });
      } : undefined;
      const priorFindings = prior?.priorFindings.filter(p => (owners.get(p.triggerAnchor.path) ?? owners.get(p.impactAnchor.path) ?? 0) === index);
      const capture = (answers: ResolutionDraft[], sent: Ledger) => {
        for (const [id, entry] of sent) delivered.set(prefix + id, entry);
        for (const answer of answers) if (priorFindings?.some(p => p.id === answer.prevId))
          drafts.push({ ...answer, evidenceIds: answer.evidenceIds.map(id => prefix + id) });
      };
      const shardBytes = sizeCheckedDiffs(shardFiles).totalBytes;
      const shardTokens = options.maxTokens ?? (shardFiles.length >= 12 || shardBytes > 50_000 ? 320_000 : maxTokens);
      shardResults[index] = await runSingleReview(
        shardSource, model, { ...options, ...(prior && { reReview: { ...prior, priorFindings: priorFindings! } }),
          maxTokens: shardTokens, maxDurationMs: Math.min(shardDurationMs, remainingMs), shard: false },
        shardEmit, signal, { started: shardStarted, capture: prior ? capture : undefined, skipLocal: true, siblingPaths,
          precomputedFiles: shardFiles, allDiffFiles: focus?.all ?? files, precomputedFingerprintPaths: fpPaths },
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, shards.length) }, (_, index) => runWorker(index)));

  const remappedFindings: Finding[] = [], summaries: string[] = [];
  const shardCoverage = new Map<string, FileCoverage>(), limitationSet = new Set<string>(source.limitations);
  if (capped) limitationSet.add(`Automatic sharding stopped at ${MAX_SHARDS} shards. Lower-priority files were skipped.`);
  const usage = emptyUsage();
  for (let i = 0; i < shards.length; i++) {
    const res = shardResults[i], prefix = `S${i + 1}-`;
    for (const [id, entry] of evidenceFor(res)) mergedLedger.set(prefix + id, entry);
    for (const finding of res.findings) {
      remappedFindings.push({
        ...finding, evidenceIds: finding.evidenceIds.map(id => prefix + id),
        guardCheck: { ...finding.guardCheck, evidenceIds: finding.guardCheck.evidenceIds.map(id => prefix + id) },
      });
    }
    for (const cov of res.coverage) shardCoverage.set(cov.path, cov);
    mergeUsage(usage, res.usage);
    const cleanSummary = res.summary.trim();
    if (cleanSummary && !summaries.includes(cleanSummary)) summaries.push(cleanSummary);
    for (const lim of res.limitations) limitationSet.add(lim);
  }

  const coverage: FileCoverage[] = files.map(file => file.status === 'checked'
    ? (shardCoverage.get(file.path) ?? { path: file.path, status: 'skipped_budget' }) : { path: file.path, status: file.status });
  if (coverage.some(hasCoverageGap)) limitationSet.add('Some changed files were unavailable for full review.');
  let status: ReviewResult['status'] = shardResults.some(r => r.status === 'FAILED') ? 'FAILED'
    : (shardResults.some(r => r.status !== 'COMPLETE') || coverage.some(hasCoverageGap)) ? 'PARTIAL' : 'COMPLETE';
  const headKeys = prior && await inspectPriorSecrets(source, prior.priorFindings, focus?.all ?? files, coverage, signal);
  try {
    if (!await source.checkFreshness(AbortSignal.any([signal, AbortSignal.timeout(5000)]))) {
      status = 'STALE';
      limitationSet.add('Workspace changed during review.');
    }
  } catch {
    if (status !== 'FAILED') status = 'PARTIAL';
    limitationSet.add('Could not confirm workspace freshness.');
  }

  const unique = deduplicate([...globalLocal, ...remappedFindings]);
  const limitations = [...limitationSet], summary = summaries.join(options.lang === 'en' ? '; ' : '；').slice(0, 3000);
  const blocked = unique.some(item => item.status === 'verified' && (item.severity === 'P0' || (item.severity === 'P1' && failOn === 'p1')));
  const exitCode: ReviewResult['exitCode'] = status === 'COMPLETE' ? (blocked ? 1 : 0) : status === 'FAILED' ? 3 : 2;
  const raw: ReviewResult = { status, exitCode, findings: unique, summary, coverage, limitations, usage, shards: shards.length };
  finishReReview(raw, options, focus?.all ?? files, drafts, delivered, focus?.carried, headLookup(source, fpPaths), source.isExcluded?.bind(source), headKeys);
  const result = redactReview(raw, prior);
  registerEvidence(result, mergedLedger);
  event({ stage: 'final', detail: { status: result.status, exitCode: result.exitCode, shards: shards.length, coverage: raw.coverage, limitations } });
  return result;
}

export const shardedReview: ReviewFn = (source, model, options, emit, external) =>
  executeShardedReview(source, model, { ...options, shard: true }, emit, external);
