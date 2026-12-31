import assert from 'node:assert/strict';
import { test } from 'node:test';
import { synthetic } from '../eval/fixture.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { evidenceFor, review, runSingleReview } from '../src/review/loop.js';
import { closeInstruction } from '../src/review/prompt.js';
import { collectContextSlices, sliceInstruction } from '../src/review/slicer.js';
import { covers, type Ledger } from '../src/review/tools.js';
import { createProgress } from '../src/trace.js';
import type { CanonicalMessage, FileDiff, ReviewEvent, Side, SourceView, ToolCall } from '../src/types.js';

const signal = new AbortController().signal;
const lines = (n: number) => Array.from({ length: n }, (_, i) => 'line ' + (i + 1));
const file = (path: string, ...hits: number[]): FileDiff => ({
  path, deleted: false, status: 'checked', lines: hits.map(head => ({ head, kind: '+', text: 'line ' + head })),
});
const view = (files: FileDiff[], content: Record<string, string>, reads: string[] = []): SourceView => ({
  limitations: [], diff: async () => files, checkFreshness: async () => true, listFingerprintPaths: async () => Object.keys(content),
  async read(path, side) {
    reads.push(side + ':' + path);
    if (!Object.hasOwn(content, path)) throw new Error('Unavailable');
    return content[path];
  },
  search: async () => ({ matches: [], truncated: false, totalMatches: 0, unavailablePaths: [], searchedScope: { side: 'head' } }),
});
const call = (id: string, name: string, args: object): ToolCall => ({ id, name, arguments: JSON.stringify(args) });
const submit = (findings: object[] = []) => call('submit', 'submit_review', { findings, summary: '' });
const reply = (...toolCalls: ToolCall[]) => ({
  message: { role: 'assistant' as const, content: null, toolCalls }, stopReason: 'tool_calls' as const,
  usage: { ...emptyUsage(), requests: 1, promptTokens: 1000, completionTokens: 100 },
});
const unpack = (message: CanonicalMessage) => JSON.parse(message.content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
const range = (path: string, startLine: number, endLine = startLine, side: Side = 'head') => ({ path, side, startLine, endLine });
const hints = (...paths: string[]) => [{ references: paths.map(path => ({ path, lines: [20, 20, 28, 70, 118] })) }];

test('scope windows merge across ten missing rows, clamp at EOF and prioritize the first 160 lines', async () => {
  const core = file('core.ts', 30, 91, 153, 270), small = file('small.ts', 1, 4);
  core.lines.push({ kind: '=', head: 220, text: 'line 220' }, { kind: '-', base: 225, text: 'removed' });
  const initial = [core, small], ledger: Ledger = new Map();
  const source = view(initial, { 'core.ts': lines(300).join('\r\n'), 'small.ts': lines(4).join('\n') + '\n' });
  const slices = await collectContextSlices(source, { initial, files: initial, budget: 48_000, symbolHints: [] }, ledger, signal);
  assert.deepEqual(slices.map(s => [s.path, s.startLine, s.endLine, s.role]), [
    ['core.ts', 5, 116, 'changed_scope'], ['core.ts', 128, 175, 'changed_scope'], ['small.ts', 1, 4, 'changed_scope'],
  ]);
  for (const slice of slices) {
    assert.match(slice.evidenceId, /^R\d+$/);
    assert.equal(slice.code, lines(slice.endLine).slice(slice.startLine - 1).join('\n'));
    assert(covers(ledger, [slice.evidenceId], slice));
    assert(!covers(ledger, [slice.evidenceId], { ...slice, endLine: slice.endLine + 1 }));
  }
});

test('caller selection merges hits, limits distinct files and excludes unsafe, missing and non-checked paths', async () => {
  const paths = Array.from({ length: 7 }, (_, i) => 'client' + i + '.ts');
  const blocked = ['.env', 'removed.ts', 'asset.ts', 'excluded.ts', 'binary.png', 'gone.ts'];
  const initial = [file('core.ts', 1), file('.env', 1), { ...file('removed.ts', 1), deleted: true }, file('excluded.ts', 1)];
  const files: FileDiff[] = [...initial, { ...file('asset.ts', 1), status: 'skipped_binary' }];
  const reads: string[] = [], content = Object.fromEntries([...paths, 'core.ts', 'x.test.ts'].map(path => [path, lines(140).join('\n')]));
  const source = view(files, content, reads);
  source.isExcluded = path => path === 'excluded.ts';
  source.hasHeadFile = path => path !== 'gone.ts';
  const plan = { initial, files, budget: 48_000, symbolHints: hints(...blocked, 'core.ts', 'x.test.ts', ...paths) };
  const result = await collectContextSlices(source, plan, new Map(), signal);
  assert.deepEqual(reads, ['core.ts', ...paths.slice(0, 6)].map(p => 'head:' + p));
  assert.deepEqual(result.slice(1).map(s => [s.path, s.role, s.startLine, s.endLine]),
    paths.slice(0, 6).flatMap(path => [[path, 'caller', 8, 40], [path, 'caller', 58, 82]]));
  const fallback = await collectContextSlices(source, { ...plan, symbolHints: hints(...blocked, 'x.test.ts') }, new Map(), signal);
  assert.equal(fallback.at(-1)?.path, 'x.test.ts');
});

test('binary content, unreadable head and oversized lines never produce phantom evidence, cancellation propagates', async () => {
  const initial = [file('missing.ts', 1), file('data.ts', 1), file('huge.ts', 1)], ledger: Ledger = new Map();
  const source = view(initial, { 'data.ts': 'bin\0ary', 'huge.ts': '数'.repeat(9000) });
  const plan = { initial, files: initial, budget: 3000, symbolHints: [] };
  assert.deepEqual(await collectContextSlices(source, plan, ledger, signal), []);
  assert.equal(ledger.size, 0);
  const controller = new AbortController();
  source.read = async () => { controller.abort(); throw controller.signal.reason; };
  await assert.rejects(collectContextSlices(source, plan, ledger, controller.signal), { name: 'AbortError' });
});

test('UTF-8 prompt cost includes escaping and metadata, leaves initial intact and skips light and empty payloads', async () => {
  const rows = Array.from({ length: 200 }, () => '界"\\'.repeat(85));
  const main = file('core.ts', 40, 110, 175), reads: string[] = [];
  const source = view([main], { 'core.ts': rows.join('\n') }, reads);
  for (const maxTokens of [60_000, 600_000]) {
    let prompt = '';
    const result = await runSingleReview(source, { async complete(messages) {
      prompt = messages[1].content!;
      return reply(submit());
    } }, { maxTokens });
    const { initial, contextSlices } = unpack({ role: 'user', content: prompt });
    assert.equal(initial[0].diff, '[+L40] line 40\n[+L110] line 110\n[+L175] line 175');
    assert(prompt.includes(sliceInstruction));
    assert(contextSlices.length > 0);
    assert(Buffer.byteLength(sliceInstruction + ',"contextSlices":' + JSON.stringify(contextSlices)) <= Math.min(48_000, maxTokens / 4));
    assert.equal(evidenceFor(result).size, 1 + contextSlices.length);
  }
  assert.equal(reads.length, 2);
  for (const light of [true, false]) {
    let prompt = '';
    const core = file('core.ts', 1);
    if (!light) core.lines[0].text = 'x'.repeat(60_000);
    const result = await runSingleReview(view([core], { 'core.ts': 'one' }, reads), { async complete(messages) {
      prompt = messages[1].content!;
      return reply(submit());
    } }, { maxTokens: 60_000 }, undefined, undefined, { singleShotNoTools: light });
    assert.equal(unpack({ role: 'user', content: prompt }).initial.length, Number(light));
    assert(!prompt.includes('contextSlices'));
    assert(!evidenceFor(result).has('R1'));
  }
  assert.equal(reads.length, 3);
});

test('Turn 0 reads pass physical and contract guards, reject altered code and preserve redaction without extra tool turns', async () => {
  const api = 'api.ts', client = 'client.ts', declaration = 'export function calculate(x: number, y: number) { return x + y; }';
  const impact = 'calculate(1);', main = file(api, 1), reads: string[] = [];
  main.lines[0].text = declaration;
  const source = view([main], { [api]: declaration, [client]: impact + '\n' + synthetic.secret }, reads);
  source.search = async () => ({ matches: [{ path: client, count: 1, lines: [{ line: 1, text: impact }] }],
    totalMatches: 1, truncated: false, unavailablePaths: [], searchedScope: { side: 'head' } });
  for (const valid of [true, false]) {
    const events: ReviewEvent[] = [];
    reads.length = 0;
    const result = await runSingleReview(source, { async complete(messages) {
      const [scope, caller] = unpack(messages[1]).contextSlices;
      assert.deepEqual([scope.role, caller.role], ['changed_scope', 'caller']);
      assert.deepEqual(reads, ['head:api.ts', 'head:client.ts']);
      assert(!messages[1].content!.includes(synthetic.secret));
      assert.match(caller.code, /REDACTED_SECRET/);
      return reply(submit([{
        category: 'contract_ref_break', severity: 'P1', symbolOrKey: 'calculate', attribution: 'introduced',
        triggerAnchor: { ...range(api, 1), code: declaration }, impactAnchor: { ...range(client, 1), code: valid ? impact : 'calculate(2);' },
        title: 'Incompatible invocation', change: 'Added y', trigger: 'Call with x', impact: 'Missing argument',
        regression: 'Previously unary', recommendation: 'Default y', evidenceIds: [scope.evidenceId, caller.evidenceId],
        guardCheck: { checked: true, evidenceIds: [scope.evidenceId], note: 'Both parameters are required' },
      }]));
    } }, { failOn: 'p1' }, event => events.push(event));
    assert.equal(result.findings[0]?.status, valid ? 'verified' : 'suspected', result.limitations.join(' '));
    assert.equal(result.exitCode, Number(valid));
    assert.equal(result.usage.requests, 1);
    assert.equal((events.find(e => e.stage === 'diff')!.detail as { contextSlices: number }).contextSlices, 2);
    assert(!JSON.stringify([...evidenceFor(result)]).includes(synthetic.secret));
  }
});

test('initial diffs and delivered read ranges return pointers only once and preserve side, truncation and validation', async () => {
  const main = file('app.ts', 40, 41), reads: string[] = [], events: ReviewEvent[] = [];
  const source = view([main], { 'app.ts': lines(900).join('\n') }, reads);
  const diff = (id: string, offset?: number) => call(id, 'get_diff', { path: main.path, offset });
  const read = (id: string, start: number, end: number, side: Side = 'head') => call(id, 'read_file', range(main.path, start, end, side));
  const result = await runSingleReview(source, { async complete(messages) {
    const responses = new Map(messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, unpack(m)]));
    if (!responses.size) return reply(diff('diff'), diff('zero', 0), diff('page', 1), read('scope', 15, 66), read('base', 25, 32, 'base'),
      read('wide', 60, 800), read('bad', 44, 41), call('extra', 'get_diff', { path: main.path, extra: true }));
    if (!responses.has('subset')) {
      const expected = { evidenceId: 'D1', path: main.path, alreadyProvided: true, note: 'Full diff already provided in initial payload as D1.' };
      assert.deepEqual(responses.get('diff'), expected);
      assert.deepEqual(responses.get('zero'), expected);
      assert.equal(responses.get('page').diff, '[+L41] line 41');
      assert.deepEqual(responses.get('scope'), { evidenceId: 'R1', evidenceIds: ['R1'], ...range(main.path, 15, 66), alreadyProvided: true,
        note: 'Requested lines already provided in R1.' });
      assert.equal(responses.get('base').evidenceId, 'R2');
      assert.equal(responses.get('wide').startLine, 67);
      assert.equal(responses.get('wide').endLine, 666);
      assert.deepEqual(responses.get('wide').alreadyProvidedRanges, [{ startLine: 60, endLine: 66, evidenceId: 'R1' }]);
      assert.equal(responses.get('wide').truncated, true);
      assert.match(responses.get('bad').error, /End precedes start/);
      assert(responses.get('extra').error);
      assert.deepEqual(reads, ['head:app.ts', 'base:app.ts', 'head:app.ts']);
      return reply(read('subset', 130, 666), read('beyond', 666, 667), read('base2', 26, 27, 'base'),
        read('repeat', 15, 66), diff('again'));
    }
    assert.deepEqual(responses.get('subset'), { evidenceId: 'R3', evidenceIds: ['R3'], ...range(main.path, 130, 666),
      alreadyProvided: true, note: 'Requested lines already provided in R3.' });
    assert.equal(responses.get('beyond').text, 'L667| line 667');
    assert.deepEqual(responses.get('beyond').alreadyProvidedRanges, [{ startLine: 666, endLine: 666, evidenceId: 'R3' }]);
    assert.equal(responses.get('base2').evidenceId, 'R2');
    assert.match(responses.get('repeat').error, /Repeated tool request/);
    assert.match(responses.get('again').error, /Repeated tool request/);
    return reply(submit());
  } }, {}, ev => events.push(ev));
  assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
  assert.deepEqual(reads, ['head:app.ts', 'base:app.ts', 'head:app.ts', 'head:app.ts']);
  assert.deepEqual([...evidenceFor(result).keys()], ['D1', 'R1', 'R2', 'R3', 'R4']);
  assert.equal((events.at(-1)!.detail as { dedupHits: number }).dedupHits, 7);
  assert(!('dedupHits' in result));
});

