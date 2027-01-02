import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { canResume, openCheckpoint, runKey } from '../src/checkpoint.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { evidenceFor, review } from '../src/review/loop.js';
import { highRisk } from '../src/review/triage.js';
import { synthetic } from '../eval/fixture.js';
import type { CanonicalMessage, FileDiff, ModelClient, ReviewOptions, SourceView } from '../src/types.js';

function file(path: string, code = 'value = 1', deleted = false): FileDiff {
  return { path, status: 'checked', deleted, lines: [deleted ? { text: code, kind: '-', base: 1 } : { text: code, kind: '+', head: 1 }] };
}
const files = (n: number, ext = 'ts') => Array.from({ length: n }, (_, i) => file('mod/item' + i + '.' + ext));
const view = (files: FileDiff[]): SourceView => ({
  limitations: [], diff: async () => files, checkFreshness: async () => true, listFingerprintPaths: async () => files.map(f => f.path),
  read: async path => files.find(f => f.path === path)!.lines[0].text,
  search: async () => ({ matches: [], totalMatches: 0, unavailablePaths: [], truncated: false, searchedScope: { side: 'head' } }),
});
const answer = (data: object = { findings: [], summary: 'ok' }, name = 'submit_review', tokens = 100) => ({
  stopReason: 'tool_calls' as const, message: { role: 'assistant' as const, content: null, toolCalls: [{ id: 'call', name, arguments: JSON.stringify(data) }] },
  usage: { ...emptyUsage(), requests: 1, promptTokens: tokens, estimatedCostUsd: 0.01 },
});
const payload = (messages: readonly CanonicalMessage[]) => JSON.parse(messages[1].content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
const names = (items: { path: string }[]) => items.map(i => i.path);
const checkpoint = { repoHash: '3'.repeat(16), policyHash: 'policy', model: 'model' };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'kwcr-v2-')), dir = join(root, 'units');
  const old = process.env.KWCR_CHECKPOINT_DIR;
  process.env.KWCR_CHECKPOINT_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.KWCR_CHECKPOINT_DIR;
    else process.env.KWCR_CHECKPOINT_DIR = old;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dir };
}

test('Lane 0 clears only provably unreferenced deletions, promotes layout references and incomplete searches, and preserves the local P0', async () => {
  const input = [...files(23, 'md'), file('lib/old.ts', 'export class Removed {}', true), file('lib/limit.py', 'def Unknown():', true),
    file('res/layout/user_row.xml', '<View/>', true), file('security/guard.ts', 'export class Guard {}', true), file('lib/init.js', 'start();', true),
    file('docs/sample.txt', synthetic.secret)];
  const source = view(input), reads: string[] = [], deep: string[] = [], refs: object[] = [];
  const raw = source.read;
  source.read = async (...args) => { reads.push(args[0]); return raw(...args); };
  source.search = async (query, _prefix, _signal, options) => {
    assert.equal(options?.wordBoundary, true);
    const hit = query === 'UserRowBinding';
    return { matches: hit ? [{ path: 'app/caller.kt', count: 1, lines: [{ text: 'UserRowBinding.inflate()', line: 72 }] }] : [],
      totalMatches: Number(hit), unavailablePaths: query === 'Unknown' ? ['pending'] : [], searchedScope: { side: 'head' }, truncated: false };
  };

  const result = await review(source, { async complete(messages, tools, _s, _o, _a, _c, _override) {
    const data = payload(messages);
    assert(!JSON.stringify(messages).includes(synthetic.secret));
    assert.equal(tools.length, 5);
    deep.push(...names(data.initial));
    refs.push(...data.danglingRefs);
    return answer();
  } }, {});
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
  assert.match(result.summary, /本地密钥扫描核销 24 个测试\/文档文件。/);
  assert.match(result.summary, /本地静态检查核销 1 个删除文件。/);
  assert.deepEqual(deep.sort(), ['lib/init.js', 'lib/limit.py', 'res/layout/user_row.xml', 'security/guard.ts']);
  assert.deepEqual(reads, []);
  assert.deepEqual(refs, [{ symbol: 'UserRowBinding', path: 'app/caller.kt', line: 72 }]);
  assert(result.coverage.every(c => c.status === 'checked'));
  assert.equal(result.findings[0].category, 'secret_leak');
  assert.equal(result.exitCode, 1);
});

