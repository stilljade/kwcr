import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { categories, hasCoverageGap, type FileDiff, type Finding, type PriorIdentity, type ReReviewInput, type ReviewMeta, type ReviewResult, type Severity, type SourceView } from './types.js';
import { evidenceFor, registerEvidence } from './review/loop.js';
import { blocksPrior, partitionPriorFindings } from './review/rereview.js';
import { coverageLabels } from './report.js';
import { hash, redactText, sanitizeOutbound } from './security/guard.js';

const isWin = process.platform === 'win32';
const noFollow = isWin ? 0 : (constants.O_NOFOLLOW ?? 0);
const nonBlock = isWin ? 0 : (constants.O_NONBLOCK ?? 0);
const idPattern = /^[a-z0-9][a-z0-9_-]{2,63}$/i;
export const MAX_DIAGNOSTICS_BYTES = 2_097_152;

export const policySchema = z.strictObject({
  exclude: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  rules: z.array(z.string().trim().min(1).max(1000)).max(50).optional(),
  ignoreIds: z.array(z.string().trim().regex(idPattern, 'Invalid ignoreId')).max(500).optional(),
  failOn: z.enum(['p0', 'p1']).optional(),
});
export type RepoPolicy = z.infer<typeof policySchema>;

const baselineId = z.string().trim().min(1).max(128);
const baselineSchema = z.object({
  ignoreIds: z.array(baselineId).max(5000).optional(),
  findings: z.array(z.object({ id: baselineId, severity: z.enum(['P0', 'P1', 'P2']).optional() })).max(5000).optional(),
}).refine(b => b.ignoreIds !== undefined || b.findings !== undefined);

export function readSafeRegularFile(file: string, maxBytes: number, label: string): string {
  if (!file.trim()) throw new Error(`Invalid ${label}`);
  let linkStat;
  try { linkStat = lstatSync(file); } catch { throw new Error(`${label} file not found or unreadable`); }
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new Error(`${label} must be a regular file without symbolic links`);
  }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | noFollow | nonBlock); }
  catch { throw new Error(`${label} must be a regular file without symbolic links`); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(`${label} must be a regular file of at most ${maxBytes} bytes`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function globPattern(raw: string): string {
  let pattern = raw.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  if (pattern.endsWith('/')) pattern += '**';
  pattern = pattern.replace(/\*{3,}/g, '**').replace(/(?:\/\*\*){2,}/g, '/**');
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith('**/', i)) { out += '(?:.+/)?'; i += 2; }
    else if (pattern.startsWith('/**', i) && i + 3 === pattern.length) { out += '(?:/.*)?'; i += 2; }
    else if (pattern.startsWith('**', i)) { out += '.*'; i += 1; }
    else if (pattern[i] === '*') out += '[^/]*';
    else if (pattern[i] === '?') out += '[^/]';
    else out += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return out;
}

export function globToRegExp(raw: string): RegExp {
  return new RegExp('^' + globPattern(raw) + '$');
}

function diagnosticFilter(globs: readonly string[], aliases: string[]) {
  const boundary = '[^\\p{L}\\p{N}_.-]';
  const patterns = [...globs.map(globPattern), ...aliases.map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))];
  const references = patterns.map(pattern => new RegExp(`(?:^|${boundary})${pattern}(?=$|${boundary})`, 'u'));
  return (line: string) => {
    const normalized = line.replaceAll('\\', '/');
    return !references.some(re => re.test(normalized));
  };
}

class SuppressionIds extends Set<string> {
  readonly severities = new Map<string, Severity>();
}

function loadBaseline(file: string, explicit?: string[]): SuppressionIds {
  const raw = readSafeRegularFile(file, 1_048_576, 'Baseline');
  let parsedJson: unknown;
  try { parsedJson = JSON.parse(raw); } catch { throw new Error('Baseline must be valid JSON'); }
  const parsed = baselineSchema.safeParse(parsedJson);
  if (!parsed.success) throw new Error('Invalid baseline format: expected { ignoreIds } or a kwcr JSON report');
  const ids = new SuppressionIds(explicit);
  for (const id of parsed.data.ignoreIds ?? []) ids.add(id);
  for (const { id, severity } of parsed.data.findings ?? []) {
    const prior = ids.severities.get(id);
    if (severity && (!ids.has(id) || (prior && severity < prior))) ids.severities.set(id, severity);
    ids.add(id);
  }
  return ids;
}
export const loadBaselineIds = (file: string): string[] => [...loadBaseline(file)];

