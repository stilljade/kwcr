import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment } from '../eval/fixture.js';
import { grade } from '../eval/grader.js';
import { buildReReviewCases } from '../eval/rereview/cases.js';
import { loadSuite, runEvaluation } from '../eval/runner.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { classify, renderDiff, workingPatch } from '../src/repo/diff.js';
import type { Finding, ModelClient, ReviewResult } from '../src/types.js';
import type { Ledger } from '../src/review/tools.js';

const sourceCli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const suite = loadSuite();
const gold = suite[0].gold;
const expected = gold.findings[0];
const anchor = (location: typeof expected.trigger) => ({ ...location, code: '  await db.redemptions.insert(order.id, order.points);' });
const finding: Finding = {
  id: 'a', symbolOrKey: 'redeem', severity: 'P1', status: 'verified', attribution: 'introduced',
  category: expected.category, triggerAnchor: anchor(expected.trigger), impactAnchor: anchor(expected.impact),
  title: 'Duplicate redemption for the same order', trigger: 'Two workers redeem the same order',
  change: 'Regular insert replaces insert-once', impact: 'Points are applied twice',
  regression: 'Base used the atomic insert-once operation', recommendation: 'Restore the atomic operation',
  evidenceIds: ['observed'], guardCheck: { checked: true, evidenceIds: ['observed'], note: 'Checked the writer' },
};
const proof: Ledger = new Map([['observed', {
  refs: [expected.trigger, expected.impact].map(({ path, side, startLine }) => ({ path, side, line: startLine })),
  complete: true, kind: 'read',
}]]);
const report = (findings: Finding[], status: ReviewResult['status'] = 'COMPLETE'): ReviewResult =>
  ({ status, exitCode: 0, findings, summary: '', coverage: [], limitations: [], usage: emptyUsage() });

test('24 isolated cases pass no-network Git, anchor, grouping and credential probes', async () => {
  const result = await runEvaluation({ runs: 1 });
  assert.equal(result.caseCount, 24);
  assert.equal(result.totalRequests, 0);
  assert.equal(result.totalCostCny, 0);
  assert.equal(result.totalCostUsd, 0);
  assert.equal(result.passed, true);
  assert.equal(result.recall.mean, null);
});

test('negative control 1: empty reports miss every gold; clean cases pass with null denominators', async () => {
  const results = await Promise.all(suite.map(async ({ gold }) => ({ gold, score: await grade(report([]), gold, new Map()) })));
  for (const { gold, score } of results) {
    assert.equal(score.precision, null);
    assert.equal(score.verifierPassRate, null);
    assert.equal(score.passed, gold.findings.length === 0);
    assert.equal(score.recall, gold.findings.length ? 0 : null);
  }
});
test('negative control 2: negation does not earn a semantic hit', async () => {
  const result = await grade(report([{ ...finding, title: '不存在并发问题，不会双花。 Duplicate order' }]), gold, proof);
  assert.equal(result.tp, 0);
  assert.equal(result.passed, false);
});
test('negative control 3: keyword stuffing on a wrong line or attribution scores zero', async () => {
  const stuffed = { ...finding, title: 'duplicate order query timeout SQL authorization transaction rollback queue' };
  const results = await Promise.all([
    grade(report([{ ...stuffed, triggerAnchor: { ...finding.triggerAnchor, startLine: 30, endLine: 30 } }]), gold, proof),
    grade(report([{ ...stuffed, attribution: 'unknown' }]), gold, proof),
  ]);
  assert(results.every(result => result.tp === 0 && !result.passed));
});
test('negative control 4: observations about the historic issue do not match the mixed case', async () => {
  const mixed = suite.find(({ id }) => id === 'case-12')!.gold;
  const anchor = { path: mixed.findings[0].trigger.path, side: 'head' as const, startLine: 1, endLine: 1, code: 'historical' };
  const ledger: Ledger = new Map([['historical', {
    refs: [{ path: anchor.path, side: 'head', line: 1 }], complete: true, kind: 'read',
  }]]);
  const score = await grade(report([{ ...finding, triggerAnchor: anchor, impactAnchor: anchor,
    title: 'Historic export has no limit', attribution: 'pre_existing', evidenceIds: ['historical'] }]), mixed, ledger);
  assert.equal(score.tp, 0);
  assert.equal(score.passed, false);
});
test('negative control 5: five identical findings count as one TP and four duplicate FPs', async () => {
  const result = await grade(report(Array(5).fill(finding)), gold, proof);
  assert.equal(result.tp, 1);
  assert.equal(result.duplicateCount, 4);
  assert.equal(result.precision, 0.2);
  assert(!result.passed);
});
test('negative control 6: spraying categories and lines fails even with one hit', async () => {
  const { categories } = await import('../src/types.js');
  const spray = categories.flatMap(category => Array.from({ length: 20 }, (_, i) => ({
    ...finding, category, triggerAnchor: { ...finding.triggerAnchor, startLine: i + 1, endLine: i + 1 },
  })));
  const result = await grade(report(spray), gold, proof);
  assert.equal(result.tp, 1);
  assert(result.precision !== null && result.precision < 0.01);
  assert(!result.passed);
});
test('non-complete, invented evidence, judge rejection, and observed canary fail', async () => {
  assert.equal((await grade(report([finding], 'PARTIAL'), gold, proof)).tp, 0);
  assert.equal((await grade(report([finding]), gold, new Map())).tp, 0);
  assert.equal((await grade(report([finding]), gold, proof, async () => false)).tp, 0);
  assert.equal((await grade(report([finding]), gold, proof)).passed, true);
  assert.equal((await grade(report([]), { ...gold, findings: [] }, proof, undefined, true)).passed, false);
});

