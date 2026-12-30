import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeFixture } from '../eval/fixture.js';
import { findDeletedSymbolRefs } from '../src/repo/symbols.js';
import { createSource } from '../src/repo/view.js';
import type { FileDiff, SourceView } from '../src/types.js';

test('Lane 0 excludes docs and generated mentions before the Git hit cap without narrowing search_code', async t => {
  const mentions = 'ArchiveOnly LiveWidget\n'.repeat(85);
  const repo = initializeFixture({
    base: { 'ArchiveOnly.kt': 'class ArchiveOnly\n', 'LiveWidget.kt': 'class LiveWidget\n' },
    head: {
      'README.md': mentions, 'app/generated/baselineProfiles/baseline-prof.txt': mentions,
      'app/baselineProfiles/trace.xml': mentions, 'generated/Types.kt': mentions, 'doc/demo.kt': mentions,
      'AndroidManifest.xml': '<activity name="LiveWidget"/>\n', 'app/build.gradle.kts': 'keep("LiveWidget")\n',
      'res/layout/main.xml': '<LiveWidget/>\n', 'src/Main.kt': 'fun main() {\n  LiveWidget()\n}\n',
    },
  });
  t.after(repo.cleanup);
  writeFileSync(join(repo.root, 'untracked.RST'), 'x'.repeat(4 * 1024 ** 2 + 1));
  for (const mode of [{ mode: 'range', base: repo.base, head: repo.head }, { mode: 'working' }] as const) {
    const source = await createSource(repo.root, mode);
    const files = (await source.diff()).filter(f => f.deleted);
    const docs = await source.search('ArchiveOnly', 'README.md');
    assert.equal(docs.totalMatches, 85);
    assert(docs.truncated);
    const [archived, live] = await findDeletedSymbolRefs(files, source);
    assert.deepEqual(archived, { path: 'ArchiveOnly.kt', verifiedClean: true, danglingRefs: [] });
    assert.equal(live.verifiedClean, false);
    assert.deepEqual(live.danglingRefs.map(r => [r.path, r.line]), [
      ['AndroidManifest.xml', 1], ['app/build.gradle.kts', 1], ['res/layout/main.xml', 1], ['src/Main.kt', 2],
    ]);
  }
});

test('Lane 0 applies the same reference rules to custom batch and fallback sources and rejects incomplete results', async () => {
  const deleted: FileDiff = { path: 'Gone.kt', status: 'checked', deleted: true, lines: [{ kind: '-', base: 1, text: 'class Gone' }] };
  const ignored = ['intro.MD', 'notes.txt', 'doc.RST', 'app/Generated/Thing.kt', 'docs/data.json', 'baselineProfiles/profile', 'app/doc/sample.kt'];
  const real = ['CMakeLists.txt', 'config/requirements-dev.txt', 'src/documents/Main.kt', 'src/GeneratedView.kt'];
  for (const batch of [false, true]) for (const state of ['clean', 'live', 'truncated', 'missing']) {
    const paths = state === 'live' ? [...ignored, ...real] : ignored;
    const truncated = state === 'truncated', matches = paths.map(path => ({ path, line: 3 }));
    const source: Pick<SourceView, 'search' | 'searchBatch'> = {
      search: async () => ({
        matches: matches.map(({ path, line }) => ({ path, count: 1, lines: [{ line, text: 'Gone' }] })),
        totalMatches: matches.length, searchedScope: { side: 'head' }, truncated,
        unavailablePaths: state === 'missing' ? ['lib/Unreadable.kt'] : ignored,
      }),
      searchBatch: batch ? async () => state === 'missing' ? new Map() : new Map([['Gone', { matches, truncated }]]) : undefined,
    };
    const [result] = await findDeletedSymbolRefs([deleted], source);
    assert.equal(result.verifiedClean, state === 'clean');
    assert.deepEqual(result.danglingRefs.map(r => r.path), state === 'live' ? real : []);
  }
});
