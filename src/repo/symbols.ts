import type { FileDiff, SourceView, SymbolHits } from '../types.js';
import { redactPayload } from '../security/guard.js';
import { deletionReferencePath, isPlainDocument, testDirectory } from './search.js';
import { hot, linesOf } from './diff.js';

const tier0 = /\.sql$|(?:^|\/)(?:migrations?|schema|k8s)\/|Dockerfile|nginx|(?:^|\/)(?:auth|authn|authz)(?:\/|[._-])|\.tf$|package\.json$|pom\.xml$|go\.mod$|Cargo\.toml$|build\.gradle/i;
const tier0Business = /(?:^|\/)(?:middleware|security|permissions?|rbac|acl|payment|billing|ledger|wallet)(?:\/|[._-])/i;
const tier0Config = /schema\.prisma$|(?:^|\/)\.github\/workflows\/|(?:^|\/)(?:pyproject\.toml|requirements[^/]*\.txt|Gemfile|composer\.json)$|\.csproj$/i;
const testName = /(?:^|\/)test_[^/]+\.py$|_(?:test|spec)\.[a-z]+$|(?:Test|Tests|Spec)\.(?:java|kt|swift|cs|scala|php|m|mm)$/;
const tier2 = (path: string) => testDirectory.test(path) || testName.test(path) || /(?:^|\/)docs?\/|\.(?:md|txt|rst)$|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path);
const localization = /\.(?:strings|stringsdict|xcstrings|arb|po|pot|xlf|xliff)$|(?:^|\/)strings\.xml$/i;
const resourceJson = /(?:^|\/)(?:locales?|i18n|l10n|langs?|translations?|assets|resources|res\/raw|static|public)\/.*\.json$/i;
const vendored = /(?:^|\/)(?:third_party|third-party|vendor|vendored|external|m2repo)\/|\.(?:md5|sha1|sha256|sha512|asc|sig|pom)$/i;
const androidUi = /(?:^|\/)res\/(?:layout|drawable|mipmap|anim|animator|color|values|raw|font|menu|navigation|transition|interpolator)(?:-[^/]+)?\/.*\.(?:xml|svg|json)$/i;
const staticUi = /(?:^|\/)[^/]+\.xcassets\/|\.(?:storyboard|xib|svg)$/i;
const protectedTier = /(?:^|\/)(?:res\/xml\/|(?:AndroidManifest\.xml|pom\.xml|build\.gradle(?:\.kts)?|(?:package|tsconfig[^/]*|(?:[^/]+\.)?(?:config|schema))\.json)$)|\.(?:pbxproj|plist)$/i;
export function riskTier(path: string): 0 | 1 | 2 {
  if (vendored.test(path)) return 2;
  const protectedFile = protectedTier.test(path);
  if (!protectedFile && (androidUi.test(path) || staticUi.test(path))) return 2;
  if (tier0Config.test(path)) return 0;
  if (!protectedFile && (tier2(path) || localization.test(path) || resourceJson.test(path))) return 2;
  if (/\.ya?ml$/i.test(path) && !/(?:^|\/)\.(?:prettier|eslint)rc\.ya?ml$/i.test(path)) return 0;
  return tier0.test(path) || tier0Business.test(path) ? 0 : 1;
}
export const optionalDiff = (path: string, bytes: number) => bytes > 8_192 && riskTier(path) === 2 && tier2(path);

const resourceDir = /(?:^|\/)(?:res|resources|assets|locales?|i18n|l10n)\//i;
const resourceOrConfig = /(?:^|[./_-])config\.|(?:^|\/)(?:Dockerfile|nginx)|\.(?:xml|json5?|ya?ml|toml|ini|cfg|conf|properties|gradle|kts|sql|tf|css|html?|pro|txt)$/i;
export function testOrDoc(path: string) {
  if (riskTier(path) !== 2 || resourceDir.test(path) || localization.test(path) || staticUi.test(path)) return false;
  return isPlainDocument(path) ? !/(?:^|\/)proguard[^/]*\.txt$/i.test(path) : tier2(path) && !resourceOrConfig.test(path);
}