export function formatDiagnostics(rawText: string, changedPaths: readonly string[], maxBytes = 32_768): string {
  const header = 'Trusted static diagnostics (verify against source):\n';
  const budget = maxBytes - Buffer.byteLength(header);
  if (budget <= 0) return '';
  const lines = sanitizeOutbound(redactText(rawText)).split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
  if (!lines.length) return '';
  const relevant: string[] = [], other: string[] = [], selected: string[] = [];
  for (const line of lines) (changedPaths.some(path => line.includes(path)) ? relevant : other).push(line);
  let used = 0;
  for (const line of [...relevant, ...other]) {
    let clipped = line;
    if (Buffer.byteLength(clipped) > 1024) {
      clipped = clipped.slice(0, 1020);
      while (Buffer.byteLength(clipped) > 1020) clipped = clipped.slice(0, Math.max(1, clipped.length - 32));
      clipped += '...';
    }
    const needed = Buffer.byteLength(clipped) + (selected.length ? 1 : 0);
    if (used + needed > budget) break;
    selected.push(clipped);
    used += needed;
  }
  return selected.length ? header + selected.join('\n') : '';
}

export async function prepareReviewInputs(options: {
  source: SourceView; configPath?: string; baselinePath?: string; diagnosticsPath?: string;
  extraDiagnostics?: string;
  collectDiagnostics?: (paths: readonly string[], includeLine: (line: string) => boolean) => Promise<string>;
  contextPath?: string; cliFailOn?: 'p0' | 'p1'; signal?: AbortSignal;
}): Promise<{ source: SourceView; context?: string; diagnostics?: string; failOn: 'p0' | 'p1'; ignoreIds: Set<string>; policyHash: string }> {
  const { source, configPath, baselinePath, diagnosticsPath, contextPath, cliFailOn, signal } = options;
  const rawFiles = await source.diff(signal);
  const policyLimitations: string[] = [];
  let policy: RepoPolicy = {};

  if (configPath !== undefined) {
    const text = readSafeRegularFile(configPath, 32_768, 'Policy config');
    try { policy = policySchema.parse(JSON.parse(text)); }
    catch (error) { throw new Error(`Invalid policy config: ${error instanceof Error ? error.message : 'parse error'}`); }
  } else {
    if (rawFiles.some(file => file.path === '.kwcr.json' && !file.deleted)) {
      policyLimitations.push('Head .kwcr.json ignored for safety; using base policy.');
    }
    let basePolicyText: string | undefined;
    try {
      basePolicyText = source.readRawBase ? await source.readRawBase('.kwcr.json', 65_536, signal) : await source.read('.kwcr.json', 'base', signal);
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
    if (basePolicyText !== undefined) {
      if (Buffer.byteLength(basePolicyText) > 65_536) throw new Error('Base .kwcr.json exceeds byte limit');
      try { policy = policySchema.parse(JSON.parse(basePolicyText)); }
      catch { throw new Error('Invalid base .kwcr.json: expected a valid JSON policy'); }
    }
  }

  const matchers = (policy.exclude ?? []).map(globToRegExp);
  const matches = (path: string) => matchers.some(re => re.test(path));
  const excludedPaths = new Set<string>();
  let filteredFiles: FileDiff[] = rawFiles;
  if (matchers.length || source.isExcluded) {
    filteredFiles = rawFiles.filter(({ path, oldPath }) => {
      if (!matches(path) && !source.isExcluded?.(path)) return true;
      excludedPaths.add(path);
      if (oldPath) excludedPaths.add(oldPath);
      return false;
    });
    const excluded = rawFiles.length - filteredFiles.length;
    if (excluded > 0) policyLimitations.push(`Excluded by policy: ${excluded} file(s).`);
  }

  const ignoreIds = baselinePath === undefined ? new Set(policy.ignoreIds) : loadBaseline(baselinePath, policy.ignoreIds);

  const sections: string[] = [];
  if (contextPath !== undefined) {
    const ctx = sanitizeOutbound(redactText(readSafeRegularFile(contextPath, 131_072, 'Context'))).trim();
    if (ctx) sections.push(ctx);
  }
  if (policy.rules?.length) {
    sections.push('Repository review rules:\n' + policy.rules.map(rule => `- ${sanitizeOutbound(redactText(rule))}`).join('\n'));
  }
  let diagnostics: string | undefined;
  if (diagnosticsPath !== undefined || options.extraDiagnostics || options.collectDiagnostics) {
    const supplied = diagnosticsPath === undefined ? '' : readSafeRegularFile(diagnosticsPath, MAX_DIAGNOSTICS_BYTES, 'Diagnostics');
    const includeLine = diagnosticFilter(policy.exclude ?? [], [...excludedPaths].filter(path => !matches(path)));
    const checked = filteredFiles.filter(f => f.status === 'checked' && !f.deleted).map(f => f.path);
    const collected = await options.collectDiagnostics?.(checked, includeLine);
    const raw = [supplied, options.extraDiagnostics, collected].filter(Boolean).join('\n');
    const allowed = excludedPaths.size || matchers.length
      ? sanitizeOutbound(stripVTControlCharacters(redactText(raw))).split(/\r\n?|\n/).filter(includeLine).join('\n') : raw;
    diagnostics = formatDiagnostics(allowed, filteredFiles.map(f => f.path)) || undefined;
    if (diagnostics) sections.push(diagnostics);
  }

  const wrappedSource: SourceView = {
    meta: source.meta, inspectDelta: source.inspectDelta?.bind(source),
    isExcluded: path => path === undefined ? excludedPaths.size > 0 || !!source.isExcluded?.()
      : excludedPaths.has(path) || !!source.isExcluded?.(path) || (matches(path) && source.hasHeadFile?.(path) !== false),
    hasHeadFile: source.hasHeadFile?.bind(source) ?? (path => {
      const file = rawFiles.find(f => f.path === path);
      return file && !file.deleted;
    }),
    get limitations() { return [...source.limitations, ...policyLimitations]; },
    diff: async () => filteredFiles,
    readRawBase: source.readRawBase?.bind(source),
    read: (path, side, sig) => source.read(path, side, sig),
    search: (query, prefix, sig, opts) => source.search(query, prefix, sig, opts),
    listFingerprintPaths: sig => source.listFingerprintPaths(sig),
    checkFreshness: sig => source.checkFreshness(sig),
  };
  const failOn = cliFailOn ?? policy.failOn ?? 'p0';
  const policyHash = hash(JSON.stringify({ exclude: policy.exclude ?? [], rules: policy.rules ?? [], ignoreIds: policy.ignoreIds ?? [], failOn, diagnostics })).slice(0, 16);
  return {
    source: wrappedSource,
    context: sections.length ? sections.join('\n\n') : undefined,
    diagnostics, failOn, policyHash,
    ignoreIds,
  };
}

export function applySuppression(result: ReviewResult, ignoreIds: ReadonlySet<string>, failOn: 'p0' | 'p1' = 'p0'): ReviewResult {
  if (!ignoreIds.size || !result.findings.length) return result;
  const levels = ignoreIds instanceof SuppressionIds ? ignoreIds.severities : undefined;
  const findings = result.findings.filter(({ category, id, severity }) =>
    category === 'secret_leak' || !ignoreIds.has(id) || severity < (levels?.get(id) ?? 'P0'));
  const suppressedCount = result.findings.length - findings.length;
  if (!suppressedCount) return result;
  const blocked = result.reReview?.resolutions.some(r => blocksPrior(r, failOn)) || findings.some(item => item.status === 'verified' && (item.severity === 'P0' || (item.severity === 'P1' && failOn === 'p1')));
  const exitCode = result.status === 'COMPLETE' ? (blocked ? 1 : 0) : result.exitCode;
  const updated: ReviewResult = { ...result, findings, exitCode, suppressedCount };
  if (result.reReview) updated.reReview = { ...result.reReview, newFindingIds: result.reReview.newFindingIds.filter(id => !ignoreIds.has(id) || findings.some(f => f.id === id)) };
  registerEvidence(updated, evidenceFor(result));
  return updated;
}

const str = z.string(), ids = z.array(str);
const anchor = z.object({ path: str.min(1), side: z.enum(['base', 'head']), startLine: z.int().positive(), endLine: z.int().positive(), code: str })
  .refine(a => a.startLine <= a.endLine);
const previousSchema = z.object({
  schemaVersion: z.enum(['1.2', '1.3', '1.4']), status: z.enum(['COMPLETE', 'PARTIAL', 'STALE', 'FAILED']),
  meta: z.object({ repoHash: str.min(1), mode: z.enum(['working', 'staged', 'commit', 'range']),
    baseSha: str.optional(), headSha: str.optional(), policyHash: str.min(1) }).optional(),
  reReview: z.object({ resolutions: z.array(z.object({
    prevId: str, severity: z.enum(['P0', 'P1']), category: z.enum(categories), symbolOrKey: str,
    status: z.enum(['fixed', 'still_open', 'worsened', 'unverified']),
  })) }).optional(),
  findings: z.array(z.object({
    id: str.min(1).max(128), severity: z.enum(['P0', 'P1', 'P2']), category: z.enum(categories), status: z.enum(['verified', 'suspected']),
    symbolOrKey: str.min(1).max(320), triggerAnchor: anchor, impactAnchor: anchor, evidenceIds: ids,
    attribution: z.enum(['introduced', 'worsened', 'pre_existing', 'unknown']), guardCheck: z.object({ checked: z.boolean(), evidenceIds: ids, note: str }),
    change: str, trigger: str, impact: str, regression: str, title: str, recommendation: str,
  })),
  coverage: z.array(z.object({ path: str, status: z.enum(Object.keys(coverageLabels) as (keyof typeof coverageLabels)[]) })),
  suppressedCount: z.int().nonnegative().optional(),
});
export function loadPreviousReport(file: string) {
  const raw = readSafeRegularFile(file, 16_777_216, 'Previous report');
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new Error('Previous report must be valid JSON'); }
  const parsed = previousSchema.safeParse(json);
  if (!parsed.success) throw new Error('Invalid previous report format');
  return parsed.data;
}

