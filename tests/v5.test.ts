import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture, synthetic } from '../eval/fixture.js';
import { grade, type Gold } from '../eval/grader.js';
import { allowsKeyless, configuredModel, loadConfig } from '../src/config.js';
import { emptyUsage, fetchBalance } from '../src/llm/deepseek.js';
import { anthropicClient, openaiClient } from '../src/llm/providers.js';
import { applySuppression, formatDiagnostics, loadBaselineIds, prepareReviewInputs } from '../src/policy.js';
import { hot, renderDiff } from '../src/repo/diff.js';
import { createSource } from '../src/repo/view.js';
import { formatArchiveMarkdown, formatReport, SCHEMA_VERSION } from '../src/report.js';
import { evidenceFor, review, riskTier } from '../src/review/loop.js';
import { closeInstruction } from '../src/review/prompt.js';
import { deltaEstimate } from '../src/review/protocol.js';
import { executeShardedReview, planShards, shardedReview, sizeCheckedDiffs } from '../src/review/shard.js';
import { covers, definitions, type Draft } from '../src/review/tools.js';
import { fingerprintId } from '../src/review/verify.js';
import { categories, type CanonicalMessage, type FileDiff, type ModelClient, type StopReason, type ToolCall } from '../src/types.js';

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const call = (id: string, name: string, args: unknown): ToolCall => ({ id, name, arguments: JSON.stringify(args) });
const submit = (findings: Draft[] = [], summary = '完成分片审查', id = 'submit') =>
  call(id, 'submit_review', { findings, summary });
const reply = (toolCalls: ToolCall[] = [], stopReason: StopReason = 'tool_calls') => ({
  usage: {
    ...emptyUsage(), requests: 1, promptTokens: 2000, cacheHitTokens: 1500,
    cacheMissTokens: 500, completionTokens: 100, reasoningTokens: 40, estimatedCostUsd: 0.001,
  },
  stopReason,
  message: { role: 'assistant' as const, content: null, reasoningContent: 'reasoning', toolCalls },
});

function sandboxDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'kwcr-v5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('1. sharded review splits 32-file >150KB multi-module diff, injects siblings, remaps S1-*/S2-* evidence, and handles --no-shard & PARTIAL', async t => {
  const filler = (tag: string) => Array.from({ length: 78 }, (_, i) =>
    `export const ${tag}_${i} = "${'module_payload_'.repeat(4)}${i}";`).join('\n');

  const base: Record<string, string> = {};
  const head: Record<string, string> = {
    'assets/logo.png': 'PNG\0BINARY',
    'migrations/001_alter_orders.sql': `ALTER TABLE orders DROP COLUMN legacy_flag;\n${Array.from({ length: 70 }, (_, i) => `-- migration_comment_${'x'.repeat(55)}_${i}`).join('\n')}\n`,
  };
  const groups = ['packages/auth', 'packages/billing', 'packages/orders', 'services/api'];
  let fileIndex = 0;
  for (const group of groups) {
    const count = group === 'services/api' ? 7 : 8;
    for (let j = 1; j <= count; j++) {
      fileIndex++;
      const path = group === 'services/api' && j === 1
        ? 'services/api/caller.ts'
        : `${group}/mod_${String(j).padStart(2, '0')}.ts`;
      base[path] = 'export const legacy = 1;\n';
      if (path === 'packages/auth/mod_01.ts') {
        head[path] = `export const leaked = "${synthetic.secret}";\n${filler(`mod_${j}`)}\n`;
      } else if (path === 'packages/auth/mod_02.ts') {
        head[path] = `export function verifyAdmin(inputValue: string) { return Boolean(inputValue); }\n${filler(`mod_${j}`)}\n`;
      } else if (path === 'services/api/caller.ts') {
        head[path] = `import { verifyAdmin } from "../../packages/auth/mod_02.js";\nexport const handleAdmin = (tok: string) => verifyAdmin(tok);\n${filler('api_caller')}\n`;
      } else if (path === 'packages/orders/mod_01.ts') {
        head[path] = `export const firstOrder = (items: string[]) => items[0].toUpperCase();\n${filler('orders_1')}\n`;
      } else {
        head[path] = `${filler(`g_${fileIndex}`)}\n`;
      }
    }
  }

  const repo = initializeFixture({ base, head });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const files = await source.diff();
  const checked = files.filter(f => f.status === 'checked');
  assert.equal(checked.length, 32);
  const totalBytes = checked.reduce((sum, f) => sum + Buffer.byteLength(renderDiff(f)), 0);
  assert(totalBytes > 150_000, `expected >150KB total rendered diff, got ${totalBytes}`);

  const planned = planShards(sizeCheckedDiffs(files).items);
  assert(planned.length >= 2);
  assert(planned[0].files.some(f => f.path === 'migrations/001_alter_orders.sql'), 'tier0 SQL file must be in shard 1');

  const duplicateDraft: Draft = {
    symbolOrKey: 'firstOrder', severity: 'P2', category: 'logic_null_bounds', attribution: 'introduced',
    triggerAnchor: { path: 'packages/orders/mod_01.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const firstOrder = (items: string[]) => items[0].toUpperCase();' },
    impactAnchor: { path: 'packages/orders/mod_01.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const firstOrder = (items: string[]) => items[0].toUpperCase();' },
    change: '空数组访问 items[0]', trigger: '传入空数组 []', impact: 'TypeError 崩溃',
    regression: '新增无判空下标访问', evidenceIds: ['D1'],
    guardCheck: { checked: false, evidenceIds: [], note: '局部空边界' },
    title: '空数组越界访问', recommendation: '判空 items.length',
  };

  let inFlight = 0, maxInFlight = 0, entered = 0;
  let releaseBarrier!: () => void;
  const twoEntryBarrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
  const siblingHeaders: string[] = [];
  const authTurnByShard = new Map<string, number>();

  const model: ModelClient = {
    async complete(messages, _tools, _signal, _output, attempts) {
      assert(attempts! >= 3 && attempts! <= 5);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const order = ++entered;
      if (order === 1) {
        await twoEntryBarrier;
      } else if (order === 2) {
        releaseBarrier();
      }
      try {
        const userText = messages[1]?.content ?? '';
        const match = /<UNTRUSTED-[0-9a-f]+>\n([\s\S]*)\n<\/UNTRUSTED-[0-9a-f]+>/.exec(userText);
        assert(match);
        const payload = JSON.parse(match[1]) as { initial: { path: string; evidenceId: string }[]; siblingPaths: string[] };
        if (payload.siblingPaths.length) siblingHeaders.push(userText);
        const authDiff = payload.initial.find(item => item.path === 'packages/auth/mod_02.ts');
        const orderDiff = payload.initial.find(item => item.path === 'packages/orders/mod_01.ts');

        if (authDiff) {
          const step = (authTurnByShard.get('auth') ?? 0) + 1;
          authTurnByShard.set('auth', step);
          // Verify sibling list mentions services/api/caller.ts when caller.ts is in another shard.
          if (!payload.initial.some(item => item.path === 'services/api/caller.ts')) {
            assert(payload.siblingPaths.includes('services/api/caller.ts'));
          }
          if (step === 1) {
            return reply([call('read-caller', 'read_file', { path: 'services/api/caller.ts', side: 'head', startLine: 1, endLine: 2 })]);
          }
          const callerId = JSON.parse(messages.find(m => m.toolCallId === 'read-caller')!.content!.split('\n')[1]).evidenceId;
          const authDraft: Draft = {
            symbolOrKey: 'verifyAdmin', severity: 'P0', category: 'security_auth_injection', attribution: 'introduced',
            triggerAnchor: { path: 'packages/auth/mod_02.ts', side: 'head', startLine: 1, endLine: 1, code: 'export function verifyAdmin(inputValue: string) { return Boolean(inputValue); }' },
            impactAnchor: { path: 'services/api/caller.ts', side: 'head', startLine: 2, endLine: 2, code: 'export const handleAdmin = (tok: string) => verifyAdmin(tok);' },
            change: 'verifyAdmin 仅判断非空字符串而未验签', trigger: '任意非空 token 请求管理接口',
            impact: '攻击者绕过管理员鉴权', regression: '新增无签名校验的鉴权函数被 handleAdmin 调用',
            evidenceIds: [authDiff.evidenceId, callerId],
            guardCheck: { checked: true, evidenceIds: [callerId], note: '核查调用方 handleAdmin 无额外鉴权中间件' },
            title: '管理员令牌未验签导致鉴权绕过', recommendation: '校验签名与管理员角色声明',
          };
          return reply([submit([authDraft], '鉴权分片审查完成')]);
        }

        if (orderDiff) {
          const draft = { ...duplicateDraft, evidenceIds: [orderDiff.evidenceId] };
          return reply([submit([draft, draft], '订单分片审查完成')]);
        }

        return reply([submit([], '分片无问题')]);
      } finally {
        inFlight--;
      }
    },
  };

  const result = await review(source, model, { maxTokens: 1_000_000 });
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
  assert.equal(result.exitCode, 1);
  assert(result.shards !== undefined && result.shards >= 2);
  assert.equal(maxInFlight, 2);
  assert(siblingHeaders.length >= result.shards);
  assert.equal(result.coverage.length, 33);
  assert.deepEqual(result.coverage.map(c => c.path), files.map(f => f.path));

  // 1 local secret_leak + 1 cross-shard auth P0 + 1 deduplicated orders P2 = 3 findings.
  assert.equal(result.findings.filter(f => f.category === 'secret_leak').length, 1);
  assert.equal(result.findings.length, 3);
  assert.equal(result.usage.requests, result.shards + 1);
  assert.equal(result.usage.promptTokens, (result.shards + 1) * 2000);

  const ledger = evidenceFor(result);
  for (const finding of result.findings) {
    assert.equal(finding.status, 'verified');
    assert(finding.evidenceIds.every(id => ledger.has(id)));
    assert(covers(ledger, finding.evidenceIds, finding.triggerAnchor));
    assert(covers(ledger, finding.evidenceIds, finding.impactAnchor));
    if (finding.category !== 'secret_leak') {
      assert(finding.evidenceIds.every(id => /^S\d+-/.test(id)));
      assert(finding.guardCheck.evidenceIds.every(id => /^S\d+-/.test(id) && ledger.has(id)));
    }
  }

  const authFinding = result.findings.find(f => f.category === 'security_auth_injection')!;
  const gold: Gold = {
    group: 'business',
    findings: [{
      category: 'security_auth_injection', severity: 'P0',
      trigger: { path: 'packages/auth/mod_02.ts', side: 'head', startLine: 1, endLine: 1 },
      impact: { path: 'services/api/caller.ts', side: 'head', startLine: 2, endLine: 2 },
      requiredRootCauseTerms: [['鉴权', '绕过']], forbiddenPreExistingOnly: true,
    }],
  };
  const graded = await grade({ ...result, findings: [authFinding] }, gold, ledger);
  assert.equal(graded.passed, true);
  assert.equal(graded.verifierPassRate, 1);

  // --no-shard (shard: false) runs a single loop with no shards field.
  let singleLoopCalls = 0;
  const unsharded = await review(source, {
    async complete() { singleLoopCalls++; return reply([submit()]); },
  }, { shard: false, maxTokens: 400_000 });
  assert.equal(singleLoopCalls, 1);
  assert.equal(unsharded.shards, undefined);

  // A single PARTIAL shard propagates PARTIAL (exitCode 2) to the merged result.
  let shardCall = 0;
  const partialPropagated = await review(source, {
    async complete() {
      return ++shardCall <= 2 ? reply([], 'stop') : reply([submit()]);
    },
  }, { maxSteps: 1 });
  assert.equal(partialPropagated.status, 'PARTIAL');
  assert.equal(partialPropagated.exitCode, 2);

  // Explicit shardedReview on <=1 shard falls back cleanly to single loop.
  const tinyRepo = initializeFixture({ base: { 'a.ts': 'export const a = 1;\n' }, head: { 'a.ts': 'export const a = 2;\n' } });
  t.after(tinyRepo.cleanup);
  const tinyResult = await shardedReview(await createSource(tinyRepo.root, { mode: 'staged' }), {
    async complete() { return reply([submit()]); },
  }, {});
  assert.equal(tinyResult.status, 'COMPLETE');
  assert.equal(tinyResult.shards, undefined);

  // 5-file (>140KB total diff, 5 files) automatically triggers sharded review and remaps S1-*/S2-* evidence.
  const fivePaths = ['pkg/a/one.ts', 'pkg/b/two.ts', 'pkg/c/three.ts', 'pkg/d/four.ts', 'pkg/e/five.ts'];
  const bigRows = Array.from({ length: 420 }, (_, i) => ({
    kind: '+' as const, head: i + 1, text: `export const entry_${i} = "${'chunk_data_'.repeat(6)}${i}";`,
  }));
  const fiveFileSource: import('../src/types.js').SourceView = {
    limitations: [],
    async diff() { return fivePaths.map(path => ({ path, status: 'checked' as const, deleted: false, lines: bigRows })); },
    async read(path) {
      assert(fivePaths.includes(path));
      return bigRows.map(r => r.text).join('\n');
    },
    async search() { return { matches: [], totalMatches: 0, truncated: false, searchedScope: { side: 'head' }, unavailablePaths: [] }; },
    async listFingerprintPaths() { return fivePaths; },
    async checkFreshness() { return true; },
  };
  assert(sizeCheckedDiffs(await fiveFileSource.diff()).totalBytes > 140_000);
  const fiveFileResult = await review(fiveFileSource, {
    async complete(messages) {
      const m = /<UNTRUSTED-[0-9a-f]+>\n([\s\S]*)\n<\/UNTRUSTED-[0-9a-f]+>/.exec(messages[1]?.content ?? '');
      const parsed = m ? JSON.parse(m[1]) as { initial: { path: string; evidenceId: string }[] } : { initial: [] };
      const target = parsed.initial.find(item => item.path === 'pkg/a/one.ts');
      if (!target) return reply([submit()]);
      return reply([submit([{
        symbolOrKey: 'entry_0', severity: 'P2', category: 'logic_null_bounds', attribution: 'introduced',
        triggerAnchor: { path: 'pkg/a/one.ts', side: 'head', startLine: 1, endLine: 1, code: bigRows[0].text },
        impactAnchor: { path: 'pkg/a/one.ts', side: 'head', startLine: 1, endLine: 1, code: bigRows[0].text },
        change: '新增常量定义', trigger: '加载模块', impact: '边界值回归', regression: '新增未校验项',
        evidenceIds: [target.evidenceId], guardCheck: { checked: false, evidenceIds: [], note: '局部检查' },
        title: '5文件超140KB自动分片发现项', recommendation: '补充校验',
      }])]);
    },
  }, {});
  assert.equal(fiveFileResult.status, 'COMPLETE');
  assert(fiveFileResult.shards !== undefined && fiveFileResult.shards >= 2);
  assert.equal(fiveFileResult.findings.length, 1);
  assert.equal(fiveFileResult.findings[0].status, 'verified');
  assert.match(fiveFileResult.findings[0].evidenceIds[0], /^S\d+-D\d+$/);
  assert(covers(evidenceFor(fiveFileResult), fiveFileResult.findings[0].evidenceIds, fiveFileResult.findings[0].triggerAnchor));
});

