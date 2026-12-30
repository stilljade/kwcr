import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeFixture, synthetic } from '../eval/fixture.js';
import { openCheckpoint } from '../src/checkpoint.js';
import { searchBatch } from '../src/repo/search.js';
import { findDeletedSymbolRefs } from '../src/repo/symbols.js';
import { createSource } from '../src/repo/view.js';
import { invoke } from '../src/review/tools.js';
import type { FileDiff, SearchResult } from '../src/types.js';

const removed = (name: string): FileDiff => ({
  path: name + '.kt', status: 'checked', deleted: true, lines: [{ kind: '-', base: 1, text: 'class ' + name }],
});

test('R2 Lane 0 batches real Git searches across head modes, ignoring credentials and binary assets only for deletion checks', async t => {
  const head = {
    '.env': 'Removed1\n', 'release.keystore': 'Removed2\n', 'asset.PNG': 'Removed3\n', 'data.dat': 'Removed4\0\n',
    'src/view.kt': 'Removed50Longer()\nRemoved0(); Removed0(); Removed81()\nval item = R.layout.card_item\n',
  };
  const repo = initializeFixture({ base: { ...head, 'earlier.kt': 'Removed60()\n' }, head });
  t.after(repo.cleanup);
  writeFileSync(join(repo.root, 'extra.kt'), 'Removed60()\n');
  writeFileSync(join(repo.root, '.env.local'), 'Removed61()\n');
  const files = Array.from({ length: 161 }, (_, i) => removed('Removed' + i));
  files.push({ ...removed('card'), path: 'res/layout/card_item.xml' });
  for (const mode of [{ mode: 'range', base: repo.base, head: repo.head }, { mode: 'working' }, { mode: 'staged' }] as const) {
    const source = await createSource(repo.root, mode);
    assert((await source.search('Removed1')).unavailablePaths.includes('.env'));
    source.search = async () => assert.fail('Per-symbol search bypassed the batch');
    const result = await findDeletedSymbolRefs(files, source);
    assert.deepEqual(result.filter(x => !x.verifiedClean).map(x => x.path), [
      'Removed0.kt', ...(mode.mode === 'working' ? ['Removed60.kt'] : []), 'Removed81.kt', 'res/layout/card_item.xml',
    ]);
    assert.deepEqual(result[0].danglingRefs, [{ symbol: 'Removed0', path: 'src/view.kt', line: 2 }]);
    assert.deepEqual(result[81].danglingRefs, [{ symbol: 'Removed81', path: 'src/view.kt', line: 2 }]);
    assert.deepEqual(result.at(-1)?.danglingRefs, [{ symbol: 'R.layout.card_item', path: 'src/view.kt', line: 3 }]);
    await assert.rejects(findDeletedSymbolRefs(files, source, AbortSignal.abort()), { name: 'AbortError' });
  }
});

test('R2 Lane 0 invalidates only failed batches and never infers absence from a partial result', async () => {
  const files = Array.from({ length: 165 }, (_, i) => removed('Word' + i));
  let calls = 0;
  const result = await findDeletedSymbolRefs(files, {
    search: async () => assert.fail(),
    searchBatch: (names, signal) => searchBatch(names, signal, {
      cached: true, extra: [], paths: ['.env', 'src/b.kt', 'res/image.png', 'lib/.env', 'lib/x.ts'], snapshot: async () => assert.fail(),
      runInventory: async args => {
        calls++;
        assert.deepEqual(args.slice(args.indexOf('--') + 1), ['src', 'lib/x.ts']);
        const count = args.filter(a => a === '-e').length;
        assert(count > 0 && count <= 80);
        if (args.includes('Word81')) throw new Error('unavailable code');
        if (args.includes('Word160')) return 'incomplete output';
        return 'src/b.kt\0' + '3\0Word3 Word4\n';
      },
    }),
  });
  assert.equal(calls, 3);
  assert.deepEqual(result.filter(x => x.verifiedClean).length, 78);
  assert(result.slice(80).every(x => !x.verifiedClean));
  assert.deepEqual(result[4].danglingRefs, [{ symbol: 'Word4', path: 'src/b.kt', line: 3 }]);
  const fallback: SearchResult = { matches: [], totalMatches: 0, truncated: false, searchedScope: { side: 'head' }, unavailablePaths: ['.env', 'key.jks', 'a.jpg'] };
  for (const change of [{}, { unavailablePaths: ['.env', 'lib/file.kt'] }, { truncated: true }, { totalMatches: 1 }]) {
    const [res] = await findDeletedSymbolRefs([removed('Gone')], { search: async () => ({ ...fallback, ...change }) });
    assert.equal(res.verifiedClean, !Object.keys(change).length);
  }
  for (const searchBatch of [async () => new Map(), async () => { throw new Error('scan failed'); }]) {
    const [res] = await findDeletedSymbolRefs([removed('Gone')], { search: async () => fallback, searchBatch });
    assert.equal(res.verifiedClean, false);
  }
});