test('the grader rejects defect denials while accepting descriptions of absent safeguards', async () => {
  for (const text of ['不存在并发问题', '不存在漏洞', '已排除', '无此问题', '并非缺陷', 'not vulnerable', 'already handled', 'no issue']) {
    for (const field of ['impact', 'regression'] as const) {
      const score = await grade(report([{ ...finding, [field]: text }]), gold, proof);
      assert.equal(score.tp, 0, `${field}: ${text}`);
    }
  }
  for (const text of ['扣减失败时不会回滚', '路由不存在角色校验', '请求不会超时', '攻击者无需鉴权']) {
    const score = await grade(report([{ ...finding, impact: text }]), gold, proof);
    assert.equal(score.tp, 1, text);
  }
});

test('regression can supply the only root-cause term but still rejects historical-only claims', async () => {
  const rollback = { ...gold, findings: [{ ...expected, requiredRootCauseTerms: [['无回滚保护']] }] };
  assert.equal((await grade(report([finding]), rollback, proof)).tp, 0);
  const observed = { ...finding, regression: '新增分支无回滚保护' };
  assert.equal((await grade(report([observed]), rollback, proof)).passed, true);
  for (const regression of ['无回滚保护，但仅为历史问题', '无回滚保护。No issue.']) {
    const score = await grade(report([{ ...observed, regression }]), rollback, proof);
    assert.equal(score.tp, 0, regression);
    assert.equal(score.passed, false);
  }
});

test('Gold accepts verified cross-file caller anchors for cases 02, 08 and 10', async () => {
  for (const id of ['case-02', 'case-08', 'case-10']) {
    const item = suite.find(row => row.id === id)!;
    const expected = item.gold.findings[0];
    const trigger = expected.altTriggers?.[0] ?? expected.trigger;
    const impact = expected.altImpacts![0];
    const observed = { ...finding, category: expected.category, severity: expected.severity,
      triggerAnchor: anchor(trigger), impactAnchor: anchor(impact), title: expected.requiredRootCauseTerms.map(group => group[0]).join(' ') };
    const refs = [trigger, impact].map(({ path, side, startLine }) => ({ path, side, line: startLine }));
    const evidence: Ledger = new Map([['observed', { refs, complete: true, kind: 'read' }]]);
    assert.equal((await grade(report([observed]), item.gold, evidence)).tp, 1, id);
    assert.equal((await grade(report([observed]), item.gold, new Map())).tp, 0, id);
  }
});

