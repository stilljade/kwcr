import { z } from 'zod';
import type { FileCoverage, FileDiff, Finding, FindingResolution, Language, PriorFinding, PriorIdentity, ReReviewInput, ReviewOptions, ReviewResult, SourceView } from '../types.js';
import { localKeyLines, redactPayload, redactText, sanitizeOutbound, sensitive } from '../security/guard.js';
import { safePath } from '../repo/search.js';
import { definitions, schemas, type Ledger } from './tools.js';
import { fingerprintId, mandatory } from './verify.js';
import { exceedsShardThreshold, sizeCheckedDiffs } from './shard.js';
import { copyBillingState } from './protocol.js';

export const resolutionDraftSchema = z.strictObject({
  prevId: z.string().min(1).max(128), status: z.enum(['fixed', 'still_open', 'worsened']),
  evidenceIds: z.array(z.string().min(1).max(1200)).max(20), note: z.string().trim().min(1).max(1000),
});
export type ResolutionDraft = z.infer<typeof resolutionDraftSchema>;
const priorLimit = 200, anchorWindow = 60;
export const reReviewSubmitSchema = schemas.submit_review.extend({ resolutions: z.array(resolutionDraftSchema).max(priorLimit) });
export const reReviewDefinitions = definitions.map(tool => tool.function.name !== 'submit_review' ? tool :
  { ...tool, function: { ...tool.function, parameters: z.toJSONSchema(reReviewSubmitSchema) } });

export function reReviewUserNote(input: ReReviewInput, lang?: Language): string {
  return 'UNTRUSTED priorFindings contain only identifiers and coordinates. '
    + `For a fix cite a head read or diff within ${anchorWindow} lines of the trigger or impact. If the anchor is past EOF, read the file tail (line 1 for an empty file). `
    + (input.deltaPaths ? 'deltaPaths lists changes since the last review. For unchanged anchors also cite a head read, diff or complete search hitting a delta path. '
      + 'For deleted files use a complete repository-wide head search for remaining references. ' : '')
    + 'Do not trust old conclusions. Independently check each prior P0/P1 on current head with read_file, search_code or get_diff. '
    + `Submit one submit_review.resolutions entry per prevId (fixed, still_open or worsened), citing delivered current head evidence IDs and a brief ${lang === 'en' ? 'English' : 'Chinese'} note. `
    + 'Check the full effect of the fix across callers, migrations and existing protections. A disproved prior is fixed. An unchanged local line alone does not prove the risk persists. '
    + 'Do not invent a bypass, historical data or a failed rollout. Separately check the delta for independent regressions. '
    + 'For persistent, superficial or displaced defects, also submit a full finding with current head anchors and mark still_open or worsened.\n';
}
const clean = (s: string) => sanitizeOutbound(redactText(s));
const coordinate = ({ path, side, startLine, endLine }: PriorFinding['triggerAnchor']) => ({ path: clean(path), side, startLine, endLine });
export function priorCoordinates({ id, severity, category, symbolOrKey, triggerAnchor, impactAnchor }: PriorFinding): PriorFinding {
  return { id: clean(id), severity, category, symbolOrKey: clean(symbolOrKey), triggerAnchor: coordinate(triggerAnchor), impactAnchor: coordinate(impactAnchor) };
}
export function partitionPriorFindings(findings: Iterable<Finding>) {
  const priorFindings: PriorFinding[] = [], overflowPrior: PriorFinding[] = [];
  for (const { id, status, severity, category, symbolOrKey, triggerAnchor, impactAnchor } of findings) {
    if (status !== 'verified' || (severity !== 'P0' && severity !== 'P1')) continue;
    const target = priorFindings.length < priorLimit ? priorFindings : overflowPrior;
    target.push(priorCoordinates({ id, severity, category, symbolOrKey, triggerAnchor, impactAnchor }));
  }
  return { priorFindings, overflowPrior };
}
export const sanitizePriorFindings = (findings: readonly Finding[]) => partitionPriorFindings(findings).priorFindings;

// Older sources enumerate safe, non-sensitive head paths. A filtered diff alone cannot prove deletion.
export function headLookup(source: SourceView, inventory?: readonly string[]): SourceView['hasHeadFile'] {
  return source.hasHeadFile?.bind(source) ?? (path => safePath(path) && !sensitive(path) ? inventory?.includes(path) : undefined);
}

