import type { CanonicalMessage, FileCoverage, FileDiff, Finding, ModelClient, ModelOverride, ReviewEvent, ReviewFn, ReviewOptions, ReviewResult, SourceView } from '../types.js';
import { hasCoverageGap } from '../types.js';
import { emptyUsage } from '../llm/deepseek.js';
import { ModelError } from '../llm/errors.js';
import { collectSiblingOutline, collectSymbolHints, findDeletedSymbolRefs, optionalDiff, riskTier, sourceDeletion } from '../repo/symbols.js';
export { riskTier };
import { renderDiff } from '../repo/diff.js';
import { redactPayload, redactText, sanitizeOutbound, sensitive } from '../security/guard.js';
import { changesSharedState, selectReviewRoute, type ReviewRoute } from './routing.js';
import { closeInstruction, fence, fingerprint, sharedStateCheck, systemPrompt } from './prompt.js';
import { executeShardedReview, exceedsShardThreshold, sizeCheckedDiffs } from './shard.js';
import { collectContextSlices, sliceInstruction } from './slicer.js';
import { covers, definitions as standardDefinitions, diffEvidence, prepare, providedEvidence, toolError, type DeliveredRead, type Ledger, type Submission } from './tools.js';
import { createTestWeakeningScanner, deduplicate, localFindings, verify } from './verify.js';
import { chargedTokens, deltaEstimate, inputEstimate, requestTurn, validCacheSplit } from './protocol.js';
import { finishReReview, headLookup, inspectPriorSecrets, priorCoordinates, redactReview, reReviewDefinitions, reReviewSubmitSchema, reReviewUserNote, selectFocusFiles, type ResolutionDraft } from './rereview.js';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

export function conditionalExits(file: FileDiff) {
  const lines: number[] = [];
  const branch = /^\s*(?:}\s*)?(?:else\s+)?(?:if|unless|guard|when)\b/;
  const exit = /\b(?:return|throw|break|continue|raise)\b/;
  let previous: FileDiff['lines'][number] | undefined;
  for (const row of file.lines) {
    if (!row.head || row.kind === '-') continue;
    const same = row.kind === '+' && branch.test(row.text) && exit.test(row.text);
    const adjacent = previous?.head && previous.head + 1 === row.head && (previous.kind === '+' || row.kind === '+')
      && branch.test(previous.text) && !exit.test(previous.text) && /^\s*(?:return|throw|break|continue|raise)\b/.test(row.text);
    if (same || adjacent) {
      lines.push(row.head);
      if (lines.length === 50) break;
    }
    previous = row;
  }
  return lines.length ? lines : undefined;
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
const englishOutput = 'Output language override: write summary, title, change, trigger, impact, regression, guardCheck.note, recommendation, '
  + 'and any re-review resolution notes in concise English while preserving exact code identifiers, symbols, and paths.\n';
const englishSystemPrompt = systemPrompt.replace(
  'and recommendation in concise Simplified Chinese',
  'guardCheck.note, recommendation, and any re-review resolution notes in concise English',
);
export type Focus = { all: FileDiff[]; carried: string[]; hints: Awaited<ReturnType<typeof collectSymbolHints>> };
type InternalOptions = {
  focus?: Focus; capture?: (drafts: ResolutionDraft[], delivered: Ledger) => void;
  skipLocal?: boolean; precomputedFiles?: FileDiff[]; allDiffFiles?: FileDiff[]; precomputedFingerprintPaths?: string[];
  singleShotNoTools?: boolean; forceReview?: boolean; shardLimit?: number; sharedBudget?: boolean; onSpent?: (tokens: number) => void;
  danglingRefs?: { symbol: string; path: string; line: number }[];
  suspects?: { path: string; reason: string }[];
  started?: number; sharedSignal?: AbortSignal; siblingPaths?: string[]; modelOverride?: ModelOverride; route?: ReviewRoute;
};