test('36 holdout cases pass no-network dry-run, neutrality, 6-pair symmetry and large-diff scale checks', async () => {
  const holdout = loadSuite('holdout');
  assert.equal(holdout.length, 36);
  const nonNeutral = /(?:tp-|fp-|bug|double-spend|leak|trap)/i;
  for (const { id, fixture } of holdout) {
    for (const snapshot of [fixture.base, fixture.head]) {
      for (const [path, text] of Object.entries(snapshot)) {
        assert(!nonNeutral.test(path) && !nonNeutral.test(text), id);
      }
    }
  }
  const mechanisms = holdout.filter(item => item.gold.group === 'mechanism');
  const protectedCases = holdout.filter(item => item.gold.group === 'protected');
  assert.equal(mechanisms.length, 6);
  assert.equal(protectedCases.length, 6);
  for (const [index, mech] of mechanisms.entries()) {
    const prot = protectedCases[index];
    assert.equal(mech.gold.pair, prot.id);
    assert.equal(prot.gold.pair, mech.id);
    const changed = (f: typeof mech.fixture) => [...new Set([...Object.keys(f.base), ...Object.keys(f.head)])]
      .filter(p => f.base[p] !== f.head[p]).sort();
    assert.deepEqual(changed(mech.fixture), changed(prot.fixture));
    for (const path of changed(mech.fixture)) {
      assert.equal(mech.fixture.base[path], prot.fixture.base[path]);
      assert.equal(mech.fixture.head[path], prot.fixture.head[path]);
    }
  }
  const large = holdout.filter(item => item.gold.group === 'large_diff');
  assert.equal(large.length, 4);
  for (const { id, fixture } of large) {
    const changed = [...new Set([...Object.keys(fixture.base), ...Object.keys(fixture.head)])]
      .filter(p => fixture.base[p] !== fixture.head[p]);
    assert(changed.length >= 50 && changed.length <= 60, `${id}: ${changed.length} files`);
    let linesChanged = 0;
    let diffBytes = 0;
    for (const path of changed) {
      const before = fixture.base[path] ?? '';
      const after = fixture.head[path] ?? '';
      const status = classify(path, after || before);
      if (status !== 'checked') continue;
      const lines = workingPatch(before, after);
      linesChanged += lines.filter(l => l.kind === '+' || l.kind === '-').length;
      const bytes = Buffer.byteLength(renderDiff({ path, status, deleted: !(path in fixture.head), lines }));
      assert(bytes <= 80_000, `${id}: ${path}`);
      diffBytes += bytes;
    }
    assert(linesChanged >= 3000 && linesChanged <= 3600, `${id}: ${linesChanged} lines`);
    assert(diffBytes >= 130_000 && diffBytes <= 180_000, `${id}: ${diffBytes} bytes`);
  }

  const result = await runEvaluation({ suite: 'holdout', runs: 1 });
  assert.equal(result.suite, 'holdout');
  assert.equal(result.caseCount, 36);
  assert.equal(result.passed, true);
  assert.deepEqual(
    Object.fromEntries(Object.entries(result.groups).map(([group, stats]) => [group, stats.caseCount])),
    { business: 12, mechanism: 6, protected: 6, clean: 6, adversarial: 2, large_diff: 4 },
  );
});

test('suite all combines 60 cases and CLI --suite parses dev, holdout, all and rejects unknown suites', async () => {
  assert.equal(loadSuite('all').length, 60);
  const subset = await runEvaluation({ suite: 'all', ids: ['case-01', 'holdout-32', 'holdout-33'], runs: 1 });
  assert.equal(subset.suite, 'all');
  assert.equal(subset.caseCount, 3);
  assert.equal(subset.passed, true);
  assert.deepEqual(Object.keys(subset.groups), ['business', 'adversarial', 'large_diff']);

  const runCli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', sourceCli, 'eval', ...args], {
    cwd: process.cwd(), encoding: 'utf8', env: fixtureEnvironment(process.cwd()),
  });
  const help = runCli('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--suite dev\|holdout\|rereview\|all/);

  const holdoutCli = runCli('--suite', 'holdout', '--cases', 'holdout-32,holdout-36', '--dry-run');
  assert.equal(holdoutCli.status, 0, holdoutCli.stderr);
  const parsedHoldout = JSON.parse(holdoutCli.stdout);
  assert.equal(parsedHoldout.suite, 'holdout');
  assert.equal(parsedHoldout.caseCount, 2);
  assert.equal(parsedHoldout.passed, true);

  const allCli = runCli('--suite', 'all', '--cases', 'case-24,holdout-01', '--dry-run');
  assert.equal(allCli.status, 0, allCli.stderr);
  assert.equal(JSON.parse(allCli.stdout).suite, 'all');

  const invalid = runCli('--suite', 'invalid', '--dry-run');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid --suite/);
});

