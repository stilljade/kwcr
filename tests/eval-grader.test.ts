import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grade } from '../eval/grader.js';
import { loadSuite, runEvaluation } from '../eval/runner.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import type { Finding, ReviewResult } from '../src/types.js';
import type { Ledger } from '../src/review/tools.js';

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