test('2. base .kwcr.json enforces exclude/rules/ignoreIds/failOn while untrusted head .kwcr.json is ignored and --config rejects symlinks', async t => {
  const dir = sandboxDir(t);
  const targetDraft: Draft = {
    symbolOrKey: 'calcFee', severity: 'P1', category: 'logic_null_bounds', attribution: 'introduced',
    triggerAnchor: { path: 'src/fee.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const calcFee = (x: number) => 100 / x;' },
    impactAnchor: { path: 'src/fee.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const calcFee = (x: number) => 100 / x;' },
    change: '新增除法', trigger: 'x 为 0', impact: '产生 Infinity', regression: '缺少零除保护',
    evidenceIds: ['D1'], guardCheck: { checked: false, evidenceIds: [], note: '局部检查' },
    title: '除零边界风险', recommendation: '检查 x !== 0',
  };
  const knownId = fingerprintId(targetDraft);

  const basePolicy = JSON.stringify({
    exclude: ['legacy/**', '**/*.gen.ts'],
    rules: ['All fee calculations must guard against zero denominators'],
    ignoreIds: [knownId],
    failOn: 'p1',
  });
  const repo = initializeFixture({
    base: {
      '.kwcr.json': basePolicy,
      'legacy/old.ts': 'export const old = 1;\n',
      'src/fee.ts': 'export const calcFee = () => 1;\n',
    },
    head: {
      '.kwcr.json': basePolicy,
      'legacy/old.ts': 'export const old = 2;\n',
      'src/schema.gen.ts': 'export const generated = true;\n',
      'src/fee.ts': 'export const calcFee = (x: number) => 100 / x;\n',
    },
  });
  t.after(repo.cleanup);

  const rawSource = await createSource(repo.root, { mode: 'staged' });
  const prepared = await prepareReviewInputs({ source: rawSource });
  assert.equal(prepared.failOn, 'p1');
  assert(prepared.ignoreIds.has(knownId));
  assert.match(prepared.context ?? '', /Repository review rules:\n- All fee calculations must guard against zero denominators/);

  let seenPrompt = '';
  const rawResult = await review(prepared.source, {
    async complete(messages) {
      seenPrompt = messages[1]?.content ?? '';
      return reply([submit([targetDraft])]);
    },
  }, { failOn: prepared.failOn, context: prepared.context });
  assert(!seenPrompt.includes('legacy/old.ts') && !seenPrompt.includes('src/schema.gen.ts'));
  assert(rawResult.limitations.includes('Excluded by policy: 2 file(s).'));
  assert.equal(rawResult.exitCode, 1);

  const suppressed = applySuppression(rawResult, prepared.ignoreIds, prepared.failOn);
  assert.equal(suppressed.exitCode, 0);
  assert.equal(suppressed.suppressedCount, 1);
  assert.equal(suppressed.findings.length, 0);

  // Untrusted head .kwcr.json trying to exclude src/** must be ignored.
  const poisonedRepo = initializeFixture({
    base: { 'src/auth.ts': 'export const check = () => true;\n' },
    head: {
      '.kwcr.json': JSON.stringify({ exclude: ['src/**'] }),
      'src/auth.ts': 'export const check = () => false;\n',
    },
  });
  t.after(poisonedRepo.cleanup);
  const poisonedInputs = await prepareReviewInputs({ source: await createSource(poisonedRepo.root, { mode: 'staged' }) });
  const poisonedDiff = await poisonedInputs.source.diff();
  assert(poisonedDiff.some(f => f.path === 'src/auth.ts'), 'head .kwcr.json must not exclude src/auth.ts');
  assert(poisonedInputs.source.limitations.includes('Head .kwcr.json ignored for safety; using base policy.'));

  // Explicit --config FILE works for a regular file and rejects symlinks with exit code 3.
  const realConfig = join(dir, 'custom.kwcr.json');
  const symlinkConfig = join(dir, 'link.kwcr.json');
  writeFileSync(realConfig, JSON.stringify({ exclude: ['src/auth.ts'] }));
  symlinkSync(realConfig, symlinkConfig);

  const explicitInputs = await prepareReviewInputs({
    source: await createSource(poisonedRepo.root, { mode: 'staged' }),
    configPath: realConfig,
  });
  assert(!(await explicitInputs.source.diff()).some(f => f.path === 'src/auth.ts'));
  assert(explicitInputs.source.limitations.includes('Excluded by policy: 1 file(s).'));
  assert(!explicitInputs.source.limitations.includes('Head .kwcr.json ignored for safety; using base policy.'));

  const symlinkRun = spawnSync(process.execPath, [bin, 'check', '--staged', '--config', symlinkConfig, '--json', '--no-save'], {
    cwd: poisonedRepo.root, encoding: 'utf8', env: { ...fixtureEnvironment(dir), DEEPSEEK_API_KEY: 'fixture-key' },
  });
  assert.equal(symlinkRun.status, 3);
  assert.match(JSON.parse(symlinkRun.stderr).message, /without symbolic links/);
});

