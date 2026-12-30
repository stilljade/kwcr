import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { initializeFixture } from '../eval/fixture.js';
import { git, gitDiff, gitEnvironment } from '../src/repo/git.js';
import { createSource, withinRoot } from '../src/repo/view.js';
import { classify, hot, isGeneratedPath, parsePatch, renderDiff, workingPatch } from '../src/repo/diff.js';

test('four input modes, staged isolation, final working bytes, overlays, and physical read-only index', async t => {
  const repo = initializeFixture({
    base: { 'folder/a.ts': 'original\nremove-me\n', 'legacy.ts': 'legacy\n', 'same.ts': 'persistent\n', '.gitignore': '*.tmp\n' },
    head: { 'folder/a.ts': 'staged\nremove-me\n', 'legacy.ts': 'legacy\n', 'same.ts': 'persistent\n', '.gitignore': '*.tmp\n' },
  });
  t.after(repo.cleanup);
  writeFileSync(join(repo.root, 'folder/a.ts'), 'final\n');
  writeFileSync(join(repo.root, 'new.ts'), 'new-term\n');
  writeFileSync(join(repo.root, 'ignored.tmp'), 'new-term\n');
  unlinkSync(join(repo.root, 'legacy.ts'));
  const index = join(repo.root, '.git/index');
  const before = readFileSync(index);
  const range = await createSource(repo.root, { mode: 'range', base: repo.base, head: repo.head });
  const commit = await createSource(repo.root, { mode: 'commit', commit: repo.head });
  const staged = await createSource(repo.root, { mode: 'staged' });
  const work = await createSource(repo.root, { mode: 'working' });
  assert.deepEqual(await range.diff(), await commit.diff());
  assert.deepEqual(await range.diff(), await staged.diff());
  assert.equal(await staged.read('folder/a.ts', 'head'), 'staged\nremove-me\n');
  assert.match(renderDiff((await range.diff())[0]), /\[-L1\] original\n\[\+L1\] staged\n\[=L2\] remove-me/);
  const files = await work.diff();
  assert.deepEqual(files.map(file => file.path), ['folder/a.ts', 'legacy.ts', 'new.ts']);
  const removed = files.find(file => file.path === 'legacy.ts');
  assert(removed?.deleted);
  assert.equal(renderDiff(removed), '[-L1] legacy');
  assert.equal(await work.read('folder/a.ts', 'head'), 'final\n');
  assert(!files.some(file => renderDiff(file).includes('staged')));
  assert.equal((await work.search('new-term')).totalMatches, 1);
  assert.equal((await work.search('legacy')).totalMatches, 0);
  assert.deepEqual((await work.search('final', 'folder')).matches.map(row => row.path), ['folder/a.ts']);
  assert.equal((await work.search('.*')).totalMatches, 0);
  assert.equal(await work.checkFreshness(), true);
  assert.deepEqual(readFileSync(index), before);
  writeFileSync(join(repo.root, 'same.ts'), 'changed\n');
  assert.equal(await work.checkFreshness(), false);
});

test('working snapshot detects new paths and byte mutations while preserving the first read', async t => {
  const repo = initializeFixture({ base: { a: 'old\n' }, head: { a: 'new\n' } });
  t.after(repo.cleanup);
  const snapshot = await createSource(repo.root, { mode: 'working' });
  assert.equal(await snapshot.read('a', 'head'), 'new\n');
  writeFileSync(join(repo.root, 'a'), 'late\n');
  assert.equal(await snapshot.read('a', 'head'), 'new\n');
  assert.equal(await snapshot.checkFreshness(), false);
  const next = await createSource(repo.root, { mode: 'working' });
  await next.diff();
  writeFileSync(join(repo.root, 'added'), 'late\n');
  assert.equal(await next.checkFreshness(), false);
});