test('small reviews pass live deletion references to the selected model and respect cancellation', async () => {
  const hit = { path: 'app/client.ts', line: 7 };
  const routing = { deep: { model: 'deep' }, standard: { model: 'standard' } };
  for (const shard of [undefined, false, true]) for (const dangling of [true, false]) {
    const source = view([file('lib/old.ts', 'export class Removed {}', true), file('res/layout/user_row.xml', '<View/>', true)]);
    const batches: string[][] = [], routes: unknown[] = [], refs: object[] = [];
    source.searchBatch = async (symbols, signal) => {
      if (signal) batches.push(symbols);
      return new Map(symbols.map(symbol => [symbol, { truncated: false, matches: dangling && symbol !== 'R.layout.user_row' ? [hit] : [] }]));
    };
    const result = await review(source, { async complete(messages, _t, _s, _o, _a, _c, override) {
      if (dangling) assert.deepEqual(override, routing.deep);
      refs.push(...payload(messages).danglingRefs);
      return answer();
    } }, { shard, routing }, event => { if (event.stage === 'route') routes.push(event.detail); });
    assert.equal(result.status, 'COMPLETE', result.limitations.join());
    assert.deepEqual(batches, [['Removed', 'R.layout.user_row', 'UserRowBinding']]);
    assert.deepEqual(refs, dangling ? [{ symbol: 'Removed', ...hit }, { symbol: 'UserRowBinding', ...hit }] : []);
    if (!shard || dangling) assert.deepEqual(routes, [{ tier: dangling ? 'deep' : 'standard', reason: dangling ? 'dangling_delete' : 'default',
      model: dangling ? 'deep' : 'standard', ...(shard && { shard: 1 }) }]);
  }
  const controller = new AbortController(), source = view([file('old.ts', 'export class Removed {}', true)]);
  let calls = 0;
  source.searchBatch = async () => { controller.abort(); return new Map(); };
  const result = await review(source, { async complete() { calls++; return answer(); } }, {}, undefined, controller.signal);
  assert.deepEqual([result.status, calls], ['PARTIAL', 0]);
});

test('minor triage suspects retain the standard route below the light shard threshold', async () => {
  const input = files(41), routes: unknown[] = [];
  const result = await review(view(input), { async complete(messages, tools) {
    if (tools[0].function.name !== 'submit_triage') return answer();
    const paths = names(payload(messages).files);
    const suspects = paths.filter(p => p === input[0].path).map(path => ({ path, severity: 'minor', reason: 'cosmetic' }));
    return answer({ suspects, clean: paths.filter(p => p !== input[0].path) }, 'submit_triage');
  } }, {}, event => { if (event.stage === 'route') routes.push(event.detail); });
  assert.deepEqual([result.status, result.usage.requests], ['COMPLETE', 3]);
  assert.deepEqual(routes, [{ tier: 'standard', reason: 'default', shard: 1 }]);
});

test('Lane 1 only reviews resources after local test and documentation checks', async () => {
  const source = view([...files(40, 'md'), ...files(40, 'test.ts'), file('res/values/strings.xml')]);
  source.read = source.search = async () => assert.fail('unexpected exploration');
  const units: string[][] = [];
  const result = await review(source, { async complete(messages, tools, _s, _o, _a, _c, override) {
    assert.deepEqual(tools.map(t => t.function.name), ['submit_review']);
    assert.deepEqual(override, { thinking: false });
    assert.match(messages[1].content!, /broken bindings.*missing release locale keys.*spacing/);
    units.push(names(payload(messages).initial));
    return answer();
  } }, {});
  assert.deepEqual([result.status, result.usage.requests], ['COMPLETE', 1]);
  assert.deepEqual(units, [['res/values/strings.xml']]);
  assert.equal(result.coverage.filter(c => c.status === 'checked').length, 81);
});

