import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyUsage } from '../src/llm/deepseek.js';
import { review, runSingleReview } from '../src/review/loop.js';
import { closeInstruction, systemPrompt } from '../src/review/prompt.js';
import { schemas } from '../src/review/tools.js';
import { changesSharedState, highRisk } from '../src/review/triage.js';
import { categories, type FileDiff, type SourceView } from '../src/types.js';

const path = 'lib/range.ts', code = 'return values[offset];';
const source: SourceView = {
  limitations: [], read: async () => code, listFingerprintPaths: async () => [path], checkFreshness: async () => true,
  diff: async () => [{ path, status: 'checked', deleted: false, lines: [{ kind: '+', head: 1, text: code }] }],
  search: async () => ({ matches: [], totalMatches: 0, truncated: false, unavailablePaths: [], searchedScope: { side: 'head' } }),
};

test('the ordinary and English review policies define every model category and the blocking thresholds', async () => {
  for (const lang of ['en', 'zh'] as const) {
    let sent = '';
    const result = await runSingleReview(source, { async complete(messages) {
      sent = messages[0].content!;
      return { stopReason: 'tool_calls', usage: emptyUsage(), message: { role: 'assistant', content: null,
        toolCalls: [{ id: 'sent', name: 'submit_review', arguments: '{"findings":[],"summary":""}' }] } };
    } }, { lang });
    assert.equal(result.status, 'COMPLETE');
    if (lang === 'zh') assert.equal(sent, systemPrompt);
    for (const name of categories.filter(c => c !== 'secret_leak')) assert.match(sent, new RegExp('^' + name + ': .{12,}', 'm'));
    assert.match(sent, /P0:.*duplicate/i);
    assert.match(sent, /P1:.*compatibility/i);
    assert.match(sent, /P2:.*edge/i);
    assert(sent.split('\n').length <= 40);
  }
});

const anchor = { path, side: 'head', startLine: 1, endLine: 1, code };
const finding = { title: 'Out of range', symbolOrKey: 'values', severity: 'P1', category: 'logic_null_bounds', attribution: 'introduced',
  triggerAnchor: anchor, impactAnchor: anchor, evidenceIds: ['D1'], guardCheck: { checked: true, note: 'No range check', evidenceIds: ['D1'] },
  change: 'Removed bound', trigger: 'Missing index', impact: 'Undefined value', regression: 'Prior default', recommendation: 'Check bounds' };
const payload = { findings: [finding], summary: 'Bounds regression' };
const wrapped = (data: unknown) => ({ arguments: JSON.stringify(data) });

async function recover(last: unknown, expected = 3) {
  let turns = 0;
  const result = await runSingleReview(source, { async complete() {
    const args = ++turns < 3 ? '{' : JSON.stringify(last);
    return { stopReason: 'tool_calls', usage: { ...emptyUsage(), requests: 1 }, message: { role: 'assistant', content: null,
      toolCalls: [{ id: 'turn-' + turns, name: 'submit_review', arguments: args }] } };
  } }, { maxSteps: 1, failOn: 'p1' });
  assert.equal(turns, expected);
  assert.equal(result.usage.requests, expected);
  return result;
}

test('an extra stringified arguments envelope on correction keeps the original evidence checks and blocking verdict', async () => {
  assert.equal(schemas.submit_review.safeParse(wrapped(payload)).success, false);
  const blocked = await recover(wrapped(payload));
  assert.deepEqual([blocked.status, blocked.exitCode, blocked.findings[0]?.status], ['COMPLETE', 1, 'verified']);
  const unmatched = await recover(wrapped({ ...payload, findings: [{ ...finding, evidenceIds: ['R999'] }] }));
  assert.deepEqual([unmatched.status, unmatched.findings[0]?.status], ['COMPLETE', 'suspected']);
});