test('working diff excludes unchanged and restored PNG bytes and detects new tracked changes', async t => {
  const repo = initializeFixture({ base: { 'source.ts': 'old\n', 'stable.ts': 'stable\n' }, head: {
    'source.ts': 'new\n', 'stable.ts': 'stable\n',
  } });
  t.after(repo.cleanup);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=', 'base64');
  for (const path of ['unchanged.png', 'restored.png', 'changed.png']) writeFileSync(join(repo.root, path), png);
  repo.git(['add', '--', 'unchanged.png', 'restored.png', 'changed.png']);
  const tree = repo.git(['write-tree']);
  const identity = 'Fixture <fixture@example.invalid> 1000000000 +0000';
  const head = repo.git(['hash-object', '-w', '-t', 'commit', '--stdin'],
    `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nFixture\n`);
  repo.git(['update-ref', 'HEAD', head]);
  const changed = Buffer.concat([png, Buffer.from([1])]);
  writeFileSync(join(repo.root, 'restored.png'), changed);
  repo.git(['add', '--', 'restored.png']);
  writeFileSync(join(repo.root, 'restored.png'), png);
  writeFileSync(join(repo.root, 'changed.png'), changed);
  writeFileSync(join(repo.root, 'source.ts'), 'final\n');
  const source = await createSource(repo.root, { mode: 'working' });
  assert.deepEqual((await source.diff()).map(({ path, status }) => [path, status]),
    [['changed.png', 'skipped_binary'], ['source.ts', 'checked']]);
  assert.equal(await source.checkFreshness(), true);
  writeFileSync(join(repo.root, 'stable.ts'), 'late edit\n');
  assert.equal(await source.checkFreshness(), false);
});

test('unborn working diff includes staged and untracked files using their final bytes', async t => {
  const repo = initializeFixture({ base: {}, head: { 'staged.ts': 'staged\n', 'deleted.ts': 'gone\n' } });
  t.after(repo.cleanup);
  repo.git(['update-ref', '-d', 'HEAD']);
  writeFileSync(join(repo.root, 'staged.ts'), 'final\n');
  writeFileSync(join(repo.root, 'untracked.ts'), 'new\n');
  unlinkSync(join(repo.root, 'deleted.ts'));
  const source = await createSource(repo.root, { mode: 'working' });
  assert.deepEqual((await source.diff()).map(file => [file.path, renderDiff(file)]),
    [['staged.ts', '[+L1] final'], ['untracked.ts', '[+L1] new']]);
  assert.equal(await source.checkFreshness(), true);
});

test('working detects same-size edits with minimal stat config and paths hidden by index flags', async t => {
  const files = { 'stat.ts': 'old\n', 'assumed.ts': 'old\n', 'sparse.ts': 'old\n' };
  const repo = initializeFixture({ base: files, head: files });
  t.after(repo.cleanup);
  const statPath = join(repo.root, 'stat.ts');
  const at = 1_600_000_000;
  utimesSync(statPath, at, at + 0.125);
  repo.git(['update-index', '--refresh']);
  repo.git(['config', 'core.checkStat', 'minimal']);
  repo.git(['config', 'core.trustctime', 'false']);
  repo.git(['config', 'core.ignoreStat', 'true']);
  repo.git(['update-index', '--assume-unchanged', '--', 'assumed.ts']);
  repo.git(['update-index', '--skip-worktree', '--', 'sparse.ts']);
  // On POSIX, Git builds without nanosecond stat support can still see a different ctime second.
  if (process.platform !== 'win32') await delay(1100);
  writeFileSync(statPath, 'new\n');
  if (process.platform === 'win32') {
    // Git for Windows can miss subsecond mtimes, and an in-place write preserves creation time.
    utimesSync(statPath, at, at + 2);
  } else {
    utimesSync(statPath, at, at + 0.625);
    assert.equal(repo.git(['diff', '--raw', 'HEAD', '--', 'stat.ts']), '');
  }
  for (const path of ['assumed.ts', 'sparse.ts']) writeFileSync(join(repo.root, path), 'new\n');
  const source = await createSource(repo.root, { mode: 'working' });
  assert.deepEqual((await source.diff()).map(file => [file.path, renderDiff(file)]),
    Object.keys(files).sort().map(path => [path, '[-L1] old\n[+L1] new']));
  assert.equal(await source.checkFreshness(), true);
  writeFileSync(join(repo.root, 'assumed.ts'), 'now\n');
  assert.equal(await source.checkFreshness(), false);
});

