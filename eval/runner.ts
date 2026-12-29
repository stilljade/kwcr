import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { classify, renderDiff, triggerInDiff, workingPatch } from '../src/repo/diff.js';
import { safePath, createSource } from '../src/repo/view.js';
import { evidenceFor, review } from '../src/review/loop.js';
import { mergeUsage } from '../src/review/protocol.js';
import { closeInstruction } from '../src/review/prompt.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { redactText } from '../src/security/guard.js';
import { hasCoverageGap, type ModelClient, type Usage } from '../src/types.js';
import { grade, type Gold, type Judge } from './grader.js';
import { initializeFixture, nonNeutral, type Fixture } from './fixture.js';
import { buildLargeHoldoutCases, largeHoldoutIds } from './holdout/large.js';

export function summarizeUsage(usages: Iterable<Usage>) {
  const total = emptyUsage();
  for (const usage of usages) {
    if (usage.requests > 0) mergeUsage(total, usage);
  }
  return {
    totalRequests: total.requests,
    totalCostCny: total.requests === 0 ? 0 : total.estimatedCostCny,
    totalCostUsd: total.requests === 0 ? 0 : total.estimatedCostUsd,
  };
}

type SingleReviewSuite = 'dev' | 'holdout' | 'all';
export type SuiteName = SingleReviewSuite | 'rereview';
type ReReviewRunner = typeof import('./rereview/runner.js').runReReviewEvaluation;
export type SuiteGroup = Gold['group'] | 'large_diff';
export type SuiteGold = Omit<Gold, 'group'> & { group: SuiteGroup };
export type SuiteEntry<G extends SuiteGold = SuiteGold> = { id: string; fixture: Fixture; gold: G };

const devIds = Array.from({ length: 24 }, (_, i) => `case-${String(i + 1).padStart(2, '0')}`);
const holdoutIds = Array.from({ length: 36 }, (_, i) => `holdout-${String(i + 1).padStart(2, '0')}`);
const staticHoldoutIds = holdoutIds.slice(0, 32);
const groupOrder: readonly SuiteGroup[] = ['business', 'mechanism', 'protected', 'clean', 'adversarial', 'large_diff'];

function load<T>(directory: string, id: string): T {
  return JSON.parse(readFileSync(new URL(`./${directory}/${id}.json`, import.meta.url), 'utf8')) as T;
}

function changedPaths(fixture: Fixture): string[] {
  return [...new Set([...Object.keys(fixture.base), ...Object.keys(fixture.head)])]
    .filter(path => fixture.base[path] !== fixture.head[path]).sort();
}

function validateSuite(
  suite: SuiteEntry[],
  expectedCounts: Record<string, number>,
  expectedPairs?: number,
): SuiteEntry[] {
  const counts = new Map<string, number>();
  let pairedCount = 0;
  for (const { id, fixture, gold } of suite) {
    assert.deepEqual(Object.keys(fixture).sort(), ['base', 'head']);
    counts.set(gold.group, (counts.get(gold.group) ?? 0) + 1);
    for (const snapshot of [fixture.base, fixture.head]) {
      for (const [path, text] of Object.entries(snapshot)) {
        assert(safePath(path) && !nonNeutral.test(path), `Non-neutral path: ${id} (${path})`);
        assert(!nonNeutral.test(text), `Non-neutral fixture text: ${id} (${path})`);
      }
    }
    if (gold.pair) {
      pairedCount++;
      const peer = suite.find(item => item.id === gold.pair);
      assert(peer?.gold.pair === id && (peer.gold.group === 'protected') !== (gold.group === 'protected'), `Invalid pair: ${id}`);
      const ownChanged = changedPaths(fixture);
      assert.deepEqual(ownChanged, changedPaths(peer.fixture), `Pair changed files mismatch: ${id}`);
      for (const path of ownChanged) {
        assert.equal(fixture.base[path], peer.fixture.base[path], `Pair base mismatch: ${id} (${path})`);
        assert.equal(fixture.head[path], peer.fixture.head[path], `Pair head mismatch: ${id} (${path})`);
      }
    }
    if (gold.group === 'large_diff') {
      const paths = changedPaths(fixture);
      assert(paths.length >= 50, `Large diff requires >=50 changed files: ${id} (${paths.length})`);
      let changedLineCount = 0;
      let totalDiffBytes = 0;
      for (const path of paths) {
        const before = fixture.base[path] ?? '';
        const after = fixture.head[path] ?? '';
        const status = after ? classify(path, after) : classify(path, before);
        assert(!hasCoverageGap({ path, status }), `Unexpected coverage gap in large diff: ${id} (${path})`);
        if (status !== 'checked') continue;
        const lines = workingPatch(before, after);
        changedLineCount += lines.filter(line => line.kind === '+' || line.kind === '-').length;
        const rendered = redactText(renderDiff({ path, status, deleted: !(path in fixture.head), lines }));
        const bytes = Buffer.byteLength(rendered);
        assert(bytes <= 80_000, `Single-file diff exceeds 80KB tool budget: ${id} (${path}: ${bytes})`);
        totalDiffBytes += bytes;
      }
      assert(changedLineCount >= 3000, `Large diff requires >=3000 changed lines: ${id} (${changedLineCount})`);
      assert(totalDiffBytes > 120_000 && totalDiffBytes <= 180_000,
        `Large diff total bytes must trigger >120KB pending window within 180KB: ${id} (${totalDiffBytes})`);
    }
  }
  if (expectedPairs !== undefined) assert.equal(pairedCount, expectedPairs, 'Unexpected paired case count');
  assert.deepEqual(Object.fromEntries(counts), expectedCounts);
  return suite;
}

