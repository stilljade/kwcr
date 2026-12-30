import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grade } from '../eval/grader.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { diffEvidence, invoke, type Draft, type Ledger } from '../src/review/tools.js';
import { verify } from '../src/review/verify.js';
import type { CodeAnchor, FileDiff, SourceView } from '../src/types.js';

const anchor = (path: string, startLine: number, code: string): CodeAnchor =>
  ({ path, startLine, endLine: startLine + code.split('\n').length - 1, code, side: 'head' });
const issue = (triggerAnchor: CodeAnchor, impactAnchor: CodeAnchor, evidenceIds: string[]): Draft => ({
  triggerAnchor, impactAnchor, evidenceIds, symbolOrKey: 'RunUnix', severity: 'P1', attribution: 'pre_existing',
  category: 'io_timeout_resource_leak', title: 'RunUnix lacks timeout', recommendation: 'Use the same deadline',
  change: 'Timeout added to Run', trigger: 'Use the sibling socket entry', impact: 'A stalled client hangs indefinitely',
  regression: 'The fix covers only Run', guardCheck: { checked: false, evidenceIds: [], note: 'Sibling checked' },
});
function snapshot(files: FileDiff[], head: Record<string, string>, base: Record<string, string> = {}) {
  const source: SourceView = {
    limitations: [], diff: async () => files, listFingerprintPaths: async () => Object.keys(head), checkFreshness: async () => true,
    search: async () => { throw new Error('Unexpected search'); },
    read: async (path, side) => {
      const value = (side === 'head' ? head : base)[path];
      if (value === undefined) throw new Error('Missing file');
      return value;
    },
  };
  const ledger: Ledger = new Map();
  for (const file of files) diffEvidence(ledger, file);
  const check = async (draft: Draft, diagnostics?: string) => (await verify([draft], files, source, ledger, () => {}, undefined, diagnostics))[0];
  const read = async (path: string, startLine = 1, endLine = 100) =>
    ((await invoke('read_file', { path, side: 'head', startLine, endLine }, source, files, ledger)).data as { evidenceId: string }).evidenceId;
  return { ledger, check, read };
}

test('only a changed guard and a distinct read sibling can earn verified pre_existing and a TP', async () => {
  const path = 'pkg/gin.go', peer = 'pkg/unix.go', unrelated = 'other/gin.go';
  const lines = ['func Run() {', '    server.ReadTimeout = deadline', '}', 'func RunUnix() {', '    http.Serve(sock, h)', '}'];
  const { check, ledger, read } = snapshot([{ path, deleted: false, status: 'checked',
    lines: lines.map((text, i) => ({ text, kind: i === 1 ? '+' : '=', head: i + 1 })) }],
    { [path]: lines.join('\n'), [peer]: lines.join('\n'), [unrelated]: lines.join('\n') });
  const trigger = anchor(path, 2, lines[1]), impact = anchor(path, 4, lines[3]);
  const miss = issue(trigger, impact, ['D1']);
  assert.equal((await check(miss)).status, 'suspected');
  const id = await read(path), draft = issue(trigger, impact, ['D1', id]);
  const finding = await check(draft);
  assert.equal(finding.status, 'verified');
  ledger.set('S1', { kind: 'search', complete: false, refs: [{ path, line: 4, side: 'head' }] });
  ledger.set('S2', { kind: 'search', complete: false, refs: [] });
  for (const [id, expected] of [['S1', 'verified'], ['S2', 'suspected']]) {
    const guardCheck = { checked: true, evidenceIds: [id], note: 'Sibling context' };
    assert.equal((await check({ ...draft, guardCheck })).status, expected);
  }
  const result = await grade({ status: 'COMPLETE', exitCode: 0, coverage: [], limitations: [], summary: '', usage: emptyUsage(), findings: [finding] },
    { group: 'mechanism', findings: [{ trigger, impact, category: draft.category, severity: 'P1',
      requiredRootCauseTerms: [['RunUnix']], forbiddenPreExistingOnly: true }] }, ledger);
  assert.equal(result.tp, 1);
  for (const [other, expected] of [[peer, 'verified'], [unrelated, 'suspected']] as const) {
    assert.equal((await check(issue(trigger, { ...impact, path: other }, ['D1', await read(other)]))).status, expected);
  }
  for (const invalid of [
    issue(trigger, trigger, ['D1', id]),
    issue(trigger, anchor(path, 1, lines.slice(0, 3).join('\n')), ['D1', id]),
    issue(anchor(path, 1, lines[0]), impact, ['D1', id]),
    { ...draft, attribution: 'unknown' as const },
    { ...draft, impactAnchor: { ...impact, code: 'func Invented() {' } },
    { ...draft, guardCheck: { ...draft.guardCheck, evidenceIds: ['missing'] } },
  ]) assert.equal((await check(invalid)).status, 'suspected');
  for (const attribution of ['introduced', 'worsened'] as const) assert.equal((await check({ ...miss, attribution })).status, 'verified');
});