test('deferred and pending diff requests return real pages and a tight initial budget leaves no partial slice', async () => {
  const main = file('main.ts', 1), pending = file('pending.ts', 1), deferred = file('docs/notes.md', 1);
  main.lines = lines(32).map((_, i) => ({ kind: '+', head: i + 1, text: 'x'.repeat(12_490) }));
  deferred.lines[0].text = 'd'.repeat(10_000);
  pending.lines[0].text = 'p'.repeat(1000);
  const source = view([main, pending, deferred], { 'main.ts': 'one' });
  const result = await runSingleReview(source, { async complete(messages) {
    const data = unpack(messages[1]);
    assert.deepEqual(data.pending, [pending.path]);
    assert.equal(data.deferred[0].path, deferred.path);
    assert(!('contextSlices' in data));
    if (messages.length === 2) return reply(...[pending, deferred].map(f => call(f.path, 'get_diff', { path: f.path })));
    for (const f of [pending, deferred]) {
      const page = unpack(messages.find(m => m.toolCallId === f.path)!);
      assert.equal(page.diff, '[+L1] ' + f.lines[0].text);
      assert.equal(page.nextOffset, null);
    }
    return reply(submit());
  } }, { maxTokens: 600_000 });
  assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
  assert.deepEqual([...evidenceFor(result).keys()], ['D1', 'D2', 'D3']);
});