test('working honors bounded regular home ignore files only for untracked paths', async t => {
  const repo = initializeFixture({ base: { 'tracked.ide': 'old\n' }, head: { 'tracked.ide': 'new\n' } });
  const home = initializeFixture({ base: {}, head: {} });
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[homeKey];
  process.env[homeKey] = home.root;
  t.after(() => {
    if (previous === undefined) delete process.env[homeKey]; else process.env[homeKey] = previous;
    home.cleanup();
    repo.cleanup();
  });
  mkdirSync(join(home.root, '.config/git'), { recursive: true });
  const global = join(home.root, '.gitignore_global');
  const xdg = join(home.root, '.config/git/ignore');
  writeFileSync(global, '*.ide\n');
  writeFileSync(xdg, 'tool-cache/\n');
  mkdirSync(join(repo.root, 'tool-cache'));
  for (const path of ['local.ide', 'tool-cache/result', 'visible.ts']) writeFileSync(join(repo.root, path), 'new\n');
  const source = await createSource(repo.root, { mode: 'working' });
  assert.deepEqual((await source.diff()).map(file => file.path), ['tracked.ide', 'visible.ts']);
  assert.equal(await source.checkFreshness(), true);
  unlinkSync(global);
  writeFileSync(join(home.root, 'symlink-target'), '*.ide\n');
  symlinkSync(join(home.root, 'symlink-target'), global);
  writeFileSync(xdg, 'tool-cache/\n' + '#' + 'x'.repeat(65_536));
  assert.equal(await source.checkFreshness(), false);
  const unfiltered = await createSource(repo.root, { mode: 'working' });
  assert.deepEqual((await unfiltered.diff()).map(file => file.path), ['local.ide', 'tool-cache/result', 'tracked.ide', 'visible.ts']);
});

test('sanitizes Git environment and never runs repository hooks, fsmonitor, textconv or clean filters', async t => {
  const repo = initializeFixture({ base: { 'a.txt': 'old\n' }, head: { 'a.txt': 'new\n' } });
  t.after(repo.cleanup);
  const previous = process.env.DEEPSEEK_API_KEY;
  const gitDir = process.env.GIT_DIR;
  process.env.DEEPSEEK_API_KEY = 'fixture-value';
  process.env.GIT_DIR = 'nonexistent';
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = previous;
    if (gitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = gitDir;
  });
  assert.equal(gitEnvironment().DEEPSEEK_API_KEY, undefined);
  assert.equal(gitEnvironment().GIT_DIR, undefined);
  assert.equal(gitEnvironment().GIT_OPTIONAL_LOCKS, '0');
  const attributes = join(repo.root, '.git/info/attributes');
  mkdirSync(join(repo.root, '.git/info'), { recursive: true });
  writeFileSync(attributes, '*.txt diff=custom filter=custom\n');
  for (const name of ['diff.custom.textconv', 'diff.external', 'filter.custom.clean', 'core.fsmonitor']) {
    repo.git(['config', name, 'touch marker']);
  }
  const dir = join(repo.root, '.git/index');
  const before = readFileSync(dir);
  for (const mode of [{ mode: 'working' }, { mode: 'staged' }] as const) {
    const source = await createSource(repo.root, mode);
    assert.equal((await source.diff()).length, 1);
  }
  await assert.rejects(git(repo.root, ['show', '--format=', '--no-patch', 'missing']), /Git show failed/);
  assert.deepEqual(readFileSync(dir), before);
  assert.throws(() => readFileSync(join(repo.root, 'marker')), { code: 'ENOENT' });
});

test('rejects sensitive and escaped files, and reports binary, LFS, generated and lockfile coverage', async t => {
  const repo = initializeFixture({ base: {}, head: {
    'package-lock.json': '{}', 'release.sql': 'select 1;\n', 'pointer': 'version https://git-lfs.github.com/spec/v1\n',
    'binary': 'a\0b', 'sdk.ts': '// @generated\n', '.env.local': 'INTERNAL_SETTING=1', 'long': 'x'.repeat(16_001),
  } });
  t.after(repo.cleanup);
  symlinkSync(join(repo.root, '.git/config'), join(repo.root, 'alias'));
  const source = await createSource(repo.root, { mode: 'working' });
  const files = await source.diff();
  assert.equal(files[0].path, 'release.sql');
  const coverage = Object.fromEntries(files.map(file => [file.path, file.status]));
  assert.deepEqual(coverage, { 'release.sql': 'checked', 'package-lock.json': 'skipped_lockfile', pointer: 'unsupported_lfs',
    binary: 'skipped_binary', 'sdk.ts': 'skipped_generated', '.env.local': 'skipped_sensitive',
    alias: 'skipped_sensitive', long: 'skipped_budget' });
  for (const path of ['alias', '../escape', '.git/config', '.env.local', 'pointer', 'binary']) {
    await assert.rejects(source.read(path, 'head'));
  }
});