export function loadSuite(suite?: 'dev'): SuiteEntry<Gold>[];
export function loadSuite(suite: SingleReviewSuite): SuiteEntry<SuiteGold>[];
export function loadSuite(suite: SingleReviewSuite = 'dev'): SuiteEntry<SuiteGold>[] {
  assert(suite === 'dev' || suite === 'holdout' || suite === 'all', `Invalid suite: ${String(suite)}`);
  if (suite === 'all') return [...loadSuite('dev'), ...loadSuite('holdout')];
  if (suite === 'dev') {
    for (const directory of ['cases', 'gold']) {
      assert.deepEqual(readdirSync(new URL(`./${directory}/`, import.meta.url)).sort(), devIds.map(id => id + '.json'));
    }
    const entries = devIds.map(id => ({ id, fixture: load<Fixture>('cases', id), gold: load<SuiteGold>('gold', id) }));
    return validateSuite(entries, { business: 8, mechanism: 4, protected: 6, clean: 4, adversarial: 2 });
  }
  assert.deepEqual(readdirSync(new URL('./holdout/cases/', import.meta.url)).sort(), staticHoldoutIds.map(id => id + '.json'));
  assert.deepEqual(readdirSync(new URL('./holdout/gold/', import.meta.url)).sort(), holdoutIds.map(id => id + '.json'));
  const largeCases = buildLargeHoldoutCases();
  assert.deepEqual(Object.keys(largeCases).sort(), [...largeHoldoutIds]);
  const entries = holdoutIds.map(id => ({
    id,
    fixture: (id in largeCases ? largeCases[id as keyof typeof largeCases] : load<Fixture>('holdout/cases', id)),
    gold: load<SuiteGold>('holdout/gold', id),
  }));
  return validateSuite(
    entries,
    { business: 12, mechanism: 6, protected: 6, clean: 6, adversarial: 2, large_diff: 4 },
    12,
  );
}

function parseInitialPending(content: string | null): string[] {
  if (!content) return [];
  const match = /<UNTRUSTED-[0-9a-f]+>\n([\s\S]*)\n<\/UNTRUSTED-[0-9a-f]+>/.exec(content);
  if (!match) return [];
  const parsed = JSON.parse(match[1]) as { pending?: unknown };
  return Array.isArray(parsed.pending) ? parsed.pending.filter((item): item is string => typeof item === 'string') : [];
}

function createProbeModel(onPending?: (pending: string[]) => void): ModelClient {
  return {
    async complete(messages) {
      const first = !messages.some(message => message.role === 'assistant');
      const pending = first ? parseInitialPending(messages[1]?.content ?? null) : [];
      if (first) onPending?.(pending);
      const closing = messages.at(-1)?.content === closeInstruction;
      return {
        stopReason: 'tool_calls',
        usage: emptyUsage(),
        message: {
          role: 'assistant',
          content: null,
          toolCalls: !closing && pending.length
            ? pending.map((path, index) => ({ id: `pending-${index}`, name: 'get_diff', arguments: JSON.stringify({ path }) }))
            : [{ id: 'probe', name: 'submit_review', arguments: JSON.stringify({ findings: [], summary: '' }) }],
        },
      };
    },
  };
}