test('invalid, mixed, nested and foreign correction arguments cannot pass the gate', async () => {
  for (const value of [{ ...wrapped(payload), findings: [] }, wrapped(wrapped(payload)), wrapped({ ...payload, resolutions: [] }),
    wrapped({ ...payload, findings: [{ ...finding, category: 'invalid' }] }), { arguments: '{' }, { arguments: payload }]) {
    const result = await recover(value, 5);
    assert.deepEqual([result.status, result.exitCode, result.findings.length], ['PARTIAL', 2, 0]);
  }
});

test('changed conditional exits are pointed out by delivered line number without moving code into trusted instructions', async () => {
  const body = ['if (ready) return previous;', 'if (flag) {', '  throw new Error("input");', '}', 'return assemble();'];
  const rows = body.map((text, index) => ({ kind: index === 0 || index === 2 ? '+' as const : '=' as const, head: index + 1, text }));
  let input = '';
  const sample = { ...source, read: async () => body.join('\n'),
    diff: async () => [{ path, status: 'checked' as const, deleted: false, lines: rows }] };
  const result = await runSingleReview(sample, { async complete(messages) {
    input = messages[1].content!;
    return { stopReason: 'tool_calls', usage: emptyUsage(), message: { role: 'assistant', content: null,
      toolCalls: [{ id: 'ok', name: 'submit_review', arguments: '{"findings":[],"summary":""}' }] } };
  } }, {});
  assert.equal(result.status, 'COMPLETE');
  const [header, raw] = input.split(/<UNTRUSTED-[a-f0-9]+>\n/);
  assert.doesNotMatch(header, /previous|ready|assemble/);
  const { initial } = JSON.parse(raw.split('\n')[0]);
  assert.equal(initial[0].evidenceId, 'D1');
  assert.deepEqual(initial[0].conditionalExits, [1, 3]);
});

test('every tier-1 shard keeps the explicit review budget regardless of conditional exits', async () => {
  const files: FileDiff[] = Array.from({ length: 19 }, (_, i) => ({
    path: i < 10 ? `src/part${i}.ts` : `tests/part${i}.test.ts`, status: 'checked', deleted: false,
    lines: [{ kind: '+', head: 1, text: i === 3 ? 'if (flag) return;' : 'run();' }],
  }));
  const sample: SourceView = { ...source, diff: async () => files,
    read: async path => files.find(f => f.path === path)!.lines[0].text + '\nrun();'.repeat(31) };
  const turns = { guarded: 0, routine: 0, tests: 0 };
  const result = await review(sample, { async complete(messages, _tools, _signal, _output, _attempts, _sent, override) {
    const { initial }: { initial: { path: string }[] } = JSON.parse(messages[1].content!.split('\n').at(-2)!);
    const path = initial[0].path;
    const group = path.startsWith('tests/') ? 'tests' : initial.some(f => f.path === files[3].path) ? 'guarded' : 'routine';
    assert.deepEqual(override, group === 'tests' ? { thinking: false } : undefined);
    const line = ++turns[group], closing = messages.at(-1)?.content === closeInstruction;
    const args = closing ? { findings: [], summary: '' } : { path, side: 'head', startLine: line, endLine: line };
    return { stopReason: 'tool_calls', usage: { ...emptyUsage(), requests: 1, promptTokens: 400, completionTokens: 60 },
      message: { role: 'assistant', content: null, toolCalls: [{ id: 't' + line, name: closing ? 'submit_review' : 'read_file', arguments: JSON.stringify(args) }] } };
  } }, { maxSteps: 32 });
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
  assert.equal(result.shards, 3);
  assert.deepEqual(turns, { guarded: 32, routine: 32, tests: 1 });
});

test('atomic primitives signal shared state and high risk without matching ordinary method names', () => {
  for (const [text, expected] of [
    ['atomic.Add()', true], ['std::atomic', true], ['AtomicInteger', true], ['AtomicBoolean', true],
    ['Atomics.load()', true], ['atomic_fetch_add()', true], ['db.atomicReserve(id)', false], ['executor.atomicSteps(fn)', false],
  ] as const) {
    for (const kind of ['+', '-'] as const) {
      const file: FileDiff = { path, status: 'checked', deleted: false, lines: [{ kind, text, ...(kind === '+' ? { head: 1 } : { base: 1 }) }] };
      assert.deepEqual([changesSharedState(file), highRisk(file)], [expected, expected], kind + text);
    }
  }
});