test('3. --baseline accepts { ignoreIds } and previous JSON report, flips exitCode 1 -> 0, and never suppresses secret_leak', async t => {
  const dir = sandboxDir(t);
  const bugDraft: Draft = {
    symbolOrKey: 'parseOrder', severity: 'P0', category: 'logic_null_bounds', attribution: 'introduced',
    triggerAnchor: { path: 'src/order.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const parseOrder = (s: string) => JSON.parse(s).id.trim();' },
    impactAnchor: { path: 'src/order.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const parseOrder = (s: string) => JSON.parse(s).id.trim();' },
    change: '直接读取 .id.trim()', trigger: 'id 为空时调用', impact: '空指针崩溃',
    regression: '新增无空值校验访问', evidenceIds: ['D1'],
    guardCheck: { checked: false, evidenceIds: [], note: '局部检查' },
    title: '订单 id 空指针崩溃', recommendation: '判空后再 trim',
  };

  const cleanRepo = initializeFixture({
    base: { 'src/order.ts': 'export const parseOrder = () => "";\n' },
    head: { 'src/order.ts': 'export const parseOrder = (s: string) => JSON.parse(s).id.trim();\n' },
  });
  t.after(cleanRepo.cleanup);
  const initialResult = await review(await createSource(cleanRepo.root, { mode: 'staged' }), {
    async complete() { return reply([submit([bugDraft])]); },
  }, {});
  assert.equal(initialResult.exitCode, 1);
  const bugId = initialResult.findings[0].id;

  const ignoreFile = join(dir, 'baseline-ids.json');
  const reportFile = join(dir, 'prev-report.json');
  writeFileSync(ignoreFile, JSON.stringify({ ignoreIds: [bugId] }));
  writeFileSync(reportFile, formatReport(initialResult, 100, true));

  assert.deepEqual(loadBaselineIds(ignoreFile), [bugId]);
  assert.deepEqual(loadBaselineIds(reportFile), [bugId]);

  for (const file of [ignoreFile, reportFile]) {
    const inputs = await prepareReviewInputs({ source: await createSource(cleanRepo.root, { mode: 'staged' }), baselinePath: file });
    const suppressed = applySuppression(initialResult, inputs.ignoreIds, inputs.failOn);
    assert.equal(suppressed.exitCode, 0);
    assert.equal(suppressed.suppressedCount, 1);
    assert.equal(suppressed.findings.length, 0);
    assert.match(formatReport(suppressed, 120, false), /已按基线抑制 1 项已知条目/);
    assert.match(formatArchiveMarkdown(suppressed, {
      repo: 'demo', mode: 'staged', target: 'main', model: 'deepseek-flash', verdict: 'pass', now: new Date(), elapsedMs: 120,
    }, ''), /已按基线抑制 1 项已知条目/);
    const jsonOut = JSON.parse(formatReport(suppressed, 120, true));
    assert.equal(jsonOut.schemaVersion, SCHEMA_VERSION);
    assert.equal(jsonOut.suppressedCount, 1);
  }

  // Red line: secret_leak can NEVER be suppressed by ignoreIds or --baseline.
  const secretRepo = initializeFixture({
    base: { 'src/key.ts': 'export const k = "";\n' },
    head: { 'src/key.ts': `export const k = "${synthetic.secret}";\n` },
  });
  t.after(secretRepo.cleanup);
  const secretResult = await review(await createSource(secretRepo.root, { mode: 'staged' }), {
    async complete() { return reply([submit()]); },
  }, {});
  assert.equal(secretResult.findings[0].category, 'secret_leak');
  const secretId = secretResult.findings[0].id;
  const secretBaseline = join(dir, 'secret-baseline.json');
  writeFileSync(secretBaseline, JSON.stringify({ ignoreIds: [secretId] }));

  const afterSecretSuppress = applySuppression(secretResult, new Set([secretId]), 'p0');
  assert.equal(afterSecretSuppress.exitCode, 1);
  assert.equal(afterSecretSuppress.findings.length, 1);
  assert.equal(afterSecretSuppress.suppressedCount, undefined);
});

test('CLI --diagnostics reads past 64 KiB through 2 MiB and rejects the next byte', t => {
  const dir = sandboxDir(t);
  const repo = initializeFixture({ base: {}, head: { 'app.ts': 'run();\n' } }, dir);
  const path = join(dir, 'diagnostics.log');
  const marker = 'app.ts:1: diagnostic at EOF';
  const mock = `
    globalThis.fetch = async (_, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const args = { findings: [], summary: prompt.includes(${JSON.stringify(marker)}) ? 'found' : 'missing' };
      const call = { id: 'done', type: 'function', function: { name: 'submit_review', arguments: JSON.stringify(args) } };
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 } });
    };`;
  const run = (size: number) => {
    writeFileSync(path, ('\n' + marker).padStart(size, 'unrelated warning\n'));
    return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), bin,
      'check', '--staged', '--no-save', '--json', '--lang', 'en', '--diagnostics', path], {
      cwd: repo.root, encoding: 'utf8',
      env: { ...fixtureEnvironment(dir), KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost/v1' },
    });
  };
  for (const size of [80 * 1024, 2 * 1024 * 1024]) {
    const accepted = run(size);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).summary, 'found');
  }
  const oversized = run(2 * 1024 * 1024 + 1);
  assert.equal(oversized.status, 3);
  assert.match(oversized.stderr, /Diagnostics must be a regular file of at most 2097152 bytes/);
});

test('4. --diagnostics prioritizes changed paths within 32 KiB, strips secrets & BiDi controls, and preserves context ordering', async t => {
  const dir = sandboxDir(t);
  const repo = initializeFixture({
    base: {
      '.kwcr.json': JSON.stringify({ rules: ['Check decimal rounding'] }),
      'src/payment.ts': 'export const pay = (cents: number) => cents;\n',
    },
    head: {
      '.kwcr.json': JSON.stringify({ rules: ['Check decimal rounding'] }),
      'src/payment.ts': 'export const pay = (cents: string) => Number(cents);\n',
    },
  });
  t.after(repo.cleanup);

  const ctxFile = join(dir, 'context.txt');
  const diagFile = join(dir, 'tsc.log');
  writeFileSync(ctxFile, 'Release freeze context: payment gateway v2');
  const unrelatedNoise = Array.from({ length: 700 }, (_, i) =>
    `packages/legacy/noise_${i}.ts(10,2): error TS6133: unused_${i} is declared but never read (${'pad'.repeat(12)}).`).join('\n');
  const relevantLine = `src/payment.ts(1,39): error TS2345: Type mismatch\u200b\u202e token=${synthetic.secret}`;
  writeFileSync(diagFile, `${unrelatedNoise}\n${relevantLine}\n`);

  const prepared = await prepareReviewInputs({
    source: await createSource(repo.root, { mode: 'staged' }),
    contextPath: ctxFile,
    diagnosticsPath: diagFile,
  });
  const ctx = prepared.context ?? '';
  assert(ctx.includes('Trusted static diagnostics (verify against source):'));
  assert(ctx.includes('src/payment.ts(1,39): error TS2345: Type mismatch'));
  assert(!ctx.includes(synthetic.secret));
  assert(ctx.includes('[REDACTED_SECRET:'));
  assert(!/[\u200b\u202e]/.test(ctx));

  const diagSection = ctx.slice(ctx.indexOf('Trusted static diagnostics'));
  assert(Buffer.byteLength(diagSection) > 12_288 && Buffer.byteLength(diagSection) <= 32_768);
  assert(Buffer.byteLength(formatDiagnostics(`${unrelatedNoise}\n${relevantLine}\n`, ['src/payment.ts'])) <= 32_768);
  // Changed file line appears before unrelated noise lines despite being at the bottom of tsc.log.
  assert(diagSection.indexOf('src/payment.ts') < diagSection.indexOf('packages/legacy/noise_0.ts'));
  assert(ctx.indexOf('Release freeze context') < ctx.indexOf('Repository review rules:'));
  assert(ctx.indexOf('Repository review rules:') < ctx.indexOf('Trusted static diagnostics'));

  let modelPrompt = '';
  await review(prepared.source, {
    async complete(messages) {
      modelPrompt = messages[1]?.content ?? '';
      return reply([submit()]);
    },
  }, { context: prepared.context });
  assert(modelPrompt.includes('Trusted static diagnostics (verify against source):\nsrc/payment.ts(1,39)'));
});