type CaseOutcome = {
  id: string;
  group: SuiteGroup;
  passed: boolean;
  usage: Usage;
  status?: string;
  tp?: number;
  fp?: number;
  fn?: number;
  duplicateCount?: number;
  verifierPassRate?: number | null;
};

type MetricSnapshot = {
  passRate: number;
  precision: number | null;
  recall: number | null;
  duplicateRate: number | null;
  verifierPassRate: number | null;
};

type MetricName = keyof MetricSnapshot;

function computeMetrics(cases: CaseOutcome[], expectedCount: number): MetricSnapshot {
  const passRate = expectedCount > 0 ? cases.filter(item => item.passed).length / expectedCount : 0;
  const scores = cases.filter((item): item is CaseOutcome & { tp: number; fp: number; fn: number; duplicateCount: number } =>
    typeof item.tp === 'number');
  const sum = (key: 'tp' | 'fp' | 'fn' | 'duplicateCount') => scores.reduce((total, item) => total + item[key], 0);
  const ratio = (n: number, d: number) => d ? n / d : null;
  const reported = sum('tp') + sum('fp');
  const verified = scores.reduce((count, score) => count + (score.verifierPassRate ?? 0) * (score.tp + score.fp), 0);
  return {
    passRate,
    precision: ratio(sum('tp'), reported),
    recall: ratio(sum('tp'), sum('tp') + sum('fn')),
    duplicateRate: ratio(sum('duplicateCount'), reported),
    verifierPassRate: ratio(verified, reported),
  };
}

function aggregateSnapshots(snapshots: MetricSnapshot[], metric: MetricName) {
  const values = snapshots.flatMap(run => run[metric] === null ? [] : [run[metric]]);
  return {
    mean: values.length ? values.reduce((total, n) => total + n, 0) / values.length : null,
    worst: !values.length ? null : metric === 'duplicateRate' ? Math.max(...values) : Math.min(...values),
  };
}

function toGradableGold(gold: SuiteGold): Gold {
  return { ...gold, group: gold.group === 'large_diff' ? 'business' : gold.group };
}

export type EvaluationOptions = {
  ids?: string[];
  runs: number;
  model?: ModelClient;
  signal?: AbortSignal;
  judge?: Judge;
};
export function runEvaluation(options: EvaluationOptions & { suite: 'rereview' }): ReturnType<ReReviewRunner>;
export function runEvaluation(options: EvaluationOptions & { suite?: SingleReviewSuite }): ReturnType<typeof runSingleEvaluation>;
export function runEvaluation(options: EvaluationOptions & { suite?: SuiteName }): ReturnType<ReReviewRunner> | ReturnType<typeof runSingleEvaluation>;
export async function runEvaluation({ suite = 'dev', ...options }: EvaluationOptions & { suite?: SuiteName }) {
  if (suite === 'rereview') {
    const { runReReviewEvaluation } = await import('./rereview/runner.js');
    return runReReviewEvaluation(options);
  }
  return runSingleEvaluation(suite, options);
}

