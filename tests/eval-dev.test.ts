import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment } from '../eval/fixture.js';
import { loadSuite, runEvaluation } from '../eval/runner.js';
import { emptyUsage } from '../src/llm/deepseek.js';

const sourceCli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

test('24 isolated cases pass no-network Git, anchor, grouping and credential probes', async () => {
  const result = await runEvaluation({ runs: 1 });
  assert.equal(result.caseCount, 24);
  assert.equal(result.totalRequests, 0);
  assert.equal(result.totalCostCny, 0);
  assert.equal(result.totalCostUsd, 0);
  assert.equal(result.passed, true);
  assert.equal(result.recall.mean, null);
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