test('Lane 2 hard bypass is limited to critical paths, dangling deletions and critical changed primitives', () => {
  for (const code of ['Mutex()', 'Semaphore()', 'atomic.Add()', 'synchronized(lock)', 'CompareAndSwap()', 'WeakKeyDictionary()', 'new WeakMap()', 'new WeakRef(obj)',
    'WeakSet()', 'postponed', 'cls.__annotations__', 'billing', 'recordPayment()', 'ledger.debit(x)', 'wallet', 'OAuth2', 'JWT', 'authz', 'authn', 'proguard',
    'CREATE  INDEX', 'alter table', 'DROP\tCOLUMN', 'hmac', 'verifySignature', 'timingSafeEqual', 'dangerouslySetInnerHTML',
    'rawQuery', 'execFile', 'execSync', 'child_process', 'csrf', 'xsrf', 'rbac', 'acl']) {
    assert(highRisk(file('logic/index.ts', code)), code);
  }
  for (const name of ['myHmac', 'rawQueryBuilder', 'execFileSync', 'acls', 'oracle', 'csrfToken']) assert(!highRisk(file('src/a.ts', name)), name);
  const changed = file('ui/Panel.kt', 'close()');
  changed.lines.unshift({ kind: '=', text: 'val lock = Mutex()', head: 1, base: 1 });
  assert(!highRisk(changed));
  changed.lines[0].kind = '-';
  assert(highRisk(changed));
  const removed = file('lib/old.ts', 'export class Removed {}', true);
  assert(!highRisk(removed));
  assert(highRisk(removed, true));
  assert(highRisk(file('auth/index.ts')));
});

test('Lane 2 screens routine UI changes and recalls exactly one hop in both directions from each suspect', async () => {
  const hot = [file('logic/lock.ts', 'Mutex()'), file('logic/token.ts', 'readJWT()'), file('auth/index.ts')];
  const related = [file('lib/produce.ts', 'export function provideItem() { return fetchItem(); }'),
    file('mod/select.ts', 'export function chooseItem() { render(); return provideItem(); }'),
    file('client/render.ts', 'export function drawItem() { chooseItem(); }')];
  const ordinary = ['Map<String, View>()', 'close()', 'cancel()', 'onDestroy()', 'cacheKey = id', 'decode(s)', 'signature', 'release()',
    'http.Timeout = 3', 'retry()', 'parseInt(s)', 'unregister(x)', 'authorize(x)'].map((code, i) => file('ui/Panel' + i + '.kt', code));
  for (const code of ['override fun onResume()', 'private fun renderView()', 'public void old() {', 'export class Old {}']) {
    const item = file('ui/Panel' + ordinary.length + '.kt', 'val title = label');
    item.lines.unshift({ kind: '-', text: code, base: 1 });
    ordinary.push(item);
  }
  for (const item of ordinary) assert(!highRisk(item), item.lines[0].text);
  const clean = [...files(30), ...ordinary, file('lib/fetch.ts', 'export function fetchItem() {}'), file('client/root.ts', 'drawItem();'),
    file('ui/display.ts', 'const label = "chooseItem"; // chooseItem()'), file('ui/log.ts', 'const path = "../mod/select"'),
    file('ui/row.ts', 'export function render() {}'), file('ui/button.ts', 'export function render() {}')];
  const input = [...clean, ...hot, ...related];
  for (const deep of [false, true]) {
    const screened: string[] = [], reviewed: string[][] = [];
    const result = await review(view(input), { async complete(messages, tools, _s, _o, _a, _c, override) {
      const data = payload(messages);
      if (tools[0].function.name === 'submit_triage') {
        assert.equal(tools.length, 1);
        assert.deepEqual(override, { thinking: false });
        const paths = names(data.files);
        assert(paths.length <= 25);
        screened.push(...paths);
        const suspects = paths.filter(p => p === related[1].path).map(path => ({ path, reason: 'caller' }));
        return answer({ clean: paths.filter(p => p !== related[1].path), suspects }, 'submit_triage');
      }
      reviewed.push(names(data.initial));
      assert(data.initial.length <= 9);
      return answer();
    } }, { deep });
    assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
    assert.deepEqual(new Set(screened), new Set(deep ? [] : names([...clean, ...related])));
    const recalled = clean.slice(-2);
    assert.deepEqual(new Set(reviewed.flat()), new Set(names(deep ? input : [...hot, ...related, ...recalled])));
    assert(reviewed.some(group => names(related).every(path => group.includes(path))));
    if (!deep) assert(result.summary.includes('快速批筛核销 ' + (clean.length - recalled.length)));
    assert.equal(result.coverage.length, input.length);
  }
});

