import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeFixture, synthetic } from '../eval/fixture.js';
import { workingPatch } from '../src/repo/diff.js';
import { createSource } from '../src/repo/view.js';
import { collectSiblingOutline, collectSymbolHints, declaredNames, extractChangedSymbols, findDeletedSymbolRefs } from '../src/repo/symbols.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { runSingleReview } from '../src/review/loop.js';
import { covers, invoke, type Ledger } from '../src/review/tools.js';
import type { FileDiff, SearchResult, SourceView } from '../src/types.js';

const touched = (path: string, text: string, deleted = false): FileDiff => ({
  path, status: 'checked', deleted, lines: text.split('\n').map((text, i) => deleted
    ? { kind: '-', base: i + 1, text } : { kind: '+', head: i + 1, text }),
});

test('single-file search returns every one of 16 lines and pages by match, with accurate evidence IDs', async t => {
  const path = 'pkg/gin.go', sample = 'keep\ns := http.Server{}\n';
  const repo = initializeFixture({ base: { [path]: sample }, head: {
    [path]: sample.repeat(16), 'pkg/unix.go': 'httpXServer\n', 'more.go': sample.repeat(87),
  } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const ledger: Ledger = new Map();
  const search = async (args: object) => (await invoke('search_code', { query: 'http.Server', ...args }, source, [], ledger)).data as SearchResult & { complete: boolean };
  const first = await search({ path });
  assert.equal(first.totalMatches, 16);
  assert.equal(first.complete, true);
  assert.equal(first.nextLineOffset, null);
  assert.deepEqual(first.matches[0].lines.map(x => x.line), Array.from({ length: 16 }, (_, i) => 2 * i + 2));
  assert.deepEqual((await search({ path: 'more.go', pathPrefix: path })).matches, first.matches);
  assert.equal((await search({ path, side: 'base' })).totalMatches, 1);
  const full = await search({ pathPrefix: 'more.go' });
  assert.equal(full.matches[0].lines.length, 80);
  assert.equal(full.nextLineOffset, 80);
  assert.equal(full.complete, false);
  const last = await search({ path: 'more.go', lineOffset: full.nextLineOffset });
  assert.equal(last.nextLineOffset, null);
  assert.equal(last.complete, false);
  assert.deepEqual(last.matches[0].lines.map(x => x.line), [162, 164, 166, 168, 170, 172, 174]);
  const point = { path: 'more.go', side: 'head' as const, startLine: 162, endLine: 162, code: 's := http.Server{}' };
  assert(!covers(ledger, ['S4'], point));
  assert(covers(ledger, ['S5'], point));
  const both = await search({});
  assert.deepEqual(both.matches.map(hit => hit.lines.length), [40, 16]);
  assert.equal(both.nextLineOffset, 40);
  await assert.rejects(search({ lineOffset: -1 }));
  await assert.rejects(search({ path: '../outside' }));
});

test('search_code pages through production, tests, then documents without losing counts or scoped hits', async t => {
  const code = ['src/alpha.ts', 'src/zeta.go'], tests = ['examples/a.ts', 'fixtures/a.go', 'pkg/a.test.ts', 'tests/first.py'];
  const docs = ['README.md', 'baselineProfiles/a.xml', 'docs/sample.py', 'docs_src/guide.ts', 'generated/api.ts', 'guide.rst'];
  const paths = [...code, ...tests, ...docs], hit = 'marker\n';
  const head = Object.fromEntries(paths.map(path => [path, hit.repeat(docs.includes(path) ? 12 : tests.includes(path) ? 9 : 8)]));
  const repo = initializeFixture({ base: {}, head });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const search = async (args = {}) => (await invoke('search_code', { query: 'marker', ...args }, source, [], new Map())).data as SearchResult;
  const first = await search();
  assert.deepEqual(first.matches.map(m => m.path), paths.slice(0, 10));
  assert.deepEqual(first.fileCounts?.map(m => m.path), [...tests, ...code, ...docs]);
  assert.deepEqual([first.totalMatches, first.matchedFiles, first.nextOffset], [124, 12, 10]);
  const last = await search({ offset: first.nextOffset });
  assert.deepEqual(last.matches.map(m => m.path), paths.slice(10));
  assert.deepEqual([last.nextOffset, last.totalMatches, last.matchedFiles], [null, 124, 12]);
  const readme = await search({ pathPrefix: 'README.md' });
  assert.deepEqual([readme.totalMatches, readme.matches[0].lines.length, readme.truncated], [12, 12, false]);
});

test('search_code distinguishes revision names from real snapshot paths, even without readable hits', async t => {
  const repo = initializeFixture({ base: { 'headers/a.ts': 'marker', 'base.ts': 'marker' }, head: { 'head/a.ts': 'marker', 'base/.env': 'hidden' } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const search = async (path: string, side = 'head') =>
    (await invoke('search_code', { query: 'marker', path, side }, source, [], new Map())).data as SearchResult;
  for (const path of ['head', 'base']) await assert.rejects(search(path, 'base'), new RegExp('No path "' + path + '".*side: "' + path + '"'));
  assert.deepEqual((await search('head')).matches.map(m => m.path), ['head/a.ts']);
  assert.deepEqual((await search('base')).unavailablePaths, ['base/.env']);
  assert.equal((await search('sub')).totalMatches, 0);
  assert.equal((await source.search('absent', 'head')).totalMatches, 0);
});

test('simple regex is opt-in, snapshot-scoped and rejects invalid or dangerous patterns', async t => {
  const repo = initializeFixture({ base: {}, head: { 'src/main.go': 'RunTLS()\nRunUnix()\nRun()\nhttp.Server\nhttpXServer\n' } });
  t.after(repo.cleanup);
  writeFileSync(join(repo.root, 'extra.go'), 'RunTLS()\n');
  for (const mode of ['staged', 'working'] as const) {
    const source = await createSource(repo.root, { mode });
    const search = async (query: string, regex = true) => (await invoke('search_code', { query, regex }, source, [], new Map())).data as SearchResult;
    assert.equal((await search('Run(TLS|Unix)', false)).totalMatches, 0);
    assert.equal((await search('^Run(TLS|Unix)')).totalMatches, mode === 'working' ? 3 : 2);
    assert.equal((await search('^Run(TLS|Unix)?')).totalMatches, mode === 'working' ? 4 : 3);
    assert.equal((await search('http\\.Server')).totalMatches, 1);
    assert.equal((await search('http.Server')).totalMatches, 2);
    assert.equal((await search('a'.repeat(300))).totalMatches, 0);
    await assert.rejects(search('a'.repeat(301)), /300/);
    await assert.rejects(search('\\bRun'), /wordBoundary: true/);
    assert.equal((await search('^(R)(u)(n)(T)(L)(S)')).totalMatches, mode === 'working' ? 2 : 1);
    assert.equal((await search('^(ht+t?p)(X|\\.)S+e?r+v*er$')).totalMatches, 2);
    assert.equal((await search('^\\D+\\W\\S+er$')).totalMatches, 1);
    assert.equal((await search('^h+t+p+h+$')).totalMatches, 0);
    for (const pattern of ['[', '(a+)+$', '(a*)*', '(a+b)?', 'a**', 'a+?', '((ab))', '(a)'.repeat(7), 'a+'.repeat(7), 'a{1,}', '(a|aa)*b', '(a)\\1', 'x{9000}']) await assert.rejects(search(pattern), /regex/i);
  }
});

test('list_files uses the existing inventory, folds subdirectories, strips sensitive names and pages without extra reads', async t => {
  const repo = initializeFixture({ base: { 'gone.ts': 'x\n' }, head: {
    'src/a.ts': 'a', 'src/pkg/b.ts': 'b', 'src/.env': 'PRIVATE=x', 'src/client.key': 'key', 'src-old/b.ts': 'x',
    ['auth-' + synthetic.access + '.ts']: 'x',
  } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'working' });
  writeFileSync(join(repo.root, 'late.ts'), 'late\n');
  source.read = async () => assert.fail('Must not read for directory listings');
  const paths = await source.listPaths!();
  assert(!paths.includes('gone.ts') && !paths.includes('late.ts') && !JSON.stringify(paths).includes(synthetic.access));
  assert.deepEqual(await source.listPaths!('src'), ['src/a.ts', 'src/pkg/b.ts']);
  await assert.rejects(source.listPaths!('src', AbortSignal.abort()), { name: 'AbortError' });
  const ledger: Ledger = new Map();
  const list = async (args: object) => (await invoke('list_files', args, source, [], ledger)).data as {
    entries: { path: string; type: string }[]; nextOffset: number | null;
  };
  assert.deepEqual((await list({ path: 'src/' })).entries, [{ path: 'src/a.ts', type: 'file' }, { path: 'src/pkg', type: 'directory' }]);
  assert.deepEqual((await list({ path: 'src-old', pathPrefix: 'src', depth: 2 })).entries.map(f => f.path), ['src/a.ts', 'src/pkg/b.ts']);
  await assert.rejects(list({ path: '../../' }));
  source.listPaths = undefined;
  source.listFingerprintPaths = async () => ['.env', '../unsafe', 'blocked', ...Array.from({ length: 203 }, (_, i) => 'file' + i)];
  source.isExcluded = path => path === 'blocked';
  const first = await list({});
  assert.equal(first.entries.length, 200);
  assert.equal(first.nextOffset, 200);
  const last = await list({ offset: first.nextOffset });
  assert.equal(last.nextOffset, null);
  assert.equal(new Set([...first.entries, ...last.entries].map(f => f.path)).size, 203);
  assert.equal(ledger.size, 0);
});

test('sibling outline finds all receiver methods, preserves line numbers, and bounds even large outlines', async t => {
  const names = ['Run', 'RunTLS', 'RunListener', 'RunUnix', 'RunFd'];
  const head = names.map(name => 'func (s *Server) ' + name + '() error {\n    return listen()\n}\n').join('');
  const repo = initializeFixture({ base: {}, head: { 'gin.go': head } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const files = await source.diff();
  assert.deepEqual(await collectSiblingOutline(files, source), [{ path: 'gin.go', declarations: names.map((name, i) => ({ name, line: i * 3 + 1 })) }]);
  assert.deepEqual(declaredNames(touched('demo.ts', 'class Demo {\n  async execute() {\n  }\n}\nexport function outer() {}')), ['Demo', 'execute', 'outer']);
  source.read = async () => head.repeat(100);
  assert(Buffer.byteLength(JSON.stringify(await collectSiblingOutline(files, source))) <= 12_288);
});

test('declaration detection rejects calls and control flow and keeps typed and multiline signatures', () => {
  const file = touched('module', [
    'public void handleEvent() {}', 'private ConnectionString buildConnectionString() {', 'public Foo bar(', '  Input arg) {',
    '  raise ValueError("invalid")', '  or isinstance(value, int)', '  with CancelScope():', '  except (Error, Other):',
    '  Some(', '  callable(target):', '  assert valid(input)', '  defer release()', '  go launch()', '  case Match(input):',
    '  public execute(): Result {', '  public async transform(', '  let convert = (value) => value', '  mut result(value)', '  typeof check(value)',
  ].join('\n'));
  assert.deepEqual(declaredNames(file), ['handleEvent', 'buildConnectionString', 'bar', 'execute', 'transform', 'convert']);
  assert.deepEqual(extractChangedSymbols([file]), ['handleEvent', 'buildConnectionString', 'execute', 'transform', 'convert']);
});

test('outlines and hints ignore examples, boilerplate and non-code references and include both enclosing declarations', async t => {
  const path = 'src/pipeline.py';
  const before = ['class Pipeline:', '    def transform(self):', '        return 1', '', 'def normalize(value):', '    return value'].join('\n');
  const after = before.replace('return 1', [
    '"""', '        def example_only():', '        """', "        '''", '        class AnotherExample:', "        '''",
    '        with CancelScope():', '            raise ValueError()', '        return 2',
  ].join('\n')).replace('return value', 'return value + 1');
  const tools = 'src/worker.ts', previous = 'export function dispatch() {\n  check();\n  run();\n}\n';
  const names = ['Pipeline', 'transform', 'normalize', 'dispatch', 'declaredHere'];
  const external = Object.fromEntries(['README.md', 'docs/a.py', 'docs_src/demo.py', '.github/workflows/task.yml', 'lib/client.ts'].map(p => [p, names.join(' ')]));
  const repo = initializeFixture({ base: { [path]: before, [tools]: previous, ...external }, head: {
    ...external, [path]: after, [tools]: previous.replace('  check();\n', '') + '/*\nfunction fakeCall() {}\n*/\nexport function declaredHere() {}\n',
  } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const files = await source.diff(), outline = await collectSiblingOutline(files, source);
  assert.deepEqual(outline.flatMap(o => o.declarations.map(d => d.name)), names);
  assert.deepEqual(extractChangedSymbols(files), ['declaredHere']);
  const queries: string[] = [], search = source.search;
  source.search = (...args) => { queries.push(args[0]); return search(...args); };
  const hints = await collectSymbolHints(files, source, undefined, undefined, outline);
  assert.deepEqual(queries, ['declaredHere', ...names.slice(0, -1)]);
  assert.deepEqual(hints, queries.map(symbol => ({ symbol, references: [{ path: 'lib/client.ts', lines: [1] }] })));
  const boilerplate = ['__init__', '__post_init__', '__repr__', '__str__', '__eq__', '__hash__'];
  assert.deepEqual(extractChangedSymbols([touched(path, boilerplate.map(name => '    def ' + name + '(self):').join('\n'))]), []);
});

test('body edits respect scope boundaries, deleted lines and comments starting outside the hunk', async () => {
  const store = 'class Store:\n    def erase(self):\n\n        drop(item)\n        return item\n';
  const outer = 'class Outer:\n    def method(self):\n        def inner():\n            pass\n        return inner()\n';
  const previous = 'def earlier():\n    pass\n';
  const example = 'def parent():\n    """\n' + '    text\n'.repeat(5) + '    def example():\n' + '    text\n'.repeat(5) + '    """\n    pass\n';
  for (const [before, after, expected] of [
    [store, store.replace('        drop(item)\n', ''), ['Store', 'erase']],
    [outer, outer.replace('pass', 'return True'), ['Outer', 'inner']],
    [previous + 'def removed():\n    pass\n', previous, ['removed']],
    [previous + 'flag = 1\n', previous + 'flag = 2\n', []],
    [example, example.replace('example', 'newExample'), []],
  ] as const) {
    const files = [{ ...touched('src/module', ''), lines: workingPatch(before, after) }];
    const outlines = await collectSiblingOutline(files, { read: async () => after });
    assert.deepEqual(extractChangedSymbols(files, undefined, outlines), expected, before);
  }
});

test('a large sibling list cannot hide a later body edit from review preflight', async t => {
  const large = Array.from({ length: 160 }, (_, i) => 'function existing' + i + '() {}').join('\n');
  const base = { 'a.ts': large, 'z.ts': 'function renderFrame() {\n  return 1;\n}\n', 'client.ts': 'renderFrame();' };
  const repo = initializeFixture({ base, head: { ...base, 'a.ts': large + '\n', 'z.ts': base['z.ts'].replace('1', '2') } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  let prompt = '';
  const result = await runSingleReview(source, { async complete(messages) {
    prompt = messages[1].content!;
    return { stopReason: 'tool_calls', usage: emptyUsage(), message: { role: 'assistant', content: null,
      toolCalls: [{ id: 'ok', name: 'submit_review', arguments: '{"findings":[],"summary":""}' }] } };
  } }, {});
  assert.equal(result.status, 'COMPLETE');
  const { siblingOutline, symbolHints } = JSON.parse(prompt.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
  assert(Buffer.byteLength(JSON.stringify(siblingOutline)) <= 12_288);
  assert.match(JSON.stringify(siblingOutline), /renderFrame/);
  assert.deepEqual(symbolHints, [{ symbol: 'renderFrame', references: [{ path: 'client.ts', lines: [1] }] }]);
});

test('deleted file checks use complete head searches and retain exact Android and code references', async t => {
  const base = {
    'src/empty.ts': 'export function Unused() {}\n', 'src/used.kt': 'class OldActivity {}\n',
    'src/script.js': '/*\nfunction Deprecated() {}\n*/\n(() => {\n  function Nested() {}\n  install();\n})();\n',
    'app/res/layout/home_item.xml': '<View />\n', 'app/res/layout/remove_me.xml': '<TextView />\n',
  };
  const repo = initializeFixture({ base, head: {
    'app/Use.kt': 'OldActivity()\nsetContentView(R.layout.home_item)\nHomeItemBinding.inflate()\nUnusedMore()\n',
  } });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const files = (await source.diff()).filter(f => f.deleted);
  const results = new Map((await findDeletedSymbolRefs(files, source)).map(result => [result.path, result]));
  assert.deepEqual([...results.values()].filter(r => r.verifiedClean).map(r => r.path).sort(), ['app/res/layout/remove_me.xml', 'src/empty.ts']);
  assert.deepEqual(results.get('src/used.kt')?.danglingRefs, [{ symbol: 'OldActivity', path: 'app/Use.kt', line: 1 }]);
  assert.deepEqual(results.get('app/res/layout/home_item.xml')?.danglingRefs, [
    { symbol: 'R.layout.home_item', path: 'app/Use.kt', line: 2 }, { symbol: 'HomeItemBinding', path: 'app/Use.kt', line: 3 },
  ]);
  assert.equal(results.get('src/script.js')?.verifiedClean, false);
});

test('deleted symbols for all supported languages fail closed on incomplete, unavailable or failed searches', async () => {
  const cases = { ts: 'export const Gone = 1', tsx: 'export function Gone() {}', js: 'function Gone() {}', jsx: 'export default class Gone {}',
    kt: 'fun Gone() {}', java: 'public class Gone {}', py: 'def Gone():', go: 'func Gone() {}', rs: 'pub fn Gone() {}', swift: 'public func Gone() {}' };
  const files = Object.entries(cases).map(([ext, line]) => touched('sample.' + ext, line, true));
  for (const state of ['ok', 'truncated', 'unavailable', 'error']) {
    let searches = 0;
    const source: Pick<SourceView, 'search'> = { search: async (query, prefix, _signal, options) => {
      searches++;
      assert.deepEqual([query, prefix, options], ['Gone', undefined, { side: 'head', wordBoundary: true }]);
      if (state === 'error') throw new Error('failed search');
      return { searchedScope: { side: 'head' }, totalMatches: 0, matches: [], truncated: state === 'truncated', unavailablePaths: state === 'unavailable' ? ['x.ts'] : [] };
    } };
    const result = await findDeletedSymbolRefs(files, source);
    assert.equal(searches, 1);
    assert(result.every(r => r.verifiedClean === (state === 'ok')));
  }
});
