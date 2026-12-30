import { isAbsolute } from 'node:path';
import type { SearchOptions, SearchResult, SourceView, SymbolHits } from '../types.js';
import { sensitive } from '../security/guard.js';
import { classify, linesOf } from './diff.js';

export const binaryPath = (path: string) =>
  /\.(?:png|jpe?g|webp|gif|bmp|ico|avif|heic|tiff?|mp[34]|m4[av]|mov|avi|webm|ogg|wav|flac|ttf|otf|woff2?|eot|so|dylib|dll|exe|jar|aar|apk|aab|zip|tgz|gz|bz2|xz|7z|rar|tar|pdf|wasm)$/i.test(path);

export function safePath(path: string): boolean {
  return !!path && !isAbsolute(path) && !/[\\\u0000-\u001f\u007f\ufffd]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

type Context = {
  rev?: string; cached: boolean; paths: Iterable<string>; extra: string[];
  runInventory(args: string[], signal?: AbortSignal, allowEmpty?: boolean): Promise<string>;
  read: SourceView['read'];
  skippedMatch(path: string, matches: (text: string) => boolean, signal?: AbortSignal): Promise<boolean>;
};

type BatchContext = Pick<Context, 'rev' | 'cached' | 'runInventory' | 'extra' | 'paths'> & { snapshot(path: string, signal?: AbortSignal): Promise<{ text: string; oversized?: boolean }> };

export const isPlainDocument = (path: string) => /\.(?:md|txt|rst)$/i.test(path) && !/(?:^|\/)(?:CMakeLists|requirements[^/]*)\.txt$/i.test(path);
export const deletionReferencePath = (path: string) => !isPlainDocument(path) && !/(?:^|\/)(?:generated|baselineProfiles|docs?)\//i.test(path) && !binaryPath(path) && !sensitive(path);
export const testDirectory = /(?:^|\/)(?:__tests__|tests?|androidTest|iosTest|integrationTest|e2e|spec|examples?|fixtures?)\//i;
const testFile = /(?:^|\/)test_[^/]+$|(?:[._](?:test|spec)|Tests?|Spec)\.[^/]+$/;
const searchRank = (path: string) => !deletionReferencePath(path) || /(?:^|\/)docs_src\//i.test(path) ? 2 : Number(testDirectory.test(path) || testFile.test(path));
const byPath = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function batchScopes(paths: Iterable<string>) {
  const split = new Set<string>(), files = [];
  for (const path of paths) {
    if (deletionReferencePath(path)) {
      if (!safePath(path)) throw new Error('Unavailable search path');
      files.push(path);
    } else {
      for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) split.add(path.slice(0, end));
      split.add('');
    }
  }
  if (!split.size) return [[]];
  const prefixes = new Set<string>();
  for (const path of files) {
    let end = path.indexOf('/');
    while (end !== -1 && split.has(path.slice(0, end))) end = path.indexOf('/', end + 1);
    prefixes.add(end < 0 ? path : path.slice(0, end));
  }
  const scopes: string[][] = [], maxPathBytes = process.platform === 'win32' ? 20_000 : 96_000;
  let bytes = 0;
  for (const prefix of prefixes) {
    const cost = Buffer.byteLength(prefix) + 3;
    if (!bytes || bytes + cost > maxPathBytes) { scopes.push([]); bytes = 0; }
    scopes.at(-1)!.push(prefix);
    bytes += cost;
  }
  return scopes;
}

