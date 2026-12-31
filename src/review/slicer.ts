import type { FileDiff, SourceView } from '../types.js';
import { classify, linesOf } from '../repo/diff.js';
import { binaryPath, safePath } from '../repo/search.js';
import { riskTier, testOrDoc } from '../repo/symbols.js';
import { redactPayload, sensitive } from '../security/guard.js';
import { nextEvidenceId, readEvidence, type DeliveredRead, type Ledger } from './tools.js';

export const sliceInstruction = 'Pre-loaded contextSlices carry valid R* evidenceIds (changed enclosing scopes and 1-hop callers); cite them directly and only call read_file/search_code for uncovered ranges or deeper callers.\n';

type ContextSlice = DeliveredRead & { path: string; side: 'head'; role: 'changed_scope' | 'caller'; code: string };
type SlicePlan = {
  initial: FileDiff[];
  files: FileDiff[];
  symbolHints: { references: { path: string; lines: number[] }[] }[];
  budget: number;
};

function windows(hits: number[], total: number, radius: number, gap: number) {
  const ranges: { start: number; end: number; hit: number }[] = [];
  for (const hit of hits.sort((a, b) => a - b)) {
    if (!Number.isSafeInteger(hit) || hit < 1 || hit > total) continue;
    const start = Math.max(1, hit - radius), end = Math.min(total, hit + radius);
    const previous = ranges.at(-1);
    if (previous && start - previous.end - 1 <= gap) previous.end = end;
    else ranges.push({ start, end, hit });
  }
  return ranges;
}

export async function collectContextSlices(source: SourceView, { initial, files, symbolHints, budget }: SlicePlan,
  ledger: Ledger, signal: AbortSignal): Promise<ContextSlice[]> {
  const slices: ContextSlice[] = [];
  let remaining = budget - Buffer.byteLength(sliceInstruction + ',"contextSlices":[]');
  if (!initial.length || remaining <= 0) return slices;
  const unavailable = new Set(files.filter(f => f.deleted || f.status !== 'checked').map(f => f.path));
  const eligible = (path: string) => !unavailable.has(path) && safePath(path) && !binaryPath(path) && !sensitive(path)
    && !source.isExcluded?.(path) && source.hasHeadFile?.(path) !== false;
  async function add(path: string, hits: number[], role: ContextSlice['role']) {
    signal.throwIfAborted();
    let text: string;
    try { text = await source.read(path, 'head', signal); }
    catch { signal.throwIfAborted(); return; }
    signal.throwIfAborted();
    if (classify(path, text, '', { existingNonGenerated: role === 'changed_scope' }) !== 'checked') return;
    const rows = linesOf(text.replace(/\r\n/g, '\n')), scope = role === 'changed_scope';
    let left = scope ? 160 : 80;
    for (const { start, end, hit } of windows(hits, rows.length, scope ? 25 : 12, scope ? 10 : -1)) {
      if (!left || remaining <= 0) break;
      const evidenceId = nextEvidenceId(ledger, 'read');
      let startLine = Math.max(start, hit - left + 1), endLine = Math.min(end, startLine + left - 1);
      while (true) {
        const selected = rows.slice(startLine - 1, endLine);
        const slice: ContextSlice = { evidenceId, path, side: 'head', startLine, endLine, role, code: selected.join('\n') };
        const cost = Buffer.byteLength(JSON.stringify(redactPayload(slice))) + Number(slices.length > 0);
        if (cost <= remaining) {
          slice.evidenceId = readEvidence(ledger, path, 'head', startLine, selected, rows.length);
          slices.push(slice);
          remaining -= cost;
          left -= selected.length;
          break;
        }
        if (startLine === endLine) break;
        startLine = Math.ceil((startLine + hit) / 2);
        endLine = Math.floor((endLine + hit) / 2);
      }
    }
  }
  for (const file of initial) {
    if (remaining <= 0) break;
    if (file.deleted || file.status !== 'checked' || riskTier(file.path) >= 2 || !eligible(file.path)) continue;
    const hits = file.lines.flatMap(row => row.kind !== '=' && row.head != null ? [row.head] : []);
    if (hits.length) await add(file.path, hits, 'changed_scope');
  }
  const initialPaths = new Set(initial.map(f => f.path)), callers = new Map<string, Set<number>>();
  for (const { references } of symbolHints) for (const { path, lines } of references) {
    if (initialPaths.has(path) || !eligible(path)) continue;
    const hits = callers.get(path) ?? new Set<number>();
    for (const line of lines) {
      if (hits.size === 3) break;
      if (Number.isSafeInteger(line) && line > 0) hits.add(line);
    }
    if (hits.size) callers.set(path, hits);
  }
  const code = [...callers].filter(([path]) => !testOrDoc(path));
  for (const [path, hits] of (code.length ? code : [...callers]).slice(0, 6)) {
    if (remaining <= 0) break;
    await add(path, [...hits], 'caller');
  }
  return slices;
}
