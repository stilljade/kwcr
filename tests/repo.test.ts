import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeFixture } from '../eval/fixture.js';
import { renderDiff } from '../src/repo/diff.js';
import { gitLimit, inventoryLimit } from '../src/repo/git.js';
import { createSource } from '../src/repo/view.js';

test('single-pass git grep supports directory and exact-file pathPrefix, skips benign/sensitive paths, and reuses headTree for fingerprint', async t => {
  assert.equal(gitLimit, 4 * 1024 * 1024);
  assert.equal(inventoryLimit, 32 * 1024 * 1024);

  const marker = 'targetNeedleToken';
  const repo = initializeFixture({
    base: {},
    head: {
      'pkg/alpha/hit.ts': `export const alpha = "${marker}";\n`,
      'pkg/alpha/nested/sub.ts': `export const sub = "${marker}";\n`,
      'pkg/beta/other.ts': `export const beta = "${marker}";\n`,
      'pkg/alpha/gen.ts': `// @generated\nexport const g = "${marker}";\n`,
      'pkg/alpha/raw.bin': `${marker}\0binary`,
      'pnpm-lock.yaml': `lock: ${marker}\n`,
      'pkg/alpha/.env': `LOCAL_VAL=${marker}\n`,
      '.npmrc': `registry=${marker}\n`,
    },
  });
  t.after(repo.cleanup);

  const filler = repo.git(['hash-object', '-w', '--stdin'], 'export const idle = 0;\n');
  const bulkIndex = Array.from({ length: 220 }, (_, i) => `100644 ${filler}\tpkg/alpha/filler_${i}.ts\n`).join('');
  repo.git(['update-index', '--index-info'], bulkIndex);
  const identity = 'Fixture <fixture@example.invalid> 1000000000 +0000';
  const head = repo.git(
    ['hash-object', '-w', '-t', 'commit', '--stdin'],
    `tree ${repo.git(['write-tree'])}\nparent ${repo.base}\nauthor ${identity}\ncommitter ${identity}\n\nsynthetic monorepo\n`,
  );

  const bin = join(repo.root, 'bin');
  const logPath = join(repo.root, '.git/cmd-log');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg do
  case "$arg" in
    grep|ls-tree|cat-file) printf '%s\\n' "$arg" >> "$PWD/.git/cmd-log"; break ;;
  esac
done
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });

  const previousPath = process.env.PATH;
  const instrument = process.platform !== 'win32';
  if (instrument) process.env.PATH = `${bin}:${previousPath ?? ''}`;
  const readLog = () => readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  try {
    for (const mode of [{ mode: 'commit', commit: head }, { mode: 'staged' }] as const) {
      writeFileSync(logPath, '');
      const source = await createSource(repo.root, mode);

      writeFileSync(logPath, '');
      const fpPaths = await source.listFingerprintPaths();
      if (instrument) assert.equal(readLog().filter(cmd => cmd === 'ls-tree').length, 0);
      assert(fpPaths.includes('pkg/alpha/hit.ts'));
      assert(!fpPaths.includes('pkg/alpha/.env') && !fpPaths.includes('.npmrc'));

      writeFileSync(logPath, '');
      const frequent = await source.search('idle', 'pkg/alpha');
      assert.equal(frequent.matchedFiles, 220);
      assert.equal(frequent.nextOffset, 80);
      assert.equal(frequent.fileCounts?.length, 60);
      if (instrument) assert.equal(readLog().filter(cmd => cmd === 'grep').length, 1);
      if (instrument) assert(readLog().filter(cmd => cmd === 'cat-file').length <= 80);
      writeFileSync(logPath, '');
      const all = await source.search(marker);
      if (instrument) assert.equal(readLog().filter(cmd => cmd === 'grep').length, 1);
      assert.deepEqual(all.matches.map(item => item.path).sort(), [
        'pkg/alpha/hit.ts', 'pkg/alpha/nested/sub.ts', 'pkg/beta/other.ts',
      ]);
      assert.deepEqual(all.unavailablePaths.sort(), ['.npmrc', 'pkg/alpha/.env', 'pkg/alpha/gen.ts', 'pnpm-lock.yaml']);

      writeFileSync(logPath, '');
      const dirScoped = await source.search(marker, 'pkg/alpha');
      if (instrument) assert.equal(readLog().filter(cmd => cmd === 'grep').length, 1);
      assert.deepEqual(dirScoped.matches.map(item => item.path).sort(), [
        'pkg/alpha/hit.ts', 'pkg/alpha/nested/sub.ts',
      ]);
      assert.deepEqual(dirScoped.unavailablePaths, ['pkg/alpha/.env', 'pkg/alpha/gen.ts']);

      writeFileSync(logPath, '');
      const fileScoped = await source.search(marker, 'pkg/beta/other.ts');
      if (instrument) assert.equal(readLog().filter(cmd => cmd === 'grep').length, 1);
      assert.equal(fileScoped.totalMatches, 1);
      assert.deepEqual(fileScoped.matches.map(item => item.path), ['pkg/beta/other.ts']);
      assert.deepEqual(fileScoped.unavailablePaths, []);
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test('a 7.5 MiB staged diff fits in one patch batch with all five files intact', async t => {
  const repo = initializeFixture({ base: {}, head: {} });
  t.after(repo.cleanup);
  const blob = repo.git(['hash-object', '-w', '--stdin'], ('x'.repeat(1023) + '\n').repeat(1536));
  repo.git(['update-index', '--index-info'], Array.from({ length: 5 }, (_, i) => `100644 ${blob}\tpart${i}.txt\n`).join(''));
  const source = await createSource(repo.root, { mode: 'staged' });
  const log = join(repo.root, '.git/patch-count');
  if (process.platform !== 'win32') {
    const bin = join(repo.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg do
  if [ "$arg" = --patch ]; then printf x >> "$PWD/.git/patch-count"; fi
done
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = bin + ':' + previous;
    t.after(() => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });
  }
  const files = await source.diff();
  assert.equal(files.length, 5);
  for (const file of files) {
    assert.equal(file.status, 'checked');
    assert.equal(file.lines.length, 1536);
    assert.equal(file.lines.at(-1)?.head, 1536);
  }
  assert.deepEqual(source.limitations, []);
  if (process.platform !== 'win32') assert.equal(readFileSync(log, 'utf8'), 'x');
});

test('per-file patch fallback isolates an oversized >4 MiB file while keeping normal code files checked with full lines', async t => {
  const renamedBase = `${Array.from({ length: 24 }, (_, i) => `export const item_${i} = ${i};`).join('\n')}\nreturn legacyValue;\n`;
  const renamedHead = `${Array.from({ length: 24 }, (_, i) => `export const item_${i} = ${i};`).join('\n')}\nreturn updatedValue;\n`;
  const oversizedJson = `{\n${Array.from({ length: 48_000 }, (_, i) => `  "entry_${i}": "${'x'.repeat(80)}",`).join('\n')}\n  "end": true\n}\n`;
  assert(Buffer.byteLength(oversizedJson) > gitLimit);

  const repo = initializeFixture({
    base: {
      'src/first.ts': 'export function calc(n: number) {\n  return n + 1;\n}\n',
      'src/before.ts': renamedBase,
    },
    head: {
      'assets/oversized.json': oversizedJson,
      'src/first.ts': 'export function calc(n: number) {\n  return n + 2;\n}\n',
      'src/second.ts': renamedHead,
    },
  });
  t.after(repo.cleanup);

  const source = await createSource(repo.root, { mode: 'commit', commit: repo.head });
  const files = await source.diff();
  const byPath = new Map(files.map(file => [file.path, file]));

  assert.equal(byPath.get('assets/oversized.json')?.status, 'skipped_budget');
  assert.deepEqual(byPath.get('assets/oversized.json')?.lines, []);

  const first = byPath.get('src/first.ts');
  assert(first);
  assert.equal(first.status, 'checked');
  assert.match(renderDiff(first), /\[-L2\]   return n \+ 1;\n\[\+L2\]   return n \+ 2;/);

  const second = byPath.get('src/second.ts');
  assert(second);
  assert.equal(second.status, 'checked');
  assert.equal(second.oldPath, 'src/before.ts');
  assert.match(renderDiff(second), /\[-L25\] return legacyValue;\n\[\+L25\] return updatedValue;/);

  assert.deepEqual(source.limitations, ['Git patch exceeded the output or execution budget.']);

  const makeMediumText = (tag: string) =>
    Array.from({ length: 29_000 }, (_, i) => `row_${tag}_${i}: ${'payload_'.repeat(10)}`).join('\n') + '\n';
  const mediumBase = makeMediumText('old');
  const mediumHead = makeMediumText('new');
  assert(Buffer.byteLength(mediumBase) > gitLimit / 2 && Buffer.byteLength(mediumBase) < gitLimit);

  const patchOverflowCommit = repo.storeSnapshot(
    { 'assets/churn.txt': mediumHead, 'src/normal.ts': 'export const ok = true;\n' },
    'test: combined patch overflow',
    [repo.storeSnapshot({ 'assets/churn.txt': mediumBase, 'src/normal.ts': 'export const ok = false;\n' }, 'test: base', [repo.base])],
  );
  const churnSource = await createSource(repo.root, { mode: 'commit', commit: patchOverflowCommit });
  const churnFiles = await churnSource.diff();
  const churnMap = new Map(churnFiles.map(file => [file.path, file]));
  assert.equal(churnMap.get('assets/churn.txt')?.status, 'skipped_budget');
  assert.equal(churnMap.get('src/normal.ts')?.status, 'checked');
  assert.equal(renderDiff(churnMap.get('src/normal.ts')!), '[-L1] export const ok = false;\n[+L1] export const ok = true;');
  assert.deepEqual(churnSource.limitations, ['Git patch exceeded the output or execution budget.']);
});

test('search sides, word boundaries, ranked counts, offsets and page quotas', async t => {
  const head = Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
    [`pkg/file${i}.ts`, 'needleMore\n' + 'needle();\n'.repeat(i ? 8 : 10)]));
  const repo = initializeFixture({ base: { 'old.ts': 'needle\n' }, head });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'range', base: repo.base, head: repo.head });
  const search = (offset: number) => source.search('needle', 'pkg', undefined, { wordBoundary: true, offset });
  assert.equal((await source.search('needle', undefined, undefined, { side: 'base' })).matches[0].path, 'old.ts');
  assert.equal((await source.search('needle')).totalMatches, 110);
  const first = await search(0);
  assert.equal(first.totalMatches, 98);
  assert.equal(first.matchedFiles, 12);
  assert.deepEqual(first.fileCounts?.[0], { path: 'pkg/file0.ts', count: 10 });
  assert.equal(first.matches.length, 10);
  assert(first.truncated && first.matches.every(m => m.lines.length === 8 && m.lines[0].line === 2));
  assert.equal(first.nextOffset, 10);
  const last = await search(first.nextOffset!);
  assert.equal(last.nextOffset, null);
  assert.deepEqual([...first.matches, ...last.matches].map(m => m.path), Object.keys(head).sort());
  assert.equal((await source.search('needle', 'pkg/file1.ts', undefined, { wordBoundary: true })).truncated, false);
});