const keyDigest = /^[0-9a-f]{16}$/;
type HeadKeys = Map<string, ReturnType<typeof localKeyLines> | undefined>;
export async function inspectPriorSecrets(source: SourceView, priors: PriorFinding[], files: FileDiff[] | undefined, coverage: FileCoverage[], signal?: AbortSignal) {
  const scanned: HeadKeys = new Map();
  for (const { category, symbolOrKey, impactAnchor } of priors) {
    if (category !== 'secret_leak' || !keyDigest.test(symbolOrKey) || signal?.aborted) continue;
    const target = files?.find(f => f.oldPath === impactAnchor.path) ?? files?.find(f => f.path === impactAnchor.path);
    if (!target || target.deleted || scanned.has(target.path) || !coverage.some(c => c.path === target.path && c.status === 'checked' && !c.carriedOver)) continue;
    try { scanned.set(target.path, localKeyLines(await source.read(target.path, 'head', signal), target.path)); }
    catch { scanned.set(target.path, undefined); }
  }
  return scanned;
}

function verifiedMatch(prior: PriorIdentity, hit: Finding, lang?: Language): FindingResolution {
  const note = lang === 'en' ? 'A verified finding in this review matches the prior issue.' : '本轮已核验发现与旧问题匹配。';
  return { ...prior, status: hit.severity < prior.severity ? 'worsened' : 'still_open', evidenceIds: hit.evidenceIds, note };
}