test('R2 root aliases work for both tools and both prefix keys without opening unsafe scopes', async t => {
  const repo = initializeFixture({ base: {}, head: { 'src/item.ts': 'Item\n', 'other.ts': 'Item\n' } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  for (const key of ['path', 'pathPrefix']) {
    for (const root of ['', '.', './']) {
      const scope = { [key]: root };
      const listing = (await invoke('list_files', scope, source, [], new Map())).data;
      assert.deepEqual(listing, { entries: [{ path: 'other.ts', type: 'file' }, { path: 'src', type: 'directory' }], total: 2, nextOffset: null });
      const search = (await invoke('search_code', { query: 'Item', ...scope }, source, [], new Map())).data as SearchResult;
      assert.equal(search.totalMatches, 2);
      assert.equal(search.searchedScope.pathPrefix, undefined);
    }
    for (const bad of ['/', '../', './src', 'src/../src', '.git', 'src//', 'a\\b']) {
      await assert.rejects(invoke('list_files', { [key]: bad }, source, [], new Map()));
      await assert.rejects(invoke('search_code', { [key]: bad, query: 'Item' }, source, [], new Map()));
    }
  }
  await assert.rejects(invoke('read_file', { path: '', side: 'head', startLine: 1, endLine: 2 }, source, [], new Map()));
});

test('R2 accepts owned 0755 checkpoint directories and enforces private, unlinked, redacted files', { skip: process.platform === 'win32' }, t => {
  const tmp = mkdtempSync(join(tmpdir(), 'kwcr-r2-')), dir = join(tmp, 'existing'), original = process.env.KWCR_CHECKPOINT_DIR;
  t.after(() => {
    if (original === undefined) delete process.env.KWCR_CHECKPOINT_DIR;
    else process.env.KWCR_CHECKPOINT_DIR = original;
    rmSync(tmp, { recursive: true, force: true });
  });
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  process.env.KWCR_CHECKPOINT_DIR = dir;
  const load = () => openCheckpoint([], { resume: true })!;
  load().save('unit', { summary: synthetic.secret });
  const file = join(dir, readdirSync(dir)[0]);
  assert.equal(statSync(dir).mode & 0o777, 0o755);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert(!readFileSync(file, 'utf8').includes(synthetic.secret));
  assert(load().get('unit'));
  for (const mode of [0o777, 0o775, 0o757, 0o1777]) {
    chmodSync(dir, mode);
    assert.throws(load);
  }
  chmodSync(dir, 0o755);
  chmodSync(file, 0o644);
  assert.throws(load);
  chmodSync(file, 0o600);
  const alias = join(tmp, 'alias');
  linkSync(file, alias);
  assert.throws(load);
  unlinkSync(alias);
  symlinkSync(dir, alias);
  process.env.KWCR_CHECKPOINT_DIR = alias;
  assert.throws(load);
});