test('working grep honors disk overrides, deleted and flagged files and fingerprints evidence', async t => {
  const base = { a: 'original\n', b: 'hit\n', c: 'ignored\n' };
  const repo = initializeFixture({ base, head: base });
  t.after(repo.cleanup);
  repo.git(['update-index', '--assume-unchanged', 'c']);
  unlinkSync(join(repo.root, 'b'));
  for (const path of ['a', 'c', 'new']) writeFileSync(join(repo.root, path), 'hits\nhit here\n');
  const source = await createSource(repo.root, { mode: 'working' });
  assert.deepEqual((await source.search('hit', undefined, undefined, { side: 'base' })).matches.map(m => m.path), ['b']);
  const result = await source.search('hit', undefined, undefined, { wordBoundary: true });
  assert.deepEqual(result.matches, ['a', 'c', 'new'].map(path => ({ path, count: 1, lines: [{ line: 2, text: 'hit here' }] })));
  assert(await source.checkFreshness());
  writeFileSync(join(repo.root, 'a'), 'hits\nhit gone\n');
  assert.equal(await source.checkFreshness(), false);
});

test('grep counts avoid transporting 32 MiB of output and sample only one page', async t => {
  const repo = initializeFixture({ base: {}, head: {} });
  t.after(repo.cleanup);
  const blob = repo.git(['hash-object', '-w', '--stdin'], ('x'.repeat(1000) + '\n').repeat(1000));
  repo.git(['update-index', '--index-info'], Array.from({ length: 35 }, (_, i) => `100644 ${blob}\tpart${i}\n`).join(''));
  const source = await createSource(repo.root, { mode: 'staged' });
  const result = await source.search('x');
  assert.equal(result.totalMatches, 35000);
  assert.equal(result.matchedFiles, 35);
  assert.equal(result.nextOffset, 10);
  assert.equal(result.matches.length, 10);
  assert(result.matches.every(item => item.count === 1000 && item.lines.length === 8));
});