test('shards expose slice counts and aggregated hits without resetting progress or the JSON contract', async () => {
  const files = [file('main.ts', 1), file('tests/main.test.ts', 1)], events: ReviewEvent[] = [];
  const source = view(files, { 'main.ts': 'line 1', 'tests/main.test.ts': 'line 1' });
  const result = await review(source, { async complete(messages) {
    const payload = unpack(messages[1]);
    if (payload.initial[0].path === 'main.ts' && messages.length === 2) {
      return reply(call('read', 'read_file', range('main.ts', 1)), call('diff', 'get_diff', { path: 'main.ts' }));
    }
    return reply(submit());
  } }, { shard: true }, ev => events.push(ev));
  assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
  assert.equal(result.shards, 2);
  const diffs = events.filter(e => e.stage === 'diff');
  assert.equal(diffs.length, 2);
  assert.deepEqual(diffs[1].detail, { shard: 1, contextSlices: 1 });
  assert.equal((events.at(-1)!.detail as { dedupHits: number }).dedupHits, 2);
  assert(!('dedupHits' in result || 'contextSlices' in result));
  const output: string[] = [];
  const progress = createProgress({ enabled: true, color: false, lang: 'en', stream: { isTTY: true, write: s => output.push(s) } });
  try {
    progress.update(diffs[0]);
    const before = output.length;
    progress.update(diffs[1]);
    assert.equal(output.length, before);
  } finally { progress.stop(); }
});

