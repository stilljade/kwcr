import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeFixture, synthetic } from '../eval/fixture.js';
import { createSource } from '../src/repo/view.js';
import { review } from '../src/review/loop.js';
import { invoke, type Ledger } from '../src/review/tools.js';
import { localFindings } from '../src/review/verify.js';
import { hasCoverageGap } from '../src/types.js';

const body = (name: string) => Array.from({ length: 20 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const added = `const token = "${synthetic.access}";\n`;

test('Git R/C from generated and lock files reviews real hunks and preserves sensitive and binary gaps', async t => {
  const repo = initializeFixture({
    base: {
      'routes.generated.ts': body('route'), 'uv.lock': body('lock'), 'copy.min.js': body('copy'),
      '.env': body('privateValue'), 'binary.ts': 'old\0bytes', 'removed.ts': '// @generated\n',
      'converted.ts': '// @generated\n' + body('converted'),
    },
    head: {
      'src/routes.ts': body('route') + added, 'src/lock.ts': body('lock') + added,
      'copy.min.js': body('copy') + '// updated\n', 'src/copy.ts': body('copy') + added,
      'public.ts': body('privateValue') + added, 'binary.ts': added, 'converted.ts': body('converted') + added,
    },
  });
  t.after(repo.cleanup);
  for (const mode of [{ mode: 'staged' }, { mode: 'commit', commit: repo.head }, { mode: 'range', base: repo.base, head: repo.head }] as const) {
    const source = await createSource(repo.root, mode);
    const files = await source.diff();
    const get = (path: string) => files.find(file => file.path === path)!;
    const expected = new Map([
      ['src/routes.ts', 'routes.generated.ts'], ['src/lock.ts', 'uv.lock'], ['src/copy.ts', 'copy.min.js'], ['converted.ts', undefined],
    ]);
    for (const [path, from] of expected) {
      const file = get(path);
      assert.equal(file.oldPath, from);
      assert.equal(file.status, 'checked');
      assert.deepEqual(file.lines.filter(row => row.kind === '+'), [{ kind: '+', head: 21, text: added.trim() }]);
    }
    assert(get('converted.ts').lines.some(row => row.kind === '-' && row.text === '// @generated'));
    assert.equal(get('removed.ts').status, 'skipped_generated');
    assert.equal(get('public.ts').oldPath, '.env');
    assert.equal(get('public.ts').status, 'skipped_sensitive');
    assert.deepEqual(get('public.ts').lines, []);
    assert.equal(get('binary.ts').status, 'skipped_budget');
    assert(hasCoverageGap(get('binary.ts')));
    const findings = localFindings(files, new Map());
    assert.deepEqual(findings.map(f => f.triggerAnchor.path).sort(), [...expected.keys()].sort());
    assert(findings.every(f => f.severity === 'P0' && f.status === 'verified'));
  }
});

test('missing Git text hunk cannot return a complete review', async t => {
  const repo = initializeFixture({ base: { 'file.ts': 'old\0bytes' }, head: { 'file.ts': added } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const result = await review(source, { async complete() { throw new Error('unexpected model call'); } }, {});
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.exitCode, 2);
  assert.equal(result.coverage[0].status, 'skipped_budget');
});

test('working conversion scans added credentials without emitting old binary bytes', async t => {
  const repo = initializeFixture({
    base: { 'app.ts': '// @generated\nconst x = 1;\n', 'data.ts': 'old\0bytes', 'gone.ts': '// DO NOT EDIT\n' },
    head: { 'app.ts': 'const x = 1;\n' + added, 'data.ts': added },
  });
  t.after(repo.cleanup);
  const files = await (await createSource(repo.root, { mode: 'working' })).diff();
  const app = files.find(f => f.path === 'app.ts')!;
  assert.equal(app.status, 'checked');
  assert.deepEqual(app.lines.map(row => [row.kind, row.text]), [['-', '// @generated'], ['=', 'const x = 1;'], ['+', added.trim()]]);
  assert.equal(files.find(f => f.deleted)?.status, 'skipped_generated');
  assert.deepEqual(files.find(f => f.path === 'data.ts')?.lines, [{ kind: '+', head: 1, text: added.trim() }]);
  assert.deepEqual(localFindings(files, new Map()).map(f => f.triggerAnchor.path).sort(), ['app.ts', 'data.ts']);
});

test('untracked generated and lock hits only affect availability, respecting word boundaries and scope', async t => {
  const repo = initializeFixture({ base: {}, head: {} });
  t.after(repo.cleanup);
  const paths = ['api.pb.go', 'app.min.js', 'marker.ts', 'uv.lock'];
  for (const path of paths) writeFileSync(join(repo.root, path), (path === 'marker.ts' ? '// @generated\n' : '') + 'needle suffixToken\n');
  writeFileSync(join(repo.root, '.env'), 'needle\n');
  const source = await createSource(repo.root, { mode: 'working' });
  for (const query of ['needle', 'absent']) {
    const ledger: Ledger = new Map();
    await invoke('search_code', { query, pathPrefix: 'uv.lock' }, source, [], ledger);
    assert.equal([...ledger.values()][0].complete, query === 'absent');
  }
  const hit = await source.search('needle');
  assert.deepEqual(hit.unavailablePaths, ['.env', ...paths]);
  assert.deepEqual(hit.matches, []);
  assert.equal(hit.totalMatches, 0);
  assert.deepEqual((await source.search('absent')).unavailablePaths, ['.env']);
  assert.deepEqual((await source.search('Token', undefined, undefined, { wordBoundary: true })).unavailablePaths, ['.env']);
  assert.deepEqual((await source.search('Token', 'uv.lock')).unavailablePaths, ['uv.lock']);
  repo.git(['add', '--', ...paths, '.env']);
  const staged = await createSource(repo.root, { mode: 'staged' });
  assert.deepEqual((await staged.search('needle')).unavailablePaths, hit.unavailablePaths);
});

test('rename with new generated header is readable and searchable before the first explicit diff', async t => {
  const text = '// @generated\n' + body('lookup');
  const repo = initializeFixture({ base: { 'old.ts': body('lookup') }, head: { 'new.ts': text } });
  t.after(repo.cleanup);
  for (const mode of [{ mode: 'staged' }, { mode: 'commit', commit: repo.head }] as const) {
    const direct = await createSource(repo.root, mode);
    assert.equal(await direct.read('new.ts', 'head'), text);
    const searchFirst = await createSource(repo.root, mode);
    const result = await searchFirst.search('lookup12');
    assert.deepEqual(result.matches.map(m => m.path), ['new.ts']);
    const diffFirst = await createSource(repo.root, mode);
    const [file] = await diffFirst.diff();
    assert.equal(file.oldPath, 'old.ts');
    assert.equal(file.status, 'checked');
    assert.equal(await diffFirst.read('new.ts', 'head'), text);
    assert.deepEqual(await diffFirst.search('lookup12'), result);
  }
});
