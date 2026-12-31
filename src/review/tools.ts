import { z } from 'zod';
import { categories, type CodeAnchor, type FileDiff, type Side, type SourceView, type ToolDefinition } from '../types.js';
import { linesOf, renderDiff } from '../repo/diff.js';
import { safePath } from '../repo/search.js';
import { redactPayload, redactText, sensitive } from '../security/guard.js';

const path = z.string().max(1024).refine(safePath);
const line = z.int().min(1);
const side = z.enum(['base', 'head']);
const span = { startLine: line, endLine: line };
const validSpan = ({ startLine, endLine }: { startLine: number; endLine: number }) =>
  endLine >= startLine && endLine - startLine < 250;
const anchor = z.strictObject({ path, side, ...span, code: z.string().max(12000).regex(/\S/) })
  .refine(validSpan, 'Invalid anchor span')
  .superRefine(({ startLine, endLine, code }, ctx) => {
    const lineCount = code.replace(/\r\n/g, '\n').replace(/[ \t\r]+$/gm, '').replace(/^\n+|\n+$/g, '').split('\n').length;
    const expected = endLine - startLine + 1;
    if (expected === lineCount && lineCount <= 250) return;
    const hint = lineCount <= 250 ? `set endLine to ${startLine + lineCount - 1}` : 'shorten code to <= 250 lines';
    ctx.addIssue({ code: 'custom', path: ['endLine'],
      message: `Code has ${lineCount} line(s), expected ${expected} for ${startLine}..${endLine} (${hint})` });
  });
const evidenceIds = z.array(z.string().min(1).max(1200)).max(50);
const prose = z.string().trim().min(1).max(3000);
export const draftSchema = z.strictObject({
  symbolOrKey: z.string().trim().min(1).max(320), severity: z.enum(['P0', 'P1', 'P2']),
  category: z.enum(categories.filter(category => category !== 'secret_leak')), attribution: z.enum(['introduced', 'worsened', 'pre_existing', 'unknown']),
  triggerAnchor: anchor, impactAnchor: anchor, change: prose, trigger: prose, impact: prose, regression: prose,
  evidenceIds: evidenceIds.min(1), guardCheck: z.strictObject({ checked: z.boolean(), evidenceIds, note: prose }),
  title: prose, recommendation: prose,
});
export type Draft = z.infer<typeof draftSchema>;
const offset = z.int().nonnegative().optional();
const prefix = z.string().max(1024).refine(p => p === '' || p === '.' || p === './' || safePath(p.replace(/\/$/, ''))).optional();
const scope = { path: prefix, pathPrefix: prefix, offset };
const normalize = (value?: string) => !value || /^\.\/?$/.test(value) ? undefined : value.replace(/\/$/, '');
export const schemas = {
  get_diff: z.strictObject({ path, offset }),
  read_file: z.strictObject({ path, side, ...span }).refine(({ startLine, endLine }) => endLine >= startLine, 'End precedes start'),
  search_code: z.strictObject({ ...scope, query: z.string().min(1).max(300).regex(/^[^\n\0]+$/), regex: z.boolean().optional(),
    side: side.optional(), wordBoundary: z.boolean().optional(), lineOffset: offset }),
  list_files: z.strictObject({ ...scope, depth: z.int().positive().optional() }),
  submit_review: z.strictObject({ findings: z.array(draftSchema).max(200), summary: z.string().max(8000) }),
};
export type Submission = z.infer<typeof schemas.submit_review>;
const descriptions = {
  get_diff: 'Read a changed file’s numbered diff and evidence ID (use offset for >80KB paged diffs).',
  read_file: 'Read a numbered source range on the requested side and register evidence.',
  search_code: 'Search head/base literally or by simple regex (≤300, use wordBoundary for whole words). pathPrefix or path scopes results. Page files by offset and matches per file by lineOffset. Incomplete searches cannot prove absence.',
  list_files: 'List snapshot files and directories under pathPrefix or path, depth 1 by default. Page using nextOffset (200 entries).',
  submit_review: 'Submit the final evidence-backed review. Submit an empty array for clean changes.',
};
export const definitions: readonly ToolDefinition[] = Object.freeze(
  (Object.keys(schemas) as (keyof typeof schemas)[]).map(name => ({
    type: 'function' as const, function: { name, description: descriptions[name], parameters: z.toJSONSchema(schemas[name]) },
  })),
);
type Ref = { path: string; side: 'base' | 'head'; line: number; text?: string };
export type Evidence = { refs: Ref[]; complete: boolean } & (
  { kind: 'read'; path?: string; text?: string; totalLines?: number } | { kind: 'search'; query?: string; side?: Side; pathPrefix?: string } | { kind: 'diff'; path: string });
export type Ledger = Map<string, Evidence>;
export type DeliveredRead = { startLine: number; endLine: number; evidenceId: string; totalLines?: number };

