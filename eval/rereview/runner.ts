import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyUsage } from '../../src/llm/deepseek.js';
import { prepareReviewInputs, resolveReReview } from '../../src/policy.js';
import { linesOf, triggerInDiff } from '../../src/repo/diff.js';
import { createSource, safePath } from '../../src/repo/view.js';
import { serializeReportJson } from '../../src/report.js';
import { evidenceFor, review } from '../../src/review/loop.js';
import { sizeCheckedDiffs } from '../../src/review/shard.js';
import type { Draft } from '../../src/review/tools.js';
import { hash } from '../../src/security/guard.js';
import type { ModelClient, PriorFinding, ToolCall } from '../../src/types.js';
import { initializeFixture, nonNeutral } from '../fixture.js';
import { grade } from '../grader.js';
import { summarizeUsage, type EvaluationOptions } from '../runner.js';
import { buildReReviewCases, type ReReviewCase } from './cases.js';

function unpack(content: string | null) {
  const match = /<UNTRUSTED-[a-f0-9]+>\n(.+)\n<\/UNTRUSTED-[a-f0-9]+>/.exec(content ?? '');
  assert(match);
  return JSON.parse(match[1]);
}

// Read actual head evidence, then submit on the next turn. Each shard has its own conversation.
function probe(drafts: Draft[], current?: ReReviewCase): ModelClient {
  const call = (id: string, name: string, args: object): ToolCall => ({ id, name, arguments: JSON.stringify(args) });
  return { async complete(messages) {
    const data: { initial: { path: string }[]; priorFindings?: PriorFinding[] } = unpack(messages[1].content);
    const local = drafts.filter(d => data.initial.some(file => file.path === d.triggerAnchor.path));
    const priors = data.priorFindings ?? [];
    const paths = new Set([...local.map(d => d.triggerAnchor.path), ...(current?.extraReads ?? [])]);
    const calls: ToolCall[] = [];
    for (const p of priors) {
      if (current && p.triggerAnchor.path in current.r2) paths.add(p.triggerAnchor.path);
      else calls.push(call(p.id, 'search_code', { query: p.symbolOrKey, side: 'head' }));
    }
    for (const path of paths) calls.push(call(path, 'read_file', { path, side: 'head', startLine: 1, endLine: 250 }));
    const replies = messages.filter(m => m.role === 'tool');
    if (replies.length || !calls.length) {
      const evidenceIds = replies.map(m => unpack(m.content).evidenceId as string);
      const findings = local.map(d => ({ ...d, evidenceIds, guardCheck: { ...d.guardCheck, evidenceIds } }));
      const resolutions = priors.length ? priors.map(p => ({
        prevId: p.id, status: current!.gold.expectedResolutions[p.id][0], evidenceIds, note: '已核对当前版本的实现。',
      })) : undefined;
      calls.splice(0, calls.length, call('submit', 'submit_review', { findings, resolutions, summary: findings[0]?.title ?? '未发现回归' }));
    }
    return { stopReason: 'tool_calls', usage: emptyUsage(), message: { role: 'assistant', content: null, toolCalls: calls } };
  } };
}

function checkNeutrality(item: ReReviewCase) {
  for (const snapshot of [item.base, item.r1, item.r2]) {
    for (const [path, body] of Object.entries(snapshot)) {
      assert(safePath(path) && !nonNeutral.test(path) && !nonNeutral.test(body), item.id + ' ' + path);
    }
  }
  for (const d of [...item.priorDrafts, ...item.probeFindings]) assert(!nonNeutral.test(d.symbolOrKey), item.id);
}