test('locking, actors and isolation levels signal shared state on either side of a change', () => {
  const primitives = ['Lock', 'RLock', 'RwLock', 'ReentrantLock', 'StampedLock', 'CountDownLatch', 'Barrier', 'CondVar',
    'asyncio.Lock', 'threading.Lock', 'os_unfair_lock', 'NSCondition', 'withLock', '_LEDGER_CACHE_LOCK', 'CACHE_2LOCK',
    '@MainActor', 'DispatchQueue', 'CoroutineScope', 'for  update', 'FOR SHARE', 'SERIALIZABLE', 'repeatable\tread'];
  for (const text of [...primitives, 'block()', 'clock()', 'unlock()', 'UI_BLOCK', 'APP_CLOCK', 'MODE_UNLOCK', 'MyLock', 'withLocks', 'for updates', 'isSerializable']) {
    for (const kind of ['+', '-'] as const) {
      const file: FileDiff = { path, status: 'checked', deleted: false, lines: [{ kind, text }] };
      assert.equal(changesSharedState(file), primitives.includes(text), text);
      assert.equal(highRisk(file), primitives.includes(text), text);
    }
  }
});

test('only changed code triggers content risk, with protected paths and dangling deletions checked independently', () => {
  const text = 'mutex wallet oauth execSync()';
  const sample = (path: string, code = text): FileDiff => ({ path, status: 'checked', deleted: false, lines: [{ kind: '+', text: code }] });
  for (const doc of ['README.md', 'docs/reference.md', 'parser.test.ts', 'test_router.py']) {
    assert(!changesSharedState(sample(doc)));
    assert(!highRisk(sample(doc)));
    assert(highRisk({ ...sample(doc), deleted: true }, true));
  }
  for (const prefix of ['//', '#', '/*', '*', '-- ']) {
    const file = sample(path, '  ' + prefix + text);
    file.lines.push({ kind: '-', text: prefix + text }, { kind: '=', text });
    assert(!changesSharedState(file));
    assert(!highRisk(file));
  }
  assert(highRisk(sample(path, 'execSync(cmd) // run')));
  for (const config of ['integrationTest/build.gradle.kts', 'deploy.yml', 'pipeline.yaml', '.github/workflows/.eslintrc.yml', 'k8s/.prettierrc.yaml']) {
    assert(highRisk(sample(config, '# mutex')), config);
  }
  for (const config of ['.prettierrc.yaml', 'web/.eslintrc.yml']) assert(!highRisk(sample(config, 'indent: 2')), config);
});

