import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture } from '../eval/fixture.js';
import { saveReviewReport } from '../src/archive.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { coverageLabels, formatReport, SCHEMA_VERSION } from '../src/report.js';
import { secrets } from '../src/security/guard.js';
import { categories, type Finding, type ReviewResult } from '../src/types.js';

type Schema = Record<string, any>;

function validate(schema: Schema, value: unknown, root: Schema = schema): boolean {
  if (schema.$ref) {
    const name = String(schema.$ref).replace(/^#\/\$defs\//, '');
    return validate(root.$defs?.[name], value, root);
  }
  if ('const' in schema && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((t: string) => t === 'null' ? value === null
      : t === 'array' ? Array.isArray(value)
      : t === 'integer' ? Number.isInteger(value)
      : t === 'object' ? !!value && typeof value === 'object' && !Array.isArray(value)
      : typeof value === t);
    if (!ok) return false;
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in obj)) return false;
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in obj && !validate(sub as Schema, obj[key], root)) return false;
    }
  }
  if (Array.isArray(value) && schema.items) return value.every(item => validate(schema.items as Schema, item, root));
  return true;
}

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Schema;
const reportSchema = readJson('../schema/kwcr-report.schema.json');
const errorSchema = readJson('../schema/kwcr-error.schema.json');

test('report JSON contract matches schema, code constants and actual CLI output', t => {
  const repo = initializeFixture({ base: { a: 'same\n' }, head: { a: 'same\n' } });
  t.after(repo.cleanup);
  const mode = { cwd: repo.root, encoding: 'utf8' as const, env: { ...fixtureEnvironment(repo.root) } };
  const run = spawnSync(process.execPath, [bin, 'check', '--staged', '--json'], mode);
  assert.equal(run.status, 0, run.stderr);
  const actual = JSON.parse(run.stdout);
  assert.deepEqual([...reportSchema.required, 'meta'].sort(), Object.keys(actual).sort());
  assert.equal(reportSchema.$id, 'kwcr-report.schema.json');
  assert.match(String(reportSchema.$schema), /draft\/2020-12/);
  assert.equal(reportSchema.properties.schemaVersion.const, SCHEMA_VERSION);
  assert.equal(actual.schemaVersion, SCHEMA_VERSION);
  const findingSchema = reportSchema.$defs.finding.properties;
  assert.deepEqual([...findingSchema.category.enum].sort(), [...categories].sort());
  const coverageEnum = reportSchema.$defs.fileCoverage.properties.status.enum;
  assert.deepEqual([...coverageEnum].sort(), Object.keys(coverageLabels).sort());
  assert.deepEqual(reportSchema.$defs.finding.properties.triggerAnchor.$ref, '#/$defs/codeAnchor');
  assert.deepEqual(reportSchema.$defs.usage.properties.estimatedCostUsd.type, ['number', 'null']);
  assert.deepEqual(reportSchema.$defs.usage.properties.estimatedCostCny.type, ['number', 'null']);
  assert.equal(validate(reportSchema, actual), true);
  assert.equal(actual.usage.estimatedCostCny, null);
  actual.usage.estimatedCostCny = 0.005;
  assert.equal(validate(reportSchema, actual), true);
  delete actual.usage.estimatedCostCny;
  assert.equal(validate(reportSchema, actual), true);

  const failed = spawnSync(process.execPath, [bin, 'check', '--repo', join(repo.root, 'missing'), '--json'], mode);
  assert.equal(failed.status, 3);
  const failure = JSON.parse(failed.stderr);
  assert.equal(failure.schemaVersion, SCHEMA_VERSION);
  assert.equal(errorSchema.properties.schemaVersion.const, SCHEMA_VERSION);
  assert.equal(validate(errorSchema, failure), true);
});