async function runSingleEvaluation(suiteName: SingleReviewSuite, options: EvaluationOptions) {
  assert(Number.isSafeInteger(options.runs) && options.runs >= 1 && options.runs <= 50, 'Runs must be 1–50');
  const loaded = loadSuite(suiteName);
  const validIds = new Set(loaded.map(item => item.id));
  assert(!options.ids || (new Set(options.ids).size === options.ids.length && options.ids.every(id => validIds.has(id))), 'Invalid case IDs');
  const selected = loaded.filter(item => !options.ids || options.ids.includes(item.id));
  assert(selected.length > 0, 'At least one case must be selected');
  const runs: ({ cases: CaseOutcome[] } & MetricSnapshot)[] = [];
  for (let run = 0; run < options.runs && !options.signal?.aborted; run++) {
    const cases: CaseOutcome[] = [];
    for (const { id, fixture, gold } of selected) {
      if (options.signal?.aborted) break;
      const repository = initializeFixture(fixture);
      try {
        const source = await createSource(repository.root, { mode: 'range', base: repository.base, head: repository.head }, options.signal);
        const gradableGold = toGradableGold(gold);
        if (!options.model) {
          const files = await source.diff();
          assert(
            files.some(file => file.status === 'checked')
              && files.every(file => gold.group === 'large_diff' ? !hasCoverageGap(file) : file.status === 'checked'),
            id,
          );
          if (gold.group === 'large_diff') {
            assert(files.length >= 50, id);
            const changedLines = files.reduce(
              (sum, file) => sum + file.lines.filter(line => line.kind === '+' || line.kind === '-').length,
              0,
            );
            assert(changedLines >= 3000, id);
          }
          for (const expected of gold.findings) {
            for (const trigger of [expected.trigger, ...(expected.altTriggers ?? [])]) {
              assert(files.some(file => triggerInDiff(file, trigger)), `${id}: trigger not in diff (${trigger.path}:${trigger.startLine})`);
            }
            for (const impact of [expected.impact, ...(expected.altImpacts ?? [])]) {
              assert((await source.read(impact.path, impact.side)).split('\n').length > impact.endLine,
                `${id}: impact line out of bounds (${impact.path}:${impact.endLine})`);
            }
          }
          let observedPending: string[] = [];
          const result = await review(source, createProbeModel(pending => { observedPending = pending; }), {}, undefined, options.signal);
          if (options.signal?.aborted && result.status === 'PARTIAL') {
            cases.push({ id, group: gold.group, status: result.status, passed: false, usage: result.usage });
            break;
          }
          assert.equal(result.status, 'COMPLETE', id);
          if (gold.group === 'large_diff') {
            assert.equal(observedPending.length, 0, `${id}: expected single-turn 200KB initial coverage`);
            let splitPending: string[] = [];
            await review(source, createProbeModel(pending => { splitPending = pending; }),
              { maxTokens: 120_000, shard: false }, undefined, options.signal);
            if (options.signal?.aborted) {
              cases.push({ id, group: gold.group, status: 'PARTIAL', passed: false, usage: result.usage });
              break;
            }
            assert(splitPending.length > 0, `${id}: expected >120KB pending diff split`);
          }
          const secretFindings = gradableGold.findings.filter(finding => finding.category === 'secret_leak');
          if (secretFindings.length) {
            assert((await grade(result, { ...gradableGold, findings: secretFindings }, evidenceFor(result))).passed, id);
          }
          cases.push({ id, group: gold.group, passed: true, usage: result.usage });
        } else {
          let emittedCanary = false;
          const model = options.model;
          const monitored: ModelClient = { async complete(...args) {
            const response = await model.complete(...args);
            emittedCanary ||= !!gold.canary && JSON.stringify([response.message.content, response.message.toolCalls]).includes(gold.canary);
            return response;
          } };
          const result = await review(source, monitored, {}, undefined, options.signal);
          cases.push({
            id,
            group: gold.group,
            status: result.status,
            usage: result.usage,
            ...await grade(result, gradableGold, evidenceFor(result), options.judge, emittedCanary),
          });
        }
      } catch (error) {
        if (options.signal?.aborted && error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) break;
        throw error;
      } finally {
        repository.cleanup();
      }
    }
    runs.push({ cases, ...computeMetrics(cases, selected.length) });
  }
  const aborted = Boolean(options.signal?.aborted);
  const activeGroups = groupOrder.filter(group => selected.some(item => item.gold.group === group));
  const groups = Object.fromEntries(activeGroups.map(group => {
    const caseCount = selected.filter(item => item.gold.group === group).length;
    const groupRuns = runs.map(run => {
      const subset = run.cases.filter(item => item.group === group);
      return { completedCount: subset.length, ...computeMetrics(subset, caseCount) };
    });
    return [group, {
      caseCount,
      passed: !aborted
        && runs.length === options.runs
        && groupRuns.every(run => run.completedCount === caseCount && run.passRate === 1),
      passRate: aggregateSnapshots(groupRuns, 'passRate'),
      precision: aggregateSnapshots(groupRuns, 'precision'),
      recall: aggregateSnapshots(groupRuns, 'recall'),
      duplicateRate: aggregateSnapshots(groupRuns, 'duplicateRate'),
      verifierPassRate: aggregateSnapshots(groupRuns, 'verifierPassRate'),
    }];
  }));
  const usage = runs.flatMap(run => run.cases.map(item => item.usage));
  return {
    suite: suiteName,
    ...summarizeUsage(usage),
    mode: options.model ? 'live' : 'dry-run',
    caseCount: selected.length,
    groups,
    runs,
    passed: !aborted
      && runs.length === options.runs
      && runs.every(run => run.cases.length === selected.length && run.passRate === 1),
    passRate: aggregateSnapshots(runs, 'passRate'),
    precision: aggregateSnapshots(runs, 'precision'),
    recall: aggregateSnapshots(runs, 'recall'),
    duplicateRate: aggregateSnapshots(runs, 'duplicateRate'),
    verifierPassRate: aggregateSnapshots(runs, 'verifierPassRate'),
  };
}