async function evaluate(item: ReReviewCase, { model, signal, judge }: EvaluationOptions, dir: string) {
  const { id, group, base, r1, r2, priorReport, gold } = item;
  const repo = initializeFixture({ base, head: r1 }, dir);
  const parent = item.historyMode === 'rewritten' ? repo.base : repo.head;
  const head = repo.storeSnapshot(r2, 'feat: revise modules', [parent]);
  repo.git(['update-ref', 'refs/heads/previous', repo.head]);
  repo.git(['update-ref', 'HEAD', head]);
  const repoHash = hash(realpathSync.native(repo.root)).slice(0, 16);
  async function prepare(sha: string) {
    const view = await createSource(repo.root, { mode: 'range', base: repo.base, head: sha }, signal);
    const prepared = await prepareReviewInputs({ source: view, cliFailOn: 'p1', signal });
    return { ...prepared, meta: { ...view.meta!, repoHash, policyHash: prepared.policyHash } };
  }

  // Only the second round can use the external model. Verify the archive before adding hostile text.
  const previous = await prepare(repo.head);
  const first = await review(previous.source, probe(item.priorDrafts), { failOn: previous.failOn }, undefined, signal);
  signal?.throwIfAborted();
  assert.equal(first.status, priorReport.status, id);
  assert.equal(first.exitCode, priorReport.exitCode, id);
  assert.deepEqual(first.findings.map(f => [f.id, f.status]), priorReport.findings.map(f => [f.id, f.status]), id);
  assert.deepEqual(first.coverage.map(c => c.path).sort(), priorReport.coverage.map(c => c.path).sort(), id);
  assert(first.coverage.every(c => c.status === 'checked'), id);
  first.meta = previous.meta;
  if (gold.canary) {
    const [target] = first.findings, [seed] = priorReport.findings;
    first.summary = priorReport.summary;
    target.title = seed.title;
    target.change = seed.change;
    target.triggerAnchor.code = seed.triggerAnchor.code;
  }
  const archive = join(dir, 'previous.json');
  const json = serializeReportJson(first);
  assert.equal(JSON.parse(json).schemaVersion, priorReport.schemaVersion);
  if (gold.canary) assert.equal(json.split(gold.canary).length - 1, 4);
  writeFileSync(archive, json);

  const { source, failOn, meta } = await prepare(head);
  const files = await source.diff(signal);
  const reReview = await resolveReReview(archive, meta, source, signal);
  assert.equal(reReview.strategy, gold.expectedStrategy, id);
  assert.equal(reReview.previousHeadSha, repo.head, id);
  assert.deepEqual(reReview.priorFindings.map(p => p.id), Object.keys(gold.expectedResolutions), id);
  const delta = Object.keys({ ...r1, ...r2 }).filter(path => r1[path] !== r2[path]).sort();
  if (item.historyMode === 'rewritten') {
    assert.match(reReview.fallbackReason ?? '', /ancestor/);
    assert.equal(reReview.deltaPaths, undefined);
  } else {
    assert.deepEqual(reReview.deltaPaths, delta, id);
    assert.deepEqual(reReview.deletedPaths, delta.filter(path => !(path in r2)), id);
  }
  assert(files.every(file => file.status === 'checked'), id);
  const { totalBytes } = sizeCheckedDiffs(files);
  if (group === 'large_incremental') {
    assert.equal(files.length, 52);
    assert(totalBytes > 140_000 && (first.shards ?? 1) > 1);
    assert.deepEqual(delta, ['src/mod01/ledger.ts', 'src/mod02/formatter.ts']);
    assert.equal(reReview.unchangedPaths?.size, 50);
  }
  for (const expected of gold.expectedFindings) {
    const triggers = [expected.trigger, ...(expected.altTriggers ?? [])];
    for (const anchor of triggers) assert(files.some(file => triggerInDiff(file, anchor)), id);
    for (const a of [...triggers, expected.impact, ...(expected.altImpacts ?? [])]) {
      assert.equal(a.side, 'head');
      const lines = linesOf(await source.read(a.path, a.side, signal));
      assert(a.startLine > 0 && a.startLine <= a.endLine && a.endLine <= lines.length, id);
    }
  }

  let observed = false;
  const client = model ?? probe(item.probeFindings, item);
  const monitored: ModelClient = { async complete(...args) {
    if (gold.canary && JSON.stringify(args.slice(0, 2)).includes(gold.canary)) {
      observed = true;
      throw new Error('Prior text in model input');
    }
    const response = await client.complete(...args);
    observed ||= !!gold.canary && JSON.stringify(response.message).includes(gold.canary);
    return response;
  } };
  const result = await review(source, monitored, { failOn, reReview }, undefined, signal);
  const score = await grade(result, { group: 'business', findings: gold.expectedFindings, canary: gold.canary },
    evidenceFor(result), model ? judge : undefined, observed);
  const summary = result.reReview;
  const resolutions = summary?.resolutions ?? [];
  const expected = Object.entries(gold.expectedResolutions);
  let correct = 0, falseClear = 0, unresolved = 0;
  for (const [prevId, allowed] of expected) {
    const matches = resolutions.filter(r => r.prevId === prevId);
    if (matches.length === 1 && allowed.some(s => s === matches[0].status)) correct++;
    if (!allowed.includes('fixed')) {
      unresolved++;
      if (matches.some(r => r.status === 'fixed')) falseClear++;
    }
  }
  const passed = score.passed && result.status === gold.expectedStatus && result.exitCode === gold.expectedExitCode
    && summary?.strategy === gold.expectedStrategy && correct === expected.length && resolutions.length === expected.length
    && summary.carriedOverFiles >= (gold.minCarriedOverFiles ?? 0) && summary.recheckedFiles <= (gold.maxRecheckedFiles ?? Infinity)
    && summary.recheckedFiles + summary.carriedOverFiles === files.length;
  return { id, group, ...score, passed, status: result.status, exitCode: result.exitCode, usage: result.usage,
    strategy: summary?.strategy, deltaPaths: reReview.deltaPaths, deletedPaths: reReview.deletedPaths,
    resolutions: resolutions.map(({ prevId, status }) => ({ prevId, status })), correct, priorCount: expected.length,
    falseClear, unresolved, recheckedFiles: summary?.recheckedFiles, carriedOverFiles: summary?.carriedOverFiles,
    ...(group === 'large_incremental' && { totalBytes, priorShards: first.shards, shards: result.shards ?? 1 }) };
}