test('Triage threshold is strict, malformed or missing classifications cannot clear files', async () => {
  for (const count of [40, 41]) {
    let screened = 0, deep = 0;
    const result = await review(view(files(count)), { async complete(messages, tools) {
      const data = payload(messages);
      if (tools[0].function.name === 'submit_triage') {
        screened++;
        return answer({ clean: names(data.files).slice(1), suspects: [] }, 'submit_triage');
      }
      deep += data.initial.length;
      return answer();
    } }, {});
    assert.equal(result.status, 'COMPLETE');
    assert.deepEqual([deep, screened], [count, count === 40 ? 0 : 2]);
    assert.equal(result.usage.requests, screened + result.shards!);
  }
});

test('3,001 regular files use batches capped at 25 with eight concurrent screenings, zero deep review requests', async () => {
  let active = 0, peak = 0;
  const result = await review(view(files(3001)), { async complete(messages, tools) {
    assert.equal(tools[0].function.name, 'submit_triage');
    const paths = names(payload(messages).files);
    assert(paths.length <= 25);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return answer({ clean: paths, suspects: [] }, 'submit_triage');
  } }, { lang: 'en' });
  assert.deepEqual([result.status, result.usage.requests, result.coverage.length, peak], ['COMPLETE', 121, 3001, 8]);
  assert.match(result.summary, /Fast screening cleared 3001/);
  assert.equal(result.shards, undefined);
});

test('a shard over its reservation can use another shard’s refund without exhausting the global budget', async () => {
  const input = [file('schema.sql'), file('app.ts'), file('docs/notes.md')];
  const costs = [150_100, 20_000, 100];
  let calls = 0;
  const result = await review(view(input), { async complete() {
    const index = calls++;
    if (index === 1) await nextTurn();
    return answer(undefined, 'submit_review', costs[index]);
  } }, { shard: true, resume: true, maxTokens: 300_000 });
  assert.deepEqual([result.status, result.exitCode, result.usage.promptTokens, calls], ['COMPLETE', 0, 170_200, 3]);
  assert.deepEqual(result.coverage, input.map(({ path }) => ({ path, status: 'checked' })));
  assert.deepEqual(result.limitations, []);
});

test('workers resume together after all available tokens were temporarily reserved', async () => {
  let calls = 0, active = 0, secondWavePeak = 0;
  const result = await review(view(files(36)), { async complete() {
    const index = calls++;
    if (index >= 2) secondWavePeak = Math.max(secondWavePeak, ++active);
    if (index > 0) await nextTurn();
    if (index >= 2) active--;
    return answer(undefined, 'submit_review', index === 0 ? 150_000 : 20_000);
  } }, { maxTokens: 300_000, resume: true });
  assert.deepEqual([result.status, result.shards, calls, secondWavePeak], ['COMPLETE', 4, 4, 2]);
});

test('a million tokens funds eight concurrent deep shards', async () => {
  let active = 0, peak = 0;
  const result = await review(view(files(72)), { async complete() {
    peak = Math.max(peak, ++active);
    await nextTurn();
    active--;
    return answer();
  } }, { maxTokens: 1_000_000, deep: true, resume: true });
  assert.deepEqual([result.status, result.shards, result.usage.requests, peak], ['COMPLETE', 8, 8, 8]);
});

test('workers waiting for a refund stop on cancellation or a fatal shard error', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let calls = 0;
    const result = await review(view(files(36)), { async complete() {
      if (++calls === 1) return answer(undefined, 'submit_review', 150_000);
      await nextTurn();
      if (cancel) controller.abort();
      return answer();
    } }, { maxTokens: 300_000, resume: true, lang: 'en' }, event => {
      if (!cancel && event.stage === 'shard' && (event.detail as { completed: number }).completed === 2) {
        throw new Error('Shard notification failed');
      }
    }, controller.signal);
    assert.deepEqual([result.status, result.exitCode, calls], ['PARTIAL', 2, 2]);
    assert.match(result.limitations.join(' '), cancel ? /interrupted/ : /Shard notification failed/);
    assert(!result.limitations.includes('Global token budget exhausted.'));
  }
});