test('root and merge commits, explicit parent, and raw rename across quoted filenames', async t => {
  const text = 'same content\n'.repeat(40);
  const repo = initializeFixture({ base: { 'before name.ts': text }, head: { 'after name.ts': text } });
  t.after(repo.cleanup);
  const rename = await createSource(repo.root, { mode: 'commit', commit: repo.head });
  assert.equal((await rename.diff())[0].oldPath, 'before name.ts');
  const root = await createSource(repo.root, { mode: 'commit', commit: repo.base });
  assert.equal((await root.diff())[0].path, 'before name.ts');
  const merged = repo.storeSnapshot({ 'after name.ts': text, 'next.ts': 'next\n' }, 'feat: update module logic', [repo.base, repo.head]);
  const first = await createSource(repo.root, { mode: 'commit', commit: merged });
  const second = await createSource(repo.root, { mode: 'commit', commit: merged, parent: 2 });
  assert.match(first.limitations[0], /parent 1/);
  assert.deepEqual((await second.diff()).map(file => file.path), ['next.ts']);
  await assert.rejects(createSource(repo.root, { mode: 'commit', commit: merged, parent: 3 }), /parent does not exist/);
});

test('patch parsing handles multiple hunks and marker-looking source text', () => {
  const lines = parsePatch('@@ -2,2 +4,2 @@\n--- code\n+++ code\n same\n@@ -40 +50 @@\n-a\n+b\n');
  assert.deepEqual(lines.map(({ kind, base, head }) => [kind, base, head]),
    [['-', 2, undefined], ['+', undefined, 4], ['=', 3, 5], ['-', 40, undefined], ['+', undefined, 50]]);
  assert.equal(workingPatch('eof\n', 'eof').length, 2);
});

test('committed search is literal, reports exact line counts and caps returned hits', async t => {
  const repo = initializeFixture({ base: {}, head: {
    'src/a.ts': 'value .+\n'.repeat(88), 'src/b.ts': 'value\n', '.env': 'value .+\n',
  } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'commit', commit: repo.head });
  const all = await source.search('.+');
  assert.equal(all.totalMatches, 88);
  assert.equal(all.truncated, true);
  assert.deepEqual(all.unavailablePaths, ['.env']);
  assert.equal(all.matches[0].count, 88);
  assert.equal(all.matches[0].lines.length, 80);
  assert.equal(all.nextLineOffset, 80);
  assert.equal((await source.search('.+', 'src/b.ts')).totalMatches, 0);
});

test('Git links are reported as unsupported and never read as blobs', async t => {
  const repo = initializeFixture({ base: {}, head: {} });
  t.after(repo.cleanup);
  repo.git(['update-index', '--add', '--cacheinfo', `160000,${repo.head},modules/component`]);
  const source = await createSource(repo.root, { mode: 'staged' });
  assert.equal((await source.diff())[0].status, 'unsupported_submodule');
  await assert.rejects(source.read('modules/component', 'head'), /unsupported_submodule/);
});

test('signature display is disabled for signed Git objects under repository-local verifier settings', async t => {
  const repo = initializeFixture({ base: {}, head: { 'a.ts': 'export const a = 1;\n' } });
  t.after(repo.cleanup);
  const tree = repo.git(['rev-parse', repo.head + '^{tree}']);
  const identity = 'Fixture <fixture@example.invalid> 1000000000 +0000';
  const object = `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n`
    + 'gpgsig -----BEGIN PGP SIGNATURE-----\n synthetic-fixture\n -----END PGP SIGNATURE-----\n\nfixture\n';
  const signed = repo.git(['hash-object', '-w', '-t', 'commit', '--stdin'], object);
  repo.git(['config', 'log.showSignature', 'true']);
  for (const key of ['gpg.program', 'gpg.ssh.program']) repo.git(['config', key, '/bin/false']);
  const headTree = await createSource(repo.root, { mode: 'commit', commit: signed });
  assert.equal((await headTree.diff())[0].path, 'a.ts');
  assert.equal(await git(repo.root, ['show', '--no-patch', '--format=%s', signed]), 'fixture\n');
  for (const [key, value] of [['log.showSignature', 'false'], ['gpg.program', '/bin/false'], ['gpg.ssh.program', '/bin/false']]) {
    assert.equal((await git(repo.root, ['config', '--get', key])).trim(), value);
  }
});

