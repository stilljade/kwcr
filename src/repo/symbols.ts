import type { FileDiff, SourceView } from '../types.js';
import { redactPayload } from '../security/guard.js';
import { hot } from './diff.js';

const omit = new Set(('main init test data value index item type name list get set run new self this super return default export import class const async '
  + 'public private static interface struct enum function string number void boolean protected').split(' '));
const declarations = [
  /\b(?:function\s*\*?|class|interface|implementation|type|struct|enum|fun|def|fn|trait|func(?:\s*\([^)]*\))?|export\s+const)\s+([a-zA-Z_$][\w$]*)/g,
  /\b(?:drop\s+(?:table|column)|alter\s+table)\s+(?:if\s+exists\s+)?(?:["`\[]?\w+["`\]]?\.)?["`\[]?(\w+)/gi,
  /^\s*(?!(?:return|throw|new|await)\b)(?:(?:public|protected|private|static|final|abstract|override|async)\s+)*[\w$.<>[\]?]+\s+([\w$]+)\s*\(/g,
];

export function extractChangedSymbols(files: FileDiff[], origins?: Map<string, Set<string>>): string[] {
  const hotRemoved = new Set<string>(), removed = new Set<string>();
  const hotAdded = new Set<string>(), added = new Set<string>();
  for (const file of files) {
    if (file.status !== 'checked') continue;
    const isHot = hot(file);
    const plus = new Set(file.lines.filter(row => row.kind === '+').map(row => row.text.trim()));
    for (const { kind, text } of file.lines) {
      if (kind === '=' || (kind === '-' && plus.has(text.trim()))) continue;
      for (const rule of declarations) for (const [, name] of text.matchAll(rule)) {
        if (name.length < 4 || omit.has(name.toLowerCase())) continue;
        const bucket = kind === '-' ? (isHot ? hotRemoved : removed) : (isHot ? hotAdded : added);
        bucket.add(name);
        if (origins) {
          if (!origins.has(name)) origins.set(name, new Set());
          origins.get(name)!.add(file.path);
        }
      }
    }
  }
  return [...new Set([...hotRemoved, ...removed, ...hotAdded, ...added])].slice(0, 12);
}

type Hint = { symbol: string; references: { path: string; lines: number[] }[] };
export async function collectSymbolHints(files: FileDiff[], source: SourceView, signal?: AbortSignal, focus?: { related: Set<string>; delta: Set<string> }): Promise<Hint[]> {
  const changed = new Set(files.flatMap(file => [file.path, file.oldPath]));
  const origins = focus ? new Map<string, Set<string>>() : undefined;
  const symbols = extractChangedSymbols(files, origins);
  const recent = focus ? extractChangedSymbols(files.filter(f => focus.delta.has(f.path))) : [];
  if (recent.length) {
    symbols.splice(0, symbols.length, ...[...new Set([...recent, ...symbols])].slice(0, 12));
  }
  const results = await Promise.all(symbols.map(async symbol => {
    try {
      const { matches, fileCounts } = await source.search(symbol, undefined, signal, { wordBoundary: true });
      if (focus && recent.includes(symbol)) for (const hit of [...matches, ...(fileCounts ?? [])]) {
        if (changed.has(hit.path) && !origins?.get(symbol)?.has(hit.path)) focus.related.add(hit.path);
      }
      const references = matches.filter(item => !changed.has(item.path)).slice(0, 5)
        .map(({ path, lines }) => ({ path, lines: lines.map(row => row.line) }));
      return redactPayload({ symbol, references });
    } catch {
      signal?.throwIfAborted();
    }
  }));
  const hints: Hint[] = [];
  for (const hint of results) {
    if (!hint) continue;
    while (hint.references.length && Buffer.byteLength(JSON.stringify([...hints, hint])) > 4096) hint.references.pop();
    if (hint.references.length) hints.push(hint);
  }
  return hints;
}