type PreviousReport = ReturnType<typeof loadPreviousReport>;
function priorHistory({ findings, reReview }: PreviousReport) {
  const open = new Map<string, PriorIdentity>(), verified = new Map<string, Finding>();
  for (const { prevId, status, severity, category, symbolOrKey } of reReview?.resolutions ?? []) {
    if (status !== 'fixed' && open.get(prevId)?.severity !== 'P0') open.set(prevId, { prevId, severity, category, symbolOrKey });
  }
  for (const f of findings) {
    if (f.status !== 'verified') continue;
    const severity = verified.get(f.id)?.severity ?? open.get(f.id)?.severity;
    verified.set(f.id, severity && severity < f.severity ? { ...f, severity } : f);
  }
  return { verified, unpaired: [...open.values()].filter(r => !verified.has(r.prevId)) };
}

export function ineligible(report: PreviousReport, current: Pick<ReviewMeta, 'repoHash' | 'baseSha' | 'policyHash'>, history = priorHistory(report)) {
  const { meta } = report;
  if (report.status !== 'COMPLETE') return 'Previous report is not COMPLETE.';
  if (report.coverage.some(hasCoverageGap)) return 'Previous report has coverage gaps.';
  if (report.suppressedCount) return 'Previous report has suppressed findings.';
  if (history.unpaired.length) return 'Previous report has unresolved prior findings without verified entries.';
  if (!meta) return 'Previous report lacks metadata.';
  if (meta.repoHash !== current.repoHash) return 'Repository hash changed.';
  if (!meta.baseSha || meta.baseSha !== current.baseSha) return 'Base SHA changed or missing.';
  if (meta.policyHash !== current.policyHash) return 'Policy hash changed.';
  if (!meta.headSha || !/^[0-9a-f]{40}$/i.test(meta.headSha)) return 'Missing or invalid previous head SHA.';
}

