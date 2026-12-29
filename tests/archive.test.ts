import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture, synthetic } from '../eval/fixture.js';
import { resolveReportRoot, saveReviewReport, validateReportRoot } from '../src/archive.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { formatArchiveMarkdown, formatReport } from '../src/report.js';
import { hash } from '../src/security/guard.js';
import type { Finding, ReviewResult } from '../src/types.js';

const windows = process.platform === 'win32';
const apiKey = 'fixture-provider-credential';
const sample = `${apiKey} ${synthetic.secret} \x1b[31mred\x1b[0m\u202e\u0000`;
const anchor = { path: 'src/example.ts', side: 'head' as const, startLine: 3, endLine: 3, code: `~~~\n${sample}` };
const finding: Finding = {
  id: 'sample', symbolOrKey: 'example', severity: 'P1', status: 'verified', category: 'secret_leak', attribution: 'introduced',
  triggerAnchor: anchor, impactAnchor: { ...anchor, path: 'src/usage.ts' }, change: 'new value', trigger: 'input',
  impact: 'output', regression: 'new output', evidenceIds: [], guardCheck: { checked: false, evidenceIds: [], note: '' },
  title: sample, recommendation: 'use a placeholder',
};
const result: ReviewResult = {
  status: 'COMPLETE', exitCode: 1, findings: [finding, { ...finding, id: 'reference', severity: 'P2' }, { ...finding, id: 'suspected', status: 'suspected' }],
  summary: sample, coverage: [{ path: 'src/example.ts', status: 'checked' }, { path: 'large.txt', status: 'skipped_budget' }],
  limitations: [sample], usage: { ...emptyUsage(), promptTokens: 10, cacheHitTokens: 4, estimatedCostUsd: 0.005 },
};

function fixture(t: TestContext, changed = false) {
  const sandbox = mkdtempSync(join(tmpdir(), 'report-fixture-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const repo = initializeFixture({ base: { 'example.ts': 'export const value = 1;\n' },
    head: { 'example.ts': `export const value = ${changed ? 2 : 1};\n` } }, sandbox);
  const root = join(sandbox, 'reports');
  const home = join(sandbox, 'home');
  mkdirSync(home, { mode: 0o700 });
  const options = { root, explicit: true, repoRoot: repo.root, targetLabel: 'feature/sample', mode: 'staged' as const,
    model: 'fixture-model', result, elapsedMs: 1500, apiKey, protectedDirs: [repo.root, join(repo.root, '.git')],
    now: new Date(2025, 0, 2, 3, 4, 5) };
  return { sandbox, home, repo, options };
}

function save(options: Parameters<typeof saveReviewReport>[0]) {
  const saved = saveReviewReport(options);
  assert(!('skipped' in saved));
  return saved;
}