test('schema validates a finding report and rejects missing fields or invalid enums', t => {
  const anchor = { path: 'a.ts', side: 'head' as const, startLine: 1, endLine: 1, code: 'x' };
  const finding: Finding = {
    id: 'f-1', symbolOrKey: 'fn', severity: 'P1', status: 'verified', attribution: 'introduced',
    category: categories[0], triggerAnchor: anchor, impactAnchor: { ...anchor, endLine: 3 },
    change: 'c', trigger: 't', impact: 'i', regression: 'r', evidenceIds: ['e-1'],
    guardCheck: { checked: true, evidenceIds: ['e-1'], note: 'n' }, title: 'title', recommendation: 'fix',
  };
  const result: ReviewResult = {
    status: 'COMPLETE', exitCode: 1, findings: [finding], summary: 'summary',
    coverage: [{ path: 'a.ts', status: 'skipped_generated' }], limitations: ['limit'],
    usage: { ...emptyUsage(), promptTokens: 10, estimatedCostUsd: 0.01 },
  };
  const report = JSON.parse(formatReport(result, 0, true));
  assert.equal(report.schemaVersion, SCHEMA_VERSION);
  assert.equal(validate(reportSchema, report), true);
  const root = mkdtempSync(join(tmpdir(), 'report-schema-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  mkdirSync(repoRoot, { mode: 0o700 });
  const archived = saveReviewReport({ root: join(root, 'reports'), explicit: true, repoRoot,
    targetLabel: 'main', mode: 'staged', model: 'fixture-model', result, elapsedMs: 0, apiKey: '', protectedDirs: [] });
  assert(!('skipped' in archived));
  for (const path of [archived.jsonPath, archived.latestJsonPath]) {
    assert.equal(validate(reportSchema, JSON.parse(readFileSync(path, 'utf8'))), true);
  }

  assert.equal(validate(reportSchema, { ...report, futureOptionalField: true }), true);
  const missing = { ...report };
  delete missing.summary;
  assert.equal(validate(reportSchema, missing), false);
  const badCategory = { ...report, findings: [{ ...finding, category: 'not_a_category' }] };
  assert.equal(validate(reportSchema, badCategory), false);
  const badCoverage = { ...report, coverage: [{ path: 'a.ts', status: 'unknown' }] };
  assert.equal(validate(reportSchema, badCoverage), false);
});

const readmes = ['README.md', 'README.zh-CN.md'];

function checkReleaseDocs(file: string, text: string) {
  const boundary = file === 'README.md' ? 'What KWCR does NOT do' : 'KWCR 明确不做什么';
  const intro = text.split(/^## /m);
  assert(intro[1]?.startsWith(boundary), file);
  assert.equal(intro[1].match(/^\|/gm)?.length, 7, file);
  const demo = intro[0].match(/^```console\n([\s\S]*?)\n```/m)?.[1];
  assert(demo, file);
  assert(demo.startsWith('$ kwcr check --commit 95df1894b5 --fail-on p1 --lang en --no-save\n'), file);
  assert.match(demo, /COMPLETE, exit code 1:/, file);
  assert.match(demo, /\[P1\] Empty query option added to generated MongoDB connection string \(Introduced\)/, file);
  const path = 'module/spring-boot-mongodb/src/main/java/org/springframework/boot/mongodb/autoconfigure/PropertiesMongoConnectionDetails.java';
  assert(demo.includes(`Trigger anchor  ${path}:111 (head)\n    Impact anchor  ${path}:73-78 (head)`), file);
  assert.match(demo, /Regression  .+\n    Recommendation  .+/, file);
  assert.match(demo, /Reviewed 2\/2 files · 60\.52s elapsed · Cache hit rate 84\.8% · Estimated cost ¥0\.1994$/, file);
  assert.doesNotMatch(text, /scripted model response|模型回复由脚本提供/);
  for (const fact of [
    'Git `>=2.45`', '--no-lazy-fetch', 'Node.js `>=20.19.0`', '--lang en|zh', 'KWCR_LANG',
    'V8.1', '5,401', 'Core Engine 3,237 · Delivery 1,339 · Frozen UI 825', 'R01–R21',
    'npm run test:invariants', 'git merge-base "$BASE_SHA" "$HEAD_SHA"', 'github/codeql-action/upload-sarif@v4',
    '209/210', 'rereview-07', '¥4.85 + ¥1.26 + ¥0.50 = ¥6.61', '0/36 = 0.0%', '¥0.009–0.012',
    'V8.0', '86.5%', '¥2.53', '¥2.54',
  ]) assert(text.includes(fact), `${file}: ${fact}`);
  // Compare the numeric cells independently of translated labels and Markdown emphasis.
  const rows = text.match(/^\| \*\*(?:Holdout 36|Dev 24|Re-review 10)\*\*.*$/gm) ?? [];
  assert.deepEqual(rows.map(row => row.split('|').slice(2, -1).map(cell =>
    cell.match(/[\d.]+%?|¥[\d.]+/g)?.join(' '))), [
    ['108 108 100%', '98.7% 96.2%', '0%', '0', '99.1% 97.2%', '98.7% 96.2%', '98.7% 96.2%', '¥4.85'],
    ['72 72 100%', '100%', '0%', '0', '87.5% 83.3%', '81.7% 76.5%', '83.3% 81.3%', '¥1.26'],
    ['29 30 96.7%', '96.3%', '0%', '0', '93.3% 90.0%', '92.3%', '100.0% 100%', '¥0.50'],
  ], file);
  assert.match(text, /28 (?:TypeScript files|个 TypeScript 文件)/, file);
  assert.match(text, /265 (?:tests passed|项测试全部通过)/, file);
  assert.match(text, /47 (?:offline invariants|项离线不变量)/, file);
  assert.match(text, /47 (?:deterministic|项确定性).*R01–R21/, file);
  assert.match(text, /`openai`.*`anthropic`.*`localhost`.*`127\.0\.0\.1`.*`\[::1\]`/, file);
  assert.match(text, /40 (?:files|个文件)/, file);
  const size = text.match(/\d+\.\d+ kB/)?.[0];
  assert.equal(size, '120.7 kB', file);
  return { demo, size };
}

test('templates and README document the action gate, exit codes and no-argument warning', () => {
  const files = [...readmes, 'templates/AGENTS.md', 'templates/CLAUDE.md', 'templates/skills/kwcr-review/SKILL.md'];
  const releases = [];
  for (const file of files) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    assert(text.includes('kwcr check --working --json'), file);
    if (file === 'README.md') {
      assert.match(text, /(?:never|do not) run bare `?kwcr`?/i, file);
    } else {
      assert(text.includes('不要运行不带参数的 kwcr'), file);
    }
    assert.match(text, /exit code|Exit|退出码/i, file);
    for (const code of ['0', '1', '2', '3']) assert.match(text, new RegExp(`\\b${code}\\b`), `${file}: ${code}`);
    assert.match(text, /schemaVersion/, file);
    assert.match(text, /DEEPSEEK_API_KEY/, file);
    if (readmes.includes(file)) {
      releases.push(checkReleaseDocs(file, text));
      const exits = Array.from(text.matchAll(/^\|[ \t]*`?([0-3])`?[ \t]*\|/gm), match => match[1]);
      assert.deepEqual([...new Set(exits)].sort(), ['0', '1', '2', '3'], file);
      assert.match(text, /KWCR_PROVIDER/, file);
      assert.match(text, /--lang\b/, file);
    }
  }
  assert.deepEqual(releases[0], releases[1]);
  const skill = readFileSync(new URL('../templates/skills/kwcr-review/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /^---\nname: kwcr-review\ndescription: .+\n---/);
});

function markdownAnchors(markdown: string): Set<string> {
  const anchors = new Set(Array.from(markdown.matchAll(/<a\s+id=["']([^"']+)["']/gi), match => match[1]));
  const slugs = new Set<string>();
  for (const [, title] of markdown.matchAll(/^#{1,6}[ \t]+(.+)$/gm)) {
    // Preserve non-Latin letters and number duplicate headings in document order.
    const base = title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
    let slug = base;
    for (let i = 1; slugs.has(slug); i++) slug = `${base}-${i}`;
    slugs.add(slug);
    anchors.add(slug);
  }
  return anchors;
}

test('both READMEs link to existing relative files, explicit anchors and heading slugs', () => {
  const markdown = (url: URL) => readFileSync(url, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*\r?$/gm, '');
  for (const file of readmes) {
    const page = new URL(`../${file}`, import.meta.url);
    const text = markdown(page);
    const anchors = markdownAnchors(text);
    for (const [, href] of text.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
      const target = new URL(href, page);
      const message = `${file}: broken link ${href}`;
      assert(statSync(target, { throwIfNoEntry: false })?.isFile(), message);
      if (target.hash) {
        const ids = target.pathname === page.pathname ? anchors : markdownAnchors(markdown(target));
        assert(ids.has(decodeURIComponent(target.hash.slice(1))), message);
      }
    }
  }
});

test('Release files and repository sources contain no literal credentials or local service ports', () => {
  const project = fileURLToPath(new URL('..', import.meta.url));
  const filesDir = (dir: string): string[] => readdirSync(dir, { recursive: true }).flatMap(entry => {
    const full = join(dir, String(entry));
    return statSync(full).isDirectory() ? [] : [full];
  });
  const files = ['README.md', 'README.zh-CN.md', 'LICENSE', 'package.json', 'bin/kwcr.mjs'].map(file => join(project, file));
  for (const dir of ['dist', 'schema', 'templates']) files.push(...filesDir(join(project, dir)));
  assert(!readFileSync(join(project, 'bin/kwcr.mjs')).includes(13));
  assert(files.length >= 6);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert(!/\/Users\/|\/home\/|\/private\/(?:tmp|var)\/|[A-Z]:[\\/]+Users[\\/]/i.test(text), file);
    assert.equal(secrets(text).length, 0, file);
    assert(!/\bsk-[A-Za-z0-9_-]{16,}\b/.test(text), file);
  }
  for (const dir of ['src', 'tests', 'scripts', 'eval', '.github']) files.push(...filesDir(join(project, dir)));
  for (const file of files) {
    const path = relative(project, file).split(sep).join('/');
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /(?:localhost|127\.0\.0\.1|\[::1\]):\d+\b/i, path);
    for (const [i, line] of text.split(/\r?\n/).entries()) assert.equal(secrets(line, path).length, 0, `${path}:${i + 1}`);
  }
});

test('V4 report vocabulary, physical budgets and frozen UI bytes', () => {
  assert.equal(SCHEMA_VERSION, '1.4');
  assert.equal(new Set(categories).size, 11);
  assert.deepEqual(categories.slice(-3), ['logic_null_bounds', 'contract_ref_break', 'lifecycle_state_bug']);
  for (const [file, digest] of Object.entries({
    interactive: 'bd638716ee647b4eb1602834524d3d489cda95c9771d5d025ed3ed3d8a0eb0b2',
    ui: 'e0d76074485781c4d8a74eaba594ee68ee01e48f8e8bd0428da6a944b8747f2c',
    terminal: 'b74ec51a04dfddfb9d19663db0f125561c54c2949afeaf371d0097a4f296d9fc',
    'review/prompt': 'e957c302e257a7da96ec7240268c309f3d8e1ae0489d0ef090863918caf5c43b',
  })) {
    const bytes = readFileSync(new URL(`../src/${file}.ts`, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
  }
  const run = spawnSync(process.execPath, ['scripts/check-budget.mjs'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Core Engine: 3237 \/ 3300 physical lines\nDelivery: 1339 \/ 1500 physical lines\nFrozen UI: 825 \/ 860 physical lines\nTotal: 5401 \/ 5800 physical lines/);
});

test('package manifest and license declare the npm release contract', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'kwcr');
  assert.equal(pkg.version, '1.0.0');
  assert.equal(pkg.license, 'MIT');
  assert.notEqual(pkg.private, true);
  assert.equal(pkg.engines.node, '>=20.19.0');
  assert.deepEqual(Object.keys(pkg.dependencies), ['zod']);
  assert.equal(pkg.scripts['test:invariants'], 'node --import tsx --test tests/redblue-invariants.test.ts');
  assert(statSync(new URL('../tests/redblue-invariants.test.ts', import.meta.url)).isFile());
  for (const file of ['dist/', 'bin/', 'LICENSE', 'README.md', 'README.zh-CN.md', 'schema/', 'templates/']) {
    assert(pkg.files.includes(file), file);
  }
  assert(statSync(new URL('../LICENSE', import.meta.url)).isFile());
});

test('CI templates preserve review verdicts, safe triggers, and checkout history', () => {
  const template = (name: string) => readFileSync(new URL(`../templates/${name}-kwcr.yml`, import.meta.url), 'utf8');
  const github = template('github-action'), gitlab = template('gitlab-ci');
  assert.match(github, /^on: \[pull_request\]$/m);
  assert.match(github, /# Never use pull_request_target/);
  const executable = (text: string) => text.replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(executable(github), /pull_request_target/);
  assert.match(github, /contents: read\s+security-events: write/);
  assert.match(github, /fetch-depth: 0/);
  assert.match(github, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(github, /HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(executable(github), /MERGE_BASE=\$\(git merge-base "\$BASE_SHA" "\$HEAD_SHA"\)/);
  assert.match(executable(github), /--range "\$\{MERGE_BASE\}\.\.\$\{HEAD_SHA\}"/);
  assert.match(github, /# .*source snippets.*cache visibility/i);
  assert.match(github, /actions\/cache@v4[\s\S]*~\/\.kwcr\/reports/);
  assert.match(executable(github), /if \[ "\$KWCR_EXIT" -ne 3 \] && \[ -s kwcr\.sarif \]; then\s+mv kwcr\.sarif "\$GITHUB_WORKSPACE\/kwcr\.sarif"\s+fi/);
  assert.match(executable(github), /actions\/cache\/save@v4\s+if: always\(\) && env\.KWCR_EXIT == '1'$/m);
  assert.match(github, /upload-sarif@v4\s+if: always\(\) && hashFiles\('kwcr\.sarif'\) != ''/);
  assert.match(gitlab, /CI_PIPELINE_SOURCE == "merge_request_event"/);
  assert.match(gitlab, /GIT_DEPTH: '0'/);
  assert.match(gitlab, /KWCR_REPORT_DIR="\$KWCR_TMP\/reports"/);
  assert.match(gitlab, /artifacts:\s+when: always\s+paths:\s+- kwcr-report\.json/);
  for (const text of [github, gitlab]) {
    assert.match(text, /npx --yes kwcr@1\.0\.0 check --range .* --lang en --previous auto/);
    assert.match(text, /\|\| KWCR_EXIT=\$\?/);
    assert.match(text, /exit "\$KWCR_EXIT"/);
  }
});