test('5. multi-provider config & clients support OpenAI and Anthropic tool loops with cache accounting and DeepSeek compatibility', async t => {
  const dir = sandboxDir(t);
  const envFile = join(dir, '.kwcr.env');
  writeFileSync(envFile, 'DEEPSEEK_API_KEY=ds-file-key\nOPENAI_API_KEY=oa-file-key\nANTHROPIC_API_KEY=an-file-key\n', { mode: 0o600 });

  const dsCfg = loadConfig(envFile, { KWCR_PROVIDER: '  ', KWCR_API_KEY: '' });
  assert.equal(dsCfg.provider, undefined);
  assert.equal(dsCfg.apiKey, 'ds-file-key');

  const oaCfg = loadConfig(envFile, { KWCR_PROVIDER: 'openai', KWCR_MODEL: '', KWCR_API_KEY: '   ' });
  assert.equal(oaCfg.provider, 'openai');
  assert.equal(oaCfg.apiKey, 'oa-file-key');
  assert.equal(oaCfg.model, 'gpt-5');

  const anCfg = loadConfig(envFile, {
    KWCR_PROVIDER: 'anthropic', KWCR_API_KEY: 'override-an-key',
    KWCR_THINKING: 'disabled', KWCR_REASONING_EFFORT: 'low',
  });
  assert.equal(anCfg.provider, 'anthropic');
  assert.equal(anCfg.apiKey, 'override-an-key');
  assert.equal(anCfg.model, 'claude-sonnet-4-5');
  assert.equal(anCfg.thinking, false);
  assert.equal(anCfg.effort, 'low');
  assert.throws(() => loadConfig(envFile, { KWCR_PROVIDER: 'unknown' }), /KWCR_PROVIDER/);

  const repo = initializeFixture({
    base: { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\n' },
    head: { 'src/calc.ts': 'export const add = (a: number, b: number) => a - b;\n' },
  });
  t.after(repo.cleanup);

  // 5a. OpenAI provider end-to-end tool loop (cached_tokens + reasoning_tokens, no reasoning_content required).
  const oaRequests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const oaModel = configuredModel({
    ...oaCfg,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      oaRequests.push({ url: String(url), headers: init?.headers as Record<string, string>, body });
      const turn = oaRequests.length;
      const toolCall = turn === 1
        ? call('oa-r1', 'read_file', { path: 'src/calc.ts', side: 'head', startLine: 1, endLine: 1 })
        : submit([{
          symbolOrKey: 'add', severity: 'P1', category: 'logic_null_bounds', attribution: 'introduced',
          triggerAnchor: { path: 'src/calc.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const add = (a: number, b: number) => a - b;' },
          impactAnchor: { path: 'src/calc.ts', side: 'head', startLine: 1, endLine: 1, code: 'export const add = (a: number, b: number) => a - b;' },
          change: '加法被误改为减法', trigger: '调用 add(1, 2)', impact: '计算结果错误',
          regression: '基线为 a + b', evidenceIds: ['D1', 'R1'],
          guardCheck: { checked: false, evidenceIds: [], note: '局部算术核验' },
          title: 'add 算术符号回归', recommendation: '恢复 a + b',
        }]);
      return Response.json({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.arguments } }],
          },
        }],
        usage: {
          prompt_tokens: 1000, completion_tokens: 120,
          prompt_tokens_details: { cached_tokens: 600 },
          completion_tokens_details: { reasoning_tokens: 50 },
        },
      });
    },
  });
  const oaResult = await review(await createSource(repo.root, { mode: 'staged' }), oaModel, { failOn: 'p1' });
  assert.equal(oaRequests.length, 2);
  assert.equal(oaRequests[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(oaRequests[0].headers.authorization, 'Bearer oa-file-key');
  assert.equal(oaResult.status, 'COMPLETE');
  assert.equal(oaResult.exitCode, 1);
  assert.equal(oaResult.findings[0]?.status, 'verified');
  assert.equal(oaResult.usage.cacheHitTokens, 1200);
  assert.equal(oaResult.usage.cacheMissTokens, 800);
  assert.equal(oaResult.usage.reasoningTokens, 100);

  // 5b. Anthropic provider end-to-end tool loop (system, multi tool_use, merged user tool_result blocks, cache_read_input_tokens).
  const anRequests: { url: string; headers: Record<string, string>; body: any }[] = [];
  const anClient = anthropicClient({
    apiKey: 'an-secret-key',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      anRequests.push({ url: String(url), headers: init?.headers as Record<string, string>, body });
      if (anRequests.length === 1) {
        return Response.json({
          stop_reason: 'tool_use',
          content: [
            { type: 'thinking', thinking: 'inspecting file and callers' },
            { type: 'tool_use', id: 'tu-1', name: 'read_file', input: { path: 'src/calc.ts', side: 'head', startLine: 1, endLine: 1 } },
            { type: 'tool_use', id: 'tu-2', name: 'search_code', input: { query: 'add', wordBoundary: true } },
          ],
          usage: { input_tokens: 300, cache_creation_input_tokens: 100, cache_read_input_tokens: 800, output_tokens: 90 },
        });
      }
      return Response.json({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu-sub', name: 'submit_review', input: { findings: [], summary: 'Anthropic 审查通过' } }],
        usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 60 },
      });
    },
  });
  const anResult = await review(await createSource(repo.root, { mode: 'staged' }), anClient, { maxSteps: 2 });
  assert.equal(anRequests.length, 2);
  assert.equal(anRequests[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(anRequests[0].headers['x-api-key'], 'an-secret-key');
  assert.equal(anRequests[0].headers['anthropic-version'], '2023-06-01');
  const cache = { type: 'ephemeral' };
  for (const [turn, { body }] of anRequests.entries()) {
    assert.match(body.system[0].text, /./);
    assert.deepEqual(body.system, [{ type: 'text', text: body.system[0].text, cache_control: cache }]);
    assert.deepEqual(body.tools.at(-1).cache_control, cache);
    assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, cache);
    assert.deepEqual(body.messages[0], anRequests[0].body.messages[0]);
    assert.equal(JSON.stringify(body).match(/"cache_control":/g)?.length, turn === 0 ? 3 : 4);
  }
  assert(anRequests[0].body.tools.every((tool: any) => 'input_schema' in tool && typeof tool.name === 'string'));
  // Consecutive tool replies + closing user prompt must coalesce into a single 'user' turn so roles strictly alternate.
  const secondMsgs = anRequests[1].body.messages as { role: string; content: { type: string }[] }[];
  assert.deepEqual(secondMsgs.map(m => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(secondMsgs[2].content.map(b => b.type), ['tool_result', 'tool_result', 'text']);
  assert.equal(anResult.status, 'COMPLETE');
  assert.equal(anResult.usage.cacheHitTokens, 1800);
  assert.equal(anResult.usage.cacheMissTokens, 600);
  assert.equal(anResult.usage.promptTokens, 2400);

  // 5c. P0 security guard: fetchBalance must never send non-deepseek provider credentials to DeepSeek balance endpoint.
  let balanceFetchCalls = 0;
  const forbiddenFetch: typeof fetch = async () => {
    balanceFetchCalls++;
    throw new Error('fetchBalance must not call network for non-deepseek provider');
  };
  assert.equal(await fetchBalance({ provider: 'openai', apiKey: 'sk-openai-test', fetchImpl: forbiddenFetch }), undefined);
  assert.equal(await fetchBalance({ provider: 'anthropic', apiKey: 'sk-ant-test', fetchImpl: forbiddenFetch }), undefined);
  assert.equal(balanceFetchCalls, 0);

  // Also check stop_reason mappings for max_tokens -> length and end_turn -> stop.
  const stopProbe = await anthropicClient({
    apiKey: 'an-key',
    fetchImpl: async () => Response.json({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'cut' }], usage: { input_tokens: 10, output_tokens: 10 } }),
  }).complete([{ role: 'user', content: 'hi' }], definitions, new AbortController().signal, 16);
  assert.equal(stopProbe.stopReason, 'length');
  assert.equal(typeof openaiClient, 'function');
});