export function reviewBudget({ maxSteps = 32, maxTokens = 600_000, maxDurationMs }: ReviewOptions) {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  const valid = positive(maxSteps) && positive(maxTokens)
    && (maxDurationMs === undefined || (positive(maxDurationMs) && maxDurationMs <= 2 ** 31 - 1));
  return { maxSteps, maxTokens, maxDurationMs, valid };
}

export function reviewSignal(external: AbortSignal | undefined, maxDurationMs?: number): AbortSignal {
  if (maxDurationMs === undefined) return external ?? new AbortController().signal;
  const timeout = AbortSignal.timeout(maxDurationMs);
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

export const review: ReviewFn = async (source, model, options, emit, external) => {
  if (options.shard === false && options.reReview?.strategy !== 'incremental') return runSingleReview(source, model, options, emit, external);
  const { maxDurationMs, valid } = reviewBudget(options);
  if (!valid) return runSingleReview(source, model, options, emit, external);
  const started = Date.now();
  const signal = reviewSignal(external, maxDurationMs);
  let files: FileDiff[];
  try {
    signal.throwIfAborted();
    files = await source.diff(signal);
  } catch {
    return runSingleReview(source, model, options, emit, external, { started, sharedSignal: signal });
  }
  let { items, totalBytes } = sizeCheckedDiffs(files);
  let focus: Focus | undefined;
  const prior = options.reReview;
  if (prior?.strategy === 'incremental' && prior.deltaPaths && prior.unchangedPaths && exceedsShardThreshold(items.length, totalBytes)) {
    const related = new Set<string>(), delta = new Set(prior.deltaPaths);
    try {
      const outlines = await collectSiblingOutline(files.filter(f => delta.has(f.path)), source, signal);
      const hints = await collectSymbolHints(files, source, signal, { related, delta }, outlines);
      const selection = selectFocusFiles(files, prior, [...hints, { references: [...related].map(path => ({ path })) }], { items, totalBytes });
      focus = { all: files, carried: selection.carriedOverPaths, hints };
      files = selection.focusFiles;
      if (focus.carried.length) ({ items, totalBytes } = sizeCheckedDiffs(files));
    } catch { return runSingleReview(source, model, options, emit, external, { started, sharedSignal: signal, precomputedFiles: files }); }
  }
  const initialBytes = !options.deep && items.some(i => riskTier(i.file.path) < 2)
    ? items.reduce((sum, i) => sum + (optionalDiff(i.file.path, i.bytes) ? 0 : i.bytes), 0) : totalBytes;
  if (options.shard === true || (options.shard !== false && exceedsShardThreshold(items.length, initialBytes))) {
    return executeShardedReview(source, model, options, emit, external, { started, signal, files, focus });
  }
  return runSingleReview(source, model, options, emit, external, { focus, precomputedFiles: files, started, sharedSignal: signal });
};

export async function runSingleReview(
  source: SourceView, model: ModelClient, options: ReviewOptions,
  emit?: (event: ReviewEvent) => void, external?: AbortSignal, internal?: InternalOptions,
): Promise<ReviewResult> {
  const started = internal?.started ?? Date.now();
  const { maxSteps, maxTokens, maxDurationMs, valid } = reviewBudget({ ...options, maxTokens: internal?.shardLimit ?? options.maxTokens });
  const { failOn = 'p0', context, reReview: history } = options;
  const prior = history?.priorFindings.length ? history : undefined;
  const focus = internal?.focus, light = internal?.singleShotNoTools === true;
  const tools = prior ? reReviewDefinitions : standardDefinitions;
  const submitOnly = tools.filter(t => t.function.name === 'submit_review');
  const closingOutput = 16_384;
  const maxOutput = Math.min(65_536, Math.max(closingOutput, Math.floor(maxTokens * 0.25)));
  const reserveOutput = Math.min(16_384, Math.max(closingOutput, Math.floor(maxTokens * 0.15)));
  const signal = internal?.sharedSignal ?? reviewSignal(external, valid ? maxDurationMs : undefined);
  const checkBudget = () => {
    signal.throwIfAborted();
    if (maxDurationMs !== undefined && Date.now() - started >= maxDurationMs) throw new DOMException('Review deadline reached', 'TimeoutError');
  };
  const event = (value: ReviewEvent) => emit?.(redactPayload(value, [], true));
  const usage = emptyUsage(), limitations = [...source.limitations];
  const ledger: Ledger = new Map(), delivered: Ledger = new Map(), localLedger: Ledger = new Map();
  const findings: Finding[] = [], pending = new Set<string>();
  let local: Finding[] = [];
  const answer: { submission?: Submission & { resolutions?: ResolutionDraft[] } } = {};
  let status: ReviewResult['status'] = 'PARTIAL', spent = 0, dedupHits = 0;
  let coverage: FileCoverage[] = [], snapshot: FileDiff[] | undefined, fpPaths: string[] | undefined;
  const initialDiffIds = new Map<string, string>(), deliveredReads = new Map<string, DeliveredRead[]>();
  const previews = new Map<string, Promise<string>>();
  const preview: SourceView = { ...source, read(path, side, sig) {
    if (side !== 'head') return source.read(path, side, sig);
    if (sensitive(path) || source.isExcluded?.(path)) return Promise.reject(new Error('Path unavailable'));
    if (!prior && !initialDiffIds.has(path)) return source.read(path, side, sig);
    if (!previews.has(path)) previews.set(path, source.read(path, side, sig));
    return previews.get(path)!;
  } };
  try {
    if (!valid) throw new Error('Invalid review budget');
    if (!internal?.precomputedFiles) checkBudget();
    const files = internal?.precomputedFiles ?? await source.diff(signal);
    coverage = files.map(({ path, status }) => ({ path, status }));
    snapshot = focus?.all ?? files;
    checkBudget();
    local = internal?.skipLocal ? [] : localFindings(snapshot, localLedger);
    findings.push(...local);
    limitations.splice(0, limitations.length, ...source.limitations);
    fpPaths = internal?.precomputedFingerprintPaths ?? await source.listFingerprintPaths(signal);
    const repo = fingerprint(fpPaths);
    event({ stage: 'fingerprint', detail: repo });
    const checked = files.filter(f => f.status === 'checked').sort((a, b) => riskTier(a.path) - riskTier(b.path));
    const removed = internal?.route ? [] : checked.filter(sourceDeletion);
    let danglingPaths: Set<string> | undefined, danglingRefs = internal?.danglingRefs;
    if (removed.length) {
      checkBudget();
      const deletions = await findDeletedSymbolRefs(removed, source, signal);
      checkBudget();
      danglingPaths = new Set(deletions.filter(d => d.danglingRefs.length).map(d => d.path));
      danglingRefs ??= deletions.flatMap(d => d.danglingRefs);
    }
    const route = internal?.route ?? selectReviewRoute(files, options, danglingPaths);
    const exploreCap = !light && options.maxSteps === undefined ? { fast: 2, standard: 4, deep: 6 }[route.tier] : undefined;
    const activeOverride = internal?.modelOverride ?? route.override;
    const forcedModel: ModelOverride = light
      ? { ...(activeOverride?.model && { model: activeOverride.model }), thinking: false }
      : { ...activeOverride, thinking: false };
    const selected = light ? forcedModel : activeOverride;
    const { model: modelName, thinking, effort } = { ...options.modelDefaults, ...selected };
    event({ stage: 'route', detail: { tier: route.tier, reason: route.reason, ...(modelName && { model: modelName }),
      ...(thinking !== false && effort && { effort }), ...(thinking !== undefined && { thinking }) } });
    const core = checked.filter(f => riskTier(f.path) < 2), initial = [], deferred = [];
    let bytes = Math.min(400_000, maxTokens);
    let scanWeakening: ReturnType<typeof createTestWeakeningScanner> | undefined;
    for (const file of checked) {
      const diff = redactText(renderDiff(file)), size = Buffer.byteLength(diff);
      if (!options.deep && !light && !internal?.forceReview && core.length && optionalDiff(file.path, size)) {
        deferred.push({ path: file.path, lines: file.lines.length });
      } else if (size > bytes) pending.add(file.path);
      else {
        bytes -= size;
        const evidenceId = diffEvidence(ledger, file);
        initialDiffIds.set(file.path, evidenceId);
        const hints = light ? undefined : (scanWeakening ??= createTestWeakeningScanner(internal?.allDiffFiles ?? snapshot))(file);
        initial.push({ path: file.path, oldPath: file.oldPath, deleted: file.deleted, fragment: file.fragment,
          evidenceId, diff, conditionalExits: light ? undefined : conditionalExits(file),
          ...(hints ? { testWeakeningHints: hints } : {}) });
      }
    }
    const siblingOutline = light ? [] : await collectSiblingOutline(core, preview, signal);
    const symbolHints = light ? [] : focus?.hints ?? await collectSymbolHints(core, source, signal, undefined, siblingOutline);
    const header = (options.lang === 'en' ? englishOutput : '') + `Repository signals: ${repo}\n`
      + (exploreCap === undefined ? '' : `Explore efficiently (up to ${exploreCap} exploration turn(s) before final submission): batch parallel read_file/search_code calls and call submit_review as soon as evidence is complete.\n`)
      + (light ? 'Review only the supplied diff. No exploration tools are available.\n'
        : internal?.siblingPaths ? 'Other changed files in sibling shards are listed below (up to 200). Use read_file/search_code if needed.\n' : '')
      + (deferred.length ? 'Large low-risk files in deferred were scanned for credentials locally. Use get_diff if needed.\n' : '')
      + (!light && core.some(changesSharedState) ? sharedStateCheck : '')
      + (initial.some(f => f.conditionalExits) ? 'Check conditionalExits (sampled head lines). Identify the operation each exit skips. Does the condition outlive the reason to skip? '
        + 'Compare first use, repeated calls and re-entry with retained state. Distinguish availability from actual consumption. Check who performs the skipped work and cite code.\n' : '')
      + (initial.some(f => f.testWeakeningHints) ? 'Check testWeakeningHints (newly added .skip or tautological assertions in JS/TS tests). Report only if it masks an unverified regression alongside changed behavior; ignore intentional skips with tracked rationale.\n' : '')
      + (context ? `Trusted background (verify against source):\n${context}\n` : '')
      + (prior ? reReviewUserNote(prior, options.lang) : '');
    const payload = redactPayload({ symbolHints, files: coverage, initial, pending: [...pending], deferred, siblingOutline, danglingRefs,
      suspects: internal?.suspects, siblingPaths: internal?.siblingPaths, priorFindings: prior?.priorFindings.map(priorCoordinates), deltaPaths: history?.deltaPaths?.map(sanitizeOutbound) });
    const messages: CanonicalMessage[] = [
      { role: 'system', content: options.lang === 'en' ? englishSystemPrompt : systemPrompt },
      { role: 'user', content: header + fence(payload) },
    ];
    const closingReserve = reserveOutput + Math.ceil(Buffer.byteLength(closeInstruction) / 2) + 32;
    const explorationFloor = 1024, initialLimit = Math.floor((maxTokens - closingReserve - explorationFloor) / 2);
    const contextSlices = light || !initial.length ? [] : await collectContextSlices(preview, {
      initial: checked.filter(f => initialDiffIds.has(f.path)), files: internal?.allDiffFiles ?? snapshot, symbolHints,
      budget: Math.min(bytes, 48_000, Math.floor(maxTokens * 0.25), 2 * (initialLimit - inputEstimate(messages, tools))),
    }, ledger, signal);
    if (!prior || internal?.capture) previews.clear();
    if (contextSlices.length) messages[1].content = header + sliceInstruction + fence({ ...payload, contextSlices: redactPayload(contextSlices) });
    event({ stage: 'diff', detail: { symbolHints: symbolHints.length, contextSlices: contextSlices.length,
      files: coverage, pending: [...pending], deferred, localFindings: findings.length } });
    const seenIds = new Set<string>(), signatures = new Set<string>();
    for (const { path } of deferred) pending.add(path);
    const closeAtMs = maxDurationMs === undefined ? Infinity
      : Math.max(maxDurationMs * 0.7, Math.min(maxDurationMs * 0.85, maxDurationMs - 45_000));
    let billedPrefix = 0, cacheRatio = 0, sentMessages = 0, step = 0;
    const estimateInput = (target: readonly CanonicalMessage[], forced: boolean) => {
      if (billedPrefix && target.length >= sentMessages) {
        const raw = billedPrefix + deltaEstimate(target.slice(sentMessages));
        return { raw, bound: raw - Math.floor(billedPrefix * cacheRatio * 0.9) };
      }
      const raw = inputEstimate(target, forced ? submitOnly : tools);
      return { raw, bound: raw };
    };

    const stagedIds = new Set(ledger.keys());
    const spans = new Map<string, [number, number][]>();
    const pages: { path: string; start: number; end: number; total: number }[] = [];
    const stageDelivery = () => {
      for (const id of stagedIds) {
        const entry = ledger.get(id)!;
        delivered.set(id, entry);
        if (entry.kind !== 'read' || !entry.refs.length) continue;
        const { path, side, line: startLine } = entry.refs[0], key = side + ':' + path;
        const ranges = deliveredReads.get(key) ?? [];
        ranges.push({ startLine, endLine: entry.refs.at(-1)!.line, evidenceId: id, totalLines: entry.totalLines });
        deliveredReads.set(key, ranges);
      }
      for (const { path, start, end, total } of pages) {
        const next = mergeSpan(spans.get(path) ?? [], start, end);
        spans.set(path, next);
        if (!total || (next.length === 1 && !next[0][0] && next[0][1] >= total)) pending.delete(path);
      }
      stagedIds.clear();
      pages.length = 0;
    };
    let repeated = 0;
    let instruction = closeInstruction, lastSubmitError = '';
    type Next = 'explore' | 'close' | 'force' | 'repair' | 'stop';
    const turnOnce = async (phase: Exclude<Next, 'stop'>): Promise<Next> => {
      checkBudget();
      const closing = phase !== 'explore', forced = phase === 'force' || phase === 'repair';
      if (phase === 'force') cacheRatio = 0;
      if (closing) messages.push({ role: 'user', content: instruction });
      let { raw, bound } = estimateInput(messages, forced);
      const remaining = maxTokens - spent;
      const reserve = bound + closingReserve;
      const allowance = closing ? remaining : Math.min(remaining - reserve, Math.floor(maxTokens * 0.85) - spent);
      if (!closing && (allowance < bound + explorationFloor || Date.now() - started >= closeAtMs)) return 'close';
      if (phase === 'close' && remaining - bound < reserveOutput && sentMessages) {
        for (const keep of [sentMessages, 2]) {
          const previous = [...messages.slice(0, keep), { role: 'user' as const, content: instruction }];
          const estimate = estimateInput(previous, false);
          if (estimate.bound < bound) {
            messages.splice(keep, messages.length - keep, previous.at(-1)!);
            pages.length = 0;
            stagedIds.clear();
            ({ raw, bound } = estimate);
          }
          if (bound < remaining) break;
        }
      }
      const floor = forced && !internal?.sharedBudget && options.maxTokens === undefined && usage.completionTokens < maxTokens ? closingOutput : 0;
      const output = Math.min(maxOutput, Math.max(floor, allowance - bound));
      if (output < 1) {
        limitations.push('Token budget could not fund a submission request.');
        return 'stop';
      }
      const attemptCost = internal?.sharedBudget ? raw + output : bound + Math.min(output, closingOutput);
      const attempts = Math.min(5, Math.max(3, Math.floor(allowance / attemptCost)));
      sentMessages = messages.length;
      stageDelivery();
      const before = usage.requests;
      const override: ModelOverride | undefined = phase === 'repair' && lastSubmitError
        ? { ...activeOverride, thinking: true, effort: 'low' } : forced ? forcedModel : activeOverride;
      const turn = await requestTurn(usage, model, messages, forced ? submitOnly : tools, signal, output, attempts, override)
        .catch(error => { spent += (usage.requests - before) * (raw + output); throw error; });
      const billed = turn.usage, split = validCacheSplit(billed);
      spent += chargedTokens(billed, raw, output, split);
      if (internal?.sharedBudget) spent += Math.max(0, billed.requests - 1) * (raw + output);
      cacheRatio = split ? Math.min(1, billed.cacheHitTokens / (billedPrefix || billed.promptTokens)) : 0;
      billedPrefix = billed.promptTokens;
      event({ stage: 'turn', detail: { step: ++step, stopReason: turn.stopReason, usage: billed,
        cacheHitRate: billed.promptTokens ? billed.cacheHitTokens / billed.promptTokens : null } });
      checkBudget();
      if (turn.message.role !== 'assistant') throw new Error('Expected assistant message');
      if (turn.stopReason === 'length') {
        instruction = closeInstruction + ' Keep reasoning brief so there is room for the complete submit_review JSON.';
        return forced ? 'stop' : 'force';
      }
      const calls = turn.message.toolCalls ?? [];
      const reason = turn.stopReason === 'pause_turn' && calls.length ? 'tool_calls' : turn.stopReason;
      if (reason !== 'tool_calls' && reason !== 'stop') {
        limitations.push(reason === 'pause_turn' ? 'Model paused without tool calls (pause_turn). Review incomplete.' : `Model stopped: ${reason}`);
        return 'stop';
      }
      if ((reason === 'tool_calls') !== (calls.length > 0)) throw new Error('Tool calls conflict with model finish reason');
      if (reason === 'stop') return forced ? 'stop' : 'force';
      for (const { id } of calls) {
        if (!id?.trim() || seenIds.has(id)) throw new Error('Missing or duplicate tool_call_id');
        seenIds.add(id);
      }
      messages.push(turn.message);
      lastSubmitError = '';
      const jobs = calls.map(async (call, index) => {
        let path: string | undefined;
        try {
          if (closing && call.name !== 'submit_review') throw new Error('Final turn: exploration disabled. Call submit_review now with collected evidence.');
          let args: unknown = JSON.parse(call.arguments);
          if (phase === 'repair' && call.name === 'submit_review' && args && typeof args === 'object'
            && Object.keys(args).length === 1 && Object.hasOwn(args, 'arguments') && 'arguments' in args && typeof args.arguments === 'string') {
            args = JSON.parse(args.arguments);
          }
          if (args && typeof args === 'object' && 'path' in args && typeof args.path === 'string') path = args.path.slice(0, 1024);
          if (call.name === 'submit_review') {
            if (index !== calls.length - 1) throw new Error('Submit as the last tool call');
          } else {
            const reuse = providedEvidence(call.name, args, initialDiffIds, deliveredReads);
            const signature = JSON.stringify([call.name, canonical(args), !!reuse?.alreadyProvided]);
            if (signatures.has(signature)) {
              repeated++;
              throw new Error('Repeated tool request. Use existing evidence or request different information.');
            }
            signatures.add(signature);
            if (reuse?.alreadyProvided) {
              dedupHits++;
              return { call, path, apply: () => ({ data: reuse }) };
            }
            if (reuse) {
              const read = await prepare('read_file', reuse.trimmedArgs, source, files, signal);
              dedupHits++;
              return { call, path, apply: (ledger: Ledger) => ({
                data: { ...read(ledger).data, alreadyProvidedRanges: reuse.alreadyProvidedRanges },
              }) };
            }
          }
          return { call, path, apply: await prepare(call.name, args, source, files, signal, prior ? reReviewSubmitSchema : undefined) };
        } catch (error) {
          return { call, path, apply: () => ({ data: { error: toolError(error) } }) };
        }
      });
      const replies = await Promise.all(jobs);
      checkBudget();
      for (const { call, path, apply } of replies) {
        const result = apply(ledger), { data } = result;
        if ('submission' in result) answer.submission = result.submission;
        if ('diffSlice' in result && result.diffSlice && pending.has(result.diffSlice.path)) pages.push(result.diffSlice);
        messages.push({ role: 'tool', toolCallId: call.id, content: fence(redactPayload(data)) });
        const rejected = data && typeof data === 'object' && 'error' in data;
        if (rejected && call.name === 'submit_review' && typeof data.error === 'string') {
          lastSubmitError = redactText(sanitizeOutbound(data.error)).slice(0, 3000);
        }
        const evidenceId = data && typeof data === 'object' && 'evidenceId' in data ? data.evidenceId : undefined;
        if (typeof evidenceId === 'string' && delivered.get(evidenceId) !== ledger.get(evidenceId)) stagedIds.add(evidenceId);
        event({ stage: 'tool', detail: { name: call.name, path, evidenceId, outcome: rejected ? 'rejected' : 'ok' } });
      }
      if (answer.submission) return 'stop';
      if (closing || (lastSubmitError && calls.length === 1)) {
        instruction = lastSubmitError
          ? `Your previous submit_review call was rejected: ${lastSubmitError}\nFix ONLY those validation errors and call submit_review immediately. Send the complete object directly, without an arguments wrapper.`
          : 'Correct the reported tool errors and call submit_review immediately with the corrected arguments.';
        return forced ? 'repair' : 'force';
      }
      return repeated >= 3 ? 'close' : 'explore';
    };

    const needsSubmission = checked.length > 0 || prior?.priorFindings.some(p => p.category !== 'secret_leak');
    if (needsSubmission) {
      let next: Next = light ? 'force' : 'explore';
      for (let i = 1; i < maxSteps && next === 'explore'; i++) {
        if (exploreCap !== undefined && i > exploreCap && !pending.size) break;
        next = await turnOnce('explore');
      }
      if (next === 'explore' || next === 'close') next = await turnOnce('close');
      if (next === 'force') next = await turnOnce('force');
      const repairs = lastSubmitError ? 3 : 1;
      for (let i = 0; i < repairs && next === 'repair'; i++) next = await turnOnce('repair');
    }
    if (answer.submission) {
      const original = answer.submission, first = findings.length;
      const input = internal?.allDiffFiles ?? snapshot;
      findings.push(...await verify(original.findings, input, source, delivered, event, signal, options.diagnostics));
      const repairs = original.findings.flatMap((f, i) => {
        if (light || f.evidenceIds.some(id => !delivered.has(id))) return [];
        return (['triggerAnchor', 'impactAnchor'] as const).flatMap(key => {
          if (covers(delivered, f.evidenceIds, f[key])) return [];
          const reads = [...delivered].filter(([id, e]) => e.kind === 'read' && covers(delivered, [id], f[key])).map(([id]) => id);
          return reads.length ? [{ i, key, reads }] : [];
        });
      });
      if (repairs.length && !pending.size && !stagedIds.size) {
        const hints = repairs.map(({ i, key, reads }) => 'findings[' + i + '].' + key + ' covered by ' + reads.join(', '));
        instruction = 'Your evidenceIds do not cover the full cited range. ' + hints.join('. ')
          + '. Check those reads. Call submit_review again with the original findings in order, adding only supporting evidenceIds. Keep unsupported claims unchanged.';
        const bound = inputEstimate([...messages, { role: 'user', content: instruction }], submitOnly);
        if (bound + closingOutput <= maxTokens - spent) {
          try {
            await turnOnce('force');
            for (const i of new Set(repairs.map(r => r.i))) {
              const prev = original.findings[i], edit = answer.submission.findings[i];
              if (!edit || edit === prev || !prev.evidenceIds.every(id => edit.evidenceIds.includes(id))) continue;
              const allowed = new Set([...prev.evidenceIds, ...repairs.filter(r => r.i === i).flatMap(r => r.reads)]);
              if (edit.evidenceIds.some(id => !allowed.has(id))) continue;
              if (edit.severity !== prev.severity || edit.category !== prev.category || edit.attribution !== prev.attribution || edit.symbolOrKey !== prev.symbolOrKey) continue;
              if (JSON.stringify([edit.triggerAnchor, edit.impactAnchor]) !== JSON.stringify([prev.triggerAnchor, prev.impactAnchor])) continue;
              const [updated] = await verify([{ ...prev, evidenceIds: edit.evidenceIds }], input, source, delivered, event, signal, options.diagnostics);
              if (updated.status === 'verified') findings[first + i] = updated;
            }
          } catch {
            checkBudget();
            limitations.push('Citation correction failed. Original evidence retained.');
          } finally { answer.submission = original; }
        }
      }
    }
    checkBudget();
    if (answer.submission && !coverage.some(c => riskTier(c.path) < 2 && (pending.has(c.path) || hasCoverageGap(c)))) {
      for (const { path } of deferred) pending.delete(path);
    }
    if (pending.size || coverage.some(hasCoverageGap)) limitations.push('Some changed files were unavailable for full review.');
    else if (needsSubmission && !answer.submission) limitations.push('Review ended without a validated submission.');
    else status = 'COMPLETE';
  } catch (error) {
    const interrupted = signal.aborted || (valid && maxDurationMs !== undefined && Date.now() - started >= maxDurationMs) ||
      (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
    status = interrupted || (error instanceof ModelError && error.retryable) ? 'PARTIAL' : 'FAILED';
    limitations.push(interrupted ? 'Review interrupted or time budget expired.' : toolError(error));
  }
  internal?.onSpent?.(spent);
  for (const file of coverage) {
    if (file.status === 'checked' && (!answer.submission || pending.has(file.path))) file.status = 'skipped_budget';
  }
  for (const [id, entry] of localLedger) {
    const target = !history && ledger.get(id)?.kind === 'diff' && ledger.get(id)?.refs[0]?.path === entry.refs[0]?.path ? id : 'L-' + id;
    for (const f of local) if (f.evidenceIds.includes(id)) f.evidenceIds = [target];
    ledger.set(target, entry);
  }
  const unique = deduplicate(findings);
  const headKeys = prior && !internal?.capture ? await inspectPriorSecrets(preview, prior.priorFindings, snapshot, coverage, signal) : undefined;
  try {
    if (!await source.checkFreshness(AbortSignal.any([signal, AbortSignal.timeout(30_000)]))) {
      status = 'STALE';
      limitations.push('Workspace changed during review.');
    }
  } catch {
    if (status !== 'FAILED') status = 'PARTIAL';
    limitations.push('Could not confirm workspace freshness.');
  }
  const blocked = unique.some(item => item.status === 'verified' && (item.severity === 'P0' || (item.severity === 'P1' && failOn === 'p1')));
  const exitCode = status === 'COMPLETE' ? (blocked ? 1 : 0) : status === 'FAILED' ? 3 : 2;
  const raw = { status, exitCode, findings: unique, summary: answer.submission?.summary ?? '', coverage, limitations, usage } satisfies ReviewResult;
  if (internal?.capture) internal.capture(answer.submission?.resolutions ?? [], delivered);
  else finishReReview(raw, options, snapshot, answer.submission?.resolutions ?? [], delivered, focus?.carried, headLookup(source, fpPaths), source.isExcluded?.bind(source), headKeys);
  const result = redactReview(raw, history);
  registerEvidence(result, ledger);
  event({ stage: 'final', detail: { status: result.status, exitCode: result.exitCode, coverage: raw.coverage, limitations, dedupHits } });
  return result;
}