test('adjacent reads cover a union in source order without another read or repeated pointer', async () => {
  const path = 'helper.ts', reads: string[] = [], events: ReviewEvent[] = [];
  const source = view([file('main.ts', 1)], { 'main.ts': 'line 1', [path]: lines(120).join('\n') }, reads);
  const read = (id: string, start: number, end: number) => call(id, 'read_file', range(path, start, end));
  const result = await runSingleReview(source, { async complete(messages) {
    const responses = new Map(messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, unpack(m)]));
    if (!responses.size) return reply(read('second', 61, 120), read('first', 1, 60));
    if (!responses.has('union')) return reply(read('union', 40, 90));
    const pointer = responses.get('union');
    assert.deepEqual(pointer, { evidenceId: 'R3', evidenceIds: ['R3', 'R2'], ...range(path, 40, 90),
      alreadyProvided: true, note: 'Requested lines already provided in R3, R2.' });
    if (!responses.has('repeat')) return reply(read('repeat', 40, 90));
    assert.match(responses.get('repeat').error, /Repeated tool request/);
    return reply(submit());
  } }, {}, event => events.push(event));
  assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
  assert.deepEqual(reads, ['head:main.ts', 'head:helper.ts', 'head:helper.ts']);
  assert.equal(evidenceFor(result).size, 4);
  assert.equal((events.at(-1)!.detail as { dedupHits: number }).dedupHits, 1);
});