test('resume restores cached shards after the only missing shard spends the exact budget', async t => {
  fixture(t);
  const source = view(files(27)), options = { checkpoint, maxTokens: 100_000, resume: true };
  let calls = 0;
  const first = await review(source, { async complete() {
    return ++calls === 1 ? { ...answer(), stopReason: 'content_filter' } : answer();
  } }, options);
  assert.deepEqual([first.status, first.usage.requests, canResume(first)], ['PARTIAL', 3, true]);
  const resumed = await review(source, { async complete() {
    return answer(undefined, 'submit_review', 100_000);
  } }, options);
  assert.deepEqual([resumed.status, resumed.usage.requests, resumed.usage.promptTokens], ['COMPLETE', 1, 100_000]);
  assert(resumed.coverage.every(f => f.status === 'checked'));
});

test('exhaustion after both reservations settle leaves pending shards unreviewed', async () => {
  for (const second of [149_900, 150_000]) {
    let calls = 0;
    const result = await review(view(files(27)), { async complete() {
      const index = calls++;
      if (index === 1) await nextTurn();
      return answer(undefined, 'submit_review', index === 0 ? 150_100 : second);
    } }, { maxTokens: 300_000, resume: true, lang: 'en' });
    assert.deepEqual([result.status, result.exitCode, calls], ['PARTIAL', 2, 2]);
    assert.equal(result.coverage.filter(f => f.status === 'skipped_budget').length, 9);
    assert(result.limitations.includes('Global token budget exhausted.'));
  }
});

test('one explicit account charges both screening and deep reviews, skips unfunded work and preserves local P0', async () => {
  const input = [...files(41), file('auth/rule.ts'), file('res/values/strings.xml'), file('docs/a.md', synthetic.secret)];
  const calls: string[] = [];
  const result = await review(view(input), { async complete(messages, tools) {
    const name = tools.find(t => t.function.name.startsWith('submit_'))!.function.name;
    calls.push(name);
    if (name === 'submit_triage') return answer({ clean: names(payload(messages).files), suspects: [] }, name, 5000);
    return answer(undefined, name, 10000);
  } }, { maxTokens: 20_000, lang: 'en' });
  assert.deepEqual(calls, ['submit_triage', 'submit_triage', 'submit_review']);
  assert.deepEqual([result.status, result.exitCode, result.usage.promptTokens], ['PARTIAL', 2, 20_000]);
  assert.equal(result.coverage.find(c => c.path === 'docs/a.md')?.status, 'checked');
  assert.equal(result.coverage.find(c => c.path === 'res/values/strings.xml')?.status, 'skipped_budget');
  assert.equal(result.findings[0].severity, 'P0');
  assert.match(result.limitations.join(' '), /Global token/);
});

