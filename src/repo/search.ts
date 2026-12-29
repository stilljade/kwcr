import { isAbsolute } from 'node:path';
import type { SearchOptions, SearchResult, SourceView } from '../types.js';
import { sensitive } from '../security/guard.js';
import { classify, linesOf } from './diff.js';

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

// -n -z emits path NUL number NUL text LF. Skip the text without allocating a row per hit.
// Reconstruct samples from the checked snapshot so working evidence always has a digest.
async function grep(ctx: Context, query: string, prefix: string | undefined, word: boolean, signal?: AbortSignal) {
  const { rev, cached, runInventory } = ctx;
  const counts = new Map<string, number>();
  if (rev === '') return counts;
  const run = (flag: string) => runInventory(['grep', '--threads=1', ...(cached ? ['--cached'] : []), '-I', '-F', ...(word ? ['-w'] : []),
    flag, '-z', '--no-color', '--no-textconv', '--no-recurse-submodules', '-e', query, ...(rev ? [rev] : []),
    '--', ...(prefix ? [prefix] : [])], signal, true);
  let output: string, counted = false;
  try {
    output = await run('-n');
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    counted = true;
    output = await run('-c');
  }
  for (let pos = 0; pos < output.length;) {
    const nul = output.indexOf('\0', pos), end = output.indexOf('\n', nul + 1);
    if (nul < pos || end < 0) throw new Error('Invalid Git grep output');
    const path = output.slice(pos + (rev ? rev.length + 1 : 0), nul);
    const count = counted ? Number(output.slice(nul + 1, end)) : (counts.get(path) ?? 0) + 1;
    if (count > 0) counts.set(path, count);
    pos = end + 1;
  }
  return counts;
}

export async function searchSource(query: string, pathPrefix: string | undefined, signal: AbortSignal | undefined,
  { side = 'head', wordBoundary = false, offset = 0 }: SearchOptions = {}, ctx: Context): Promise<SearchResult> {
  signal?.throwIfAborted();
  if (!query || /[\n\0]/.test(query) || (pathPrefix !== undefined && !safePath(pathPrefix)) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Invalid search scope or query');
  }
  const unavailable = new Set<string>();
  const asciiWord = /^[A-Za-z0-9_]+$/.test(query);
  const hits = await grep(ctx, query, pathPrefix, wordBoundary && asciiWord, signal);
  const counts = new Map<string, number>(), extra = new Set(ctx.extra);
  const matches: SearchResult['matches'] = [];
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('(?<![\\p{L}\\p{N}_])' + literal + '(?![\\p{L}\\p{N}_])', 'u');
  const matchesQuery = (text: string) => wordBoundary ? pattern.test(text) : text.includes(query);
  async function sample(path: string) {
    try {
      const rows = linesOf(await ctx.read(path, side, signal));
      const lines: SearchResult['matches'][number]['lines'] = [];
      let count = 0;
      for (const [i, text] of rows.entries()) {
        if (!matchesQuery(text)) continue;
        if (++count <= 3) lines.push({ line: i + 1, text });
      }
      if (count) return { path, count, lines };
    } catch (error) {
      signal?.throwIfAborted();
      const status = (error as { status?: string }).status;
      if (extra.has(path) && (status === 'skipped_generated' || status === 'skipped_lockfile')) {
        if (await ctx.skippedMatch(path, matchesQuery, signal)) unavailable.add(path);
      } else if (!status || status === 'skipped_sensitive' || status === 'skipped_budget' || hits.has(path)) unavailable.add(path);
    }
  }
  for (const path of ctx.paths) {
    if (pathPrefix && path !== pathPrefix && !path.startsWith(pathPrefix + '/')) continue;
    if (!safePath(path) || sensitive(path)) {
      unavailable.add(path);
      continue;
    }
    if (!extra.has(path) && !hits.has(path)) continue;
    if (!extra.has(path) && classify(path, '') !== 'checked') {
      if (hits.has(path)) unavailable.add(path);
      continue;
    }
    const count = extra.has(path) ? (await sample(path))?.count : hits.get(path);
    if (count) counts.set(path, count);
  }
  const paths = [...counts.keys()].sort();
  let cursor = offset, remaining = 30;
  // Bound even a page consisting entirely of generated or oversized files.
  while (cursor < paths.length && remaining && cursor - offset < 30) {
    const batch = paths.slice(cursor, Math.min(cursor + 5, offset + 30, cursor + Math.ceil(remaining / 3)));
    const results = await Promise.all(batch.map(sample));
    for (const item of results) {
      const path = paths[cursor++];
      if (!item) {
        counts.delete(path);
        continue;
      }
      counts.set(path, item.count);
      item.lines = item.lines.slice(0, remaining);
      remaining -= item.lines.length;
      matches.push(item);
    }
  }
  const nextOffset = cursor < paths.length ? cursor : null;
  const fileCounts = [...counts].map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1)).slice(0, 20);
  const totalMatches = [...counts.values()].reduce((sum, count) => sum + count, 0);
  return { matches, totalMatches, matchedFiles: counts.size, fileCounts, nextOffset, unavailablePaths: [...unavailable].sort(),
    truncated: totalMatches > 30 - remaining, searchedScope: { side, pathPrefix, wordBoundary, offset } };
}