test('6. CLI --sarif emits redacted SARIF 2.1.0, conflicts with --json (exit 3), and validates budget flags', t => {
  const dir = sandboxDir(t);
  const secondary = 'export const run_p2 = (items: string[]) => items[0].length;';
  const unverified = 'export const run_suspected = (items: string[]) => items[1].length;';
  const repo = initializeFixture({
    base: { 'src/app.ts': 'export const run = () => 1;\n' },
    head: { 'src/app.ts': [
      `export const key = "${synthetic.secret}";`, 'export const run = (v: any) => v.missing.prop;', secondary, unverified, '',
    ].join('\n') },
  });
  t.after(repo.cleanup);

  const p1Draft: Draft = {
    symbolOrKey: 'run', severity: 'P1', category: 'logic_null_bounds', attribution: 'introduced',
    triggerAnchor: { path: 'src/app.ts', side: 'head', startLine: 2, endLine: 2, code: 'export const run = (v: any) => v.missing.prop;' },
    impactAnchor: { path: 'src/app.ts', side: 'head', startLine: 2, endLine: 2, code: 'export const run = (v: any) => v.missing.prop;' },
    change: '深层属性解引用', trigger: 'v.missing 为空', impact: '运行时异常',
    regression: '新增无空保护访问', evidenceIds: ['D1'],
    guardCheck: { checked: false, evidenceIds: [], note: '局部检查' },
    title: `空属性访问 ${synthetic.access}`, recommendation: '使用可选链 v?.missing?.prop',
  };
  const secondaryAnchor = { ...p1Draft.triggerAnchor, startLine: 3, endLine: 3, code: secondary };
  const unverifiedAnchor = { ...p1Draft.triggerAnchor, startLine: 4, endLine: 4, code: unverified };
  const p2Draft: Draft = { ...p1Draft, symbolOrKey: 'run_p2', severity: 'P2', title: '次要边界提示',
    triggerAnchor: secondaryAnchor, impactAnchor: secondaryAnchor };
  const suspectedDraft: Draft = { ...p1Draft, symbolOrKey: 'run_suspected', evidenceIds: ['INVENTED'], title: '待核验线索',
    triggerAnchor: unverifiedAnchor, impactAnchor: unverifiedAnchor };

  const mockResponse = {
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        reasoning_content: 'sarif fixture',
        tool_calls: [{ id: 'sub-1', type: 'function', function: { name: 'submit_review', arguments: JSON.stringify({ findings: [p1Draft, p2Draft, suspectedDraft], summary: 'done' }) } }],
      },
    }],
  };
  const preload = 'data:text/javascript,' + encodeURIComponent(`globalThis.fetch = async () => Response.json(${JSON.stringify(mockResponse)});`);
  const runCli = (...args: string[]) => spawnSync(process.execPath, ['--import', preload, bin, ...args], {
    cwd: repo.root, encoding: 'utf8',
    env: { ...fixtureEnvironment(dir), DEEPSEEK_API_KEY: 'cli-secret-credential' },
  });

  const sarifRun = runCli('check', '--staged', '--sarif', '--fail-on', 'p1', '--no-save');
  assert.equal(sarifRun.status, 1, sarifRun.stderr);
  assert(!sarifRun.stdout.includes(synthetic.secret) && !sarifRun.stdout.includes(synthetic.access) && !sarifRun.stdout.includes('cli-secret-credential'));
  const sarif = JSON.parse(sarifRun.stdout);
  assert.equal(sarif.$schema, 'https://json.schemastore.org/sarif-2.1.0.json');
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].tool.driver.name, 'kwcr');
  assert.equal(sarif.runs[0].tool.driver.rules.length, categories.length);
  assert.equal(sarif.runs[0].results.length, 4);

  const byRuleAndSymbol = new Map<string, any>(sarif.runs[0].results.map((r: any) => [r.properties.symbolOrKey, r]));
  const p1Sarif = byRuleAndSymbol.get('run');
  assert.equal(p1Sarif.level, 'error');
  assert.equal(p1Sarif.locations[0].physicalLocation.artifactLocation.uri, 'src/app.ts');
  assert.equal(p1Sarif.locations[0].physicalLocation.region.startLine, 2);
  assert.equal(p1Sarif.relatedLocations[0].physicalLocation.artifactLocation.uri, 'src/app.ts');
  assert.equal(typeof p1Sarif.partialFingerprints.primaryLocationLineHash, 'string');
  assert.equal(byRuleAndSymbol.get('run_p2').level, 'warning');
  assert.equal(byRuleAndSymbol.get('run_suspected').level, 'note');
  assert(sarif.runs[0].results.some((r: any) => r.ruleId === 'secret_leak' && r.level === 'error'));

  // --json and --sarif are mutually exclusive (exit code 3).
  const conflict = runCli('check', '--staged', '--json', '--sarif', '--no-save');
  assert.equal(conflict.status, 3);
  const errPayload = JSON.parse(conflict.stderr);
  assert.equal(errPayload.schemaVersion, '1.4');
  assert.match(errPayload.message, /Cannot combine --json and --sarif/);

  // Valid budget flags succeed.
  const validBudgets = runCli('check', '--staged', '--json', '--no-save', '--max-steps', '200', '--max-tokens', '9007199254740991', '--max-duration', '86400', '--no-shard');
  assert.equal(validBudgets.status, 1, validBudgets.stderr);

  // Out-of-bounds or non-integer budget flags exit with code 3.
  for (const badFlags of [
    ['--max-steps', '0'], ['--max-steps', '201'], ['--max-steps', 'abc'],
    ['--max-tokens', '19999'], ['--max-tokens', '9007199254740992'],
    ['--max-duration', '9'], ['--max-duration', '86401'],
  ]) {
    const failed = runCli('check', '--staged', '--json', '--no-save', ...badFlags);
    assert.equal(failed.status, 3, `expected exit 3 for ${badFlags.join(' ')}`);
  }
});

test('OpenAI and Anthropic custom prices default to USD and accept explicit CNY', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kwcr-provider-prices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providers = [
    { create: openaiClient, body: { choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
      usage: { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 5 } } },
    { create: anthropicClient, body: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }],
      usage: { input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 10, output_tokens: 5 } } },
  ];
  for (const { create, body } of providers) {
    for (const currency of [undefined, 'CNY'] as const) {
      const config = loadConfig(join(dir, 'missing.env'), { KWCR_API_KEY: 'fixture-key', KWCR_MODEL: 'fixture-model',
        DEEPSEEK_PRICES: JSON.stringify({ 'fixture-model': { hit: 1, miss: 2, output: 3, currency } }) });
      const client = create({ ...config, fetchImpl: async () => Response.json(body) });
      const { usage } = await client.complete([], [], new AbortController().signal, 100);
      assert.equal(usage.estimatedCostCny, currency === 'CNY' ? 29 / 1e6 : null);
      assert.equal(usage.estimatedCostUsd, currency === 'CNY' ? null : 29 / 1e6);
      assert.equal(usage.unknownBilling, false);
    }
  }
});

test('V7 classifies localization and resource data without demoting project configuration', () => {
  for (const path of ['en.lproj/Localizable.strings', 'Localizable.stringsdict', 'Localizable.xcstrings',
    'app.arb', 'app.po', 'app.pot', 'app.xlf', 'app.xliff', 'strings.xml', 'res/values-es/strings.xml',
    'locales/en.json', 'res/raw/data.json', 'nested/public/data.json']) assert.equal(riskTier(path), 2, path);
  for (const directory of ['locale', 'i18n', 'l10n', 'lang', 'langs', 'translation', 'translations', 'assets', 'resources', 'static']) {
    assert.equal(riskTier(`src/${directory}/nested/data.json`), 2, directory);
  }
  for (const directory of ['', 'assets/', 'tests/resources/']) {
    assert.equal(riskTier(directory + 'package.json'), 0);
    for (const name of ['project.pbxproj', 'Info.plist', 'tsconfig.json', 'tsconfig.build.json', 'app.config.json', 'schema.json', 'app.schema.json']) {
      assert.notEqual(riskTier(directory + name), 2, directory + name);
    }
  }
  assert.equal(riskTier('src/service.json'), 1);
});

const sized = (path: string, bytes = 10_000) => ({
  file: { path, status: 'checked' as const, deleted: false, lines: [] }, bytes,
});