test('resume restores evidence, redacts credentials, charges only missing units and removes completed and stale checkpoints', async t => {
  const { dir } = fixture(t), source = view(files(27));
  const options: ReviewOptions = { checkpoint };
  const controller = new AbortController();
  const seen: string[][] = [];
  const model: ModelClient = { async complete(messages) {
    seen.push(names(payload(messages).initial));
    return answer({ findings: [], summary: 'OK ' + synthetic.access });
  } };
  const result = await review(source, model, options, ev => { if (ev.stage === 'shard') controller.abort(); }, controller.signal);
  assert.deepEqual([result.status, result.usage.requests, canResume(result)], ['PARTIAL', 1, true]);
  const [name] = readdirSync(dir), path = join(dir, name);
  assert.match(name, /^[0-9a-f]{16}-[0-9a-f]{64}\.json$/);
  if (process.platform !== 'win32') {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  const body = readFileSync(path, 'utf8');
  assert(!body.includes(synthetic.access));
  const saved = JSON.parse(body).units.find(({ id }: { id: string }) => id.startsWith('deep-')).data.evidenceEntries;
  assert.deepEqual(saved.map(([, entry]: [string, { kind: string }]) => entry.kind), [...Array(9).fill('diff'), ...Array(9).fill('read')]);
  const stale = join(dir, 'c'.repeat(16) + '-' + 'd'.repeat(64) + '.json');
  writeFileSync(stale, '{}', { mode: 0o600 });
  utimesSync(stale, new Date(0), new Date(0));
  const next = await review(source, model, { ...options, resume: true });
  assert.deepEqual([next.status, next.usage.requests, next.usage.promptTokens, next.usage.estimatedCostUsd], ['COMPLETE', 2, 200, 0.02]);
  assert.deepEqual(seen.flat().sort(), names(await source.diff()).sort());
  const restored = [...evidenceFor(next).values()];
  assert.equal(restored.length, 54);
  for (const kind of ['diff', 'read']) assert.equal(restored.filter(entry => entry.kind === kind).length, 27);
  assert.deepEqual(readdirSync(dir), []);
});

test('run key covers every diff, policy, language, model, deep flag and context, not scheduling order', async t => {
  fixture(t);
  const input = files(27), options = { checkpoint, maxTokens: 20000 };
  const original = runKey(input, options);
  assert.equal(original, runKey([...input].reverse(), options));
  for (const changed of [{ lang: 'en' as const }, { deep: true }, { context: 'scope' }, { checkpoint: { ...checkpoint, model: 'other' } }, { checkpoint: { ...checkpoint, policyHash: 'updated' } }])
    assert.notEqual(original, runKey(input, { ...options, ...changed }));
  const model = { complete: async () => answer(undefined, 'submit_review', 20000) };
  const first = await review(view(input), model, options);
  assert.equal(first.status, 'PARTIAL');
  input[0].lines[0].text = 'new behavior';
  assert.notEqual(original, runKey(input, options));
  const second = await review(view(input), { complete: async () => answer() }, { checkpoint, resume: true });
  assert.deepEqual([second.status, second.usage.requests], ['COMPLETE', 3]);
});

test('unsafe checkpoint directory, file and reviewed worktree are refused before writing', { skip: process.platform === 'win32' }, t => {
  const { root, dir } = fixture(t);
  const target = join(root, 'untouched');
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, dir);
  assert.throws(() => openCheckpoint([], { checkpoint }));
  assert.deepEqual(readdirSync(target), []);
  process.env.KWCR_CHECKPOINT_DIR = target;
  assert.throws(() => openCheckpoint([], { checkpoint: { ...checkpoint, protectedDirs: [root] } }));
  const link = join(target, checkpoint.repoHash + '-' + runKey([], { checkpoint }) + '.json');
  const victim = join(root, 'victim');
  writeFileSync(victim, 'untouched');
  symlinkSync(victim, link);
  assert.throws(() => openCheckpoint([], { checkpoint, resume: true }));
  assert.equal(readFileSync(victim, 'utf8'), 'untouched');
});

test('oversized code and resource shards keep original line numbers and require every fragment before crediting the file', async t => {
  fixture(t);
  const input = [file('docs/guide.md'), file('main.ts')];
  for (const item of input) item.lines = Array.from({ length: 228 }, (_, i) => ({ kind: '+', head: i + 1, text: 'x'.repeat(950) }));
  const seen = new Set<string>(), sizes: number[] = [];
  const model: ModelClient = { async complete(messages, tools) {
    const [first] = payload(messages).initial;
    const doc = first.path.endsWith('.md');
    const n = Buffer.byteLength(first.diff);
    assert(n <= (doc ? 140_000 : 70_000));
    assert.equal(tools.length === 1, doc);
    sizes.push(n);
    for (const line of first.diff.split('\n')) {
      const id = first.path + line.split(']')[0];
      assert(!seen.has(id));
      seen.add(id);
    }
    return answer(undefined, 'submit_review', 100_000);
  } };
  const partial = await review(view(input), model, { maxTokens: 100_000, checkpoint });
  assert.deepEqual([partial.status, partial.usage.requests], ['PARTIAL', 1]);
  assert(partial.coverage.every(c => c.status === 'skipped_budget'));
  const finished = await review(view(input), model, { checkpoint, resume: true });
  assert.equal(finished.status, 'COMPLETE', finished.limitations.join('\n'));
  assert(finished.coverage.every(c => c.status === 'checked'));
  assert.equal(sizes.length, 6);
  assert.equal(seen.size, 456);
  assert.equal(finished.usage.requests, 5);
  const fragments = [...evidenceFor(finished).values()].filter(entry => entry.kind === 'diff');
  assert.equal(fragments.length, 6);
  assert(fragments.every(entry => !entry.complete));
});

