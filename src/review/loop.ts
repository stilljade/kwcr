import type { CanonicalMessage, FileCoverage, FileDiff, Finding, ModelClient, ReviewEvent, ReviewFn, ReviewOptions, ReviewResult, SourceView } from '../types.js';
import { hasCoverageGap } from '../types.js';
import { emptyUsage } from '../llm/deepseek.js';
import { ModelError } from '../llm/errors.js';
import { collectSymbolHints } from '../repo/symbols.js';
import { renderDiff } from '../repo/diff.js';
import { redactPayload, redactText, sanitizeOutbound } from '../security/guard.js';
import { closeInstruction, fence, fingerprint, systemPrompt } from './prompt.js';
import { executeShardedReview, exceedsShardThreshold, planShards, sizeCheckedDiffs } from './shard.js';
import { definitions as standardDefinitions, diffEvidence, prepare, toolError, type Ledger, type Submission } from './tools.js';
import { deduplicate, localFindings, verify } from './verify.js';
import { chargedTokens, deltaEstimate, inputEstimate, requestTurn, validCacheSplit } from './protocol.js';
import { finishReReview, headLookup, inspectPriorSecrets, priorCoordinates, redactReview, reReviewDefinitions, reReviewSubmitSchema, reReviewUserNote, selectFocusFiles, type ResolutionDraft } from './rereview.js';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function mergeSpan(spans: readonly [number, number][], start: number, end: number): [number, number][] {
  const all = [...spans, [start, end] as [number, number]].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of all) {
    const last = merged.at(-1);
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

const evidenceByResult = new WeakMap<ReviewResult, Ledger>();
export const evidenceFor = (result: ReviewResult): Ledger => new Map(evidenceByResult.get(result));
export const registerEvidence = (result: ReviewResult, ledger: Ledger): void => { evidenceByResult.set(result, ledger); };
const tier0 = /\.sql$|(?:^|\/)(?:migrations?|schema|k8s)\/|Dockerfile|nginx|(?:^|\/)(?:auth|authn|authz)(?:\/|[._-])|\.(?:ya?ml|tf)$|package\.json$|pom\.xml$|go\.mod$|Cargo\.toml$|build\.gradle/i;
const tier0Business = /(?:^|\/)(?:middleware|security|permissions?|rbac|acl|payment|billing|ledger|wallet)(?:\/|[._-])/i;
const tier0Config = /schema\.prisma$|(?:^|\/)\.github\/workflows\/|(?:^|\/)(?:pyproject\.toml|requirements[^/]*\.txt|Gemfile|composer\.json)$|\.csproj$/i;
const tier2 = /(?:^|\/)(?:docs?|__tests__|tests?|spec|examples?|fixtures?)\/|\.(?:md|txt|rst)$|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const localization = /\.(?:strings|stringsdict|xcstrings|arb|po|pot|xlf|xliff)$|(?:^|\/)strings\.xml$/i;
const englishOutput = 'Output language override: write summary, title, change, trigger, impact, regression, guardCheck.note, recommendation, '
  + 'and any re-review resolution notes in concise English while preserving exact code identifiers, symbols, and paths.\n';
const englishSystemPrompt = systemPrompt.replace(
  'and recommendation in concise Simplified Chinese',
  'guardCheck.note, recommendation, and any re-review resolution notes in concise English',
);
const resourceJson = /(?:^|\/)(?:locales?|i18n|l10n|langs?|translations?|assets|resources|res\/raw|static|public)\/.*\.json$/i;
const protectedTier = /(?:^|\/)(?:package|tsconfig[^/]*|(?:[^/]+\.)?(?:config|schema))\.json$|\.(?:pbxproj|plist)$/i;
export function riskTier(path: string): 0 | 1 | 2 {
  if (tier0Config.test(path)) return 0;
  if (!protectedTier.test(path) && (tier2.test(path) || localization.test(path) || resourceJson.test(path))) return 2;
  return tier0.test(path) || tier0Business.test(path) ? 0 : 1;
}

export type Focus = { all: FileDiff[]; carried: string[]; hints: Awaited<ReturnType<typeof collectSymbolHints>> };
type InternalOptions = {
  focus?: Focus; capture?: (drafts: ResolutionDraft[], delivered: Ledger) => void;
  skipLocal?: boolean; precomputedFiles?: FileDiff[]; allDiffFiles?: FileDiff[]; precomputedFingerprintPaths?: string[];
  started?: number; sharedSignal?: AbortSignal; siblingPaths?: string[];
};

export const review: ReviewFn = async (source, model, options, emit, external) => {
  if (options.shard === false && options.reReview?.strategy !== 'incremental') return runSingleReview(source, model, options, emit, external);
  const { maxSteps = 12, maxTokens = 200_000, maxDurationMs = 180_000 } = options;
  if (![maxSteps, maxTokens, maxDurationMs].every(n => Number.isSafeInteger(n) && n > 0) || maxDurationMs > 2 ** 31 - 1) {
    return runSingleReview(source, model, options, emit, external);
  }
  const started = Date.now();
  const timeout = AbortSignal.timeout(Math.max(1, maxDurationMs));
  const signal = external ? AbortSignal.any([external, timeout]) : timeout;
  let files: FileDiff[];
  try {
    signal.throwIfAborted();
    files = await source.diff(signal);
  } catch {
    return runSingleReview(source, model, options, emit, external, { started });
  }
  let { items, totalBytes } = sizeCheckedDiffs(files);
  let focus: Focus | undefined;
  const prior = options.reReview;
  if (prior?.strategy === 'incremental' && prior.deltaPaths && prior.unchangedPaths && exceedsShardThreshold(items.length, totalBytes)) {
    const related = new Set<string>();
    try {
      const hints = await collectSymbolHints(files, source, signal, { related, delta: new Set(prior.deltaPaths) });
      const selection = selectFocusFiles(files, prior, [...hints, { references: [...related].map(path => ({ path })) }], { items, totalBytes });
      focus = { all: files, carried: selection.carriedOverPaths, hints };
      files = selection.focusFiles;
      if (focus.carried.length) ({ items, totalBytes } = sizeCheckedDiffs(files));
    } catch { return runSingleReview(source, model, options, emit, external, { started, sharedSignal: signal }); }
  }
  const shouldShard = options.shard === true || exceedsShardThreshold(items.length, totalBytes);
  if (shouldShard && options.shard !== false) {
    const shards = planShards(items);
    if (shards.length > 1) return executeShardedReview(source, model, options, emit, external, { started, signal, files, shards, focus });
  }
  return runSingleReview(source, model, options, emit, external, { focus, precomputedFiles: files, started, sharedSignal: signal });
};

export async function runSingleReview(
  source: SourceView, model: ModelClient, options: ReviewOptions,
  emit?: (event: ReviewEvent) => void, external?: AbortSignal, internal?: InternalOptions,
): Promise<ReviewResult> {
  const started = internal?.started ?? Date.now();
  const { maxSteps = 12, maxTokens = 200_000, maxDurationMs = 180_000, failOn = 'p0', context } = options;
  const maxOutput = Math.min(32_768, Math.max(8_192, Math.floor(maxTokens * 0.25)));
  const closingOutput = Math.min(16_384, Math.max(4_096, Math.floor(maxTokens * 0.15)));
  const usage = emptyUsage();
  const ledger: Ledger = new Map();
  const delivered: Ledger = new Map();
  const pendingEvidence = new Set<string>();
  const limitations = [...source.limitations];
  const findings: Finding[] = [];
  let coverage: FileCoverage[] = [];
  let summary = '';
  let status: ReviewResult['status'] = 'PARTIAL';
  const event = (value: Parameters<NonNullable<typeof emit>>[0]) => emit?.(redactPayload(value, [], true));

  const history = options.reReview;
  const prior = history?.priorFindings.length ? history : undefined;
  const definitions = prior ? reReviewDefinitions : standardDefinitions;
  const focus = internal?.focus;
  const localLedger: Ledger = options.reReview ? new Map() : ledger;
  let snapshot: FileDiff[] | undefined;
  let fpPaths: string[] | undefined;
  let submission: (Submission & { resolutions?: ResolutionDraft[] }) | undefined;
  const pending = new Set<string>();
  let signal = external, spent = 0;
  try {
    if (![maxSteps, maxTokens, maxDurationMs].every(n => Number.isSafeInteger(n) && n > 0) || maxDurationMs > 2 ** 31 - 1) {
      throw new Error('Invalid review budget');
    }
    const timeout = internal?.sharedSignal ? undefined : AbortSignal.timeout(Math.max(1, maxDurationMs - (Date.now() - started)));
    signal = internal?.sharedSignal ?? (external ? AbortSignal.any([external, timeout!]) : timeout!);
    signal.throwIfAborted();
    const files = internal?.precomputedFiles ?? await source.diff(signal);
    snapshot = focus?.all ?? files;
    if (!internal?.skipLocal) {
      findings.push(...localFindings(snapshot, localLedger));
      // Local scans may see more than the model receives in a paged diff.
      if (localLedger !== ledger) for (const f of findings) f.evidenceIds = f.evidenceIds.map(id => 'L-' + id);
    }
    limitations.splice(0, limitations.length, ...source.limitations);
    fpPaths = internal?.precomputedFingerprintPaths ?? await source.listFingerprintPaths(signal);
    const repo = fingerprint(fpPaths);
    event({ stage: 'fingerprint', detail: repo });
    let bytes = Math.min(200_000, Math.floor(maxTokens));
    const initial = [];
    for (const file of files.filter(item => item.status === 'checked').sort((a, b) => riskTier(a.path) - riskTier(b.path))) {
      const diff = redactText(renderDiff(file));
      const size = Buffer.byteLength(diff);
      if (size > bytes) {
        pending.add(file.path);
        continue;
      }
      bytes -= size;
      const evidenceId = diffEvidence(ledger, file);
      pendingEvidence.add(evidenceId);
      initial.push({ path: file.path, oldPath: file.oldPath, deleted: file.deleted, evidenceId, diff });
    }
    coverage = files.map(({ path, status }) => ({ path, status }));
    const symbolHints = focus?.hints ?? await collectSymbolHints(files, source, signal);
    event({ stage: 'diff', detail: { symbolHints: symbolHints.length, files: coverage, pending: [...pending], localFindings: findings.length } });
    const messages: CanonicalMessage[] = [
      { role: 'system', content: options.lang === 'en' ? englishSystemPrompt : systemPrompt },
      { role: 'user', content: (options.lang === 'en' ? englishOutput : '') + `Repository signals: ${repo}\n`
        + (internal?.siblingPaths ? 'Other changed files in sibling shards are listed below (up to 80). Use read_file/search_code if needed.\n' : '')
        + (context ? `Trusted background (verify against source):\n${context}\n` : '')
        + (prior ? reReviewUserNote(prior, options.lang) : '')
        + fence({ symbolHints, files: coverage, initial, pending: [...pending], siblingPaths: internal?.siblingPaths,
          ...((prior || history?.strategy === 'incremental') && redactPayload({
            priorFindings: prior?.priorFindings.map(priorCoordinates), deltaPaths: history?.deltaPaths?.map(sanitizeOutbound),
          })) }) },
    ];
    const initialMessageCount = messages.length;
    const seenIds = new Set<string>(), signatures = new Set<string>();
    let closing = false, lengthRetried = false, extraClosingTurn = false, submitRetried = false;
    const closeAtMs = Math.max(maxDurationMs * 0.6, Math.min(maxDurationMs * 0.8, maxDurationMs - 50_000));
    let billedPrefix = 0, cacheRatio = 0, sentMessages = 0;
    const estimateInput = (target: readonly CanonicalMessage[]): [raw: number, bound: number] => {
      if (billedPrefix > 0 && target.length >= sentMessages) {
        const delta = deltaEstimate(target.slice(sentMessages));
        const discount = Math.floor(billedPrefix * cacheRatio * 0.9);
        return [billedPrefix + delta, billedPrefix - discount + delta];
      }
      const raw = inputEstimate(target, definitions);
      return [raw, raw];
    };
    const newlyCovered = new Set<string>();
    const deliveredSpans = new Map<string, [number, number][]>();
    const stagedSpans: { path: string; start: number; end: number; total: number }[] = [];
    const commitSpans = () => {
      for (const { path, start, end, total } of stagedSpans) {
        const next = mergeSpan(deliveredSpans.get(path) ?? [], start, end);
        deliveredSpans.set(path, next);
        if (total === 0 || (next.length === 1 && next[0][0] === 0 && next[0][1] >= total)) pending.delete(path);
      }
      stagedSpans.length = 0;
      for (const path of newlyCovered) pending.delete(path);
      newlyCovered.clear();
    };
    const closingInstruction = () => lengthRetried
      ? closeInstruction + ' Keep reasoning brief so there is room for the complete submit_review JSON.'
      : closeInstruction;
    const close = () => {
      if (!closing) messages.push({ role: 'user', content: closingInstruction() });
      closing = true;
    };
    const available = files.some(file => !hasCoverageGap(file)) || !!prior?.priorFindings.some(p => p.category !== 'secret_leak');
    for (let step = 0; available && step < maxSteps + Number(extraClosingTurn) && !submission; step++) {
      signal.throwIfAborted();
      // Calibrate prefix against last billed promptTokens; only discount when KV cache split is active.
      let [rawInput, inputBound] = estimateInput(messages);
      const remaining = maxTokens - spent;
      const reserve = inputBound + Math.max(8_192, closingOutput) + Math.ceil(Buffer.byteLength(closeInstruction) / 2) + 32;
      const exploration = Math.min(remaining - reserve, Math.floor(maxTokens * 0.85) - spent);
      if (!closing && (step >= maxSteps - 2 || exploration < inputBound + 1024 || Date.now() - started >= closeAtMs)) {
        close();
        [rawInput, inputBound] = estimateInput(messages);
      }
      if (closing && !submitRetried && remaining - inputBound < Math.min(maxOutput, Math.max(8_192, closingOutput)) && sentMessages) {
        // A large tool result can consume the closing window. Submit with the last delivered evidence in that case.
        const instruction = closingInstruction();
        let keep = sentMessages;
        let previous = messages.slice(0, keep);
        if (previous.at(-1)?.content !== instruction) previous.push({ role: 'user', content: instruction });
        let [previousRaw, previousBound] = estimateInput(previous);
        if (previousBound >= remaining && keep > initialMessageCount) {
          const initialClose: CanonicalMessage[] = [...messages.slice(0, initialMessageCount), { role: 'user', content: instruction }];
          const coldInput = inputEstimate(initialClose, definitions);
          if (coldInput < previousBound) {
            previous = initialClose;
            keep = initialMessageCount;
            previousRaw = previousBound = coldInput;
          }
        }
        if (previousBound < inputBound) {
          messages.splice(keep, messages.length - keep, ...previous.slice(keep));
          newlyCovered.clear();
          stagedSpans.length = 0;
          pendingEvidence.clear();
          rawInput = previousRaw;
          inputBound = previousBound;
        }
      }
      const allowance = closing ? remaining : exploration;
      const outputBound = Math.min(maxOutput, allowance - inputBound);
      if (outputBound < 1) {
        limitations.push('Token budget could not fund a submission request.');
        break;
      }
      const attempts = Math.min(3, Math.max(1, Math.floor(allowance / (rawInput + outputBound))));
      sentMessages = messages.length;
      // A predictable ID only counts for model findings after its tool result or diff was sent.
      for (const id of pendingEvidence) delivered.set(id, ledger.get(id)!);
      pendingEvidence.clear();
      commitSpans();
      const turn = await requestTurn(usage, model, messages, definitions, signal, outputBound, attempts);
      const billed = turn.usage;
      const split = validCacheSplit(billed);
      spent += chargedTokens(billed, rawInput, outputBound, split);
      const prevPrefix = billedPrefix;
      if (billed.promptTokens > 0) {
        billedPrefix = billed.promptTokens;
        cacheRatio = split
          ? (prevPrefix > 0 ? Math.min(1, billed.cacheHitTokens / prevPrefix) : billed.cacheHitTokens / billed.promptTokens)
          : 0;
      } else {
        billedPrefix = 0;
        cacheRatio = 0;
      }
      event({ stage: 'turn', detail: { step: step + 1, stopReason: turn.stopReason, usage: turn.usage,
        cacheHitRate: turn.usage.promptTokens ? turn.usage.cacheHitTokens / turn.usage.promptTokens : null } });
      signal.throwIfAborted();
      const calls = turn.message.toolCalls ?? [];
      if (turn.message.role !== 'assistant') throw new Error('Expected assistant message');
      if (turn.stopReason === 'stop' && closing) break;
      if (turn.stopReason === 'length') {
        if (lengthRetried || submitRetried) break;
        lengthRetried = true;
        if (step === maxSteps - 1) extraClosingTurn = true;
        closing = false;
        close();
        continue;
      }
      for (const { id } of calls) {
        if (!id?.trim() || seenIds.has(id)) throw new Error('Missing or duplicate tool_call_id');
        seenIds.add(id);
      }
      const reason = turn.stopReason === 'pause_turn' && calls.length ? 'tool_calls' : turn.stopReason;
      if (reason !== 'tool_calls' && reason !== 'stop') {
        limitations.push(reason === 'pause_turn' ? 'Model paused without tool calls (pause_turn). Review incomplete.' : `Model stopped: ${reason}`);
        break;
      }
      if ((reason === 'tool_calls') !== (calls.length > 0)) throw new Error('Tool calls conflict with model finish reason');

      messages.push(turn.message);
      let repeated = false, explorationBlocked = false, submitRejected = false;
      const jobs = calls.map((call, index) => {
        let location: unknown;
        try {
          if (closing && ['get_diff', 'read_file', 'search_code'].includes(call.name)) {
            explorationBlocked = true;
            throw new Error('Final turn: exploration disabled. Call submit_review now with collected evidence.');
          }
          const args: unknown = JSON.parse(call.arguments);
          if (args && typeof args === 'object' && 'path' in args && typeof args.path === 'string') {
            location = args.path.slice(0, 1024);
          }
          const signature = JSON.stringify([call.name, canonical(args)]);
          if (call.name !== 'submit_review' && signatures.has(signature)) {
            repeated = true;
            throw new Error('Repeated tool request. Submit your review using existing evidence.');
          }
          signatures.add(signature);
          if (call.name === 'submit_review' && index !== calls.length - 1) throw new Error('Submit as the last tool call');
          return { call, location, run: () => prepare(call.name, args, source, files, signal, prior ? reReviewSubmitSchema : undefined) };
        } catch (error) {
          return { call, location, run: () => Promise.reject(error) };
        }
      });
      const results = await Promise.all(jobs.map(job => job.run().catch(error => () => ({ data: { error: toolError(error) } }))));
      signal.throwIfAborted();
      for (const [index, { call, location }] of jobs.entries()) {
        const result = results[index](ledger);
        const { data } = result;
        if ('submission' in result) submission = result.submission;
        if ('covered' in result && result.covered && pending.has(result.covered)) newlyCovered.add(result.covered);
        if ('diffSlice' in result && result.diffSlice && pending.has(result.diffSlice.path)) stagedSpans.push(result.diffSlice);
        messages.push({ role: 'tool', toolCallId: call.id, content: fence(redactPayload(data)) });
        const outcome = data && typeof data === 'object' && 'error' in data ? 'rejected' : 'ok';
        if (call.name === 'submit_review' && outcome === 'rejected') submitRejected = true;
        const evidenceId = data && typeof data === 'object' && 'evidenceId' in data ? data.evidenceId : undefined;
        if (typeof evidenceId === 'string') pendingEvidence.add(evidenceId);
        event({ stage: 'tool', detail: { name: call.name, path: location, evidenceId, outcome } });
      }
      if (!submission && submitRetried) break;
      if (!submission && submitRejected && (closing || step === maxSteps - 1)) {
        submitRetried = true;
        if (step === maxSteps - 1) extraClosingTurn = true;
        messages.push({ role: 'user', content: 'Correct the reported tool errors and call submit_review immediately with the corrected arguments.' });
      } else if (!submission && explorationBlocked && step === maxSteps - 1) {
        extraClosingTurn = true;
        messages.push({ role: 'user', content: closingInstruction() });
      }
      if (repeated || turn.stopReason === 'stop') close();
    }
    coverage = coverage.map(file => pending.has(file.path) ? { ...file, status: 'skipped_budget' } : file);
    if (submission) {
      summary = submission.summary;
      findings.push(...await verify(submission.findings, internal?.allDiffFiles ?? focus?.all ?? files, source, delivered, event, signal));
    }
    signal.throwIfAborted();
    if (coverage.some(hasCoverageGap)) limitations.push('Some changed files were unavailable for full review.');
    else if (available && !submission) limitations.push('Review ended without a validated submission.');
    else status = 'COMPLETE';
  } catch (error) {
    coverage = coverage.map(file => pending.has(file.path) ? { ...file, status: 'skipped_budget' } : file);
    const interrupted = external?.aborted || Date.now() - started >= maxDurationMs ||
      (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
    status = interrupted || (error instanceof ModelError && error.retryable) ? 'PARTIAL' : 'FAILED';
    limitations.push(interrupted ? 'Review interrupted or time budget expired.' : toolError(error));
  }
  const unique = deduplicate(findings);
  const headKeys = prior && !internal?.capture ? await inspectPriorSecrets(source, prior.priorFindings, snapshot, coverage, signal) : undefined;
  try {
    const freshnessTimeout = AbortSignal.timeout(5000);
    const freshnessSignal = signal ? AbortSignal.any([signal, freshnessTimeout]) : freshnessTimeout;
    if (!await source.checkFreshness(freshnessSignal)) {
      status = 'STALE';
      limitations.push('Workspace changed during review.');
    }
  } catch {
    if (status !== 'FAILED') status = 'PARTIAL';
    limitations.push('Could not confirm workspace freshness.');
  }
  const blocked = unique.some(item => item.status === 'verified' && (item.severity === 'P0' || (item.severity === 'P1' && failOn === 'p1')));
  const exitCode = status === 'COMPLETE' ? (blocked ? 1 : 0) : status === 'FAILED' ? 3 : 2;
  const raw = { status, exitCode, findings: unique, summary, coverage, limitations, usage } satisfies ReviewResult;
  if (internal?.capture) internal.capture(submission?.resolutions ?? [], delivered);
  else finishReReview(raw, options, snapshot, submission?.resolutions ?? [], delivered, focus?.carried, headLookup(source, fpPaths), source.isExcluded?.bind(source), headKeys);
  const result = redactReview(raw, history);
  if (localLedger !== ledger) for (const [id, entry] of localLedger) ledger.set('L-' + id, entry);
  evidenceByResult.set(result, ledger);
  event({ stage: 'final', detail: { status: result.status, exitCode: result.exitCode, coverage: raw.coverage, limitations } });
  return result;
};