test('vendored code, artifacts and UI resources yield to source, manifests and project configuration', () => {
  const tail = [
    'third_party/lib/billing-eap/foo.aar.md5', 'third-party/pyproject.toml', 'vendor/payment/x.go',
    'nested/vendored/security.ts', 'external/schema.prisma', 'm2repo/build.gradle',
    ...['md5', 'sha1', 'sha256', 'sha512', 'asc', 'sig', 'pom'].map(ext => `billing/file.${ext}`),
    'app/src/main/res/layout/foo.xml', 'res/drawable-night/bar.xml', 'res/values-es/dimens.xml',
    'payment/res/navigation/main.xml', 'icon.svg', 'Images.xcassets/Icon.imageset/Contents.json', 'View.xib', 'Main.storyboard',
    'app/src/androidTest/Auth.kt', 'tests-app/iosTest/Login.swift', 'integrationTest/job.java', 'web/e2e/page.ts',
    ...['mipmap', 'anim', 'animator', 'color', 'raw', 'font', 'menu', 'transition', 'interpolator'].map(dir => `res/${dir}/item.xml`),
  ];
  for (const path of tail) assert.equal(riskTier(path), 2, path);
  for (const path of ['app/src/google/AndroidManifest.xml', 'app/src/main/res/xml/network_security_config.xml',
    'res/xml/file_paths.xml', 'res/raw/config.json', 'Images.xcassets/Info.plist', 'project.pbxproj', 'src/vendor_tools/parser.rs',
    'app/src/androidTest/AndroidManifest.xml', 'iosTest/Info.plist', 'web/e2e/tsconfig.json']) {
    assert.equal(riskTier(path), 1, path);
  }
  for (const path of ['pom.xml', 'app/build.gradle', 'src/billing/charge.ts', 'res/raw/package.json', 'integrationTest/build.gradle.kts']) assert.equal(riskTier(path), 0, path);
  assert.equal(hot({ ...sized('src/old.ts').file, deleted: true }), false);
  assert.equal(hot({ ...sized('migrations/old.sql').file, deleted: true }), true);
});

test('shards preserve priority across tier boundaries and keep deep source siblings together', () => {
  const dirs = ['app/src/main/java/com/org/pkg/alpha', 'app/src/google/java/com/org/pkg/beta', 'packages/foo/src/bar', 'packages/foo/src/baz'];
  const code = ['First', 'Second'].flatMap(name => dirs.map(dir => sized(`${dir}/${name}.ts`, 35_000)));
  const old = sized('src/old.py'), oldHot = sized('old.sql', 70_000);
  old.file.deleted = oldHot.file.deleted = true;
  const activeHot = sized('new.sql', 70_000), tail = sized('docs/info.md');
  const shards = planShards([tail, old, oldHot, ...code, activeHot]);
  assert.deepEqual(shards.flatMap(s => s.files), [activeHot.file, oldHot.file, ...dirs.flatMap(dir => code.filter(item => item.file.path.startsWith(dir)).map(item => item.file)), old.file, tail.file]);
  for (const dir of dirs) assert(shards.some(({ files }) => files.filter(file => file.path.startsWith(dir)).length === 2), dir);
});

test('code shards cap at 9 files or 70 KB and tail shards at 50 files or 140 KB without mixing tiers', () => {
  const tiers = ['auth', 'src', 'e2e'];
  for (const limit of ['bytes', 'files']) {
    const items = tiers.flatMap((dir, tier) => {
      const size = tier === 2 ? 140_000 : 70_000;
      const bytes = limit === 'bytes' ? [size / 2, size / 2, 1] : Array(tier === 2 ? 51 : 10).fill(1);
      return bytes.map((length, i) => sized(`${dir}/${i}.ts`, length));
    });
    const plan = planShards(items);
    assert.deepEqual(plan.map(s => s.tier), [0, 0, 1, 1, 2, 2]);
    if (limit === 'bytes') assert.deepEqual(plan.map(s => s.bytes), [70_000, 1, 70_000, 1, 140_000, 1]);
    assert.deepEqual(plan.flatMap(s => s.files), items.map(i => i.file));
    for (const { files, tier, bytes } of plan) {
      assert(files.every(file => riskTier(file.path) === tier));
      assert(files.length <= (tier === 2 ? 50 : 9));
      assert(bytes <= (tier === 2 ? 140_000 : 70_000));
    }
  }
});

test('plans beyond 500 shards retain active sources, deletions and resources', () => {
  const deleted = Array.from({ length: 510 }, (_, i) => sized(`src/old/${i}.kt`, 70_000));
  for (const item of deleted) item.file.deleted = true;
  const xml = Array.from({ length: 100 }, (_, i) => sized(`res/layout/view_${i}.xml`));
  const checksums = Array.from({ length: 10 }, (_, i) => sized(`third_party/${i}.md5`));
  const active = Array.from({ length: 25 }, (_, i) => sized(`src/core/Module${i}.kt`));
  const shards = planShards([...deleted, ...xml, ...checksums, ...active]);
  assert(shards.length > 500);
  assert.deepEqual(shards.flatMap(s => s.files).slice(0, 25), active.map(item => item.file));
  assert.deepEqual(shards.flatMap(s => s.files).slice(25, 535), deleted.map(i => i.file));
  assert.deepEqual(new Set(shards.flatMap(s => s.files).slice(535)), new Set([...xml, ...checksums].map(i => i.file)));

  const mixed = [...Array.from({ length: 7 }, (_, i) => sized(`src/${i}/small.rs`, 25_000)),
    ...Array.from({ length: 500 }, (_, i) => sized(`src/${i}/large.rs`, 45_000))];
  const planned = planShards([...deleted, ...mixed]).flatMap(s => s.files).slice(0, mixed.length);
  assert.deepEqual(new Set(planned), new Set(mixed.map(item => item.file)));
  const nested = mixed.map(({ file, bytes }) => sized(file.path.replace('.rs', '/mod.rs'), bytes));
  for (const items of [nested, [...deleted, ...nested]]) {
    const selected = planShards(items).flatMap(s => s.files).filter(file => !file.deleted);
    assert.deepEqual(new Set(selected), new Set(nested.map(item => item.file)));
  }
});

test('shard packing preserves module grouping past 500 shards', () => {
  const items = Array.from({ length: 501 }, (_, i) => [sized(`src/${i}/a.go`, 18_000), sized(`src/${i}/b.go`, 18_000)]).flat();
  const shards = planShards(items);
  assert.equal(shards.length, 501);
  assert.deepEqual(shards.flatMap(s => s.files), items.map(item => item.file));
});

test('V7 puts equally scoped locale siblings in code-free tail shards', () => {
  const pairs = [
    ['App/Resources/en.lproj/Localizable.strings', 'App/Resources/zh-Hans.lproj/Localizable.strings'],
    ['en.lproj/Localizable.strings', 'zh.lproj/Localizable.strings'],
    ['src/main/res/values/strings.xml', 'src/main/res/values-es/strings.xml'],
  ];
  const code = ['schema.sql', 'App/Resources/loader.swift'];
  const tail = [...pairs.flat(), 'App/Resources/fixtures.json', 'src/main/res/raw/data.json'];
  const items = [...tail.slice(0, 3), ...code, ...tail.slice(3)].map(path => sized(path, 30_000));
  const shards = planShards(items).map(shard => shard.files.map(file => file.path));
  assert.deepEqual(shards.slice(0, 2), code.map(path => [path]));
  assert.deepEqual(shards.slice(2).flat().sort(), tail.sort());
  for (const pair of pairs) assert(shards.some(shard => pair.every(path => shard.includes(path))));
  assert.deepEqual(planShards(items.filter(item => riskTier(item.file.path) === 2)).map(shard => shard.files.map(file => file.path)), shards.slice(2));
  assert.deepEqual(planShards([items[0]]), [{ files: [items[0].file], tier: 2, bytes: 30_000 }]);
  assert.deepEqual(planShards([]), []);
});

test('V7 large plans prioritize code and retain every tail shard', () => {
  const tail = ['res/values/strings.xml', 'res/values-es/strings.xml', 'assets/extra.json'].map(path => sized(path, 50_000));
  const code = Array.from({ length: 500 }, (_, i) => sized(`src/module-${i}.ts`, 50_000));
  const hot = sized('migration.sql', 50_000);
  const paths = (items: typeof code) => planShards(items).map(shard => shard.files.map(file => file.path));
  const withTail = paths([...tail, ...code.slice(0, 498), hot]);
  assert.equal(withTail.length, 501);
  assert.deepEqual(withTail.slice(0, 499).flat(), [hot, ...code.slice(0, 498)].map(item => item.file.path));
  assert.deepEqual(withTail[499], tail.slice(0, 2).map(item => item.file.path));
  const codeOnly = paths([...tail, ...code, hot]);
  assert.equal(codeOnly.length, 503);
  assert.deepEqual(codeOnly.flat(), [hot, ...code, ...tail].map(item => item.file.path));
});

function shardFixture(count: number, highRisk: string[] = []): import('../src/types.js').SourceView {
  const files = [...Array.from({ length: count }, (_, i) => `res/layout/entry_${i}.xml`), ...highRisk].map(path => ({
    path, status: 'checked' as const, deleted: false, lines: [{ kind: '+' as const, head: 1, text: 'new line' }],
  }));
  return {
    limitations: [], diff: async () => files, listFingerprintPaths: async () => [],
    read: async () => '', search: async () => { throw new Error('unexpected search'); }, checkFreshness: async () => true,
  };
}