test('staged freshness detects both index and HEAD changes', async t => {
  const repo = initializeFixture({ base: { f: 'old\n' }, head: { f: 'new\n' } });
  t.after(repo.cleanup);
  const index = await createSource(repo.root, { mode: 'staged' });
  assert.equal(await index.checkFreshness(), true);
  repo.git(['read-tree', repo.base]);
  assert.equal(await index.checkFreshness(), false);
  const head = await createSource(repo.root, { mode: 'staged' });
  repo.git(['update-ref', 'HEAD', repo.head]);
  assert.equal(await head.checkFreshness(), false);
});

test('Git typechange keeps subsequent hunks aligned', async t => {
  const repo = initializeFixture({ base: { a: 'normal\n' }, head: { a: 'normal\n', z: 'new\n' } });
  t.after(repo.cleanup);
  const blob = repo.git(['hash-object', '-w', '--stdin'], 'z');
  repo.git(['update-index', '--cacheinfo', `120000,${blob},a`]);
  const source = await createSource(repo.root, { mode: 'staged' });
  const [first, second] = await source.diff();
  assert.equal(first.path, 'a');
  assert.equal(first.status, 'skipped_sensitive');
  assert.deepEqual(first.lines, []);
  assert.equal(second.path, 'z');
  assert.equal(renderDiff(second), '[+L1] new');
});

