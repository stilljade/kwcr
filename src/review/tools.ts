import { z } from 'zod';
import { categories, type CodeAnchor, type FileDiff, type Side, type SourceView, type ToolDefinition } from '../types.js';
import { linesOf, renderDiff } from '../repo/diff.js';
import { safePath } from '../repo/view.js';
import { redactText } from '../security/guard.js';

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
  symbolOrKey: z.string().trim().min(1).max(160), severity: z.enum(['P0', 'P1', 'P2']),
  category: z.enum(categories.filter(category => category !== 'secret_leak')), attribution: z.enum(['introduced', 'worsened', 'pre_existing', 'unknown']),
  triggerAnchor: anchor, impactAnchor: anchor, change: prose, trigger: prose, impact: prose, regression: prose,
  evidenceIds: evidenceIds.min(1), guardCheck: z.strictObject({ checked: z.boolean(), evidenceIds, note: prose }),
  title: prose, recommendation: prose,
});
export type Draft = z.infer<typeof draftSchema>;
export const schemas = {
  get_diff: z.strictObject({ path, offset: z.int().nonnegative().optional() }),
  read_file: z.strictObject({ path, side, ...span }).refine(({ startLine, endLine }) => endLine >= startLine, 'End precedes start'),
  search_code: z.strictObject({ query: z.string().min(1).max(250).regex(/^[^\n\0]+$/), pathPrefix: path.optional(),
    side: side.optional(), wordBoundary: z.boolean().optional(), offset: z.int().nonnegative().optional() }),
  submit_review: z.strictObject({ findings: z.array(draftSchema).max(30), summary: z.string().max(3000) }),
};
export type Submission = z.infer<typeof schemas.submit_review>;
const descriptions = {
  get_diff: 'Read a changed file’s numbered diff and evidence ID (use offset for >80KB paged diffs).',
  read_file: 'Read a numbered source range on the requested side and register evidence.',
  search_code: 'Search base or head literally with optional word boundaries and file offset for callers and safeguards. Truncated or scoped searches cannot prove absence.',
  submit_review: 'Submit the final evidence-backed review. Submit an empty array for clean changes.',
};
export const definitions: readonly ToolDefinition[] = Object.freeze(
  (Object.keys(schemas) as (keyof typeof schemas)[]).map(name => ({
    type: 'function' as const, function: { name, description: descriptions[name], parameters: z.toJSONSchema(schemas[name]) },
  })),
);
type Ref = { path: string; side: 'base' | 'head'; line: number };
type Evidence = { refs: Ref[]; complete: boolean } & (
  { kind: 'read'; path?: string; text?: string; totalLines?: number } | { kind: 'search'; query?: string; side?: Side; pathPrefix?: string } | { kind: 'diff'; path: string });
export type Ledger = Map<string, Evidence>;

const prefixes = { diff: 'D', read: 'R', search: 'S' } as const;
function register(ledger: Ledger, evidence: Evidence): string {
  let ordinal = 1;
  for (const [id, entry] of ledger) {
    if (entry.kind === 'diff' && evidence.kind === 'diff' && entry.path === evidence.path) return id;
    if (entry.kind === evidence.kind) ordinal++;
  }
  const id = prefixes[evidence.kind] + ordinal;
  ledger.set(id, evidence);
  return id;
}

export function covers(ledger: Ledger, ids: string[], anchor: CodeAnchor): boolean {
  const lines = new Set(ids.flatMap(id => (ledger.get(id)?.refs ?? [])
    .filter(ref => ref.path === anchor.path && ref.side === anchor.side).map(ref => ref.line)));
  for (let line = anchor.startLine; line <= anchor.endLine; line++) if (!lines.has(line)) return false;
  return true;
}

function diffRefs(file: FileDiff, lines = file.lines): Ref[] {
  return lines.flatMap<Ref>(row => [
    ...(row.base === undefined ? [] : [{ path: file.oldPath ?? file.path, side: 'base' as const, line: row.base }]),
    ...(row.head === undefined ? [] : [{ path: file.path, side: 'head' as const, line: row.head }]),
  ]);
}