test('resume restores static and triage decisions without a repeated search or screen, even with no prior deep result', async t => {
  fixture(t);
  const input = [...files(41), file('old.py', 'def Retired():', true), file('schema.sql')];
  const source = view(input);
  let searches = 0, screens = 0, deep = 0;
  const search = source.search;
  source.search = async (...args) => { searches++; return search(...args); };
  const model: ModelClient = { async complete(messages, tools) {
    if (tools[0].function.name === 'submit_triage') {
      screens++;
      return answer({ clean: names(payload(messages).files), suspects: [] }, 'submit_triage', 10000);
    }
    deep++;
    return answer();
  } };
  const first = await review(source, model, { checkpoint, maxTokens: 20000 });
  assert.deepEqual([first.status, first.usage.requests, searches, screens, deep], ['PARTIAL', 2, 1, 2, 0]);
  const next = await review(source, model, { checkpoint, maxTokens: 20000, resume: true });
  assert.deepEqual([next.status, next.usage.requests, searches, screens, deep], ['COMPLETE', 1, 1, 2, 1]);
});

test('R3 local-only threshold is 26 checked files and a verified P0 still blocks with zero model usage', async () => {
  const input = [...files(16, 'md'), file('docs/config.md'), file('guide.rst'), file('help.txt'), file('ui/CardTest.kt', synthetic.secret),
    file('test/Form.java'), file('tests/auth.test.ts'), file('examples/demo.py'), file('fixtures/item.js'), file('widget_spec.rb'), file('spec/math.go')];
  const result = await review(view(input), { complete: async () => assert.fail('unexpected model request') }, { lang: 'en', maxTokens: 1 });
  assert.equal(result.summary, 'Local secret scan cleared 26 test/doc file(s).');
  assert.deepEqual([result.status, result.exitCode, result.usage, result.shards], ['COMPLETE', 1, emptyUsage(), undefined]);
  assert.deepEqual(result.findings.map(f => [f.status, f.severity, f.category]), [['verified', 'P0', 'secret_leak']]);
  assert(!JSON.stringify(result).includes(synthetic.secret));
  assert(result.coverage.every(c => c.status === 'checked'));
  const small = await review(view([...input.slice(0, 24), file('tests/widget.config.tsx'), { ...file('image.png'), status: 'skipped_binary' }]), {
    complete: async (messages, tools) => {
      assert.doesNotMatch(messages[1].content!, /missing release locale keys/);
      assert.deepEqual(tools.map(t => t.function.name), ['submit_review']);
      assert.equal(payload(messages).initial.length, 25);
      return answer();
    },
  }, {});
  assert.equal(small.status, 'COMPLETE', small.limitations.join('\n'));
  assert.equal(small.usage.requests, 1);

  const all = [...input, file('vendor/module.ts'), file('lib/old.kt', 'class Removed', true), ...files(45)];
  const seen: string[] = [];
  const deep = await review(view(all), { complete: async (messages, tools) => {
    assert.equal(tools.length, 5);
    seen.push(...names(payload(messages).initial));
    return answer();
  } }, { deep: true });
  assert.equal(deep.status, 'COMPLETE', deep.limitations.join('\n'));
  assert.deepEqual(seen.sort(), names(all).sort());
});

test('R3 local checks exclude shipped assets, build files, renamed production code and prior review targets', async () => {
  const prior = 'docs/recheck.md', renamed = 'tests/renamed.ts';
  const assets = ['tests/res/layout/page.xml', 'androidTest/res/values/strings.xml', 'test/it.strings', 'examples/locales/es.json',
    'tests/app.yaml', 'fixtures/settings.properties', 'test/labels.arb', 'res/raw/banner.txt', 'tests/tool.config.ts', 'CMakeLists.txt'];
  const input = [...files(26, 'md'), ...assets.map(path => file(path)), { ...file(renamed), oldPath: 'src/app.ts' }, file(prior)];
  const anchor = { path: prior, side: 'head' as const, startLine: 1, endLine: 1 };
  const seen: string[] = [];
  const result = await review(view(input), { complete: async messages => {
    const data = payload(messages);
    seen.push(...names(data.initial));
    return data.priorFindings ? answer({ findings: [], resolutions: [], summary: 'prior' }) : answer();
  } }, { reReview: { strategy: 'full_with_prior', priorFindings: [
    { id: 'old', category: 'logic_null_bounds', symbolOrKey: 'read', severity: 'P1', triggerAnchor: anchor, impactAnchor: anchor },
  ] } });
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
  assert.deepEqual(seen.sort(), [...assets, prior, renamed].sort());
  assert.match(result.summary, /本地密钥扫描核销 26 个测试\/文档文件。/);
});