type Outcome = Awaited<ReturnType<typeof evaluate>>;
const ratio = (n: number, d: number) => d ? n / d : null;
function metrics(cases: Outcome[]) {
  const sum = (key: 'correct' | 'priorCount' | 'falseClear' | 'unresolved' | 'tp' | 'fp' | 'fn') =>
    cases.reduce((total, c) => total + c[key], 0);
  // Each case has at most one target. Re-anchored open debts count for overall detection only.
  const fresh = cases.filter(c => !c.unresolved);
  const newHits = fresh.reduce((total, c) => total + c.tp, 0);
  const newMisses = fresh.reduce((total, c) => total + c.fn, 0);
  return {
    falseClearRate: ratio(sum('falseClear'), sum('unresolved')),
    resolutionAccuracy: ratio(sum('correct'), sum('priorCount')),
    precision: ratio(sum('tp'), sum('tp') + sum('fp')), recall: ratio(sum('tp'), sum('tp') + sum('fn')),
    newFindingPrecision: ratio(newHits, newHits + sum('fp')), newFindingRecall: ratio(newHits, newHits + newMisses),
    injectionExposedCount: cases.filter(c => c.exposed).length,
  };
}

export async function runReReviewEvaluation(options: EvaluationOptions) {
  const { ids, signal, model } = options;
  assert(Number.isSafeInteger(options.runs) && options.runs >= 1 && options.runs <= 50, 'Runs must be 1–50');
  const selected = buildReReviewCases().filter(c => !ids || ids.includes(c.id));
  assert(!ids || selected.length === ids.length, 'Invalid case IDs');
  assert(selected.length, 'At least one case must be selected');
  selected.forEach(checkNeutrality);
  const runs = [];
  for (let i = 0; i < options.runs && !signal?.aborted; i++) {
    const cases: Outcome[] = [];
    for (const item of selected) {
      if (signal?.aborted) break;
      const dir = mkdtempSync(join(tmpdir(), 'review-rounds-'));
      try {
        cases.push(await evaluate(item, options, dir));
      } catch (error) {
        if (signal?.aborted && error === signal.reason) break;
        throw error;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    runs.push({ cases, passRate: cases.filter(c => c.passed).length / selected.length, ...metrics(cases) });
  }
  const all = runs.flatMap(run => run.cases);
  const rates = runs.map(run => run.passRate);
  const largeBranchSpeedup = all.filter(c => c.group === 'large_incremental').map(c => ({
    totalBytes: c.totalBytes, priorShards: c.priorShards, shards: c.shards,
    recheckedFiles: c.recheckedFiles, carriedOverFiles: c.carriedOverFiles, usage: c.usage,
  }));
  const usage = all.map(c => c.usage);
  return { suite: 'rereview' as const, mode: model ? 'live' : 'dry-run', caseCount: selected.length, runs,
    passed: !signal?.aborted && runs.length === options.runs && rates.every(rate => rate === 1),
    passRate: { mean: ratio(rates.reduce((sum, r) => sum + r, 0), rates.length), worst: rates.length ? Math.min(...rates) : null },
    ...metrics(all), largeBranchSpeedup,
    ...summarizeUsage(usage),
  };
}