export async function searchBatch(symbols: string[], signal: AbortSignal | undefined, ctx: BatchContext) {
  signal?.throwIfAborted();
  const results = new Map<string, SymbolHits>();
  const terms = [...new Set(symbols)].map(symbol => {
    if (!/^[\w$.]+$/.test(symbol)) throw new Error('Invalid symbol');
    const hits: SymbolHits = { matches: [], truncated: false };
    results.set(symbol, hits);
    const exact = new RegExp('(?<![\\p{L}\\p{N}_])' + symbol.replace(/[.$]/g, '\\$&') + '(?![\\p{L}\\p{N}_])', 'u');
    return { symbol, hits, exact };
  });
  const extra = new Set(ctx.extra), scopes = batchScopes(ctx.paths);
  function record(group: typeof terms, path: string, line: number, text: string) {
    for (const { symbol, hits, exact } of group) {
      if (hits.truncated || !text.includes(symbol) || !exact.test(text)) continue;
      if (!safePath(path) || hits.matches.length === 30) hits.truncated = true;
      else hits.matches.push({ path, line });
    }
  }
  async function scan(group: typeof terms, scope: string[]) {
    const { rev, cached, runInventory } = ctx;
    try {
      const word = group.every(t => !t.symbol.includes('$'));
      const output = await runInventory(['grep', '--threads=1', ...(cached ? ['--cached'] : []), '-I', '-F', ...(word ? ['-w'] : []),
        '-n', '-z', '--no-color', '--no-textconv', '--no-recurse-submodules', ...group.flatMap(t => ['-e', t.symbol]), ...(rev ? [rev] : []), '--', ...scope], signal, true);
      for (let pos = 0; pos < output.length;) {
        const nul = output.indexOf('\0', pos), start = output.indexOf('\0', nul + 1), end = output.indexOf('\n', start + 1);
        const path = output.slice(pos + (rev ? rev.length + 1 : 0), nul);
        const line = Number(output.slice(nul + 1, start));
        if (nul < pos || start < nul || end < start || !Number.isSafeInteger(line) || line < 1) throw new Error('Invalid Git grep record');
        if (!extra.has(path) && deletionReferencePath(path)) record(group, path, line, output.slice(start + 1, end));
        pos = end + 1;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RangeError && group.length > 1) {
        const mid = group.length >> 1;
        await scan(group.slice(0, mid), scope);
        await scan(group.slice(mid), scope);
      } else for (const { hits } of group) hits.truncated = true;
    }
  }
  const batch = 80, concurrency = 4;
  for (const scope of scopes) for (let i = 0; i < terms.length; i += batch * concurrency) {
    const jobs = [];
    for (let j = i; j < Math.min(i + batch * concurrency, terms.length); j += batch) jobs.push(scan(terms.slice(j, j + batch), scope));
    await Promise.all(jobs);
  }
  for (const path of extra) {
    if (!deletionReferencePath(path)) continue;
    const file = await ctx.snapshot(path, signal);
    if (!safePath(path) || file.oversized) {
      for (const { hits } of terms) hits.truncated = true;
    } else if (!file.text.includes('\0')) {
      const group = terms.filter(t => file.text.includes(t.symbol));
      if (group.length) for (const [i, row] of linesOf(file.text).entries()) record(group, path, i + 1, row);
    }
  }
  return results;
}