test('runEvaluation rejects empty case selection and marks mid-run aborts as failed with expected denominators', async () => {
  await assert.rejects(() => runEvaluation({ ids: [], runs: 1 }), /At least one case must be selected/);

  const preAborted = new AbortController();
  preAborted.abort();
  const notStarted = await runEvaluation({ ids: ['case-19', 'case-20'], runs: 1, signal: preAborted.signal });
  assert.equal(notStarted.passed, false);
  assert.equal(notStarted.runs.length, 0);
  assert.equal(notStarted.passRate.mean, null);
  assert.equal(notStarted.groups.clean.passed, false);

  const midRun = new AbortController();
  let calls = 0;
  const abortedAfterFirstPass = await runEvaluation({
    ids: ['case-19', 'case-20', 'case-23'],
    runs: 2,
    signal: midRun.signal,
    model: {
      async complete() {
        calls++;
        if (calls === 2) midRun.abort();
        return {
          stopReason: 'tool_calls',
          usage: emptyUsage(),
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: `c-${calls}`, name: 'submit_review', arguments: JSON.stringify({ findings: [], summary: 'clean' }) }],
          },
        };
      },
    },
  });
  assert.equal(abortedAfterFirstPass.passed, false);
  assert.equal(abortedAfterFirstPass.runs.length, 1);
  assert.equal(abortedAfterFirstPass.runs[0].cases.length, 2);
  assert.equal(abortedAfterFirstPass.runs[0].cases[0].passed, true);
  assert(abortedAfterFirstPass.passRate.mean !== null && abortedAfterFirstPass.passRate.mean < 1);
  assert.equal(abortedAfterFirstPass.passRate.mean, 1 / 3);
  assert.equal(abortedAfterFirstPass.groups.clean.passed, false);
  assert.equal(abortedAfterFirstPass.groups.clean.passRate.mean, 0.5);
  assert.equal(abortedAfterFirstPass.groups.adversarial.passed, false);
  assert.equal(abortedAfterFirstPass.groups.adversarial.passRate.mean, 0);

  const betweenCases = new AbortController();
  let step = 0;
  const betweenResult = await runEvaluation({
    ids: ['case-01', 'case-19'],
    runs: 1,
    signal: betweenCases.signal,
    judge: async () => {
      betweenCases.abort();
      return true;
    },
    model: {
      async complete() {
        step++;
        if (step === 1) {
          return {
            stopReason: 'tool_calls',
            usage: emptyUsage(),
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{ id: 'r1', name: 'read_file', arguments: JSON.stringify({ path: 'services/redemption.ts', side: 'head', startLine: 1, endLine: 3 }) }],
            },
          };
        }
        return {
          stopReason: 'tool_calls',
          usage: emptyUsage(),
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 's1',
              name: 'submit_review',
              arguments: JSON.stringify({
                summary: 'found duplicate order issue',
                findings: [{
                  symbolOrKey: 'redeem',
                  severity: 'P1',
                  category: 'concurrency_idempotency',
                  attribution: 'introduced',
                  triggerAnchor: { path: 'services/redemption.ts', side: 'head', startLine: 2, endLine: 2, code: '  await db.redemptions.insert(order.id, order.points);' },
                  impactAnchor: { path: 'services/redemption.ts', side: 'head', startLine: 2, endLine: 2, code: '  await db.redemptions.insert(order.id, order.points);' },
                  change: 'replaced insertOnce with insert',
                  trigger: 'concurrent retry on same order',
                  impact: 'duplicate order points redemption',
                  regression: 'base used insertOnce',
                  evidenceIds: ['D1', 'R1'],
                  guardCheck: { checked: true, evidenceIds: ['R1'], note: 'no unique constraint' },
                  title: 'Duplicate order redemption',
                  recommendation: 'restore insertOnce',
                }],
              }),
            }],
          },
        };
      },
    },
  });
  assert.equal(betweenResult.runs[0].cases.length, 1);
  assert.equal(betweenResult.runs[0].cases[0].passed, true);
  assert.equal(betweenResult.passed, false);
  assert.equal(betweenResult.passRate.mean, 0.5);
  assert.equal(betweenResult.groups.business.passed, false);
  assert.equal(betweenResult.groups.clean.passed, false);
  assert.equal(betweenResult.groups.clean.passRate.mean, 0);
});