test('edge trims preserve contiguous evidence and verify an anchor across both boundaries', async () => {
  const path = 'core.ts', rows = lines(100), events: ReviewEvent[] = [];
  const source = view([file(path, 40)], { [path]: rows.join('\r\n') });
  const impact = { ...range(path, 14, 66), code: rows.slice(13, 66).join('\n') };
  const result = await runSingleReview(source, { async complete(messages) {
    if (messages.length === 2) return reply(call('left', 'read_file', range(path, 9, 20)), call('right', 'read_file', range(path, 59, 70)));
    const [left, right] = messages.filter(m => m.role === 'tool').map(unpack);
    assert.deepEqual(left.alreadyProvidedRanges, [{ startLine: 15, endLine: 20, evidenceId: 'R1' }]);
    assert.deepEqual(right.alreadyProvidedRanges, [{ startLine: 59, endLine: 65, evidenceId: 'R1' }]);
    for (const [data, start, end] of [[left, 9, 14], [right, 66, 70]] as const) {
      assert.deepEqual([data.startLine, data.endLine], [start, end]);
      assert.equal(data.text, rows.slice(start - 1, end).map((s, i) => 'L' + (start + i) + '| ' + s).join('\n'));
    }
    return reply(submit([{
      category: 'logic_null_bounds', severity: 'P1', symbolOrKey: 'index', attribution: 'introduced',
      triggerAnchor: { ...range(path, 40), code: rows[39] }, impactAnchor: impact,
      title: 'Missing bounds check', change: 'Index changed', trigger: 'Empty input', impact: 'Invalid index',
      regression: 'Previously checked', recommendation: 'Check bounds', evidenceIds: [left.evidenceId, 'R1', right.evidenceId],
      guardCheck: { checked: true, evidenceIds: [left.evidenceId, right.evidenceId], note: 'No bounds check' },
    }]));
  } }, {}, event => events.push(event));
  assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
  assert.equal(result.findings[0]?.status, 'verified');
  const ledger = evidenceFor(result);
  for (const [id, start, end] of [['R2', 9, 14], ['R3', 66, 70]] as const) {
    const entry = ledger.get(id);
    assert(entry?.kind === 'read');
    assert.equal(entry.text, rows.slice(start - 1, end).join('\n'));
    assert.deepEqual(entry.refs.map(r => r.line), rows.slice(start - 1, end).map((_, i) => start + i));
  }
  assert(!covers(ledger, ['R2', 'R3'], impact));
  assert.equal((events.at(-1)!.detail as { dedupHits: number }).dedupHits, 2);
});

test('both edges trim chains of overlapping reads without skipping a one-line gap', async () => {
  const path = 'other.ts', events: ReviewEvent[] = [];
  const source = view([file('main.ts', 1)], { 'main.ts': 'line 1', [path]: lines(100).join('\n') });
  const read = (id: string, start: number, end: number) => call(id, 'read_file', range(path, start, end));
  const result = await runSingleReview(source, { async complete(messages) {
    const responses = new Map(messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, unpack(m)]));
    if (!responses.size) return reply(read('a', 1, 20), read('b', 18, 49), read('c', 51, 74), read('d', 75, 100));
    if (!responses.has('gap')) return reply(read('gap', 10, 90));
    const gap = responses.get('gap');
    assert.deepEqual([gap.startLine, gap.endLine, gap.text], [50, 50, 'L50| line 50']);
    assert.deepEqual(gap.alreadyProvidedRanges.map((r: { evidenceId: string }) => r.evidenceId), ['R2', 'R3', 'R4', 'R5']);
    if (!responses.has('full')) return reply(read('full', 10, 90));
    assert.deepEqual(responses.get('full').evidenceIds, ['R2', 'R3', 'R6', 'R4', 'R5']);
    return reply(submit());
  } }, {}, event => events.push(event));
  assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
  assert.equal((events.at(-1)!.detail as { dedupHits: number }).dedupHits, 2);
});