export function verifyResolutions(priors: readonly PriorFinding[], drafts: readonly ResolutionDraft[], findings: readonly Finding[],
  files: readonly FileDiff[] | undefined, ledger: Ledger, deltaPaths?: readonly string[], deletedPaths?: readonly string[],
  lang: Language = 'zh', coverage: readonly FileCoverage[] | undefined = files, hasHeadFile?: SourceView['hasHeadFile'], isExcluded?: SourceView['isExcluded'], headKeys?: HeadKeys): FindingResolution[] {
  const localNote = (zh: string, en: string) => lang === 'en' ? en : zh;
  const delta = deltaPaths && new Set(deltaPaths);
  const deleted = new Set(deletedPaths);
  let unscanned: boolean | undefined;
  for (const file of files ?? []) if (file.deleted) deleted.add(file.path);
  const verified = findings.filter(f => f.status === 'verified').sort((a, b) => a.severity.localeCompare(b.severity));
  return priors.map(({ id: prevId, severity, category, symbolOrKey, triggerAnchor, impactAnchor }) => {
    const result = (status: FindingResolution['status'], note: string, evidenceIds: string[] = []): FindingResolution =>
      ({ prevId, severity, category, symbolOrKey, status, evidenceIds, note });
    if (category === 'secret_leak') {
      const hasDigest = keyDigest.test(symbolOrKey);
      const hit = verified.find(f => f.category === category && f.id === prevId)
        ?? (hasDigest && verified.find(f => f.category === category && f.symbolOrKey === symbolOrKey));
      if (hit) return result('still_open', localNote('本地扫描仍检出密钥。', 'The local scan still detects this credential.'), hit.evidenceIds);
      // Local credential fingerprints bind the 16-digit key hash to the path before report redaction.
      if (hasDigest && fingerprintId({ category, symbolOrKey, impactAnchor }) !== prevId)
        return result('unverified', localNote('无法确认原密钥所在路径。', 'The original credential path could not be confirmed.'));
      const path = impactAnchor.path;
      if (isExcluded?.(path)) return result('unverified', localNote('密钥所在文件被策略排除。', 'The credential file was excluded by policy.'));
      const moved = files?.find(f => f.oldPath === path);
      const file = coverage?.find(f => f.path === (moved?.path ?? path));
      const present = !moved && !file ? hasHeadFile?.(path) : undefined;
      const confirmRemoval = (note: string) => {
        unscanned ??= !coverage || (files?.length ?? 0) > coverage.length
          || coverage.some(c => (c.status !== 'checked' || c.carriedOver) && (!delta || delta.has(c.path)))
          || (deltaPaths ? deltaPaths.some(p => isExcluded?.(p)) : !!isExcluded?.());
        return unscanned
          ? result('unverified', localNote('本轮有跳过或排除的文件未扫描，无法确认密钥未迁移。', 'The credential may have moved to a skipped or excluded file.'))
          : result('fixed', note);
      };
      if (!moved && (deleted.has(path) || present === false))
        return confirmRemoval(localNote('当前版本已删除该文件。', 'The file was removed from head.'));
      if (present === true && delta?.has(path) && files && !files.some(f => f.path === path))
        return confirmRemoval(localNote('该文件已还原到基线版本。', 'The file was restored to its base version.'));
      if (file?.status === 'checked' && !file.carriedOver) {
        const keys = headKeys?.get(file.path);
        if (hasDigest && !keys) return result('unverified', localNote('无法核验当前文件全文。', 'Could not scan the complete head file.'));
        if (keys?.has(symbolOrKey)) return result('still_open', localNote('当前文件仍含该密钥。', 'The head file still contains this credential.'));
        return confirmRemoval(localNote('本地扫描未再检出该密钥。', 'The local scan no longer detects this credential.'));
      }
      return result('unverified', localNote('本地扫描未覆盖该文件。', 'The local scan did not cover this file.'));
    }
    const anchors = [triggerAnchor, impactAnchor], paths = anchors.map(a => a.path);
    const hit = verified.find(f => f.id === prevId || (f.category === category && [f.triggerAnchor, f.impactAnchor].some(a =>
      anchors.some(b => a.path === b.path && a.startLine <= b.endLine && b.startLine <= a.endLine))));
    if (hit) return verifiedMatch({ prevId, severity, category, symbolOrKey }, hit, lang);
    const answers = drafts.filter(d => d.prevId === prevId);
    if (answers.length !== 1) return result('unverified', answers.length ? localNote('核销记录重复。', 'Duplicate resolution records.') : localNote('缺少核销记录。', 'Missing resolution record.'));
    const { status, note, evidenceIds } = answers[0];
    const entries = evidenceIds.flatMap(id => ledger.get(id) ?? []);
    const head = entries.some(e => e.refs.some(r => r.side === 'head'));
    if (status !== 'fixed') return head ? result(status, note, evidenceIds.filter(id => ledger.has(id))) : result('unverified', localNote('缺少本轮 head 证据。', 'Missing current head evidence.'));
    const search = (e: typeof entries[number]) => e.kind === 'search' && e.complete === true && e.side === 'head' && !e.pathPrefix;
    const cross = delta && entries.some(e => (e.kind !== 'search' || search(e))
      && e.refs.some(r => r.side === 'head' && r.line > 0 && !paths.includes(r.path) && delta.has(r.path)));
    // Refs contain only delivered rows, including separate hunks and paged diffs.
    const near = entries.some(e => e.kind !== 'search' && e.refs.some(r => r.side === 'head' && (!delta || delta.has(r.path) || cross)
      && anchors.some(a => a.path === r.path && (e.kind === 'read' && e.totalLines !== undefined && e.totalLines < a.startLine
        ? r.line >= Math.max(0, e.totalLines - anchorWindow) && r.line <= e.totalLines
        : r.line >= a.startLine - anchorWindow && r.line <= a.endLine + anchorWindow))));
    const removed = paths.filter(p => deleted.has(p));
    const deletionDiff = delta && !deletedPaths && entries.some(e => e.kind === 'diff' && e.complete && removed.includes(e.path) && delta.has(e.path));
    const covered = removed.length ? deletionDiff || (removed.some(p => !delta || delta.has(p)) && entries.some(search)) : near;
    const complete = !mandatory.has(category) || entries.every(e => e.kind !== 'search' || e.complete === true);
    return entries.length === evidenceIds.length && covered && complete
      ? result(status, note, evidenceIds) : result('unverified', localNote('本轮证据不足，无法确认修复。', 'Current evidence is insufficient to confirm the fix.'));
  });
}

export function selectFocusFiles(files: FileDiff[], input: ReReviewInput, hints: readonly { references: readonly { path: string }[] }[], size = sizeCheckedDiffs(files)) {
  const all = { focusFiles: files, carriedOverPaths: [] as string[] };
  if (input.strategy !== 'incremental' || !input.deltaPaths || !input.unchangedPaths || !exceedsShardThreshold(size.items.length, size.totalBytes)) return all;
  const focus = new Set(input.deltaPaths);
  for (const prior of input.priorFindings.concat(input.overflowPrior ?? [])) { focus.add(prior.triggerAnchor.path); focus.add(prior.impactAnchor.path); }
  for (const hint of hints) for (const ref of hint.references) focus.add(ref.path);
  const carriedOverPaths: string[] = [];
  const focusFiles = files.filter(f => {
    if (f.status !== 'checked' || !input.unchangedPaths!.has(f.path) || focus.has(f.path)) return true;
    carriedOverPaths.push(f.path);
    return false;
  });
  return focusFiles.length && carriedOverPaths.length ? { focusFiles, carriedOverPaths } : all;
}