test('R3 severity routes at 40/41 and 100/101 active files, recalls only deep suspects’ immediate neighbors', async () => {
  for (const n of [40, 41, 100, 101]) {
    const base = [file('a.ts', 'export function rootA() {}'), file('b.ts', 'export function rootB() {}'),
      file('legacy.ts'), file('one.ts', 'rootA();'), file('two.ts', 'rootB();'), file('lock.ts', 'Mutex()')];
    const input = [...base, ...files(n - base.length), file('schema.sql'), ...files(35, 'md')];
    const deep: string[] = [], light: string[] = [], screened: string[] = [];
    const result = await review(view(input), { complete: async (messages, tools, _s, _o, _a, _c, override) => {
      const data = payload(messages);
      if (tools[0].function.name === 'submit_triage') {
        const paths = names(data.files);
        screened.push(...paths);
        const suspects = paths.filter(p => ['a.ts', 'b.ts', 'legacy.ts'].includes(p))
          .map(path => ({ path, reason: 'review', severity: path === 'b.ts' ? 'minor' : path === 'a.ts' ? 'blocker' : undefined }));
        return answer({ suspects, clean: paths.filter(p => !suspects.some(s => s.path === p)) }, 'submit_triage');
      }
      if (tools.length === 1) {
        assert.equal(tools[0].function.name, 'submit_review');
        assert.deepEqual(override, { thinking: false });
        assert.deepEqual(data.suspects, [{ path: 'b.ts', reason: 'review' }]);
        assert.match(messages[1].content!, /missed P0\/P1/);
        light.push(...names(data.initial));
      } else deep.push(...names(data.initial));
      return answer();
    } }, {});
    assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
    assert.equal(screened.length, n > 40 ? n - 1 : 0);
    assert(!screened.includes('lock.ts') && !screened.includes('schema.sql'));
    assert.deepEqual(light, n > 100 ? ['b.ts'] : []);
    const expected = n <= 40 ? names(input.slice(0, n + 1)) : ['a.ts', 'one.ts', 'legacy.ts', 'lock.ts', 'schema.sql', ...(n <= 100 ? ['b.ts', 'two.ts'] : [])];
    assert.deepEqual(deep.sort(), expected.sort());
    assert(result.coverage.every(c => c.status === 'checked'));
  }
});

test('R3 over 20 shards preserves full exploration across all production shards, and still forces a final submission', async () => {
  const input = [file('schema.sql'), file('lock.kt', 'Mutex()'), ...files(180)];
  const steps = new Map<string, number>(), forced = new Set<string>();
  const result = await review(view(input), { complete: async (messages, tools, _s, _o, _a, _c, override) => {
    const paths = names(payload(messages).initial), key = paths[0];
    if (tools.length === 1) {
      assert.equal(override?.thinking, false);
      forced.add(key);
      return answer();
    }
    const n = (steps.get(key) ?? 0) + 1;
    steps.set(key, n);
    assert.equal(override, undefined);
    if (messages.at(-1)?.role === 'user' && messages.length > 2) assert.equal(n, 32);
    return { ...answer(), message: { role: 'assistant' as const, content: null,
      toolCalls: [{ id: 'list' + n, name: 'list_files', arguments: JSON.stringify({ offset: n }) }] } };
  } }, { deep: true, resume: true, maxSteps: 32 });
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
  assert(result.shards! > 20);
  assert.equal(forced.size, result.shards);
  assert.equal([...steps.values()].filter(n => n === 32).length, result.shards);
});