test('reads respect EOF, reject out-of-bounds starts and do not count failed trims', async () => {
  const path = 'core.ts', events: ReviewEvent[] = [], reads: string[] = [];
  const source = view([file(path, 40)], { [path]: lines(65).join('\n') }, reads);
  const result = await runSingleReview(source, { async complete(messages) {
    if (messages.length === 2) return reply(call('end', 'read_file', range(path, 40, 100)), call('past', 'read_file', range(path, 66, 90)));
    const [end, past, failed] = messages.filter(m => m.role === 'tool').map(unpack);
    assert.deepEqual([end.evidenceIds, end.startLine, end.endLine, end.totalLines], [['R1'], 40, 65, 65]);
    assert.match(past.error, /Start line outside file/);
    if (!failed) {
      assert.equal(reads.length, 2);
      source.read = async () => { throw new Error('Unavailable'); };
      return reply(call('failed', 'read_file', range(path, 1, 30)));
    }
    assert.equal(failed.error, 'Unavailable');
    return reply(submit());
  } }, {}, event => events.push(event));
  assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
  assert.deepEqual([...evidenceFor(result).keys()], ['D1', 'R1']);
  assert.equal((events.at(-1)!.detail as { dedupHits: number }).dedupHits, 1);
});

test('default exploration follows the route, explicit steps and light submissions bypass the tier cap', async () => {
  for (const [path, cap, maxSteps, light] of [
    ['docs/intro.md', 2], ['app.ts', 4], ['db/schema.sql', 6], ['app.ts', 7, 8], ['db/schema.sql', 1, 2], ['app.ts', 0, undefined, true],
  ] as const) {
    const source = view([file(path, 1)], { [path]: 'line 1' });
    let explored = 0;
    const result = await runSingleReview(source, { async complete(messages) {
      const prompt = messages[1].content!;
      if (maxSteps !== undefined || light) assert(!prompt.includes('Explore efficiently'));
      else assert(prompt.includes('Explore efficiently (up to ' + cap + ' exploration turn(s) before final submission): '
        + 'batch parallel read_file/search_code calls and call submit_review as soon as evidence is complete.'));
      if (messages.at(-1)?.content === closeInstruction) return reply(submit());
      return reply(call('list-' + ++explored, 'list_files', { offset: explored }));
    } }, { maxSteps }, undefined, undefined, { singleShotNoTools: light });
    assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
    assert.equal(explored, cap, path);
    assert.equal(result.usage.requests, cap + 1);
  }
});

test('unread pending pages bypass the tier cap until delivered but never bypass maxSteps', async () => {
  const pending = file('large.ts');
  pending.lines = lines(410).map((_, i) => ({ kind: '+', head: i + 1, text: 'x'.repeat(1000) }));
  const source = view([pending], {});
  for (const maxSteps of [undefined, 3]) {
    let pages = 0, delivered = false;
    const result = await runSingleReview(source, { async complete(messages) {
      assert.deepEqual(unpack(messages[1]).pending, [pending.path]);
      const last = messages.filter(m => m.role === 'tool').at(-1);
      const offset = last ? unpack(last).nextOffset : 0;
      if (offset === null) delivered = true;
      if (messages.at(-1)?.content === closeInstruction) return reply(submit());
      if (delivered) {
        assert.equal(offset, null);
        return reply(call('last', 'list_files', {}));
      }
      assert.equal(typeof offset, 'number');
      return reply(call('page-' + ++pages, 'get_diff', { path: pending.path, offset }));
    } }, { maxSteps });
    if (maxSteps === undefined) {
      assert.equal(result.status, 'COMPLETE', result.limitations.join(' '));
      assert(pages > 4 && delivered);
      assert(result.usage.requests <= pages + 2);
    } else {
      assert.equal(result.status, 'PARTIAL');
      assert.equal(pages, maxSteps - 1);
      assert.equal(result.usage.requests, maxSteps);
      assert.equal(result.coverage[0].status, 'skipped_budget');
    }
  }
});