test('archive creates private timestamped runs and latest files with reproducible redacted JSON', t => {
  const { options } = fixture(t);
  const targetLabel = `feature/sample/${sample}`;
  const first = save({ ...options, targetLabel, model: sample });
  const second = save({ ...options, targetLabel, model: sample });
  const repoDir = dirname(first.dir);
  const repoPath = realpathSync.native(options.repoRoot);
  assert.equal(basename(repoDir), basename(repoPath).slice(1) + '-' + hash(repoPath).slice(0, 6));
  assert.match(basename(first.dir), /^2025-01-02_030405__feature-sample-.*__staged__block$/);
  assert.equal(second.dir, first.dir + '-2');
  assert(!first.dir.includes(apiKey) && !first.dir.includes(synthetic.secret));
  if (!windows) for (const path of [options.root, repoDir, first.dir, second.dir]) assert.equal(lstatSync(path).mode & 0o777, 0o700);
  for (const path of [first.markdownPath, first.jsonPath, second.markdownPath, second.jsonPath, second.latestMarkdownPath, second.latestJsonPath]) {
    if (!windows) assert.equal(lstatSync(path).mode & 0o777, 0o600);
    const body = readFileSync(path, 'utf8');
    assert(!body.includes(apiKey) && !body.includes(synthetic.secret));
    assert.doesNotMatch(body, /[\x00\x1b\u202e]|\\u(?:0000|001b|202e)/);
    if (path.endsWith('.json')) {
      assert.match(body, /^\{\n  "schemaVersion": "1\.4",/);
      assert.equal(body, formatReport(result, 1500, true, apiKey) + '\n');
    } else {
      assert.match(body, /触发锚点.*example\.ts:3/);
      assert.match(body, /影响锚点.*usage\.ts:3/);
      assert.match(body, /~~~~\n~~~\n/);
      assert.match(body, /已核验 P2[\s\S]*待人工核验[\s\S]*large\.txt[\s\S]*文件覆盖统计[\s\S]*限制说明/);
      assert.match(body, /40\.0%[\s\S]*USD 0\.005000/);
    }
  }
  assert.equal(readFileSync(second.latestMarkdownPath, 'utf8'), readFileSync(second.markdownPath, 'utf8'));
});

test('retention prunes only timestamped directories and replaces latest atomically per file', t => {
  const { sandbox, options } = fixture(t);
  const archive = (second: number) => save({ ...options, now: new Date(2025, 0, 2, 3, 4, second),
    result: { ...result, summary: String(second) }, maxRuns: 2 });
  const first = archive(1);
  const repoDir = dirname(first.dir);
  const previousLatest = lstatSync(first.latestJsonPath).ino;
  writeFileSync(join(repoDir, 'keep.txt'), 'keep');
  const symlinkName = '2020-01-01_000000__link';
  symlinkSync(sandbox, join(repoDir, symlinkName), 'junction');
  const second = archive(2);
  assert.notEqual(lstatSync(second.latestJsonPath).ino, previousLatest);
  const third = archive(3), fourth = archive(4);
  assert(!existsSync(first.dir) && !existsSync(second.dir));
  assert.deepEqual(readdirSync(repoDir).sort(), [basename(third.dir), basename(fourth.dir), 'latest.json', 'latest.md', 'keep.txt', symlinkName].sort());
  assert.equal(JSON.parse(readFileSync(fourth.latestJsonPath, 'utf8')).summary, '4');
});

test('preflight recognizes system temp aliases and archive refuses planted symlinks', t => {
  const { sandbox, repo, options } = fixture(t);
  assert.deepEqual(resolveReportRoot(options.root, { KWCR_REPORT_DIR: 'ignored' }), { root: options.root, explicit: true });
  assert.deepEqual(resolveReportRoot(undefined, { KWCR_REPORT_DIR: `  ${options.root}  ` }), { root: options.root, explicit: true });
  assert.equal(validateReportRoot(options, options.protectedDirs), 'ok');
  const alias = join(sandbox, 'alias');
  symlinkSync(sandbox, alias, 'junction');
  assert.equal(validateReportRoot({ root: join(alias, 'child'), explicit: false }, options.protectedDirs), 'skip');
  const first = save(options);
  rmSync(first.latestJsonPath);
  const index = join(repo.root, '.git', 'index');
  const before = hash(readFileSync(index));
  symlinkSync(index, first.latestJsonPath);
  assert.throws(() => saveReviewReport(options), /symbolic links/);
  assert.match((saveReviewReport({ ...options, explicit: false }) as { warning?: string }).warning ?? '', /symbolic links/);
  assert.equal(hash(readFileSync(index)), before);
  assert.deepEqual(readdirSync(dirname(first.dir)).sort(), [basename(first.dir), 'latest.json', 'latest.md'].sort());
});

test('a protected repo directory collision fails before archive creation', t => {
  const { options } = fixture(t);
  const canonical = realpathSync.native(options.repoRoot);
  const collision = join(options.root, basename(canonical).slice(1) + '-' + hash(canonical).slice(0, 6));
  mkdirSync(collision, { recursive: true, mode: 0o700 });
  assert.equal(validateReportRoot(options, [collision]), 'ok');
  assert.throws(() => saveReviewReport({ ...options, protectedDirs: [collision] }), /outside the reviewed worktree/);
  assert.deepEqual(readdirSync(collision), []);
});

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const noNetwork = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => process.exit(99)');
function cli(cwd: string, home: string, args: string[], reportDir?: string) {
  return spawnSync(process.execPath, ['--import', noNetwork, bin, ...args], {
    cwd, encoding: 'utf8', env: { ...fixtureEnvironment(home), DEEPSEEK_API_KEY: apiKey, KWCR_REPORT_DIR: reportDir },
  });
}

test('CLI rejects protected paths, linked Git common directories and conflicting flags before touching the model', t => {
  const { sandbox, home, repo } = fixture(t, true);
  const alias = join(sandbox, 'alias');
  const gitDir = join(repo.root, '.git');
  symlinkSync(sandbox, alias, 'junction');
  const worktree = join(sandbox, 'linked');
  repo.git(['worktree', 'add', '--detach', worktree, repo.head]);
  writeFileSync(join(worktree, 'example.ts'), 'export const value = 3;\n');
  const index = join(gitDir, 'index');
  const before = hash(readFileSync(index));
  for (const [cwd, path, error] of [
    [repo.root, join(repo.root, 'output'), /outside the reviewed worktree/],
    [repo.root, join(gitDir, 'output'), /outside the reviewed worktree/],
    [worktree, join(gitDir, 'output'), /outside the reviewed worktree/],
    [repo.root, alias, /symbolic links/],
    [repo.root, join(alias, 'output'), /symbolic links/],
  ] as const) {
    const run = cli(cwd, home, ['check', '--working', '--json', '--out', path]);
    assert.equal(run.status, 3, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(JSON.parse(run.stderr).message, error);
    assert(!existsSync(path) || path === alias);
  }
  const envProtected = cli(repo.root, home, ['check', '--staged', '--json'], join(repo.root, 'output'));
  assert.equal(envProtected.status, 3);
  assert.match(envProtected.stderr, /outside the reviewed worktree/);
  const conflict = cli(repo.root, home, ['check', '--out', alias, '--no-save']);
  assert.equal(conflict.status, 3);
  assert.match(conflict.stderr, /Cannot combine --out and --no-save/);
  assert.equal(hash(readFileSync(index)), before);
  assert(!existsSync(join(home, '.kwcr')));
});

test('CLI rejects unsafe roots and blank --out values before the first model call', t => {
  const { repo, home, options } = fixture(t, true);
  if (!windows) {
    mkdirSync(options.root);
    chmodSync(options.root, 0o777);
    assert.throws(() => validateReportRoot(options, options.protectedDirs), /safe directories/);
    const unsafe = cli(repo.root, home, ['check', '--staged', '--json', '--out', options.root]);
    assert.equal(unsafe.status, 3, unsafe.stderr);
    assert.equal(unsafe.stdout, '');
    assert.match(JSON.parse(unsafe.stderr).message, /safe directories/);
  } else mkdirSync(options.root);
  const fallback = join(home, 'env-reports');
  for (const out of ['', '   ']) {
    assert.throws(() => resolveReportRoot(out), /Invalid --out/);
    assert.throws(() => resolveReportRoot(out, { KWCR_REPORT_DIR: fallback }), /Invalid --out/);
    const invalid = cli(repo.root, home, ['check', '--staged', '--json', '--out', out], fallback);
    assert.equal(invalid.status, 3, invalid.stderr);
    assert.equal(invalid.stdout, '');
    assert.equal(JSON.parse(invalid.stderr).message, 'Invalid --out');
  }
  assert.deepEqual(readdirSync(options.root), []);
  assert.deepEqual(readdirSync(home), []);
  assert(!existsSync(join(repo.root, '   ')));
});

test('CLI accepts a pre-existing 0755 root and writes owner-only reports in default and explicit modes', t => {
  const { repo, home, options } = fixture(t);
  const defaultRoot = join(home, '.kwcr', 'reports');
  for (const [root, args] of [[defaultRoot, []], [options.root, ['--out', `  ${options.root}  `]]] as const) {
    mkdirSync(root, { recursive: true, mode: 0o755 });
    chmodSync(root, 0o755);
    assert.equal(validateReportRoot({ root, explicit: args.length > 0 }, options.protectedDirs), 'ok');
    const run = cli(repo.root, home, ['check', '--staged', '--json', ...args]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    const [repoName] = readdirSync(root);
    const repoDir = join(root, repoName);
    const [batch] = readdirSync(repoDir).filter(name => name.includes('__'));
    const runDir = join(repoDir, batch);
    if (!windows) assert.equal(lstatSync(root).mode & 0o777, 0o755);
    if (!windows) for (const dir of [repoDir, runDir]) assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    for (const path of [join(repoDir, 'latest.json'), join(runDir, 'report.json'), join(repoDir, 'latest.md'), join(runDir, 'report.md')]) {
      if (!windows) assert.equal(lstatSync(path).mode & 0o777, 0o600);
      if (path.endsWith('.json')) assert.equal(readFileSync(path, 'utf8'), run.stdout);
    }
  }
});

test('CLI default archive preserves pure JSON, and HOME in repo, no-save, eval, help and version skip writes', t => {
  const { sandbox, home, repo, options } = fixture(t);
  const index = join(repo.root, '.git', 'index');
  const before = hash(readFileSync(index));
  const run = cli(repo.root, home, ['check', '--staged', '--json']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(Object.keys(JSON.parse(run.stdout)).length, 9);
  const root = join(home, '.kwcr', 'reports');
  const [repoName] = readdirSync(root);
  const repoDir = join(root, repoName);
  const [batch] = readdirSync(repoDir).filter(name => name.includes('__'));
  for (const path of [join(repoDir, 'latest.json'), join(repoDir, batch, 'report.json')]) assert.equal(readFileSync(path, 'utf8'), run.stdout);
  const human = cli(repo.root, home, ['check', '--staged']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /报告已保存 ~\/\.kwcr[/\\]reports[/\\]/);
  const skipped = cli(repo.root, repo.root, ['check', '--staged', '--json']);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(skipped.stdout, run.stdout);
  assert(!existsSync(join(repo.root, '.kwcr')));
  for (const args of [['check', '--no-save'], ['--help'], ['check', '--help'], ['-v'], ['--version']]) {
    const call = cli(sandbox, home, args[0] === 'check' && args[1] === '--no-save' ? [...args, '--repo', repo.root] : args, options.root);
    assert.equal(call.status, 0, call.stderr);
    assert(!existsSync(options.root));
  }
  assert.equal(hash(readFileSync(index)), before);
});

test('CLI preserves a completed review on default write failure and reports explicit failure', { skip: windows }, t => {
  const { home, repo, options } = fixture(t);
  const reportRoot = join(home, '.kwcr', 'reports');
  const repoDir = join(reportRoot, basename(dirname(save(options).dir)));
  mkdirSync(repoDir, { recursive: true, mode: 0o755 });
  chmodSync(repoDir, 0o755);

  for (const json of [false, true]) {
    const fallback = cli(repo.root, home, ['check', '--staged', ...(json ? ['--json'] : [])]);
    assert.equal(fallback.status, 0, fallback.stderr);
    if (json) assert.equal(JSON.parse(fallback.stdout).status, 'COMPLETE');
    else assert.match(fallback.stdout, /COMPLETE/);
    assert.match(fallback.stderr, /mode 0700/);
  }
  const explicit = cli(repo.root, home, ['check', '--staged', '--json', '--out', reportRoot]);
  assert.equal(explicit.status, 3);
  assert.equal(JSON.parse(explicit.stdout).exitCode, 0);
  assert.match(JSON.parse(explicit.stderr).message, /mode 0700/);
  assert.deepEqual(readdirSync(repoDir), []);
});

test('terminal and archive use the billed currency and matching precision', () => {
  for (const [cny, usd, unknownBilling, expected] of [
    [0.2534, null, false, '¥0.2534'],
    [0.005, null, false, '¥0.0050'],
    [0.000029, null, false, '¥0.000029'],
    [0.0001, null, false, '¥0.0001'],
    [0, null, false, '¥0.0000'],
    [null, 0.005, false, 'USD 0.005000'],
    [0.005, null, true, '未知'],
    [null, null, false, '未知'],
  ] as const) {
    const billed = { ...result, usage: { ...result.usage, estimatedCostCny: cny, estimatedCostUsd: usd, unknownBilling } };
    const markdown = formatArchiveMarkdown(billed, {
      repo: 'sample', mode: 'range', target: 'HEAD', model: 'stub', now: new Date(0), verdict: 'complete', elapsedMs: 0,
    }, apiKey);
    assert(formatReport(billed, 0, false, apiKey).includes('估算费用 ' + expected));
    assert(markdown.includes('| 估算费用 | ' + expected + ' |'));
  }
});