const modifiers = /^(?:(?:export|default|declare|async|open|public|protected|private|internal|static|final|abstract|override|suspend|inline|sealed|data|partial|unsafe|virtual|pub(?:\([^)]*\))?)\s+)*/;
const declaration = /^(?:function\s*\*?|class|interface|implementation|object|type|struct|enum|fun(?:\s*<[^>]+>)?|def|fn|trait|func(?:\s*\([^)]*\))?|record)\s+([A-Za-z_$][\w$]*)/;
const control = /^(?:if|for|while|switch|try|catch|return|throw|new|await|else|when|match|elif|except|with|raise|assert|yield|and|or|not|in|is|del|from|pass|break|continue|case|defer|go|typeof|delete|sizeof|let|mut)\b/;
const typedMethod = /^[A-Za-z_$][\w$.]*(?:<[^()]+>)?(?:\[\])*\??\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*(?:$|\)\s*(?:$|throws\b|\{|=>|;|:\s*\S))/;
const method = /^#?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*\S|throws\b|\{)/;
const qualifiedMethod = /^#?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*$/;
const binding = /^(?:export\s+)?(?:const|let|var|val)\s+([A-Za-z_$][\w$]*)/;
const sql = /\b(?:drop\s+(?:table|column)|alter\s+table)\s+(?:if\s+exists\s+)?(?:["\x60\[]?\w+["\x60\]]?\.)?["\x60\[]?(\w+)/gi;

function names(text: string, topOnly = false): string[] {
  const line = text.trimStart(), body = line.replace(modifiers, ''), value = binding.exec(line)?.[1];
  if (value && (line.startsWith('export ') || line.includes('=>') || /=\s*function\b/.test(line))) return [value];
  if (control.test(body)) return [];
  const name = declaration.exec(body)?.[1] ?? (!topOnly && (typedMethod.exec(body) ?? method.exec(body) ?? (body !== line ? qualifiedMethod.exec(body) : null))?.[1]);
  return name ? [name] : topOnly ? [] : Array.from(line.matchAll(sql), m => m[1]);
}

function codeFilter() {
  let end = '';
  return (text: string) => {
    if (end) { if (text.includes(end)) end = ''; return false; }
    const marker = /^\s*(?:[a-z]{1,2}(?=["']))?(\/\*|"""|''')/i.exec(text)?.[1];
    if (!marker) return !/^\s*(?:\/\/|#(?:\s|$))/.test(text);
    const close = marker === '/*' ? '*/' : marker;
    if (!text.includes(close, text.indexOf(marker) + marker.length)) end = close;
    return false;
  };
}
export const declaredNames = (file: FileDiff): string[] => [...new Set(file.lines.flatMap(row => names(row.text)))];

type Declaration = { name: string; line: number };
type Outline = { path: string; declarations: Declaration[] };
type Scope = Declaration & { outline: Outline; column: number };
type Edit = { text: string; line: number; kind: '+' | '-' };
type OutlineIndex = Map<string, { edits: Edit[]; owners: Set<string> }>;
const editsByOutline = new WeakMap<Outline[], OutlineIndex>();
function codeEdits(lines: FileDiff['lines'], rows: string[] = []) {
  const before = codeFilter(), after = codeFilter(), edits: Edit[] = [];
  let cursor = 0;
  for (const { kind, head, base, text } of lines) {
    const line = head ?? (cursor ? cursor + 1 : base ?? 1);
    while (cursor < rows.length && cursor < line - 1) { before(rows[cursor]); after(rows[cursor++]); }
    if (head) cursor = head;
    if (kind === '=') { before(text); after(text); }
    else if ((kind === '-' ? before : after)(text) && text.trim()) edits.push({ kind, line, text });
  }
  return edits;
}
export async function collectSiblingOutline(files: FileDiff[], source: Pick<SourceView, 'read'>, signal?: AbortSignal): Promise<Outline[]> {
  const result: Outline[] = [], priority = new Set<Scope>(), siblings: Scope[] = [], index: OutlineIndex = new Map();
  let remaining = 12_288, bytes = 2;
  for (const { path, deleted, status, lines } of files) {
    if (deleted || status !== 'checked' || riskTier(path) === 2) continue;
    signal?.throwIfAborted();
    let rows: string[];
    try { rows = linesOf(await source.read(path, 'head', signal)); }
    catch { signal?.throwIfAborted(); continue; }
    const outline: Outline = redactPayload({ path, declarations: [] }, [], true);
    result.push(outline);
    const code = codeFilter(), added = new Set<number>(), removed = new Map<number, number>(), stack: Scope[] = [];
    const edits = codeEdits(lines, rows), owners = new Set<string>();
    index.set(path, { edits, owners });
    for (const { kind, line, text } of edits) if (kind === '+') added.add(line);
    else removed.set(line - 1, Math.min(removed.get(line - 1) ?? Infinity, text.search(/\S/)));
    for (const [i, text] of rows.entries()) {
      const line = i + 1, column = text.search(/\S/), active = code(text) && column >= 0;
      if (active && !/^\s*[)\]{]/.test(text)) while (stack.length && stack.at(-1)!.column >= column) stack.pop();
      for (const name of active ? names(text) : []) {
        const scope = { outline, column, name, line };
        stack.push(scope);
        if (remaining > 0) { siblings.push(scope); remaining -= Buffer.byteLength(JSON.stringify({ name, line })); }
      }
      const depth = added.has(line) ? Infinity : removed.get(line);
      if (!depth) continue;
      for (const scope of [stack[0]?.column === 0 && stack[0], stack.findLast(s => s.column < depth)]) {
        if (scope && !added.has(scope.line)) { owners.add(scope.name); priority.add(scope); }
      }
    }
  }
  for (const { outline, name, line } of new Set([...priority, ...siblings])) {
    const entry = redactPayload({ name, line });
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1 + (outline.declarations.length ? 0 : Buffer.byteLength(JSON.stringify(outline)) + 1);
    if (bytes + size <= 12_288) { outline.declarations.push(entry); bytes += size; }
  }
  const visible = result.filter(item => item.declarations.length);
  for (const item of visible) item.declarations.sort((a, b) => a.line - b.line);
  editsByOutline.set(visible, index);
  return visible;
}

const sourceExtension = /\.(?:[jt]sx?|kt|java|py|go|rs|swift)$/i;
export const sourceDeletion = (file: FileDiff) => file.deleted && (sourceExtension.test(file.path) || /(?:^|\/)res\/layout\/[^/]+\.xml$/.test(file.path));

function deletedSymbols(file: FileDiff): string[] {
  if (!file.deleted || file.status !== 'checked' || riskTier(file.path) === 0 || file.lines.some(row => row.kind !== '-')) return [];
  const layout = /(?:^|\/)res\/layout\/([a-z0-9_]+)\.xml$/.exec(file.path)?.[1];
  if (layout) return ['R.layout.' + layout, layout.split('_').map(s => s.slice(0, 1).toUpperCase() + s.slice(1)).join('') + 'Binding'];
  if (!sourceExtension.test(file.path)) return [];
  const code = codeFilter();
  return [...new Set(file.lines.flatMap(({ text }) => code(text) && !/^\s/.test(text) ? names(text, true) : []))];
}

type Ref = { symbol: string; path: string; line: number };
type Check = { path: string; verifiedClean: boolean; danglingRefs: Ref[] };
type SymbolSource = Pick<SourceView, 'search' | 'searchBatch'>;
async function lookup(unique: string[], source: SymbolSource, signal?: AbortSignal) {
  const results = new Map<string, SymbolHits>();
  if (!unique.length) return results;
  if (source.searchBatch) {
    try { return await source.searchBatch(unique, signal); }
    catch { signal?.throwIfAborted(); return results; }
  }
  for (let i = 0; i < unique.length; i += 6) {
    signal?.throwIfAborted();
    await Promise.all(unique.slice(i, i + 6).map(async symbol => {
      try {
        const hit = await source.search(symbol, undefined, signal, { side: 'head', wordBoundary: true });
        const matches = hit.matches.flatMap(({ path, lines }) => lines.map(({ line }) => ({ path, line })));
        results.set(symbol, { matches, truncated: hit.truncated !== false || hit.totalMatches > matches.length || hit.unavailablePaths.some(deletionReferencePath) });
      } catch { signal?.throwIfAborted(); }
    }));
  }
  return results;
}

export async function findDeletedSymbolRefs(deletedFiles: FileDiff[], source: SymbolSource, signal?: AbortSignal): Promise<Check[]> {
  const files = deletedFiles.map(file => ({ path: file.path, symbols: deletedSymbols(file) }));
  const results = await lookup([...new Set(files.flatMap(file => file.symbols))], source, signal);
  return files.map(({ path, symbols }) => {
    const danglingRefs = symbols.flatMap(symbol => (results.get(symbol)?.matches ?? [])
      .filter(m => deletionReferencePath(m.path)).map(m => ({ symbol, path: m.path, line: m.line })));
    const verifiedClean = !danglingRefs.length && symbols.length > 0 && symbols.every(symbol => results.get(symbol)?.truncated === false);
    return { path, verifiedClean, danglingRefs };
  });
}

const omit = new Set(('main init test data value index item type name list get set run new self this super return default export import class const async '
  + 'public private static interface struct enum function string number void boolean protected __init__ __post_init__ __repr__ __str__ __eq__ __hash__').split(' '));

export function extractChangedSymbols(files: FileDiff[], origins?: Map<string, Set<string>>, outlines: Outline[] = []): string[] {
  const hotRemoved = new Set<string>(), removed = new Set<string>(), hotAdded = new Set<string>(), added = new Set<string>(), enclosing = new Set<string>();
  for (const file of files) {
    if (file.status !== 'checked') continue;
    const isHot = hot(file), indexed = editsByOutline.get(outlines)?.get(file.path), edits = indexed?.edits ?? codeEdits(file.lines);
    const plus = new Set(edits.filter(row => row.kind === '+').map(row => row.text.trim()));
    const add = (name: string, bucket: Set<string>) => {
      if (name.length < 4 || omit.has(name.toLowerCase())) return;
      bucket.add(name);
      if (origins && !origins.has(name)) origins.set(name, new Set());
      origins?.get(name)!.add(file.path);
    };
    for (const { kind, text } of edits) if (kind === '+' || !plus.has(text.trim())) {
      for (const name of names(text)) add(name, kind === '-' ? (isHot ? hotRemoved : removed) : (isHot ? hotAdded : added));
    }
    if (indexed) for (const name of indexed.owners) add(name, enclosing);
  }
  return [...new Set([...hotRemoved, ...removed, ...hotAdded, ...added, ...enclosing])].slice(0, 32);
}
type Hint = { symbol: string; references: { path: string; lines: number[] }[] };
export async function collectSymbolHints(files: FileDiff[], source: SourceView, signal?: AbortSignal, focus?: { related: Set<string>; delta: Set<string> }, outlines?: Outline[]): Promise<Hint[]> {
  const changed = new Set(files.flatMap(file => [file.path, file.oldPath])), origins = focus ? new Map<string, Set<string>>() : undefined;
  const recent = focus ? extractChangedSymbols(files.filter(f => focus.delta.has(f.path)), undefined, outlines) : [];
  const symbols = [...new Set([...recent, ...extractChangedSymbols(files, origins, outlines)])].slice(0, 32);
  const results = await Promise.all(symbols.map(async symbol => {
    try {
      const { matches, fileCounts } = await source.search(symbol, undefined, signal, { wordBoundary: true });
      if (focus && recent.includes(symbol)) for (const hit of [...matches, ...(fileCounts ?? [])]) {
        if (changed.has(hit.path) && !origins?.get(symbol)?.has(hit.path)) focus.related.add(hit.path);
      }
      const references = matches.filter(({ path }) => !changed.has(path) && deletionReferencePath(path) && !/(?:^|\/)(?:docs_src|\.github\/workflows)\//i.test(path)).slice(0, 10)
        .map(({ path, lines }) => ({ path, lines: lines.map(row => row.line) }));
      return redactPayload({ symbol, references });
    } catch { signal?.throwIfAborted(); }
  }));
  const hints: Hint[] = [];
  for (const hint of results) {
    if (!hint) continue;
    while (hint.references.length && Buffer.byteLength(JSON.stringify([...hints, hint])) > 12_288) hint.references.pop();
    if (hint.references.length) hints.push(hint);
  }
  return hints;
}