test('repairing citations requires explicit confirmation from the model and never rewrites a finding', async () => {
  const other = 'lib/paint.ts';
  const impactAnchor = { ...anchor, path: other };
  const issue = { ...finding, impactAnchor };
  const withRead = { ...issue, evidenceIds: ['D1', 'R2'] };
  for (const mode of ['confirm', 'absent', 'invented', 'different', 'shifted', 'removed', 'failure', 'silence']) {
    let turns = 0;
    const result = await runSingleReview(source, { async complete(messages) {
      const send = (name: string, args: object) => ({ message: { role: 'assistant' as const, content: null,
        toolCalls: [{ id: 't' + turns, name, arguments: JSON.stringify(args) }] },
        stopReason: 'tool_calls' as const, usage: { ...emptyUsage(), requests: 1, promptTokens: 256, completionTokens: 64 } });
      ++turns;
      if (turns === 1 && mode !== 'absent') return send('read_file', { path: other, startLine: 1, endLine: 1, side: 'head' });
      if (turns === 2 || mode === 'absent') return send('submit_review', { findings: [issue], summary: 'original' });
      assert.equal(turns, 3);
      assert.match(messages.at(-1)!.content!, /impactAnchor.*R2/);
      assert(!messages.at(-1)!.content!.includes(other));
      if (mode === 'failure') throw new Error('Unavailable');
      const edit = mode === 'different' ? { ...withRead, severity: 'P0' }
        : mode === 'shifted' ? { ...withRead, impactAnchor: { ...impactAnchor, startLine: 5, endLine: 5 } }
        : mode === 'removed' ? { ...withRead, evidenceIds: ['R2'] }
        : mode === 'invented' ? { ...withRead, evidenceIds: ['D1', 'Z1'] } : withRead;
      return send('submit_review', { findings: mode === 'silence' ? [] : [edit], summary: 'replacement' });
    } }, { failOn: 'p1' });
    const confirmed = mode === 'confirm';
    assert.equal(turns, mode === 'absent' ? 1 : 3);
    assert.equal(result.usage.requests, turns);
    assert.equal(result.summary, 'original');
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].severity, 'P1');
    assert.deepEqual(result.findings[0].evidenceIds, confirmed ? ['D1', 'R2'] : ['D1']);
    assert.equal(result.findings[0].status, confirmed ? 'verified' : 'suspected');
    assert.equal(result.exitCode, confirmed ? 1 : 0);
  }
});

test('interrupting citation correction retains the first submission and its verified blockers', async () => {
  for (const kind of ['AbortError', 'TimeoutError']) {
    const controller = new AbortController();
    const other = 'lib/popup.ts';
    const issue = { ...finding, symbolOrKey: 'popup', impactAnchor: { ...anchor, path: other } };
    let turns = 0;
    const result = await runSingleReview(source, { async complete() {
      ++turns;
      if (turns === 3) {
        controller.abort(new DOMException('interrupted', kind));
        throw controller.signal.reason;
      }
      const name = turns === 1 ? 'read_file' : 'submit_review';
      const args = turns === 1 ? { path: other, side: 'head', startLine: 1, endLine: 1 } : { findings: [finding, issue], summary: 'original' };
      return { stopReason: 'tool_calls', usage: { ...emptyUsage(), requests: 1 },
        message: { role: 'assistant', content: null, toolCalls: [{ id: 't' + turns, name, arguments: JSON.stringify(args) }] } };
    } }, { failOn: 'p1' }, undefined, controller.signal);
    assert.deepEqual([turns, result.status, result.exitCode, result.summary], [3, 'PARTIAL', 2, 'original']);
    assert.deepEqual(result.findings.map(f => [f.symbolOrKey, f.status]), [['values', 'verified'], ['popup', 'suspected']]);
    assert.equal(result.usage.requests, 3);
    assert(result.limitations.some(l => /interrupted|expired/.test(l)));
  }
});

test('the shared state cue is derived from changed lines and keeps code in its original fence', async () => {
  for (const [kind, line, expected] of [['+', 'registry = new WeakMap()', true], ['-', 'let lock = new Mutex()', true],
    ['=', 'let lock = new Mutex()', false], ['+', '// mutex', false], ['-', 'withLock {}', true], ['+', 'let label = "ok"', false]] as const) {
    let user = '';
    const sample: SourceView = { ...source, read: async () => line, diff: async () => [{ path, status: 'checked', deleted: false,
      lines: [{ kind, text: line, base: kind !== '+' ? 1 : undefined, head: kind !== '-' ? 1 : undefined }] }] };
    const result = await runSingleReview(sample, { async complete(messages) {
      user = messages[1].content!;
      return { stopReason: 'tool_calls', usage: emptyUsage(), message: { role: 'assistant', content: null,
        toolCalls: [{ id: 'submit', name: 'submit_review', arguments: '{"findings":[],"summary":""}' }] } };
    } }, {});
    assert.equal(result.status, 'COMPLETE');
    const header = user.split('<UNTRUSTED-')[0];
    assert.equal(header.includes('two acquisitions'), expected);
    assert(!header.includes(line));
  }
});