export function diffEvidence(ledger: Ledger, file: FileDiff, slice?: { start: number; end: number }): string {
  const lines = slice ? file.lines.slice(slice.start, slice.end) : file.lines;
  const refs = diffRefs(file, lines);
  const full = !slice || (slice.start === 0 && slice.end >= file.lines.length);
  for (const [id, entry] of ledger) {
    if (entry.kind === 'diff' && entry.path === file.path) {
      ledger.set(id, { refs: [...entry.refs, ...refs], complete: entry.complete || full, kind: 'diff', path: file.path });
      return id;
    }
  }
  return register(ledger, { refs, complete: full, kind: 'diff', path: file.path });
}

type DiffSlice = { path: string; start: number; end: number; total: number };
type Result = { data: unknown; submission?: Submission; covered?: string; diffSlice?: DiffSlice };
export async function invoke(name: string, args: unknown, source: SourceView, files: FileDiff[], ledger: Ledger, signal?: AbortSignal) {
  return (await prepare(name, args, source, files, signal))(ledger);
}

// I/O may finish out of order. Only applying the returned function allocates an evidence ID.
export async function prepare(name: string, args: unknown, source: SourceView, files: FileDiff[], signal?: AbortSignal, submitSchema: z.ZodType<Submission> = schemas.submit_review):
Promise<(ledger: Ledger) => Result> {
  switch (name) {
    case 'get_diff': {
      const { path, offset = 0 } = schemas.get_diff.parse(args);
      const file = files.find(item => item.path === path && item.status === 'checked');
      if (!file) throw new Error('Diff unavailable');
      const full = renderDiff(file);
      const totalLines = file.lines.length;
      if (offset === 0 && Buffer.byteLength(full) <= 80_000) {
        return ledger => ({
          data: { evidenceId: diffEvidence(ledger, file), diff: full, offset: 0, nextOffset: null, totalLines, truncated: false },
          covered: path, diffSlice: { path, start: 0, end: totalLines, total: totalLines },
        });
      }
      if (offset >= totalLines && totalLines > 0) throw new Error(`Offset outside diff. Diff has ${totalLines} lines`);
      const rendered = file.lines.map(row => `[${row.kind}L${row.kind === '-' ? row.base : row.head}] ${row.text}`);
      let end = offset, size = 0;
      while (end < totalLines) {
        const rowBytes = Buffer.byteLength(rendered[end]) + (end > offset ? 1 : 0);
        if (size + rowBytes > 60_000 && end > offset) break;
        if (rowBytes > 80_000) throw new Error('Diff exceeds tool budget');
        size += rowBytes;
        end++;
      }
      const diff = rendered.slice(offset, end).join('\n');
      const nextOffset = end < totalLines ? end : null;
      return ledger => ({
        data: { evidenceId: diffEvidence(ledger, file, { start: offset, end }), diff, offset, nextOffset, totalLines, truncated: nextOffset !== null },
        ...(offset === 0 && nextOffset === null ? { covered: path } : {}),
        diffSlice: { path, start: offset, end, total: totalLines },
      });
    }
    case 'read_file': {
      const { path, side, startLine, endLine } = schemas.read_file.parse(args);
      const rows = linesOf((await source.read(path, side, signal)).replace(/\r\n/g, '\n'));
      if (startLine > Math.max(1, rows.length)) throw new Error(`Start line outside file. File has ${rows.length} lines`);
      const actualEnd = Math.min(endLine, rows.length, startLine + 249);
      const selected = rows.slice(startLine - 1, actualEnd);
      const numbered = selected.map((text, i) => `L${startLine + i}| ${text}`).join('\n');
      if (Buffer.byteLength(numbered) > 80_000) throw new Error('Read exceeds tool budget');
      const refs = selected.map((_, i) => ({ path, side, line: startLine + i }));
      if (!rows.length) refs.push({ path, side, line: 0 });
      return ledger => ({ data: {
        evidenceId: register(ledger, { refs, complete: true, kind: 'read', path, totalLines: rows.length, text: redactText(selected.join('\n')) }),
        startLine: rows.length ? startLine : 0, endLine: actualEnd, totalLines: rows.length, truncated: actualEnd < Math.min(endLine, rows.length), text: numbered,
      } });
    }
    case 'search_code': {
      const { query, pathPrefix, ...options } = schemas.search_code.parse(args);
      const result = await source.search(query, pathPrefix, signal, options);
      const side = result.searchedScope.side;
      if (Buffer.byteLength(JSON.stringify(result)) > 80_000) throw new Error('Search result exceeds tool budget');
      const refs = result.matches.flatMap(({ path, lines }) => lines.map(({ line }) => ({ path, side, line })));
      const complete = !result.truncated && !result.unavailablePaths.length;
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