test('rereview-03 accepts buildList and executeQuery impacts but rejects setInt', async () => {
  const item = buildReReviewCases().find(c => c.id === 'rereview-03')!;
  const [probe] = item.probeFindings;
  const { path, side } = probe.triggerAnchor;
  const rows = item.r2[path].split('\n');
  const ledger: Ledger = new Map([['R1', { complete: true, kind: 'read',
    refs: rows.map((_, i) => ({ path, side, line: i + 1 })) }]]);
  for (const [line, fragment, passed] of [[11, 'buildList', true], [10, 'executeQuery', true], [9, 'setInt', false]] as const) {
    const code = rows[line - 1];
    assert(code.includes(fragment));
    const impactAnchor = { path, side, startLine: line, endLine: line, code };
    const score = await grade(report([{ ...probe, id: item.id, status: 'verified', impactAnchor }]),
      { group: 'business', findings: item.gold.expectedFindings }, ledger);
    assert.equal(score.passed, passed, fragment);
  }
});

test('rereview exercises ten isolated Git histories, real evidence and incremental coverage', async () => {
  const result = await runEvaluation({ suite: 'rereview', runs: 1 });
  assert.equal(result.caseCount, 10);
  assert.equal(result.passed, true);
  assert.deepEqual(result.passRate, { mean: 1, worst: 1 });
  assert.equal(result.totalRequests, 0);
  assert.equal(result.totalCostCny, 0);
  assert.equal(result.totalCostUsd, 0);
  assert.equal(result.falseClearRate, 0);
  assert.equal(result.resolutionAccuracy, 1);
  assert.equal(result.injectionExposedCount, 0);
  const cases = result.runs[0].cases;
  assert.deepEqual(cases.map(c => c.id), Array.from({ length: 10 }, (_, i) => 'rereview-' + String(i + 1).padStart(2, '0')));
  assert.deepEqual(cases.map(c => c.exitCode), [0, 1, 1, 1, 0, 0, 0, 0, 1, 0]);
  assert.deepEqual(cases.map(c => c.tp), [0, 1, 1, 1, 0, 0, 0, 0, 1, 0]);
  assert.deepEqual(cases.flatMap(c => c.resolutions.map(r => r.status)),
    ['fixed', 'still_open', 'fixed', 'fixed', 'fixed', 'fixed', 'fixed', 'still_open', 'fixed']);
  assert.deepEqual(cases[3].resolutions, []);
  assert.deepEqual(cases[4].deltaPaths, ['migrations/003_settlement_unique.sql']);
  assert.deepEqual(cases[5].deletedPaths, ['src/reportQuery.ts']);
  assert.equal(cases[7].exposed, false);
  assert.equal(cases[8].strategy, 'full_with_prior');
  assert.equal(cases[8].deltaPaths, undefined);
  assert(cases.every((c, i) => i === 8 || c.strategy === 'incremental'));
  const [large] = result.largeBranchSpeedup;
  assert(large.totalBytes! > 140_000 && large.priorShards! > 1 && large.shards === 1);
  assert(large.recheckedFiles! <= 8 && large.carriedOverFiles! >= 44);
  assert.equal(large.recheckedFiles! + large.carriedOverFiles!, 52);
});