function expression(query: string, wordBoundary: boolean) {
  if (query.length > 300) throw new Error('Regex exceeds 300 characters');
  const classes: Record<string, string> = {
    '\\d': '[0-9]', '\\D': '[^0-9]', '\\w': '[a-zA-Z0-9_]', '\\W': '[^a-zA-Z0-9_]',
    '\\s': '[ \t\r\f\v]', '\\S': '[^ \t\r\f\v]',
  };
  const tokens = query.match(/\\.|\[[^\]\\[]+\]|./gsu)!.map(token => {
    if (token === '\\b') throw new Error('Unsupported regex: use wordBoundary: true instead of \\b');
    if (token === '[' || token === ']' || token === '{' || token === '}'
      || (token.startsWith('\\') && !classes[token] && !/^\\[()[\]{}.*+?$^|\\/]$/.test(token))) {
      throw new Error('Unsupported regex escape, class or repetition');
    }
    return classes[token] ?? token;
  });
  const term = tokens.join('');
  try { new RegExp(term, 'u'); } catch { throw new Error('Invalid regex'); }

  type Edge = { to: number; atom?: RegExp; anchor?: string };
  const edges: Edge[][] = [[]];
  const state = () => edges.push([]) - 1;
  let cursor = 0, groups = 0, repeats = 0;
  const quantifier = (token: string) => /^[+*?]$/.test(token);
  function sequence(start: number, end: number, grouped: boolean) {
    let branch = state(), from = branch;
    edges[start].push({ to: branch });
    while (cursor < tokens.length && tokens[cursor] !== ')') {
      const token = tokens[cursor++];
      if (token === '|') {
        if (from === branch) throw new Error('Empty regex alternative');
        edges[from].push({ to: end });
        from = branch = state();
        edges[start].push({ to: branch });
        continue;
      }
      const entry = state(), to = state(), before = repeats, first = cursor;
      edges[from].push({ to: entry });
      if (token === '(') {
        if (grouped || ++groups > 6) throw new Error('Unsupported regex group');
        sequence(entry, to, true);
        cursor++;
      } else if (token === '^' || token === '$') {
        edges[entry].push({ to, anchor: token });
      } else {
        if (quantifier(token)) throw new Error('Unsupported regex repetition');
        edges[entry].push({ to, atom: new RegExp(token, 'su') });
      }
      const repeat = tokens[cursor];
      if (quantifier(repeat)) {
        if (before !== repeats || ++repeats > 6 || (token === '(' && repeat !== '?' && tokens.slice(first, cursor).includes('|'))) {
          throw new Error('Unsupported regex repetition');
        }
        cursor++;
        if (repeat !== '+') edges[from].push({ to });
        if (repeat !== '?') edges[to].push({ to: entry });
      }
      from = to;
    }
    if (from === branch) throw new Error('Empty regex alternative');
    edges[from].push({ to: end });
  }
  const finish = state();
  sequence(0, finish, false);
  const word = (char: string) => wordBoundary && /[\p{L}\p{N}_]/u.test(char);
  function test(text: string) {
    let active = new Set<number>(), next = new Set<number>(), previous = '';
    for (const char of text + '\n') {
      const last = char === '\n';
      if (!word(previous)) active.add(0);
      for (const index of active) {
        if (index === finish && !word(char)) return true;
        for (const { atom, anchor, to } of edges[index]) {
          if (atom) {
            if (!last && atom.test(char)) next.add(to);
          } else if (!anchor || (anchor === '^' ? !previous : last)) active.add(to);
        }
      }
      active.clear();
      [active, next] = [next, active];
      previous = char;
    }
    return false;
  }
  return { term, test };
}

async function grep(ctx: Context, query: string, prefix: string | undefined, word: boolean, regex: boolean, signal?: AbortSignal) {
  const { rev, cached, runInventory } = ctx, counts = new Map<string, number>();
  if (rev === '') return counts;
  const output = await runInventory(['grep', '--threads=1', ...(cached ? ['--cached'] : []), '-I', regex ? '-E' : '-F', ...(word ? ['-w'] : []),
    '-c', '-z', '--no-color', '--no-textconv', '--no-recurse-submodules', '-e', query, ...(rev ? [rev] : []),
    '--', ...(prefix ? [prefix] : [])], signal, true);
  for (let pos = 0; pos < output.length;) {
    const nul = output.indexOf('\0', pos), end = output.indexOf('\n', nul + 1);
    if (nul < pos || end < 0) throw new Error('Invalid Git grep output');
    const path = output.slice(pos + (rev ? rev.length + 1 : 0), nul);
    const count = Number(output.slice(nul + 1, end));
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid Git grep count');
    if (count > 0) counts.set(path, count);
    pos = end + 1;
  }
  return counts;
}