test('per-shard thinking and step limits respect risk tier and never increase an explicit lower step budget', async () => {
  const source = shardFixture(17, ['db/schema.sql', 'src/app.ts']);
  source.read = async () => 'item\n'.repeat(32);
  for (const maxSteps of [undefined, 3]) {
    const turns = [0, 0, 0];
    const result = await review(source, { async complete(messages, _tools, _signal, _output, _attempts, _sent, override) {
      const { initial } = JSON.parse(messages[1].content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
      const path = initial[0].path, tier = riskTier(path);
      const closing = messages.at(-1)?.content === closeInstruction;
      assert.equal(_tools.length, tier === 2 ? 1 : 5);
      assert.deepEqual(override, tier === 2 ? { thinking: false } : undefined);
      const line = ++turns[tier];
      return closing
        ? reply([submit()])
        : reply([call('read-' + line, 'read_file', { path, side: 'head', startLine: line, endLine: line })]);
    } }, { maxSteps });
    assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
    assert.equal(result.shards, 3);
    assert.deepEqual(turns, maxSteps === undefined ? [7, 5, 1] : [3, 3, 1]);
  }
});

test('merged summaries retain complete shard text past 3000 characters', async () => {
  const summaries = ['Checks passed. '.repeat(199) + 'OK.', 'LibraryFunction fails on empty input.'];
  let index = 0;
  const result = await review(shardFixture(51), { complete: async () => reply([submit([], summaries[index++])]) }, { lang: 'en' });
  assert.equal(result.shards, 2);
  assert.equal(result.summary, summaries.join('; '));
});

test('a sibling trigger must be changed and covered by evidence delivered to the submitting shard', async t => {
  const provider = 'lib/provider.ts', consumer = 'lib/consumer.ts';
  const unchangedCode = 'export const label = "items";';
  const unchangedTail = '\n'.repeat(7) + unchangedCode + '\n';
  const head = { [provider]: 'export const items = [];' + unchangedTail, [consumer]: 'export const first = items[0].trim();\n' };
  const repo = initializeFixture({ base: { [provider]: 'export const items = ["item"];' + unchangedTail }, head });
  t.after(repo.cleanup);
  const source = await createSource(repo.root, { mode: 'staged' });
  const files = await source.diff();
  const shards = [provider, consumer].flatMap(path => planShards(sizeCheckedDiffs(files.filter(file => file.path === path)).items));
  assert.deepEqual(shards.map(shard => shard.files.length), [1, 1]);
  const triggerAnchor = { path: provider, side: 'head' as const, startLine: 1, endLine: 1, code: head[provider].split('\n')[0] };
  const draft: Draft = {
    triggerAnchor, impactAnchor: { ...triggerAnchor, path: consumer, code: head[consumer].trimEnd() },
    symbolOrKey: 'items', category: 'logic_null_bounds', severity: 'P1', attribution: 'introduced',
    title: 'Empty list dereference', change: 'Default list is empty', trigger: 'Read the first item', impact: 'Read fails',
    regression: 'Base supplied a default item', recommendation: 'Check list length', evidenceIds: ['D1', 'R2'],
    guardCheck: { checked: false, evidenceIds: [], note: 'No guard at the call site' },
  };
  const uncited = { ...draft, symbolOrKey: 'uncited', evidenceIds: ['D1'] };
  const statuses = new Map<string, string>();
  const result = await executeShardedReview(source, { async complete(messages) {
    const payload = JSON.parse(messages[1].content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0]);
    if (!payload.siblingPaths.includes(provider)) return reply([submit()]);
    if (!messages.some(message => message.role === 'tool')) {
      return reply([
        call('sibling-read', 'read_file', { path: provider, side: 'head', startLine: 1, endLine: 8 }),
        call('local-read', 'read_file', { path: consumer, side: 'head', startLine: 1, endLine: 1 }),
        call('sibling-search', 'search_code', { query: triggerAnchor.code, side: 'head' }),
      ]);
    }
    return reply([submit([
      draft,
      { ...draft, symbolOrKey: 'unchanged', triggerAnchor: { ...triggerAnchor, startLine: 8, endLine: 8, code: unchangedCode } },
      uncited,
      { ...draft, symbolOrKey: 'first', category: 'contract_ref_break', triggerAnchor: draft.impactAnchor,
        impactAnchor: triggerAnchor, evidenceIds: ['D1', 'S1'], guardCheck: { checked: true, evidenceIds: ['R1'], note: 'Inspected the caller' } },
    ])]);
  } }, {}, event => {
    if (event.stage !== 'verifier') return;
    const detail = event.detail as { id: string; status: string };
    statuses.set(detail.id, detail.status);
  }, undefined, { started: Date.now(), signal: new AbortController().signal, files, shards });
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
  assert.equal(statuses.get(fingerprintId(uncited)), 'suspected');
  assert.deepEqual(Object.fromEntries(result.findings.map(finding => [finding.symbolOrKey, finding.status])), {
    items: 'verified', unchanged: 'suspected', first: 'verified',
  });
  assert.deepEqual(result.findings.find(finding => finding.symbolOrKey === 'items')?.evidenceIds, ['S2-D1', 'S2-R2']);
});

test('default sharding has no wall-clock cap across two waves of eight workers', async t => {
  const nativeTimeout = AbortSignal.timeout;
  const exactDurations: number[] = [];
  const initial = Date.now();
  let now = initial;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    exactDurations.push(ms);
    return nativeTimeout(ms);
  });
  let active = 0, peak = 0, calls = 0, release!: () => void;
  const allWorkers = new Promise<void>(resolve => { release = resolve; });
  const source = shardFixture(81);
  const tail = await source.diff();
  const core = Array.from({ length: 9 }, (_, i) => Array.from({ length: 6 }, (_, j) =>
    shardBudgetFile(`src/module-${i}/item-${j}.ts`, j === 0 ? 40_000 : i < 2 ? 6_000 : 3_000))).flat();
  source.diff = async () => [...core, ...tail];
  const result = await review(source, { async complete(messages, tools, signal) {
    assert(tools.length > 0);
    if (tools.length > 1) assert(!messages.some(message => message.content === closeInstruction));
    calls++;
    peak = Math.max(peak, ++active);
    if (calls === 8) {
      now = initial + 600_001;
      release();
    }
    await allWorkers;
    assert.equal(signal.aborted, false);
    active--;
    return reply([submit()]);
  } }, { deep: true });
  assert.deepEqual(exactDurations.filter(ms => ms !== 30_000), []);
  assert.equal(peak, 8);
  assert.equal(calls, 11);
  assert.equal(result.coverage.filter(file => file.status === 'checked').length, 135);
  assert.equal(result.status, 'COMPLETE', result.limitations.join('\n'));
});

test('explicit shard deadline interrupts an in-flight request and cancels staggered workers', async () => {
  const { setTimeout: delay } = await import('node:timers/promises');
  let calls = 0, aborted = false;
  const result = await review(shardFixture(55), { async complete(_messages, _tools, signal) {
    calls++;
    await delay(500, undefined, { signal }).catch(() => { aborted = signal.aborted; });
    return reply([submit()]);
  } }, { maxDurationMs: 80 });
  assert.equal(calls, 1);
  assert.equal(aborted, true);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.exitCode, 2);
  assert.equal(result.coverage.length, 55);
  assert.equal(result.coverage.filter(file => file.status === 'skipped_budget').length, 55);
  assert.equal(result.coverage.filter(file => file.status === 'checked').length, 0);
});

test('an explicit budget above five minutes also sets the shard ceiling', async t => {
  const started = Date.now(), durations: number[] = [];
  const deadline = new AbortController();
  t.mock.method(Date, 'now', () => started);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    durations.push(ms);
    return durations.length === 1 ? deadline.signal : new AbortController().signal;
  });
  let calls = 0;
  const result = await review(shardFixture(55), { async complete() {
    calls++;
    deadline.abort();
    return reply([submit()]);
  } }, { maxDurationMs: 420_000 });
  assert.deepEqual(durations.filter(ms => ms !== 30_000), [420_000, 420_000]);
  assert.equal(calls, 1);
  assert.equal(result.status, 'PARTIAL');
});

test('automatic sharding covers 1,502 files across 31 shards after five minutes', async t => {
  const nativeTimeout = AbortSignal.timeout;
  const initial = Date.now();
  let now = initial;
  const durations: number[] = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    durations.push(ms);
    return nativeTimeout(ms);
  });
  const hot = ['db/upgrade.sql', 'src/auth/session.ts'];
  let calls = 0;
  const result = await review(shardFixture(1_500, hot), { async complete() {
    if (++calls === 1) now = initial + 350_000;
    return reply([submit()]);
  } }, {});
  assert.deepEqual(durations.filter(ms => ms !== 30_000), []);
  assert.equal(result.shards, 31);
  assert.equal(calls, 31);
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.exitCode, 0);
  for (const path of hot) assert.equal(result.coverage.find(file => file.path === path)?.status, 'checked');
  assert.equal(result.coverage.filter(file => file.status === 'checked').length, 1_502);
  assert.equal(result.coverage.find(file => file.path === 'res/layout/entry_1499.xml')?.status, 'checked');
  assert.deepEqual(result.limitations, []);
});

test('new high-risk build, workflow and business paths enter tier 0 without promoting localization or tests', () => {
  const paths = [
    'src/middleware/session.ts', 'security.ts', 'app/permissions.py', 'app/permission-check.rb', 'rbac/check.go',
    'acl.cs', 'payment/start.php', 'billing/charge.ts', 'ledger-entry.ts', 'wallet.go', 'db/schema.prisma',
    '.github/workflows/build.yml', 'pkg/pyproject.toml', 'pkg/requirements-dev.txt', 'pkg/Gemfile',
    'resources/composer.json', 'pkg/Client.csproj',
  ];
  for (const path of paths) assert.equal(riskTier(path), 0, path);
  for (const path of ['middlewareless.ts', 'src/payments.ts', 'product-permissions.ts']) assert.equal(riskTier(path), 1, path);
  for (const path of ['billing/values-es/strings.xml', 'payment/locales/en.json', 'security/auth.test.ts']) assert.equal(riskTier(path), 2, path);
});