function readCoverage(request: z.infer<typeof schemas.read_file>, ranges: DeliveredRead[]) {
  const { path, side, startLine } = request;
  const endLine = Math.min(request.endLine, ranges[0].totalLines ?? request.endLine);
  if (startLine > endLine) return;
  const overlaps = ranges.filter(r => r.startLine <= endLine && r.endLine >= startLine)
    .map(r => ({ startLine: Math.max(startLine, r.startLine), endLine: Math.min(endLine, r.endLine), evidenceId: r.evidenceId }))
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  const groups: DeliveredRead[][] = [];
  for (const range of overlaps) {
    const group = groups.at(-1), last = group?.at(-1);
    if (!group || !last || range.startLine > last.endLine + 1) groups.push([range]);
    else if (range.endLine > last.endLine) {
      while (group.length > 1 && group.at(-2)!.endLine + 1 >= range.startLine) group.pop();
      group.push(range);
    }
  }
  const first = groups[0], last = groups.at(-1);
  const leading = first?.[0].startLine === startLine ? first : [];
  if (leading.at(-1)?.endLine === endLine) {
    const evidenceIds = leading.map(r => r.evidenceId);
    return { evidenceId: evidenceIds[0], evidenceIds, path, side, startLine, endLine, alreadyProvided: true as const,
      ...(endLine < request.endLine && { totalLines: endLine }),
      note: 'Requested lines already provided in ' + evidenceIds.join(', ') + '.' };
  }
  const trailing = last?.at(-1)?.endLine === endLine ? last : [];
  if (!leading.length && !trailing.length) return;
  const trimmedArgs = { path, side, startLine: leading.length ? leading.at(-1)!.endLine + 1 : startLine,
    endLine: trailing.length ? trailing[0].startLine - 1 : endLine };
  return { alreadyProvided: false as const, trimmedArgs, alreadyProvidedRanges: [...leading, ...trailing] };
}

export function providedEvidence(name: string, args: unknown, initialDiffIds: Map<string, string>, deliveredReads: Map<string, DeliveredRead[]>) {
  if (name === 'get_diff') {
    const request = schemas.get_diff.safeParse(args);
    if (!request.success || request.data.offset) return;
    const { path } = request.data, evidenceId = initialDiffIds.get(path);
    if (evidenceId) return { evidenceId, path, alreadyProvided: true as const, note: 'Full diff already provided in initial payload as ' + evidenceId + '.' };
  }
  if (name === 'read_file') {
    const request = schemas.read_file.safeParse(args);
    if (!request.success) return;
    const ranges = deliveredReads.get(request.data.side + ':' + request.data.path);
    if (ranges?.length) return readCoverage(request.data, ranges);
  }
}

const prefixes = { diff: 'D', read: 'R', search: 'S' } as const;
export function nextEvidenceId(ledger: Ledger, kind: Evidence['kind']): string {
  let ordinal = 1;
  for (const entry of ledger.values()) if (entry.kind === kind) ordinal++;
  return prefixes[kind] + ordinal;
}

function register(ledger: Ledger, evidence: Evidence): string {
  const id = nextEvidenceId(ledger, evidence.kind);
  ledger.set(id, evidence);
  return id;
}

export function readEvidence(ledger: Ledger, path: string, side: Side, startLine: number, selected: string[], totalLines: number): string {
  const refs = selected.map((_, i) => ({ path, side, line: startLine + i }));
  if (!totalLines) refs.push({ path, side, line: 0 });
  return register(ledger, { refs, complete: true, kind: 'read', path, totalLines, text: redactText(selected.join('\n')) });
}

export function covers(ledger: Ledger, ids: string[], anchor: CodeAnchor): boolean {
  const lines = new Set(ids.flatMap(id => (ledger.get(id)?.refs ?? [])
    .filter(ref => ref.path === anchor.path && ref.side === anchor.side).map(ref => ref.line)));
  for (let line = anchor.startLine; line <= anchor.endLine; line++) if (!lines.has(line)) return false;
  return true;
}

export function diffEvidence(ledger: Ledger, file: FileDiff, slice?: { start: number; end: number }): string {
  const { path, oldPath, lines } = file;
  const { start, end } = slice ?? { start: 0, end: lines.length };
  const complete = !file.fragment && start === 0 && end >= lines.length;
  const previous = [...ledger].find(([, entry]) => entry.kind === 'diff' && entry.path === path);
  if (previous?.[1].complete) return previous[0];
  const refs = previous && !complete ? [...previous[1].refs] : [];
  for (let i = start; i < Math.min(end, lines.length); i++) {
    const { base, head } = lines[i];
    if (base !== undefined) refs.push({ path: oldPath ?? path, side: 'base', line: base });
    if (head !== undefined) refs.push({ path, side: 'head', line: head });
  }
  const entry: Evidence = { kind: 'diff', path, refs, complete };
  if (!previous) return register(ledger, entry);
  ledger.set(previous[0], entry);
  return previous[0];
}