export async function searchSource(query: string, pathPrefix: string | undefined, signal: AbortSignal | undefined,
  { side = 'head', wordBoundary = false, offset = 0, lineOffset = 0, regex = false }: SearchOptions = {}, ctx: Context): Promise<SearchResult> {
  signal?.throwIfAborted();
  if (!query || /[\n\0]/.test(query) || (pathPrefix !== undefined && !safePath(pathPrefix)) || [offset, lineOffset].some(n => !Number.isSafeInteger(n) || n < 0)) {
    throw new Error('Invalid search scope or query');
  }
  const pattern = regex ? expression(query, wordBoundary) : undefined;
  const term = pattern?.term ?? query, matches: SearchResult['matches'] = [];
  let foundPrefix = false;
  const literal = !regex && wordBoundary
    ? new RegExp('(?<![\\p{L}\\p{N}_])' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}_])', 'u')
    : undefined;
  const hits = await grep(ctx, term, pathPrefix, wordBoundary && /^[A-Za-z0-9_]+$/.test(query), regex, signal);
  const counts = new Map<string, { path: string; count: number; rank: number }>(), extra = new Set(ctx.extra), unavailable = new Set<string>();
  const matchesQuery = (text: string) => (pattern ?? literal)?.test(text) ?? text.includes(query);
  async function sample(path: string, cap: number) {
    try {
      const rows = linesOf(await ctx.read(path, side, signal));
      const lines: SearchResult['matches'][number]['lines'] = [];
      let count = 0;
      for (const [i, text] of rows.entries()) {
        if (!matchesQuery(text)) continue;
        if (++count > lineOffset && lines.length < cap) lines.push({ line: i + 1, text });
      }
      if (count) return { path, count, lines };
    } catch (error) {
      signal?.throwIfAborted();
      const status = (error as { status?: string }).status;
      if (extra.has(path) && (status === 'skipped_generated' || status === 'skipped_lockfile')) {
        if (await ctx.skippedMatch(path, text => linesOf(text).some(row => (regex && row.length > 16_000) || matchesQuery(row)), signal)) unavailable.add(path);
      } else if (!status || status === 'skipped_sensitive' || status === 'skipped_budget' || hits.has(path)) unavailable.add(path);
    }
  }
  for (const path of ctx.paths) {
    if (pathPrefix && path !== pathPrefix && !path.startsWith(pathPrefix + '/')) continue;
    foundPrefix = true;
    if (!safePath(path) || sensitive(path)) { unavailable.add(path); continue; }
    if (!extra.has(path) && !hits.has(path)) continue;
    if (!extra.has(path) && classify(path, '') !== 'checked') { unavailable.add(path); continue; }
    const count = extra.has(path) ? (await sample(path, 0))?.count : hits.get(path);
    if (count) counts.set(path, { path, count, rank: searchRank(path) });
  }
  if (!foundPrefix && (pathPrefix === 'head' || pathPrefix === 'base')) throw new Error('No path "' + pathPrefix + '" in snapshot. Use side: "' + pathPrefix + '" to choose revision.');
  const paths = [...counts.values()].sort((a, b) => a.rank - b.rank || byPath(a.path, b.path));
  const pageSize = 80;
  const perFileCap = Math.floor(pageSize / Math.min(Math.max(paths.length, 1), 10));
  let cursor = offset, remaining = pageSize;
  // Bound even a page consisting entirely of generated or oversized files.
  pages: while (cursor < paths.length && remaining && cursor - offset < pageSize) {
    const batch = paths.slice(cursor, Math.min(cursor + 5, offset + pageSize, cursor + Math.ceil(remaining / perFileCap)));
    const results = await Promise.all(batch.map(({ path }) => sample(path, perFileCap)));
    for (const item of results) {
      if (item && item.lines.length > remaining) break pages;
      const file = paths[cursor++];
      if (!item) { counts.delete(file.path); continue; }
      file.count = item.count;
      remaining -= item.lines.length;
      if (item.lines.length) matches.push(item);
    }
  }
  const nextOffset = cursor < paths.length ? cursor : null;
  const nextLineOffset = matches.some(item => item.count > lineOffset + perFileCap) ? lineOffset + perFileCap : null;
  const fileCounts = [...counts.values()].sort((a, b) => Number(a.rank === 2) - Number(b.rank === 2) || b.count - a.count || byPath(a.path, b.path))
    .slice(0, 60).map(({ path, count }) => ({ path, count }));
  const totalMatches = [...counts.values()].reduce((sum, file) => sum + file.count, 0);
  return { matches, totalMatches, matchedFiles: counts.size, fileCounts, nextOffset, nextLineOffset, unavailablePaths: [...unavailable].sort(),
    truncated: totalMatches > pageSize - remaining, searchedScope: { side, pathPrefix, wordBoundary, offset, lineOffset, regex } };
}