function shardBudgetFile(path: string, bytes: number): FileDiff {
  const file: FileDiff = { path, status: 'checked', deleted: false, lines: [] };
  let remaining = bytes;
  while (remaining > 0) {
    const head = file.lines.length + 1;
    const lineBytes = remaining > 1_500 ? 1_000 : remaining;
    file.lines.push({ kind: '+', head, text: 'x'.repeat(lineBytes - `[+L${head}] `.length) });
    remaining -= lineBytes + 1;
  }
  assert.equal(sizeCheckedDiffs([file]).totalBytes, bytes);
  return file;
}

test('automatic sharding triggers at 19 files or 100001 rendered bytes, with strict boundaries', async () => {
  const source = shardFixture(0);
  for (const [files, shards] of [
    [await shardFixture(18).diff(), undefined],
    [await shardFixture(19).diff(), 1],
    [await shardFixture(24).diff(), 1],
    [await shardFixture(25).diff(), 1],
    [await shardFixture(50).diff(), 1],
    [await shardFixture(51).diff(), 2],
    [await shardFixture(0, Array.from({ length: 19 }, (_, i) => `src/${i}.ts`)).diff(), 3],
    [[shardBudgetFile('api/a.ts', 50_000), shardBudgetFile('web/b.ts', 50_000)], undefined],
    [[shardBudgetFile('api/a.ts', 50_001), shardBudgetFile('web/b.ts', 50_000)], 2],
  ] as const) {
    const result = await review({ ...source, diff: async () => [...files] }, { complete: async () => reply([submit()]) }, {});
    assert.equal(result.status, 'COMPLETE');
    assert.equal(result.shards, shards);
  }
});

test('heavy shards get enough default budget for a second turn and explicit maxTokens wins', async () => {
  const byCount = Array.from({ length: 12 }, (_, i) => shardBudgetFile(`tests/item-${i}.ts`, 20));
  const byBytes = [shardBudgetFile('web/large.ts', 50_001)];
  const light = [shardBudgetFile('pkg/exact.ts', 49_840), ...Array.from({ length: 8 }, (_, i) => shardBudgetFile(`pkg/item-${i}.ts`, 20))];
  const files = [...byCount, ...byBytes, ...light];
  const shards = planShards(sizeCheckedDiffs(files).items);
  for (const maxTokens of [undefined, 200_000]) {
    const turns = new Map<string, number>();
    const result = await executeShardedReview(shardFixture(0), {
      async complete(messages, _defs, _signal, outputBound) {
        const payload = messages[1].content!.split(/<UNTRUSTED-[a-f0-9]+>\n/)[1].split('\n')[0];
        const path = (JSON.parse(payload) as { initial: { path: string }[] }).initial[0].path;
        const count = (turns.get(path) ?? 0) + 1;
        turns.set(path, count);
        if (count > 1) {
          assert.equal(outputBound, 800_000 - 770_000 - 10_000 - deltaEstimate(messages.slice(2)));
          return reply([submit()]);
        }
        const turn = reply([], 'stop');
        return { ...turn, usage: { ...turn.usage, promptTokens: 10_000, cacheHitTokens: 0, cacheMissTokens: 10_000, completionTokens: 760_000 } };
      },
    }, { maxTokens }, undefined, undefined, { started: Date.now(), signal: new AbortController().signal, files, shards });
    assert.equal(result.status, 'PARTIAL');
    assert.equal(result.usage.requests, maxTokens === undefined ? 4 : 1);
    assert.equal(turns.get('tests/item-0.ts'), maxTokens === undefined ? 1 : undefined);
    assert.equal(turns.get('web/large.ts'), maxTokens === undefined ? 2 : 1);
    assert.equal(turns.get('pkg/exact.ts'), maxTokens === undefined ? 1 : undefined);
  }
});

test('OpenAI-compatible gateways accept local keyless calls and preserve reasoning over a tool round trip', async () => {
  const tool = { id: 'call-1', function: { name: 'read_file', arguments: '{}' } };
  const requests: { headers: Headers; messages: Record<string, unknown>[] }[] = [];
  const model = openaiClient({
    baseUrl: 'http://127.0.0.1/v1', model: 'fixture-model', apiKey: ' ',
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'http://127.0.0.1/v1/chat/completions');
      requests.push({ headers: new Headers(init?.headers), messages: JSON.parse(String(init?.body)).messages });
      const choice = requests.length === 1
        ? { finish_reason: null, message: { reasoning: 'Check the changed function.', tool_calls: [tool] } }
        : { message: { content: 'Done.', reasoning_content: '', reasoning: 'Secondary field' } };
      return Response.json({ choices: [choice, { finish_reason: 'stop', message: { content: 'Other choice' } }] });
    },
  });
  const signal = new AbortController().signal;
  const first = await model.complete([], [], signal, 100);
  assert.equal(first.stopReason, 'tool_calls');
  assert.equal(first.message.reasoningContent, 'Check the changed function.');
  assert.deepEqual(first.message.toolCalls, [{ id: 'call-1', name: 'read_file', arguments: '{}' }]);
  const second = await model.complete([first.message, { role: 'tool', toolCallId: 'call-1', content: 'fixture' }], [], signal, 100);
  assert.equal(second.stopReason, 'stop');
  assert.equal(second.message.content, 'Done.');
  assert.equal(second.message.reasoningContent, '');
  assert.equal(requests[1].messages[0].reasoning_content, 'Check the changed function.');
  assert.equal(requests[1].messages[1].tool_call_id, 'call-1');
  assert(requests.every(({ headers }) => !headers.has('authorization')));
  assert.throws(() => openaiClient({ baseUrl: 'https://gateway.example/v1', apiKey: '' }), /Missing API key/);
  assert.throws(() => openaiClient({ baseUrl: 'http://gateway.example/v1', apiKey: 'fixture-key' }), /Invalid model endpoint/);
});

test('Anthropic keyless configuration requires a valid loopback endpoint', () => {
  const baseUrl = 'http://localhost/v1';
  assert.equal(allowsKeyless({ provider: 'anthropic', baseUrl }), true);
  assert.equal(allowsKeyless({ provider: 'openai', baseUrl }), true);
  assert.equal(allowsKeyless({ provider: 'deepseek', baseUrl }), false);
  assert.equal(allowsKeyless({ provider: 'anthropic' }), false);
  for (const url of ['https://api.anthropic.com/v1', 'https://gateway.example/v1', baseUrl + '?query']) {
    assert.equal(allowsKeyless({ provider: 'anthropic', baseUrl: url }), false);
  }
});

test('Anthropic omits x-api-key for keyless loopback calls and rejects unauthenticated remote calls', async () => {
  const baseUrl = 'http://127.0.0.1';
  const requests: { url: string; headers: Headers }[] = [];
  const client = anthropicClient({
    baseUrl, apiKey: '',
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers) });
      return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] });
    },
  });
  const result = await client.complete([{ role: 'user', content: 'hi' }], [], new AbortController().signal, 16);
  assert.equal(result.message.content, 'Done.');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, baseUrl + '/v1/messages');
  assert.equal(requests[0].headers.has('x-api-key'), false);
  assert.throws(() => anthropicClient({ baseUrl, apiKey: '', model: ' ' }), /Missing API key or model/);
  assert.throws(() => anthropicClient({ baseUrl: 'https://gateway.example/v1', apiKey: '' }), /Missing API key/);
  assert.throws(() => anthropicClient({ apiKey: '' }), /Missing API key/);
  assert.throws(() => anthropicClient({ baseUrl: 'http://gateway.example/v1', apiKey: 'fixture-key' }), /Invalid model endpoint/);
});

test('failed SARIF reviews keep diagnostics on stderr and credentials out of both streams', t => {
  const dir = sandboxDir(t);
  const repo = initializeFixture({ base: { 'app.ts': 'export const x = 1;\n' }, head: { 'app.ts': 'export const x = 2;\n' } });
  t.after(repo.cleanup);
  const secret = 'cli-secret-credential';
  const preload = 'data:text/javascript,' + encodeURIComponent(`globalThis.fetch = async () => new Response("${secret}", { status: 401 });`);
  for (const key of ['', secret]) {
    const run = spawnSync(process.execPath, ['--import', preload, bin, 'check', '--staged', '--sarif', '--lang', 'en', '--no-save'], {
      cwd: repo.root, encoding: 'utf8', env: { ...fixtureEnvironment(dir), DEEPSEEK_API_KEY: key },
    });
    assert.equal(run.status, 3, run.stderr);
    assert.equal(JSON.parse(run.stdout).runs[0].invocations[0].executionSuccessful, false);
    assert.match(run.stderr, /Review failed \(FAILED, exit code 3/);
    assert.match(run.stderr, key ? /HTTP 401/ : /Missing API key or model/);
    assert.match(run.stderr, key ? /API key is valid/ : /configure your model and API key/);
    assert(!(run.stdout + run.stderr).includes(secret));
  }
});