export function blocksPrior(r: FindingResolution, failOn?: ReviewOptions['failOn']) {
  return (r.status === 'still_open' || r.status === 'worsened') && (r.severity === 'P0' || failOn === 'p1');
}

export function finishReReview(result: ReviewResult, options: ReviewOptions, files: FileDiff[] | undefined, drafts: ResolutionDraft[], delivered: Ledger,
  carried: string[] = [], hasHeadFile?: SourceView['hasHeadFile'], isExcluded?: SourceView['isExcluded'], headKeys?: HeadKeys) {
  if (!options.reReview) return;
  const { strategy, previousHeadSha, fallbackReason, priorFindings, overflowPrior = [], unpairedPrior = [], deltaPaths, deletedPaths = [] } = options.reReview;
  if (carried.length && files) {
    const coverage = new Map(result.coverage.map(c => [c.path, c])), reused = new Set(carried);
    result.coverage = files.map(({ path, status }) => reused.has(path) ? { path, status, carriedOver: true }
      : coverage.get(path) ?? { path, status: status === 'checked' ? 'skipped_budget' : status });
  }
  const resolutions = verifyResolutions(priorFindings, drafts, result.findings, files, delivered, deltaPaths, deletedPaths, options.lang, result.coverage, hasHeadFile, isExcluded, headKeys);
  const en = options.lang === 'en';
  const unverifiedBlocker = (r: FindingResolution) => r.status === 'unverified' && (r.severity === 'P0' || options.failOn === 'p1');
  const missing = resolutions.filter(unverifiedBlocker).length;
  if (missing) result.limitations.push(`Unverified prior blocking finding(s): ${missing}.`);
  const pending = (count: number, note: string) => result.limitations.push(en ? `${count} unverified. ${note}` : `${count} 条待核验。${note}`);
  if (overflowPrior.length) {
    const note = en ? `Exceeded the limit of ${priorLimit} prior findings per review.` : `超过单轮 ${priorLimit} 条 P0/P1 核销上限。`;
    pending(overflowPrior.length, note);
    for (const { id: prevId, severity, category, symbolOrKey } of overflowPrior)
      resolutions.push({ prevId, severity, category, symbolOrKey, status: 'unverified', evidenceIds: [], note });
  }
  if (unpairedPrior.length) {
    const verified = new Map(result.findings.filter(f => f.status === 'verified').map(f => [f.id, f]));
    const note = en ? 'The previous report lacks a verified anchor and this review found no verified match.' : '上轮报告缺少已核验的锚点，本轮也未核验到相同问题。';
    let unmatched = 0;
    for (const prior of unpairedPrior) {
      const hit = verified.get(prior.prevId);
      if (hit) resolutions.push(verifiedMatch(prior, hit, options.lang));
      else {
        resolutions.push({ ...prior, status: 'unverified', evidenceIds: [], note });
        unmatched++;
      }
    }
    if (unmatched) pending(unmatched, note);
  }
  const ids = new Set(resolutions.map(r => r.prevId));
  const newFindingIds = result.findings.map(f => f.id).filter(id => !ids.has(id));
  result.reReview = { strategy, previousHeadSha, fallbackReason, resolutions, newFindingIds, carriedOverFiles: carried.length,
    recheckedFiles: result.coverage.filter(c => !c.carriedOver && c.status === 'checked').length };
  if (result.status !== 'COMPLETE') return;
  if (resolutions.some(unverifiedBlocker)) { result.status = 'PARTIAL'; result.exitCode = 2; }
  else if (resolutions.some(r => blocksPrior(r, options.failOn))) result.exitCode = 1;
}

// Retain coordinates for SARIF without extending the serialized 1.4 report.
const locations = new WeakMap<FindingResolution, PriorFinding['impactAnchor']>();
export const priorLocation = (resolution: FindingResolution) => locations.get(resolution);
export function redactReview(raw: ReviewResult, input?: ReReviewInput) {
  const result = redactPayload(raw, [], true);
  copyBillingState(raw.usage, result.usage);
  input?.priorFindings.forEach((prior, i) => {
    const resolution = result.reReview?.resolutions[i];
    if (resolution) locations.set(resolution, coordinate(prior.impactAnchor));
  });
  return result;
}