export async function resolveReReview(file: string | undefined, meta: ReviewMeta, source: SourceView, signal?: AbortSignal): Promise<ReReviewInput> {
  if (file === undefined) return { strategy: 'full_fallback', fallbackReason: 'No eligible previous COMPLETE report found in archive.', priorFindings: [] };
  const report = loadPreviousReport(file);
  if (report.meta && report.meta.repoHash !== meta.repoHash)
    return { strategy: 'full_fallback', fallbackReason: 'Repository hash changed.', priorFindings: [] };
  const history = priorHistory(report);
  const priors = partitionPriorFindings(history.verified.values());
  const previousHeadSha = report.meta?.headSha;
  const fallback = (fallbackReason: string): ReReviewInput =>
    ({ strategy: priors.priorFindings.length ? 'full_with_prior' : 'full_fallback', fallbackReason, previousHeadSha, ...priors, unpairedPrior: history.unpaired });
  if (meta.mode !== 'range') return fallback('Incremental review requires range mode (current: ' + meta.mode + ').');
  const reason = ineligible(report, meta, history);
  if (reason) return fallback(reason);
  if (!previousHeadSha || !meta.headSha || !source.inspectDelta) return fallback('Git delta inspection unavailable.');
  if (previousHeadSha.toLowerCase() === meta.headSha.toLowerCase()) return fallback('Previous and current head SHA are identical.');
  try {
    const { ancestor, deltaPaths, deletedPaths, unchangedPaths } = await source.inspectDelta(previousHeadSha, signal);
    if (!ancestor) return fallback('Previous head is missing or not an ancestor of current head.');
    return { strategy: 'incremental', previousHeadSha, ...priors, deltaPaths, deletedPaths, unchangedPaths };
  } catch { signal?.throwIfAborted(); return fallback('Git delta inspection failed.'); }
}