test('committed and staged search scan candidates only and ignore benign skips', async t => {
  const searchText = 'uniqueMarker';
  const repo = initializeFixture({ base: {}, head: {
    'src/main.ts': searchText + '\n', 'pnpm-lock.yaml': searchText + '\n', 'img.bin': searchText + '\0',
    'gen.ts': '// @generated\n' + searchText + '\n',
    lfs: 'version https://git-lfs.github.com/spec/v1\n' + searchText + '\n',
  } });
  t.after(repo.cleanup);
  const blob = repo.git(['hash-object', '-w', '--stdin'], 'ordinary\n');
  const index = Array.from({ length: 200 }, (_, i) => `100644 ${blob}\tsrc/a${i}.ts\n`).join('');
  repo.git(['update-index', '--index-info'], index);
  const identity = 'Fixture <fixture@example.invalid> 1000000000 +0000';
  const head = repo.git(['hash-object', '-w', '-t', 'commit', '--stdin'],
    `tree ${repo.git(['write-tree'])}\nparent ${repo.base}\nauthor ${identity}\ncommitter ${identity}\n\nsearch fixture\n`);
  const bin = join(repo.root, 'bin');
  const count = join(repo.root, '.git/blob-reads');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg do
  if [ "$arg" = cat-file ]; then printf 'read\n' >> "$PWD/.git/blob-reads"; fi
done
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
  const previous = process.env.PATH;
  const instrument = process.platform !== 'win32';
  if (instrument) process.env.PATH = bin + ':' + previous;
  try {
    const { invoke } = await import('../src/review/tools.js');
    for (const mode of [{ mode: 'commit', commit: head }, { mode: 'staged' }] as const) {
      const source = await createSource(repo.root, mode);
      writeFileSync(count, '');
      const ledger = new Map();
      const reply = await invoke('search_code', { query: searchText }, source, [], ledger);
      const result = reply.data as { totalMatches: number; unavailablePaths: string[] };
      assert.equal(result.totalMatches, 1);
      assert.deepEqual(result.unavailablePaths, ['gen.ts', 'lfs', 'pnpm-lock.yaml']);
      assert.equal([...ledger.values()][0].complete, false);
      if (instrument) assert.equal(readFileSync(count, 'utf8').trim().split('\n').filter(Boolean).length, 3);
    }
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test('aborting a staged search stops its running Git subprocess', { skip: process.platform === 'win32' }, async t => {
  const repo = initializeFixture({ base: {}, head: { a: 'value\n' } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const bin = join(repo.root, 'bin');
  const pidPath = join(repo.root, '.git/search-pid');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
printf '%s\\n' "$$" > "$PWD/.git/search-pid"
exec /bin/sleep 4
`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = bin + ':' + previous;
  const controller = new AbortController();
  const { setTimeout: wait } = await import('node:timers/promises');
  try {
    const operation = source.search('value', undefined, controller.signal);
    const cancelled = assert.rejects(operation, { name: 'AbortError' });
    let pid = 0;
    const startDeadline = Date.now() + 5000;
    while (!pid && Date.now() < startDeadline) {
      try { pid = Number(readFileSync(pidPath, 'utf8')); } catch { /* Wait for the child to write its PID. */ }
      if (!pid) await wait(10);
    }
    assert(pid > 0);
    assert.doesNotThrow(() => process.kill(pid, 0));
    controller.abort();
    await cancelled;
    const exited = () => {
      try { process.kill(pid, 0); return false; } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
        throw error;
      }
    };
    for (let attempt = 0; !exited() && attempt < 100; attempt++) await wait(10);
    assert(exited(), 'cancelled Git subprocess is still running');
  } finally {
    controller.abort();
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test('patch batches preserve separate raw deletions and additions above the rename limit', async t => {
  const common = 'export const unchanged = 123456789;\n'.repeat(10);
  const repo = initializeFixture({
    base: { 'old.ts': common + 'old\n', 'old.pb.go': 'removed\n' },
    head: { 'new.ts': common + 'new\n', 'new.pb.go': 'added\n' },
  });
  t.after(repo.cleanup);
  // Two pairs exceed the raw limit, but generated files drop out before the patch batch.
  gitDiff.push('-l1');
  t.after(() => { gitDiff.pop(); });
  const source = await createSource(repo.root, { mode: 'staged' });
  const files = (await source.diff()).filter(file => file.path.endsWith('.ts')).sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(files.map(f => [f.path, f.oldPath, f.deleted, f.status]), [
    ['new.ts', undefined, false, 'checked'], ['old.ts', undefined, true, 'checked'],
  ]);
  assert.match(renderDiff(files[0]), /\[\+L11\] new/);
  assert.match(renderDiff(files[1]), /\[-L11\] old/);
});

test('root containment handles Windows drive casing, separators and component boundaries', () => {
  assert(withinRoot('C:\\Repo', 'c:/repo', 'win32'));
  assert(withinRoot('C:\\Repo\\', 'c:/REPO/sub/file.ts', 'win32'));
  assert(withinRoot('C:\\', 'c:/file.ts', 'win32'));
  assert(!withinRoot('C:\\Repo', 'C:/RepoOther/file.ts', 'win32'));
  assert(!withinRoot('C:\\Repo', 'D:/Repo/file.ts', 'win32'));
  assert(!withinRoot('C:\\Repo', 'C:/Repo/../outside.ts', 'win32'));
  assert(withinRoot('/Repo', '/Repo', 'linux'));
  assert(withinRoot('/Repo', '/Repo/file.ts', 'linux'));
  assert(!withinRoot('/Repo', '/repo/file.ts', 'linux'));
  assert(!withinRoot('/Repo', '/RepoOther/file.ts', 'linux'));
});

test('Git inherits only the platform-specific environment allowlist', () => {
  const windowsKeys = ['SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'PATHEXT', 'HOME'];
  const env = Object.fromEntries([...windowsKeys, 'PATH', 'GIT_DIR', 'DEEPSEEK_API_KEY'].map(key => [key, 'fixture-' + key]));
  const posix = gitEnvironment('linux', env);
  assert.deepEqual(Object.keys(posix).sort(), [
    'PATH', 'LC_ALL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT',
    'GIT_PROTOCOL_FROM_USER', 'GIT_ALLOW_PROTOCOL', 'GIT_ATTR_NOSYSTEM', 'GIT_CEILING_DIRECTORIES',
  ].sort());
  assert.equal(posix.PATH, env.PATH);
  assert.equal(posix.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.deepEqual(gitEnvironment('win32', env), {
    ...posix, GIT_CONFIG_GLOBAL: 'NUL', ...Object.fromEntries(windowsKeys.map(key => [key, env[key]])),
  });
  const mixed = gitEnvironment('win32', { Path: 'bin', ComSpec: 'cmd', windir: 'win', SystemDrive: 'C:', systemRoot: 'root', Git_Dir: 'ignored' });
  assert.deepEqual(mixed, { ...gitEnvironment('win32', {}), PATH: 'bin', COMSPEC: 'cmd', WINDIR: 'win', SystemDrive: 'C:', SystemRoot: 'root' });
  assert(!Object.hasOwn(gitEnvironment('win32', {}), 'PATH'));
  assert(!Object.hasOwn(gitEnvironment('win32', {}), 'SystemRoot'));
});

test('generated paths and ecosystem lockfiles agree across classification, reads and Git diffs', async t => {
  const generated = [
    'api/model.pb.go', 'api/model.pb.ts', 'api/model.pb.js', 'api/model.pb.d.ts',
    'api/model_pb2.py', 'api/model_pb2_grpc.pyi', 'lib/widget.g.dart', 'lib/widget.freezed.dart',
    'ui/routes.GENERATED.ts', 'ui/View.Designer.CS', 'public/app.min.js', 'public/app.min.mjs',
    'public/app.min.cjs', 'public/app.min.css', 'tests/__snapshots__/widget.snap', 'widget.test.ts.snap', 'widget.spec.js.snap',
  ];
  const locks = [
    'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'Cargo.lock', 'go.sum', 'bun.lockb', 'bun.lock', 'composer.lock', 'Gemfile.lock',
    'npm-shrinkwrap.json', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'Podfile.lock', 'Package.resolved', 'pubspec.lock',
    'gradle.lockfile', 'packages.lock.json', 'flake.lock', 'mix.lock',
  ].map(name => 'pkg/' + name);
  const ordinary = ['business.snap', 'widget.test.snap', 'tests/__snapshots__/sub/widget.snap', 'pkg/extra-uv.lock', 'foo.pb.tsx'];
  for (const path of generated) {
    assert.equal(isGeneratedPath(path), true, path);
    assert.equal(classify(path, 'plain\n', '', { existingNonGenerated: true }), 'skipped_generated', path);
  }
  for (const path of ordinary) assert.equal(isGeneratedPath(path), false, path);
  const hotPaths = ['db/schema.prisma', 'pkg/pyproject.toml', '.github/workflows/check.yml'];
  for (const path of hotPaths) assert(hot({ path, lines: [], status: 'checked', deleted: false }));
  const sourcePath = 'src/widget.ts';
  const modified = '// @generated\nexport const widget = 2;\n';
  const base = { [sourcePath]: 'export const widget = 1;\n' };
  const head: Record<string, string> = { ...Object.fromEntries([...generated, ...locks, ...ordinary, ...hotPaths].map(path => [path, 'plain\n'])), [sourcePath]: modified };
  const repo = initializeFixture({ base, head });
  t.after(repo.cleanup);
  for (const mode of [{ mode: 'working' }, { mode: 'staged' }, { mode: 'range', base: repo.base, head: repo.head }] as const) {
    const source = await createSource(repo.root, mode);
    assert.equal(await source.read(sourcePath, 'head'), modified);
    const files = await source.diff();
    assert.deepEqual(files.slice(0, hotPaths.length).map(file => file.path).sort(), hotPaths.slice().sort());
    assert(source.limitations.includes('Generated marker newly added to existing file; reviewed anyway.'));
    assert.equal(files.length, Object.keys(head).length);
    for (const file of files) {
      const status = generated.includes(file.path) ? 'skipped_generated' : locks.includes(file.path) ? 'skipped_lockfile' : 'checked';
      assert.equal(classify(file.path, head[file.path], '', { existingNonGenerated: file.path === sourcePath }), status, file.path);
      assert.equal(file.status, status, file.path);
      if (status === 'checked') assert.equal(await source.read(file.path, 'head'), head[file.path]);
      else await assert.rejects(source.read(file.path, 'head'), new RegExp(status));
    }
  }
});