type DiffSlice = { path: string; start: number; end: number; total: number };
type Result = { data: object; submission?: Submission; covered?: string; diffSlice?: DiffSlice };
function diffPage(files: FileDiff[], args: unknown): (ledger: Ledger) => Result {
  const { path, offset = 0 } = schemas.get_diff.parse(args);
  const file = files.find(item => item.path === path && item.status === 'checked');
  if (!file) throw new Error('Diff unavailable');
  const totalLines = file.lines.length;
  if (offset && offset >= totalLines) throw new Error(`Offset outside diff. Diff has ${totalLines} lines`);
  let end = totalLines, diff = offset ? '' : renderDiff(file);
  if (offset || Buffer.byteLength(diff) > 80_000) {
    end = offset;
    let size = 0;
    const rows = [];
    while (end < totalLines) {
      const row = renderDiff({ ...file, lines: [file.lines[end]] });
      size += Buffer.byteLength(row) + Number(end > offset);
      if (size > 60_000 && end > offset) break;
      if (size > 80_000) throw new Error('Diff exceeds tool budget');
      rows.push(row);
      end++;
    }
    diff = rows.join('\n');
  }
  const nextOffset = end < totalLines ? end : null;
  const diffSlice = { path, start: offset, end, total: totalLines };
  return ledger => ({
    data: { evidenceId: diffEvidence(ledger, file, diffSlice), diff, offset, nextOffset, totalLines, truncated: nextOffset !== null },
    ...(!offset && nextOffset === null && { covered: path }), diffSlice,
  });
}

async function listing(source: SourceView, args: unknown, signal?: AbortSignal) {
  const { path, pathPrefix, depth = 1, offset = 0 } = schemas.list_files.parse(args);
  const root = normalize(pathPrefix ?? path);
  const paths = await (source.listPaths?.(root, signal) ?? source.listFingerprintPaths(signal));
  const entries = new Map<string, 'file' | 'directory'>();
  for (const item of paths) {
    if (root && item !== root && !item.startsWith(root + '/')) continue;
    if (!safePath(item) || sensitive(item) || source.isExcluded?.(item) || source.hasHeadFile?.(item) === false) continue;
    const relative = root && item !== root ? item.slice(root.length + 1) : item;
    const parts = relative.split('/');
    if (item === root || parts.length <= depth) entries.set(item, 'file');
    else entries.set((root ? root + '/' : '') + parts.slice(0, depth).join('/'), 'directory');
  }
  const page = [...entries.keys()].sort().slice(offset, offset + 200).map(path => ({ path, type: entries.get(path) }));
  return redactPayload({ entries: page, total: entries.size, nextOffset: entries.size > offset + page.length ? offset + page.length : null }, [], true);
}

export async function invoke(name: string, args: unknown, source: SourceView, files: FileDiff[], ledger: Ledger, signal?: AbortSignal) {
  return (await prepare(name, args, source, files, signal))(ledger);
}

// I/O may finish out of order. Only applying the returned function allocates an evidence ID.
export async function prepare(name: string, args: unknown, source: SourceView, files: FileDiff[], signal?: AbortSignal, submitSchema: z.ZodType<Submission> = schemas.submit_review):
Promise<(ledger: Ledger) => Result> {
  switch (name) {
    case 'get_diff': return diffPage(files, args);
    case 'read_file': {
      const { path, side, startLine, endLine } = schemas.read_file.parse(args);
      const rows = linesOf((await source.read(path, side, signal)).replace(/\r\n/g, '\n'));
      if (startLine > Math.max(1, rows.length)) throw new Error(`Start line outside file. File has ${rows.length} lines`);
      const actualEnd = Math.min(endLine, rows.length, startLine + 599);
      const selected = rows.slice(startLine - 1, actualEnd);
      const numbered = selected.map((text, i) => `L${startLine + i}| ${text}`).join('\n');
      if (Buffer.byteLength(numbered) > 160_000) throw new Error('Read exceeds tool budget');
      return ledger => ({ data: {
        evidenceId: readEvidence(ledger, path, side, startLine, selected, rows.length),
        startLine: rows.length ? startLine : 0, endLine: actualEnd, totalLines: rows.length, truncated: actualEnd < Math.min(endLine, rows.length), text: numbered,
      } });
    }
    case 'list_files': {
      const data = await listing(source, args, signal);
      return () => ({ data });
    }
    case 'search_code': {
      const { query, path, pathPrefix: explicit, ...options } = schemas.search_code.parse(args);
      const pathPrefix = normalize(explicit ?? path);
      const result = await source.search(query, pathPrefix, signal, options);
      const side = result.searchedScope.side;
      if (Buffer.byteLength(JSON.stringify(result)) > 160_000) throw new Error('Search result exceeds tool budget');
      const complete = !result.truncated && !result.unavailablePaths.length;
      const refs = result.matches.flatMap(({ path, lines }) => lines.map(({ line, text }) =>
        ({ path, side, line, ...(side === 'base' && complete ? { text: redactText(text) } : {}) })));
      return ledger => ({ data: { evidenceId: register(ledger, { refs, complete, kind: 'search', query, side, pathPrefix }), ...result, complete } });
    }
    case 'submit_review': {
      const submission = submitSchema.parse(args);
      return () => ({ data: { accepted: true }, submission });
    }
    default:
      throw new Error('Unknown tool');
  }
}

export function toolError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return redactText(error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')).slice(0, 3000);
  }
  if (error instanceof SyntaxError) return 'Arguments must be valid JSON';
  return redactText(error instanceof Error ? error.message : 'Tool failed').slice(0, 500);
}