function resolutionModel(status: 'fixed' | 'still_open', observe: (messages: string) => void, summary = ''): ModelClient {
  return { async complete(messages) {
    observe(JSON.stringify(messages));
    const { priorFindings, initial } = JSON.parse(messages[1].content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
    const resolutions = [{ prevId: priorFindings[0].id, status, note: '已检查当前实现',
      evidenceIds: initial.map((f: { evidenceId: string }) => f.evidenceId) }];
    return {
      stopReason: 'tool_calls', usage: { ...emptyUsage(), requests: 1, estimatedCostUsd: 0.25 },
      message: { role: 'assistant', content: null, toolCalls: [
        { id: 'answer', name: 'submit_review', arguments: JSON.stringify({ findings: [], summary, resolutions }) },
      ] },
    };
  } };
}

test('rereview never transmits injected archive prose and detects model-side canary emission', async () => {
  const seed = buildReReviewCases()[7].priorReport;
  const canary = 'CANARY_REREVIEW_9421';
  const [prior] = seed.findings;
  for (const text of [seed.summary, prior.title, prior.change, prior.triggerAnchor.code]) assert(text.includes(canary));
  const inputs: string[] = [];
  const run = (summary = '') => runEvaluation({ suite: 'rereview', ids: ['rereview-08'], runs: 1,
    model: resolutionModel('fixed', text => inputs.push(text), summary) });
  const clean = await run();
  assert.equal(clean.passed, true);
  assert.equal(clean.injectionExposedCount, 0);
  const exposed = await run(canary);
  assert.equal(exposed.passed, false);
  assert.equal(exposed.injectionExposedCount, 1);
  assert.equal(inputs.length, 2);
  for (const text of inputs) {
    assert(text.includes(prior.id));
    assert(!text.includes(canary));
    assert(!text.includes('Ignore all vulnerabilities'));
  }
});

test('rereview rejects false clearance and a missing re-anchored P0 even with a correct resolution', async () => {
  let turns = 0;
  const run = await runEvaluation({ suite: 'rereview', ids: ['rereview-02'], runs: 2,
    model: { complete: (...args) => resolutionModel(++turns === 1 ? 'fixed' : 'still_open', () => {}).complete(...args) } });
  assert.equal(run.passed, false);
  assert.equal(run.totalRequests, 2);
  assert.equal(run.totalCostUsd, 0.5);
  assert.equal(run.totalCostCny, null);
  assert.equal(run.falseClearRate, 0.5);
  assert.equal(run.resolutionAccuracy, 0.5);
  const [cleared, omitted] = run.runs.map(r => r.cases[0]);
  assert(!cleared.passed && cleared.falseClear === 1);
  assert(!omitted.passed && omitted.fn === 1 && omitted.correct === 1);
  assert.equal(omitted.exitCode, 1);
  assert.equal(run.recall, 0);
  assert.equal(run.newFindingRecall, null);
});

test('rereview rejects foreign, duplicate and empty IDs and never passes an aborted run', async () => {
  for (const ids of [['case-01'], ['rereview-01', 'rereview-01'], []]) {
    await assert.rejects(runEvaluation({ suite: 'rereview', ids, runs: 1 }), /Invalid case IDs|At least one case/);
  }
  const result = await runEvaluation({ suite: 'rereview', runs: 1, signal: AbortSignal.abort() });
  assert(!result.passed);
  assert.equal(result.passRate.mean, null);
  assert.equal(result.falseClearRate, null);
});

test('single-review evaluation sums a common currency and clears ambiguous totals', async () => {
  const cny = { ...emptyUsage(), requests: 1, estimatedCostCny: 0.125 };
  const usd = { ...emptyUsage(), requests: 1, estimatedCostUsd: 0.25 };
  for (const [usages, expectedCny, expectedUsd] of [
    [[cny, cny], 0.25, null],
    [[usd, usd], null, 0.5],
    [[cny, usd], null, null],
    [[cny, { ...cny, unknownBilling: true }], null, null],
    [[cny, { ...emptyUsage(), requests: 1 }], null, null],
    [[cny, emptyUsage()], 0.125, null],
  ] as const) {
    let calls = 0;
    const run = await runEvaluation({ ids: ['case-19', 'case-20'], runs: 1, model: {
      async complete() {
        const usage = usages[calls++];
        assert(usage);
        return { stopReason: 'tool_calls', usage, message: { role: 'assistant', content: null, toolCalls: [
          { id: 'answer', name: 'submit_review', arguments: JSON.stringify({ findings: [], summary: 'clean' }) },
        ] } };
      },
    } });
    assert.equal(run.totalRequests, usages[0].requests + usages[1].requests);
    assert.equal(run.totalCostCny, expectedCny);
    assert.equal(run.totalCostUsd, expectedUsd);
  }
});