test('SDK member proofs resolve the declaring scope, not another class, a comment, or an import', async () => {
  for (const [symbolOrKey, code] of [
    ['ConstraintLayout.maxHeight', 'card.maxHeight = 80'],
    ['ConstraintLayout::maxHeight', 'card.maxHeight = 80'],
    ['maxHeight', 'ConstraintLayout().maxHeight = 80'],
    ['maxHeight', '(card as ConstraintLayout).maxHeight = 80'],
    ['maxHeight', '((ConstraintLayout) card).maxHeight = 80'],
    ['maxHeight', 'val card: sdk.ConstraintLayout = item\ncard.maxHeight = 80'],
    ['maxHeight', 'val card: ConstraintLayout = item\ncard.maxHeight = 80'],
    ['maxHeight', 'ConstraintLayout card = item; card.maxHeight = 80;'],
  ]) {
    const path = 'app.kt', decl = 'views.kt';
    const declaration = [
      'import deps.ConstraintLayout', 'class ConstraintLayout {}', '// class ConstraintLayout { var maxHeight = 1 }',
      'class OtherClass { var maxHeight = 2 }', 'class ConstraintLayout {', '    fun work() { val maxHeight = 3 }',
      '    var maxHeight: Int = 0', '}',
    ].join('\n');
    const { check, read } = snapshot([{ path, status: 'checked', deleted: false,
      lines: code.split('\n').map((text, i) => ({ kind: '+', head: i + 1, text })) }], { [path]: code, [decl]: declaration });
    const site = anchor(path, 1, code);
    const draft: Draft = { ...issue(site, site, ['D1']), attribution: 'introduced', category: 'contract_ref_break', symbolOrKey };
    const proof = (id: string) => check({ ...draft, guardCheck: { checked: true, evidenceIds: [id], note: 'Verified member' } });
    assert.equal((await proof(await read(decl, 1, 6))).status, 'suspected', code);
    assert.equal((await proof(await read(decl, 7, 7))).status, 'verified', code);
    assert.equal((await check(draft, "app.kt:1:10: error: unresolved reference 'maxHeight'")).status, 'verified');
    for (const stale of ['other.kt:1 error: maxHeight', 'otherapp.kt:1 error: maxHeight', 'app.kt:4 error: maxHeight',
      'app.kt:1 warning: maxHeight', 'app.kt:1 error: maxHeightExtra']) {
      assert.equal((await check(draft, stale)).status, 'suspected', stale);
    }
  }
});

test('a changed member must belong to the declared type and unchanged callers still require read_file', async () => {
  for (const type of ['OtherClass', 'ConstraintLayout']) {
    const path = 'views.kt', caller = 'app.kt', removed = '    var maxHeight: Int = 0', use = 'card.maxHeight = 80';
    const { ledger, check, read } = snapshot([{ path, deleted: false, status: 'checked', lines: [{ kind: '-', base: 2, text: removed }] }],
      { [path]: 'class ' + type + ' {}', [caller]: use }, { [path]: 'class ' + type + ' {\n' + removed + '\n}' });
    ledger.set('S1', { kind: 'search', refs: [{ path: caller, line: 1, side: 'head' }], complete: true });
    const trigger = { ...anchor(path, 2, removed), side: 'base' as const };
    const draft: Draft = { ...issue(trigger, anchor(caller, 1, use), ['D1', 'S1']), category: 'contract_ref_break',
      symbolOrKey: 'ConstraintLayout.maxHeight', attribution: 'introduced' };
    assert.equal((await check(draft)).status, 'suspected');
    assert.equal((await check({ ...draft, evidenceIds: ['D1', await read(caller)] })).status, type === 'OtherClass' ? 'suspected' : 'verified');
    assert.equal((await check({ ...draft, impactAnchor: trigger })).status, 'suspected');
  }
});
