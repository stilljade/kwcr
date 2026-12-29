import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureEnvironment, initializeFixture, synthetic } from '../eval/fixture.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { cycleThinking, decodeKey, pickRaw, reduceSelection, selectAction, waitNextAction } from '../src/interactive.js';
import { emptyUsage } from '../src/llm/deepseek.js';
import { formatReport, formatStatus } from '../src/report.js';
import { createPrompt, createScreen } from '../src/terminal.js';
import type { Finding, ReviewResult } from '../src/types.js';

import { createProgress } from '../src/trace.js';
import { clipCols, displayWidth, formatErrorHint, formatThinking, maskKey, probeBases, probeRepo, renderHeader, useColor, type RepoSummary } from '../src/ui.js';

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const sourceCli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const packageVersion = '1.0.0';

test('terminal prompt masks TTY input and releases input listeners on abort', async () => {
  for (const terminal of [true, false]) {
    const stdin = Object.assign(new PassThrough(), {
      isRaw: false,
      setRawMode(raw: boolean) { this.isRaw = raw; },
    });
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', chunk => { output += chunk.toString(); });
    const writer = stdout as unknown as NodeJS.WriteStream;
    const controller = new AbortController();
    const prompt = createPrompt({
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: writer, terminal,
      signal: controller.signal, interrupt: () => controller.abort(),
      screen: terminal ? createScreen(writer) : undefined,
    });
    try {
      const hidden = prompt.ask('Hidden input', true);
      stdin.write(terminal ? 'synthetic-secret\r' : 'synthetic-secret\nqueued\n');
      assert.equal(await hidden, 'synthetic-secret');
      assert.doesNotMatch(output, /synthetic-secret/);
      if (!terminal) assert.equal(await prompt.ask('Queued input'), 'queued');
      // Readline keeps its reusable TTY key decoder on the stream.
      const ttyDataListeners = terminal ? stdin.listeners('data') : [];
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      const pending = prompt.ask('Waiting for input');
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.deepEqual(stdin.listeners('data'), ttyDataListeners);
      assert.equal(stdin.listenerCount('keypress'), 0);
      assert.equal(stdin.isRaw, false);
      if (terminal) assert.ok(output.endsWith('\x1b8\x1b[0J'));
    } finally {
      prompt.close();
    }
  }
});

test('source budget reports the core and total limits', () => {
  const script = fileURLToPath(new URL('../scripts/check-budget.mjs', import.meta.url));
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const output = execFileSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  assert.match(output, /^Core Engine: \d+ \/ 3300 physical lines$/m);
  assert.match(output, /^Total: \d+ \/ 5800 physical lines$/m);
});

function enableTestColor(t: TestContext) {
  const { TERM, NO_COLOR } = process.env;
  process.env.TERM = 'xterm-256color';
  delete process.env.NO_COLOR;
  t.after(() => {
    for (const [name, value] of Object.entries({ TERM, NO_COLOR })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function temporary(t: TestContext): string {
  const path = mkdtempSync(join(process.cwd(), '.eval-cli-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('saveConfig atomically merges owner-only configuration and blocks unsafe paths and keys', t => {
  const dir = temporary(t);
  const file = join(dir, '.kwcr.env');
  saveConfig({ DEEPSEEK_API_KEY: 'sample-auth-value', DEEPSEEK_MODEL: 'test-model' }, file);
  const previous = lstatSync(file);
  if (process.platform !== 'win32') assert.equal(previous.mode & 0o777, 0o600);
  saveConfig({ DEEPSEEK_REASONING_EFFORT: 'low', DEEPSEEK_THINKING: 'disabled' }, file);
  const config = loadConfig(file, {});
  assert.equal(config.apiKey, 'sample-auth-value');
  assert.equal(config.model, 'test-model');
  assert.equal(config.effort, 'low');
  assert.equal(config.thinking, false);
  assert.notEqual(lstatSync(file).ino, previous.ino);
  const before = readFileSync(file);
  assert.throws(() => saveConfig({ DEEPSEEK_OTHER: 'invalid' }, file), /无效/);
  assert.throws(() => saveConfig({ DEEPSEEK_MODEL: 'first\nDEEPSEEK_API_KEY=second' }, file), /无效/);
  assert.deepEqual(readFileSync(file), before);

  const alias = join(dir, 'alias');
  const link = join(dir, 'link.env');
  symlinkSync(file, link);
  symlinkSync(dir, alias, 'junction');
  assert.throws(() => loadConfig(link, {}), /安全/);
  assert.throws(() => saveConfig({ DEEPSEEK_MODEL: 'changed' }, link), /安全/);
  assert.throws(() => saveConfig({ DEEPSEEK_MODEL: 'changed' }, join(alias, '.kwcr.env')), /不安全/);
  const dangling = join(dir, 'dangling.env');
  symlinkSync(join(dir, 'missing.env'), dangling);
  assert.throws(() => loadConfig(dangling, {}), /安全/);
  assert.throws(() => saveConfig({ DEEPSEEK_MODEL: 'changed' }, dangling), /安全/);
  assert(lstatSync(dangling).isSymbolicLink());
  if (process.platform === 'win32') return;
  const publicDir = join(dir, 'public');
  mkdirSync(publicDir);
  chmodSync(publicDir, 0o777);
  assert.throws(() => saveConfig({ DEEPSEEK_MODEL: 'changed' }, join(publicDir, '.kwcr.env')), /不安全/);
  chmodSync(file, 0o644);
  assert.throws(() => saveConfig({ DEEPSEEK_MODEL: 'changed' }, file), /0600/);
});

test('default configuration uses the new path, falls back only when absent, and migrates settings', t => {
  const home = temporary(t);
  writeFileSync(join(home, '.kw-review.env'), 'DEEPSEEK_MODEL=legacy-model\n', { mode: 0o600 });
  const url = new URL('../src/config.ts', import.meta.url).href;
  const probe = (script: string) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    `import { loadConfig, saveConfig } from ${JSON.stringify(url)}; ${script}`],
  { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  const legacy = probe('console.log(loadConfig(undefined, {}).model)');
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.stdout.trim(), 'legacy-model');
  const migrated = probe("saveConfig({ DEEPSEEK_REASONING_EFFORT: 'low' }); console.log(loadConfig(undefined, {}).model)");
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.equal(migrated.stdout.trim(), 'legacy-model');
  if (process.platform !== 'win32') assert.equal(lstatSync(join(home, '.kwcr.env')).mode & 0o777, 0o600);
  writeFileSync(join(home, '.kwcr.env'), 'DEEPSEEK_MODEL=current-model\n');
  assert.equal(probe('console.log(loadConfig(undefined, {}).model)').stdout.trim(), 'current-model');
  if (process.platform === 'win32') return;
  chmodSync(join(home, '.kwcr.env'), 0o644);
  assert.notEqual(probe('loadConfig(undefined, {})').status, 0);
});

const menuRepo: RepoSummary = { isGit: true, root: '.', name: '项目', branch: 'main', workingCount: 1, stagedCount: 0,
  branches: [], bases: [], commits: [{ sha: 'abcdef1234567890', shortSha: 'abcdef1', subject: '修复提交' }] };

async function runMenu(answers: string[], config: Parameters<typeof selectAction>[0] = { apiKey: 'existing-value' }, repo = menuRepo) {
  const output: string[] = [];
  let label = '';
  const prompts: { text: string; hidden?: boolean }[] = [];
  const saved: Record<string, string | undefined>[] = [];
  const action = await selectAction(config, async (text, hidden) => {
    prompts.push({ text, hidden });
    assert(answers.length, text);
    return answers.shift()!;
  }, values => saved.push({ ...values }), { repo, onReview: text => { label = text; }, write: text => output.push(text) });
  assert.deepEqual(answers, []);
  return { action, label, prompts, saved, output: output.join('') };
}

test('numbered menu groups review and configuration choices and onboards with a hidden key only', async () => {
  const initial = await runMenu(['invalid key', 'sample-auth-value', '2'], { apiKey: '' });
  assert.deepEqual(initial.action, ['check', '--working']);
  assert.deepEqual(initial.prompts.map(item => Boolean(item.hidden)), [true, true, false]);
  assert.deepEqual(initial.saved, [{ DEEPSEEK_API_KEY: 'sample-auth-value', KWCR_API_KEY: undefined }]);
  assert.match(initial.output, /代码审查[^\n]*\n  1\).*(?:\n  [2-5]\).*){4}\n.*运行配置[^\n]*\n  6\)/);
  assert.doesNotMatch(initial.output, /科学评测集|sample-auth-value/);
  assert.deepEqual((await runMenu(['3'])).action, ['check', '--staged']);
  assert.deepEqual((await runMenu(['4'])).action, ['check', '--commit=HEAD']);
  assert.deepEqual((await runMenu(['5', '3', '1'])).action, ['check', '--commit=abcdef1234567890']);
  assert.deepEqual((await runMenu(['5', '4', 'base..head'])).action, ['check', '--range=base..head']);
  assert.deepEqual((await runMenu(['1', 'develop..HEAD'])).action, ['check', '--range=develop..HEAD']);
  assert.deepEqual((await runMenu(['5', '4', 'release'], undefined, { ...menuRepo, commits: [] })).action, ['check', '--commit=release']);
  assert.deepEqual((await runMenu(['5', 'q', '3'])).action, ['check', '--staged']);
});

const deepSeekModel = (model: string) => ({
  KWCR_PROVIDER: undefined, KWCR_BASE_URL: undefined, KWCR_MODEL: undefined, KWCR_API_KEY: undefined, DEEPSEEK_MODEL: model,
});

test('numbered model menu configures a local endpoint, requires remote credentials, and switches language', async () => {
  const local = await runMenu(['6', '4', 'http://localhost/v1', 'local-model', '', '10', '2']);
  assert.deepEqual(local.action, ['check', '--working']);
  assert.deepEqual(local.saved, [
    { KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost/v1', KWCR_MODEL: 'local-model', KWCR_API_KEY: undefined },
    { KWCR_LANG: 'en' },
  ]);
  assert(local.prompts.find(item => item.text.startsWith('API Key'))?.hidden);
  assert.match(local.output, /OpenAI-compatible 自定义接入… +OpenAI \/ Ollama \/ OpenRouter/);
  assert.match(local.output, /本地免密钥/);
  assert.match(local.output, /切换输出语言 +English/);
  const rejected = await runMenu(['6', '4', '', 'remote-model', '', 'q']);
  assert.deepEqual(rejected.saved, []);
  assert.match(rejected.output, /请输入有效的 API Key/);
  const invalid = await runMenu(['6', '4', 'http://gateway.example/v1', 'q']);
  assert.deepEqual(invalid.saved, []);
  assert.match(invalid.output, /Base URL 无效/);
  const remote = await runMenu(['6', '4', '', 'remote-model', 'fixture-auth-value', '6', 'q', 'q']);
  assert.deepEqual(remote.saved, [{ KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'https://api.openai.com/v1', KWCR_MODEL: 'remote-model', KWCR_API_KEY: 'fixture-auth-value' }]);
  assert.match(remote.output, /✓ 自定义端点/);
  assert.doesNotMatch(remote.output, /fixture-auth-value/);
});

test('raw model menu switches back from keyless OpenAI-compatible and fits 80×24', async t => {
  enableTestColor(t);
  const signal = new AbortController().signal;
  const keys = ['m', '\x1b[B\r', '\x1b[A\x1b[Dq'];
  const frames: string[][] = [];
  const saved: Record<string, string | undefined>[] = [];
  const balances: (string | undefined)[] = [];
  const action = await selectAction({ apiKey: '', provider: 'openai', baseUrl: 'http://127.0.0.1/v1', model: 'local-model' },
    async () => assert.fail('unexpected prompt'), values => saved.push(values), {
      repo: menuRepo, columns: 80, rows: 24, color: true,
      async loadBalance(config) { balances.push(config.provider); return { text: '¥5.00', tone: 'ok' }; },
      pick(items, title, frame) {
        const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => {} });
        frames.push(frame.render(frames.length === 1 ? frame.initial ?? 0 : 5, false));
        const result = pickRaw(items, {
          stdin: input as unknown as NodeJS.ReadStream, stdout: { write: () => true },
          color: true, columns: 80, signal, title, frame,
        });
        assert(keys.length);
        input.write(keys.shift()!);
        return result;
      },
    });
  assert.equal(action, undefined);
  assert.deepEqual(keys, []);
  assert.deepEqual(saved, [deepSeekModel('deepseek-v4-pro'), { KWCR_LANG: 'en' }]);
  assert.deepEqual(balances, [undefined]);
  assert.equal(frames.length, 3);
  assert.equal(frames[0].length, frames[2].length);
  assert(frames.every(lines => lines.length <= 24 && lines.every(line => displayWidth(line.replace(/\x1b\[[0-9;]+m/g, '')) < 80)));
  for (const index of [0, 2]) {
    assert.equal(frames[index].length, 23);
    const model = frames[index].find(line => line.includes('切换模型'))!;
    assert(model.includes('▌'));
    assert.equal(model.includes('◂') && model.includes('▸'), index === 2);
  }
  assert.match(frames[0].join('\n'), /本地免密钥/);
  assert.match(frames[1].join('\n'), /OpenAI-compatible 自定义接入…[^\n]*✓ 自定义端点/);
  assert.match(frames[2].join('\n'), /模型已切换为 deepseek-v4-pro/);
});

test('model, thinking and key actions save independent settings', async () => {
  for (const choice of ['6', 'm']) {
    const result = await runMenu([choice, '2', 'q']);
    assert.deepEqual(result.saved, [deepSeekModel('deepseek-v4-pro')]);
    assert(result.prompts.every(item => !item.hidden));
    assert.match(result.output, /✓ 模型已切换为 deepseek-v4-pro/);
  }
  for (const choice of ['7', 't']) {
    const result = await runMenu([choice, '2', 'q']);
    assert.deepEqual(result.saved, [{ DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'max' }]);
    assert(result.prompts.every(item => !item.hidden));
    assert.match(result.output, /✓ 思考深度已切换为 开启 · max/);
  }
  for (const choice of ['9', 'k']) {
    const result = await runMenu([choice, '', 'q']);
    assert.deepEqual(result.saved, []);
    assert.deepEqual(result.prompts.map(item => Boolean(item.hidden)), [false, true, false]);
  }
  const updated = await runMenu(['9', 'new-fixture-value', 'q']);
  assert.deepEqual(updated.saved, [{ DEEPSEEK_API_KEY: 'new-fixture-value', KWCR_API_KEY: undefined }]);
  assert.match(updated.output, /✓ API Key 已更新/);
  assert.doesNotMatch(updated.output, /new-fixture-value/);
});

test('menu refreshes the displayed balance after replacing or first entering a key', async () => {
  for (const apiKey of ['existing-fixture-value', '']) {
    const newKey = 'replacement-fixture-value';
    const loaded: string[] = [];
    const saved: Record<string, string | undefined>[] = [];
    let frames = 0;
    await selectAction({ apiKey }, async (_text, hidden) => {
      assert.equal(hidden, true);
      return newKey;
    }, values => saved.push(values), {
      repo: menuRepo, columns: 80, rows: 24, balance: apiKey ? { text: '¥12.34', tone: 'ok' } : undefined,
      async loadBalance(config) {
        loaded.push(config.apiKey);
        assert.deepEqual(saved, [{ DEEPSEEK_API_KEY: newKey, KWCR_API_KEY: undefined }]);
        return { text: '$8.76', tone: 'ok' };
      },
      async pick(_items, _title, frame) {
        const lines = frame.render(0, false);
        assert.equal(lines.length, 23);
        assert(lines.every(line => displayWidth(line) < 80));
        const text = lines.join('\n');
        if (frames++ === 0 && apiKey) {
          assert.match(text, /余额 ¥12\.34/);
          return 8;
        }
        assert.match(text, /余额 \$8\.76/);
        assert.match(text, /✓ API Key 已更新/);
        assert(!text.includes(newKey));
      },
    });
    assert.deepEqual(loaded, [newKey]);
    assert.equal(frames, apiKey ? 2 : 1);
  }
});

test('thinking depth is live on both header and menu and the non-Git header is honest', async () => {
  for (const [settings, expected] of [
    [{}, '开启 · high'], [{ effort: 'max' }, '开启 · max'], [{ effort: 'low' }, '开启 · low'], [{ thinking: false }, '关闭'],
  ] as const) {
    const config: Parameters<typeof selectAction>[0] = { apiKey: 'fixture-value', ...settings };
    assert.equal(formatThinking(config), expected);
    assert(renderHeader(menuRepo, config, 80, false).includes(expected));
    assert.match((await runMenu(['q'], config)).output, new RegExp(`切换思考深度 +${expected}`));
  }
  const outside = { ...menuRepo, isGit: false, workingCount: 0 };
  const result = await runMenu(['q'], undefined, outside);
  assert.match(result.output, /未在 Git 仓库中（按 r 指定路径）/);
  assert.doesNotMatch(result.output, /工作区 0 · 暂存区 0/);
  assert.equal(result.output.match(/需指定仓库/g)?.length, 4);
  assert.match((await runMenu(['q'], undefined, { ...menuRepo, commits: [] })).output, /无提交[\s\S]*选择其他分支或提交/);
  assert.equal(cycleThinking({ thinking: false }, -1), 'max');
  assert.equal(cycleThinking({ effort: 'max' }, 1), 'off');
  assert.equal(cycleThinking({ thinking: false }, 1), 'low');
  assert.equal(cycleThinking({ effort: 'low' }, 1), 'high');
});

test('executable kwcr starts from a different cwd, non-TTY prints help, and JSON retains the result fields', t => {
  const repo = initializeFixture({ base: { a: 'same\n' }, head: { a: 'same\n' } });
  t.after(repo.cleanup);
  if (process.platform !== 'win32') assert.equal(lstatSync(bin).mode & 0o777, 0o755);
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], {
    cwd: repo.root, encoding: 'utf8', env: { ...fixtureEnvironment(repo.root) },
  });
  for (const flag of ['-v', '--version']) {
    const version = run(flag);
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout, `kwcr v${packageVersion}\n`);
  }
  const empty = run();
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /kwcr check/);
  assert.match(empty.stdout, /kwcr eval/);
  assert.doesNotMatch(empty.stdout, /请输入|粘贴/);
  const help = run('check', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--json/);
  const human = run('check', '--staged');
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /审查完成.*COMPLETE/);
  assert.match(human.stdout, /当前没有需要审查的改动（0 个文件）。/);
  assert.match(human.stdout, /文件覆盖  0 个文件/);
  assert.match(human.stdout, /覆盖 0\/0 文件/);
  assert.doesNotMatch(human.stdout, /已核验 P0|非阻断参考|\x1b/);
  const outside = run('check', '--repo', join(repo.root, 'missing'));
  assert.equal(outside.status, 3);
  assert.match(outside.stderr, /请进入 Git 仓库/);
  const json = run('check', '--staged', '--json');
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(parsed).sort(), ['coverage', 'exitCode', 'findings', 'limitations', 'meta', 'schemaVersion', 'status', 'summary', 'usage']);
  assert.equal(parsed.status, 'COMPLETE');
});

test('human report shows dual anchors, attribution, counts and usage with sanitized text', t => {
  enableTestColor(t);
  const anchor = { path: 'migration.sql', side: 'head' as const, startLine: 3, endLine: 3, code: 'ALTER TABLE' };
  const finding: Finding = {
    id: 'id', symbolOrKey: 'profile', status: 'verified', severity: 'P0', category: 'schema_gray_compat',
    attribution: 'introduced', triggerAnchor: anchor, impactAnchor: { ...anchor, path: 'service.ts', endLine: 4 },
    title: '\x1b[31mSchema change\x1b[0m', change: 'DDL change', trigger: 'Old reader', impact: 'Query failure',
    regression: 'Base kept the field', recommendation: 'Keep the field during rollout', evidenceIds: ['evidence'],
    guardCheck: { checked: false, evidenceIds: [], note: '' },
  };
  const result: ReviewResult = {
    status: 'COMPLETE', exitCode: 1, findings: [finding,
      ...Array.from({ length: 6 }, (_, i): Finding => ({
        ...finding, id: `p2-${i}`, severity: 'P2', title: `参考问题 ${i + 1}`, recommendation: '保留旧字段',
      })),
      ...Array.from({ length: 7 }, (_, i): Finding => ({
        ...finding, id: `suspected-${i}`, status: 'suspected',
        title: `\x1b[31m待查\n线索 ${i + 1}\x1b[0m private-fixture-key`,
        impactAnchor: { ...finding.impactAnchor, path: 'src/private-fixture-key.ts\n\t' },
        recommendation: '核对\n旧字段 private-fixture-key',
      }))],
    summary: 'private-fixture-key', coverage: [{ path: anchor.path, status: 'checked' }], limitations: [],
    usage: { ...emptyUsage(), promptTokens: 10, cacheHitTokens: 4, estimatedCostUsd: 0.005 },
  };
  const output = formatReport(result, 1250, false, 'private-fixture-key');
  const colored = formatReport(result, 1250, false, 'private-fixture-key', true);
  assert.match(colored, /^\x1b\[48;5;160;97;1m BLOCK /);
  assert.match(colored, /\x1b\[38;5;240m  │ \x1b\[0m\x1b\[48;5;160;97;1m P0 /);
  assert.match(colored, /\x1b\[48;5;239;97;1m P2 /);
  assert.doesNotMatch(colored, /private-fixture-key/);
  assert.match(output, /本次引入/);
  assert.match(output, /触发锚点  migration.sql:3/);
  assert.match(output, /影响锚点  service.ts:3-4/);
  assert.match(output, /非阻断参考  已核验 P2 6 项 · 待核验 7 项/);
  assert.match(output, /\[P2\] 参考问题 5 · migration.sql:3（head）\n    建议  保留旧字段/);
  assert.doesNotMatch(output, /参考问题 6/);
  assert.match(output, /另有 1 项已核验 P2/);
  assert.equal(output.match(/待人工核验，不阻断/g)?.length, 5);
  assert.match(output, /\[P0\] 待查 线索 5 \[REDACTED_SECRET:[\da-f]{8}\]（待人工核验，不阻断）/);
  assert.match(output, /影响 src\/\[REDACTED_SECRET:[\da-f]{8}\]\.ts:3-4（head）\n    建议  核对 旧字段 \[REDACTED_SECRET:[\da-f]{8}\]/);
  assert.doesNotMatch(output, /待查 线索 [67]/);
  assert.match(output, /另有 2 项待人工核验/);
  assert.match(output, /1.25 秒.*40.0%.*0.005000/);
  assert.doesNotMatch(output, /\x1b|private-fixture-key/);
});

test('human coverage lists every gap and collapses benign files into counts', () => {
  const result: ReviewResult = { status: 'PARTIAL', exitCode: 2, findings: [], summary: '',
    coverage: Array.from({ length: 26 }, (_, i) => ({ path: `file-${i + 1}.ts`, status: 'checked' })),
    limitations: [], usage: emptyUsage() };
  result.coverage[22] = { path: 'asset-a.png', status: 'skipped_binary' };
  result.coverage[23] = { path: 'asset-b.png', status: 'skipped_binary' };
  result.coverage[25] = { path: 'large.ts', status: 'skipped_budget' };
  const report = formatReport(result, 0, false);
  assert.match(report, /覆盖缺口  1 项\n  超出预算  large\.ts/);
  assert.match(report, /文件覆盖  26 个文件（已审查 23 · 已跳过二进制 2）/);
  assert.doesNotMatch(report, /file-\d+\.ts|asset-[ab]\.png/);
  assert.deepEqual(JSON.parse(formatReport(result, 0, true)).coverage, result.coverage);
  assert.match(formatReport({ ...result, coverage: result.coverage.slice(0, 25) }, 0, false), /文件覆盖  25 个文件/);
});

test('compiled package entry runs with production dependencies and no evaluation files', t => {
  const root = temporary(t);
  const modules = join(root, 'node_modules');
  const pkg = join(modules, 'kwcr');
  mkdirSync(pkg, { recursive: true });
  for (const name of ['bin', 'package.json']) {
    cpSync(new URL(`../${name}`, import.meta.url), join(pkg, name), { recursive: true });
  }
  const entry = join(pkg, 'bin/kwcr.mjs');
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8' });
  const unbuilt = run('--version');
  assert.equal(unbuilt.status, 3, unbuilt.stderr);
  assert.match(unbuilt.stderr, /缺少编译产物.*Run pnpm run build/);

  cpSync(new URL('../dist', import.meta.url), join(pkg, 'dist'), { recursive: true });
  cpSync(new URL('../node_modules/zod', import.meta.url), join(modules, 'zod'), { recursive: true, dereference: true });
  const version = run('--version');
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), 'kwcr v1.0.0');
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /kwcr check/);
  const evaluation = run('eval', '--dry-run');
  assert.equal(evaluation.status, 3, evaluation.stderr);
  assert.equal(JSON.parse(evaluation.stderr).message, 'Evaluation suites run from a source checkout via: pnpm exec tsx src/cli.ts eval');
});

test('menu option 4 reaches an actual single-commit repository', async t => {
  const repo = initializeFixture({ base: { a: 'root\n' }, head: { a: 'root\n' } });
  t.after(repo.cleanup);
  const action = await selectAction({ apiKey: 'fixture-value' }, async () => '4', () => assert.fail());
  assert.deepEqual(action, ['check', '--commit=HEAD']);
  const { createSource } = await import('../src/repo/view.js');
  const source = await createSource(repo.root, { mode: 'commit', commit: 'HEAD' });
  assert.match(source.limitations[0], /empty tree/);
  assert.equal((await source.diff())[0].lines[0].text, 'root');
});

test('terminal color honors NO_COLOR and dumb terminals and headers fit display columns', async t => {
  enableTestColor(t);
  assert.equal(useColor({ isTTY: true }, {}), true);
  assert.equal(useColor({ isTTY: true }, { NO_COLOR: '' }), false);
  assert.equal(useColor({ isTTY: true }, { TERM: 'dumb' }), false);
  assert.equal(useColor({ isTTY: false }, {}), false);
  assert.equal(displayWidth('Ａ中a😀e\u0301'), 8);
  assert.equal(clipCols('中😀a', 4), '中…');
  assert.equal(clipCols('😀a', 2), '…');
  assert.equal(clipCols('中A', 0), '');
  assert.equal(maskKey(''), '未配置');
  assert.equal(maskKey('short'), '****');
  assert.equal(maskKey('abcdefghijklm'), 'abc****jklm');

  const apiKey = 'known-fixture-key';
  const repo = { isGit: true, root: '.', name: '\x1b[31m猫猫仓库\x1b[0m' + '中文'.repeat(30), branch: apiKey,
    workingCount: 20, stagedCount: 3, commits: [], bases: [], branches: [] };
  const wideRepo = { ...menuRepo, branch: 'feature/v2.35.0' };
  const boundary = renderHeader(wideRepo, { apiKey }, 64, true, 20);
  const faces = boundary.split('\n').slice(0, 6);
  assert.equal(faces.length, 6);
  assert(faces.every(line => /[█╔╗╚╝═║]/.test(line)));
  for (const shade of [51, 45, 75, 141, 37, 31, 61, 97]) assert(faces.some(line => line.includes(`\x1b[38;5;${shade}m`)));
  assert.equal(boundary.replace(/\x1b\[[0-9;]+m/g, '').split('\n')[1].indexOf('Kuai Wan'), 39);
  assert.match(renderHeader(wideRepo, { apiKey }, 100, true), /feature\/v2\.35\.0/);
  const standard = renderHeader(wideRepo, { apiKey }, 80, true, 24).split('\n');
  assert.equal(standard.length, 10);
  assert(standard.slice(0, 6).every(line => /[█╔╗╚╝═║]/.test(line)));
  assert.match(standard[1], /\x1b\[1;97mKuai Wan Code Review/);
  assert(standard[1].includes(`\x1b[0m\x1b[38;5;245m  v${packageVersion}\x1b[0m`));
  assert.match(standard[2], /\x1b\[38;5;245m智能代码审查 · 严格只读/);
  assert.match(standard[3], /\x1b\[38;5;240m───────────────────────/);
  assert.match(standard[4], /\x1b\[38;5;141m◆ Verified · Zero-Framework/);
  const stripColor = (line: string) => line.replace(/\x1b\[[0-9;]+m/g, '');
  const card = standard.slice(6).map(stripColor);
  assert.match(card[0], /^╭─ 项目 · feature\/v2\.35\.0 ─+ ● 1 工作区  ○ 0 暂存 ─╮$/);
  assert.match(card[1], /^│.*基线.*引擎  deepseek-flash · 开启 · high.*│$/);
  assert.match(card[2], /^│.*密钥.*模式  ◉ 严格只读 · 已就绪.*│$/);
  assert.equal(card[3], `╰${'─'.repeat(76)}╯`);
  assert.deepEqual(card.map(displayWidth), Array(4).fill(78));
  const outside = { ...wideRepo, isGit: false };
  const outsideCard = renderHeader(outside, { apiKey, thinking: false }, 80, false, 27).split('\n').slice(6);
  assert.match(outsideCard[0], /^╭─ 未在 Git 仓库中（按 r 指定路径） ─+ ○ 待选仓库 ─╮$/);
  assert.match(outsideCard[1], /引擎  deepseek-flash.*思考  ✦ 关闭/);
  assert.match(outsideCard[2], /◉ 严格只读 · 待选仓/);
  assert.deepEqual(outsideCard.map(displayWidth), Array(4).fill(78));
  for (const tallRepo of [wideRepo, outside]) {
    assert.equal(renderHeader(tallRepo, { apiKey }, 80, false, 28).split('\n').length, 12);
  }
  for (const [columns, rows] of [[80, 18], [80, 19], [58, 24], [63, 65]]) {
    const compact = renderHeader(wideRepo, { apiKey }, columns, false, rows).split('\n');
    assert.equal(compact.length, 4);
    assert(compact[0].startsWith(`◆ KWCR v${packageVersion} · `));
  }
  let frameRendered = false;
  await selectAction({ apiKey }, async () => assert.fail('unexpected prompt'), () => assert.fail('unexpected save'), {
    repo: wideRepo, columns: 80, rows: 24, color: true,
    async pick(_items, _title, frame) {
      const lines = frame.render(0, false);
      assert.deepEqual(lines.slice(0, 10), standard);
      assert(lines.length <= 23);
      assert.match(stripColor(lines.find(line => line.includes('更换仓库路径'))!), /^  更换仓库路径 +项目$/);
      assert(lines.every(line => displayWidth(stripColor(line)) < 80));
      frameRendered = true;
      return undefined;
    },
  });
  assert(frameRendered);
  process.env.NO_COLOR = '';
  assert.doesNotMatch(renderHeader(wideRepo, { apiKey }, 80, true, 24), /\x1b/);
  assert.doesNotMatch(renderHeader(wideRepo, { apiKey }, 181, true, 65), /\x1b/);
  delete process.env.NO_COLOR;
  const plain = renderHeader(repo, { apiKey }, 80, false);
  const styled = renderHeader(repo, { apiKey }, 80, true);
  assert.match(styled, /\x1b\[38;5;51m/);
  assert.doesNotMatch(styled, /\x1b\[31m|known-fixture-key/);
  assert.equal(styled.replace(/\x1b\[[0-9;]+m/g, ''), plain);
  assert.deepEqual(plain.split('\n').filter(line => /^[╭│╰]/.test(line)).map(displayWidth), Array(6).fill(78));
  const clipped = renderHeader(repo, { apiKey }, 64, false, 20).split('\n')[6];
  assert.match(clipped, /^╭─ 猫猫仓库.*… ─+ ● 20 工作区  ○ 3 暂存 ─╮$/);
  assert.doesNotMatch(clipped, /\x1b|known-fixture-key/);
  assert.equal(displayWidth(clipped), 62);
  for (const columns of [21, 40, 61, 62, 66, 80]) {
    const lines = renderHeader(repo, { apiKey }, columns, false).split('\n');
    assert(lines.every(line => displayWidth(line) < columns));
    if (columns < 64) {
      assert.match(lines[0], /^◆ KWCR v/);
      assert.equal(lines.length, 4);
    }
  }
});

test('balance fits standard, tall and compact headers and is scrubbed before rendering', t => {
  enableTestColor(t);
  const config = { apiKey: 'sk-' + 'fixture-balance-0000' };
  const balance = { text: '¥123.45', tone: 'ok' } as const;
  const render = (columns: number, rows: number, color = false, info: Parameters<typeof renderHeader>[5] = balance) =>
    renderHeader(menuRepo, config, columns, color, rows, info).split('\n');
  const standard = render(80, 24);
  assert.equal(standard.length, 10);
  assert.match(standard[8], /密钥  sk-\*{4}0000 · 余额 ¥123\.45/);
  assert.deepEqual(standard.slice(6).map(displayWidth), Array(4).fill(78));
  const warn = { text: '¥2.50', tone: 'warn' } as const;
  assert(render(80, 24, true, warn)[8].includes('\x1b[38;5;215msk-****0000 · 余额 ¥2.50'));
  assert.match(render(58, 24)[3], /密钥  sk-\*{4}0000 · 余额 ¥123\.45 · 基线/);
  assert.equal(render(58, 24).length, 4);
  for (const [columns, rows] of [[110, 32], [181, 65]]) {
    const tall = render(columns, rows);
    assert.equal(tall.length, 12);
    assert.match(tall[8], /基线.*模式  ◉ 严格只读 · 已就绪/);
    assert.match(tall[10], /密钥  sk-\*{4}0000.*余额  ¥123\.45/);
    for (const [tone, code] of [['ok', 114], ['warn', 215], ['muted', 245]] as const)
      assert(render(columns, rows, true, { ...balance, tone })[10].includes(`\x1b[38;5;${code}m${balance.text}`));
  }
  assert.match(renderHeader(menuRepo, { apiKey: '' }, 110, false, 32), /余额  未配置/);
  assert.match(renderHeader(menuRepo, config, 110, false, 32), /状态  ● 已就绪/);
  process.env.NO_COLOR = '';
  const dirty = render(110, 32, true, { text: `\x1b[31m\x07${config.apiKey}\n`, tone: 'warn' });
  assert.equal(dirty.length, 12);
  assert.match(dirty[10], /余额  \[REDACTED_SECRET:/);
  assert(!dirty.join('\n').includes(config.apiKey));
  assert.doesNotMatch(dirty.join('\n'), /\x1b|\x07/);
});

test('raw picker decodes navigation and restores the terminal on selection, cancellation, error and abort', async () => {
  assert.equal(decodeKey('\x1bOA'), 'up');
  assert.equal(decodeKey('\x1bOB'), 'down');
  assert.equal(decodeKey('K'), 'up');
  for (const key of ['m', 't', 'r', 'k', '8']) assert.equal(decodeKey(key), key);
  assert.equal(decodeKey('\x1b[D'), 'left');
  assert.equal(decodeKey('\x1b[C'), 'right');
  assert.equal(decodeKey('j'), 'down');
  assert.equal(decodeKey('z'), null);
  assert.deepEqual(reduceSelection(0, 'up', 3), { index: 2 });
  assert.deepEqual(reduceSelection(2, 'down', 3), { index: 0 });
  assert.deepEqual(reduceSelection(0, '3', 3), { index: 2, confirmed: 2 });
  for (const exit of ['enter', '\x03', '\x1b', 'q', 'error', 'abort']) {
    const modes: boolean[] = [];
    const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode: (value: boolean) => modes.push(value) });
    stdin.pause();
    const abort = new AbortController();
    let screen = '';
    const stdout = { write(text: string) {
      if (exit === 'error' && text.startsWith('\x1b[5A')) throw new Error('render failed');
      screen += text;
      return true;
    } };
    const pick = pickRaw(['第一项', '第二项', '第三项'], {
      stdin: stdin as unknown as NodeJS.ReadStream, stdout, color: true, columns: 60, signal: abort.signal,
    });
    if (exit === 'abort') abort.abort();
    else if (exit === 'enter') stdin.write(Buffer.from('\x1b[B\x1b[A\x1b[A\r'));
    else stdin.write(Buffer.from(exit === 'error' ? '\x1b[B' : exit));
    if (exit === 'error') await assert.rejects(pick, /render failed/);
    else assert.equal(await pick, exit === 'enter' ? 2 : undefined);
    assert.deepEqual(modes, [true, false]);
    assert.equal(stdin.listenerCount('data'), 0);
    assert(stdin.isPaused());
    assert(screen.endsWith('\x1b[?25h'));
    if (exit === 'enter') {
      assert.match(screen, /\x1b\[5A\x1b\[0J/);
      assert.match(screen, /❯ 第三项/);
    }
  }
});

test('main menu arrows affect only their row and base selection emits the selected merge-base range', async t => {
  enableTestColor(t);
  const signal = new AbortController().signal;
  const repo = { ...menuRepo, bases: [
    { name: 'develop', mergeBase: 'aaa', ahead: 4 }, { name: 'release/stable', mergeBase: 'bbb', ahead: 2 },
  ] };
  const down = '\x1b[B';
  const left = '\x1b[D';
  const right = '\x1b[C';
  const writes: string[] = [];
  const saved: Record<string, string | undefined>[] = [];
  const run = (keys: string) => selectAction({ apiKey: 'existing-value' }, async () => assert.fail('unexpected prompt'), values => saved.push(values), {
    repo, columns: 181, rows: 65, color: true,
    pick(items, title, frame) {
      const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => {} });
      const result = pickRaw(items, {
        stdin: input as unknown as NodeJS.ReadStream, stdout: { write: text => Boolean(writes.push(String(text))) },
        color: true, columns: 181, signal, title, frame,
      });
      input.write(keys);
      return result;
    },
  });
  assert.deepEqual(await run(right + down + left + right + '\r'), ['check', '--working']);
  assert.equal(writes.filter(text => text.includes('╭')).length, 3);
  assert.match(writes.join(''), /相对 release\/stable（领先 2 提交）/);
  assert.match(writes.join(''), /◂ 相对 release\/stable · 2 提交 ▸/);
  assert.deepEqual(await run('\x1b[A\x1b[A' + left + right + 'q'), undefined);
  assert.deepEqual(saved, []);
  assert.deepEqual(await run(right + '\r'), ['check', '--range=bbb..HEAD']);
  assert.deepEqual(await run(down.repeat(5) + right + left + down + right + left + 'q'), undefined);
  assert.deepEqual(saved, [
    deepSeekModel('deepseek-v4-pro'), deepSeekModel('deepseek-flash'),
    { DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'max' },
    { DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'high' },
  ]);
  assert.doesNotMatch(writes.join(''), /多模型供应商|多模型接入正在迭代中/);
  assert.match(writes.join(''), /\x1b\[48;5;236;97m 配置 API Key/);
  assert.match(writes.join(''), /✓ 思考深度已切换为 开启 · max/);
  const zero = { ...repo, bases: [{ ...repo.bases[0], ahead: 0 }, repo.bases[1]] };
  const result = await runMenu(['1', '5', '2', '2'], undefined, zero);
  assert.match(result.output, /无新增提交.*当前分支相对 develop/);
  assert.deepEqual(result.action, ['check', '--range=bbb..HEAD']);
});

test('post-review controls restore raw mode and cursor and support numbered input', async () => {
  for (const [keys, expected] of [['\r', 'menu'], [' ', 'menu'], ['r', 'retry'], ['R', 'retry'], ['q', 'exit'], ['\x1b', 'exit'], ['\x03', 'exit']]) {
    const modes: boolean[] = [];
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: (value: boolean) => modes.push(value) });
    let output = '';
    const stdout = { isTTY: true, columns: 181, write: (text: string) => { output += text; return true; } };
    const action = waitNextAction(new AbortController().signal, input as unknown as NodeJS.ReadStream, stdout as NodeJS.WriteStream);
    input.write(keys);
    assert.equal(await action, expected);
    assert.deepEqual(modes, [true, false]);
    assert.equal(input.listenerCount('data'), 0);
    assert.match(output, /Enter 返回主菜单/);
    assert(output.endsWith('\x1b[?25h'));
  }
  const input = new PassThrough();
  const action = waitNextAction(new AbortController().signal, input as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);
  input.end('2\n');
  assert.equal(await action, 'retry');
});

test('repository picker validates paths and porcelain probing preserves the index', async t => {
  const fixture = initializeFixture({ base: { a: 'same\n', b: 'before\n' }, head: { a: 'same\n', b: 'before\n' } });
  t.after(fixture.cleanup);
  fixture.git(['mv', 'a', 'renamed']);
  writeFileSync(join(fixture.root, 'b'), 'after\n');
  writeFileSync(join(fixture.root, 'untracked'), 'new\n');
  const checksum = () => createHash('sha256').update(readFileSync(join(fixture.root, '.git/index'))).digest('hex');
  const before = checksum();
  const summary = await probeRepo(fixture.root);
  assert.equal(summary.isGit, true);
  assert.equal(summary.stagedCount, 1);
  assert.equal(summary.workingCount, 2);
  assert.equal(summary.commits[0].sha, fixture.base);
  assert.equal(checksum(), before);
  const bad = join(fixture.root, 'nonexistent');
  const outside = await probeRepo(bad);
  assert.equal(outside.isGit, false);
  const output: string[] = [];
  const answers = ['2', bad, '3', fixture.root];
  const action = await selectAction({ apiKey: 'configured' }, async () => answers.shift()!, () => assert.fail(), {
    repo: outside, write: line => output.push(line),
  });
  assert.deepEqual(action, ['check', `--repo=${summary.root}`, '--staged']);
  assert.match(output.join(''), /该路径无法识别为 Git 仓库/);
  assert.equal(checksum(), before);
  fixture.git(['checkout', '--detach', fixture.base]);
  assert.equal((await probeRepo(fixture.root)).branch, fixture.base.slice(0, 7));
  const unborn = temporary(t);
  execFileSync('git', ['init', '-q', '--template=', '-b', 'unborn'], { cwd: unborn });
  const fresh = await probeRepo(unborn);
  assert.equal(fresh.isGit, true);
  assert.equal(fresh.branch, 'unborn');
  assert.deepEqual(fresh.commits, []);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(probeRepo(fixture.root, abort.signal), { name: 'AbortError' });
});

test('probeRepo discovers, ranks and deduplicates merge bases without modifying the index', async t => {
  const fixture = initializeFixture({ base: { a: 'base\n' }, head: { a: 'head\n' } });
  t.after(fixture.cleanup);
  const release = fixture.storeSnapshot({ a: 'release\n' }, 'release', [fixture.head]);
  const tip = fixture.storeSnapshot({ a: 'feature\n' }, 'feature', [release]);
  for (const [ref, sha] of Object.entries({
    'heads/feature/v2.35.0': tip, 'remotes/origin/feature/v2.35.0': tip,
    'heads/develop': fixture.base, 'remotes/origin/develop': fixture.base,
    'heads/release/stable': release, 'heads/main': tip,
  })) fixture.git(['update-ref', `refs/${ref}`, sha]);
  fixture.git(['symbolic-ref', 'HEAD', 'refs/heads/feature/v2.35.0']);
  fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop']);
  const checksum = () => createHash('sha256').update(readFileSync(join(fixture.root, '.git/index'))).digest('hex');
  const before = checksum();
  const repo = await probeRepo(fixture.root);
  assert.equal(repo.branch, 'feature/v2.35.0');
  assert.deepEqual(repo.bases, [
    { name: 'develop', mergeBase: fixture.base, ahead: 3 },
    { name: 'release/stable', mergeBase: release, ahead: 1 },
    { name: 'main', mergeBase: tip, ahead: 0 },
  ]);
  assert.equal(checksum(), before);
  assert.deepEqual((await runMenu(['1'], undefined, repo)).action, ['check', `--range=${fixture.base}..HEAD`]);
});

test('default comparison prefers develop and falls back to origin HEAD, then main', async t => {
  const fixture = initializeFixture({ base: { a: 'base\n' }, head: { a: 'develop\n' } });
  t.after(fixture.cleanup);
  fixture.git(['symbolic-ref', 'HEAD', 'refs/heads/feature/current']);
  const tip = fixture.storeSnapshot({ a: 'feature\n' }, 'feature', [fixture.head]);
  fixture.git(['update-ref', 'HEAD', tip]);
  for (const [ref, sha] of Object.entries({
    'heads/develop': fixture.head, 'remotes/origin/develop': fixture.head,
    'heads/master': fixture.base, 'remotes/origin/master': fixture.base,
  })) fixture.git(['update-ref', `refs/${ref}`, sha]);
  fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master']);
  const baseNames = async () => (await probeRepo(fixture.root)).bases.map(base => base.name);
  assert.deepEqual((await baseNames()).slice(0, 2), ['develop', 'master']);

  fixture.git(['update-ref', '-d', 'refs/heads/develop']);
  assert.equal((await baseNames())[0], 'origin/develop');
  fixture.git(['update-ref', 'refs/remotes/origin/develop', fixture.base]);
  assert.equal((await baseNames())[0], 'origin/develop', 'a shared merge base retains develop');
  fixture.git(['update-ref', 'refs/remotes/origin/develop', tip]);
  assert.equal((await baseNames())[0], 'origin/develop', 'develop remains the default when ahead is zero');

  fixture.git(['update-ref', '-d', 'refs/remotes/origin/develop']);
  fixture.git(['update-ref', 'refs/heads/main', fixture.head]);
  fixture.git(['update-ref', 'refs/remotes/origin/trunk', tip]);
  fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
  assert.equal((await baseNames())[0], 'origin/trunk');
  fixture.git(['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD']);
  assert.equal((await baseNames())[0], 'main');
});

test('branch inventory keeps recent refs after deduplication in a large repository', async t => {
  const fixture = initializeFixture({ base: { a: 'base\n' }, head: { a: 'head\n' } });
  t.after(fixture.cleanup);
  const tree = fixture.git(['rev-parse', 'HEAD^{tree}']);
  const commit = (parent: string, date: number, subject: string) => {
    const identity = `Fixture <fixture@example.invalid> ${date} +0000`;
    return fixture.git(['hash-object', '-w', '-t', 'commit', '--stdin'],
      `tree ${tree}\nparent ${parent}\nauthor ${identity}\ncommitter ${identity}\n\n${subject}\n`);
  };
  const local = commit(fixture.head, 1000000100, 'Local branch');
  const remote = commit(local, 1000000200, 'Remote only');
  const hotfix = commit(remote, 1000000300, 'Recent fix');
  const tip = commit(hotfix, 1000000400, 'Target');
  const refs = {
    'heads/feature/target': tip, 'heads/develop': fixture.base, 'remotes/origin/develop': fixture.base,
    'heads/master': fixture.base, 'remotes/origin/master': fixture.base, 'heads/main': fixture.base,
    'heads/feature/active': local, 'remotes/origin/feature/active': tip,
    'remotes/origin/feature/v2.34.2': remote, 'heads/hotfix/recent': hotfix,
  };
  for (const [ref, sha] of Object.entries(refs)) fixture.git(['update-ref', `refs/${ref}`, sha]);
  for (let i = 0; i < 105; i++) fixture.git(['update-ref', `refs/heads/release/old-${i}`, fixture.base]);
  fixture.git(['symbolic-ref', 'HEAD', 'refs/heads/feature/target']);
  fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop']);
  fixture.git(['symbolic-ref', 'refs/remotes/origin/alias', 'refs/remotes/origin/master']);
  const checksum = () => createHash('sha256').update(readFileSync(join(fixture.root, '.git/index'))).digest('hex');
  const before = checksum();
  const repo = await probeRepo(fixture.root);
  assert.equal(repo.branches.length, 20);
  assert.deepEqual(repo.branches.slice(0, 3), [
    { name: 'feature/active', ref: 'refs/heads/feature/active', subject: 'Local branch' },
    { name: 'hotfix/recent', ref: 'refs/heads/hotfix/recent', subject: 'Recent fix' },
    { name: 'origin/feature/v2.34.2', ref: 'refs/remotes/origin/feature/v2.34.2', subject: 'Remote only' },
  ]);
  assert(repo.branches.every(b => !['origin', 'origin/HEAD', 'origin/alias', 'origin/develop', 'origin/master', 'origin/feature/active', 'feature/target'].includes(b.name)));
  assert.deepEqual(repo.bases.map(b => b.name), ['develop', 'feature/active', 'hotfix/recent', 'origin/feature/v2.34.2']);
  assert.equal(checksum(), before);
});

test('other branch reviews load the selected ref without changing HEAD, worktree or index', async t => {
  const fixture = initializeFixture({ base: { a: 'base\n' }, head: { a: 'current\n' } });
  t.after(fixture.cleanup);
  const apiKey = 'configured-fixture-value';
  const target = `origin/feature/${apiKey}`;
  const ref = `refs/remotes/${target}`;
  const tip = fixture.storeSnapshot({ a: 'other\n' }, `\x1b[31m标题 \x1b[0m${apiKey}`, [fixture.head]);
  fixture.git(['symbolic-ref', 'HEAD', 'refs/heads/feature/current']);
  fixture.git(['update-ref', 'HEAD', fixture.head]);
  fixture.git(['update-ref', 'refs/heads/develop', fixture.base]);
  fixture.git(['update-ref', 'refs/heads/feature/same', tip]);
  fixture.git(['update-ref', ref, tip]);
  fixture.git(['read-tree', fixture.head]);
  writeFileSync(join(fixture.root, 'a'), 'local edit\n');
  const checksum = () => createHash('sha256').update(readFileSync(join(fixture.root, '.git/index'))).digest('hex');
  const before = checksum();
  const repo = await probeRepo(fixture.root);
  const bases = await probeBases(repo.root, target, undefined, ref);
  const index = (name: string) => {
    const i = bases.findIndex(b => b.name === name);
    assert(i >= 0, name);
    return String(i + 1);
  };
  const selected = String(repo.branches.findIndex(b => b.ref === ref) + 1);
  assert.notEqual(selected, '0');
  const run = (...answers: string[]) => runMenu(answers, { apiKey }, repo);
  const ranged = await run('5', '1', selected, index('feature/current'));
  const latest = await run('5', '1', selected, String(bases.length + 1));
  assert.deepEqual(ranged.action, ['check', `--range=${fixture.head}..${ref}`]);
  assert.deepEqual(latest.action, ['check', `--commit=${ref}`]);
  assert.match(ranged.label, /^审查分支 origin\/feature\/.*（相对 feature\/current）$/);
  assert.match(latest.label, /最新提交$/);
  assert.match(ranged.output, /标题/);
  assert.doesNotMatch(ranged.output + ranged.label + latest.label, /\x1b|configured-fixture-value/);
  const manualTarget = String(repo.branches.length + 1);
  const manual = await run('5', '1', manualTarget, target, String(bases.length + 2), fixture.base);
  assert.deepEqual(manual.action, ['check', `--range=${fixture.base}..${ref}`]);
  assert.match(manual.label, /相对 [a-f0-9]{40}/);
  assert.match((await run('5', '1', selected, index('feature/same'), 'q')).output, /无新增提交/);
  assert.match((await run('5', '1', selected, String(bases.length + 2), target, 'q')).output, /无新增提交/);
  assert.match((await run('5', '1', selected, String(bases.length + 2), '--all', 'q')).output, /无法解析基线/);
  assert.match((await run('5', '1', manualTarget, '--all', 'q')).output, /无法解析分支/);
  assert.deepEqual((await run('5', '2', String(repo.bases.length + 1), 'develop')).action, ['check', `--range=${fixture.base}..HEAD`]);

  const { createSource } = await import('../src/repo/view.js');
  const [base, head] = ranged.action![1].slice('--range='.length).split('..');
  for (const mode of [{ mode: 'range', base, head }, { mode: 'commit', commit: latest.action![1].slice('--commit='.length) }] as const) {
    const source = await createSource(repo.root, mode);
    const changes = await source.diff();
    assert(changes[0].lines.some(line => line.text === 'other'));
    assert(changes[0].lines.every(line => line.text !== 'local edit'));
  }
  assert.equal(fixture.git(['symbolic-ref', 'HEAD']), 'refs/heads/feature/current');
  assert.equal(fixture.git(['rev-parse', 'HEAD']), fixture.head);
  assert.equal(readFileSync(join(fixture.root, 'a'), 'utf8'), 'local edit\n');
  assert.equal(checksum(), before);
});

test('raw branch submenu slides through long lists within an 80×24 viewport', async t => {
  enableTestColor(t);
  const apiKey = 'fixture-sensitive-value';
  const branches = Array.from({ length: 16 }, (_, i) => ({
    name: i === 15 ? `feature/\x1b[31m${apiKey}\x1b[0m` : `feature/test-${i + 1}`,
    ref: `refs/heads/feature/test-${i + 1}`, subject: `提交 \x1b[32m${apiKey}\x1b[0m ${'中文'.repeat(30)}`,
  }));
  const frames: string[][] = [];
  let step = 0;
  await selectAction({ apiKey }, async () => assert.fail('unexpected prompt'), () => assert.fail(), {
    repo: { ...menuRepo, branches }, columns: 80, rows: 24, color: true,
    async pick(items, title, frame) {
      if (step++ === 0) return 4;
      if (step === 2) { assert.equal(items.length, 4); return 0; }
      if (step !== 3) return;
      const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => {} });
      const action = pickRaw(items, {
        stdin: stdin as unknown as NodeJS.ReadStream, stdout: { write: () => true },
        signal: new AbortController().signal, columns: 80, rows: 24, color: true, title, frame,
        screen: { clear() {}, draw: lines => { frames.push(lines); } },
      });
      stdin.write('j'.repeat(16) + 'q');
      assert.equal(await action, undefined);
    },
  });
  assert.equal(frames.length, 17);
  for (const frame of frames) {
    assert.equal(frame.length, 14);
    assert(frame.length <= 23);
    assert.doesNotMatch(frame.join(''), /\x1b\[(?:31|32)m|fixture-sensitive-value/);
    assert(frame.every(line => displayWidth(line.replace(/\x1b\[[0-9;]+m/g, '')) < 80));
  }
  assert.match(frames[2].at(-1)!, /3\/17/);
  assert.doesNotMatch(frames[0].join(''), /手动输入分支名/);
  assert.match(frames.at(-1)!.join(''), /手动输入分支名/);
  assert.match(frames.at(-1)!.at(-1)!, /17\/17/);
});

test('progress keeps one line, limits event details and clears once', () => {
  const output: string[] = [];
  const stream = { write: (text: string) => output.push(text), isTTY: true, columns: 80 };
  let now = 100;
  const progress = createProgress({ stream, enabled: true, now: () => now, color: false });
  now += 2000;
  progress.update({ stage: 'fingerprint', detail: 'secret path' });
  progress.update({ stage: 'diff', detail: { files: ['private.ts'] } });
  progress.update({ stage: 'turn', detail: { files: ['ignore.ts', 'ignore-too.ts'] } });
  progress.update({ stage: 'tool', detail: { tool: 'private_tool', path: 'private.ts' } });
  progress.update({ stage: 'verifier', detail: null });
  progress.update({ stage: 'final', detail: null });
  progress.stop();
  progress.stop();
  assert.deepEqual(output.map(line => line.replace(/^\r\x1b\[2K(?:\S )?/, '')), [
    '正在准备审查 · 0s', '正在识别仓库环境 · 2s', '正在审查 1 个文件 · 2s', '正在深度审查 1 个文件 · 2s',
    '正在交叉核验代码上下文 · 2s', '正在独立核验问题证据 · 2s', '正在整理审查结论 · 2s', '',
  ]);
  assert(output.every(line => line.startsWith('\r\x1b[2K') && !line.includes('\n')));
  const silent = createProgress({ stream, enabled: false });
  silent.update({ stage: 'tool', detail: null });
  silent.stop();
  assert.equal(output.length, 8);
});

test('error hints identify credentials, Git, rate limits and networking', () => {
  assert.match(formatErrorHint('Missing API key or model') ?? '', /配置模型和 API Key/);
  assert.match(formatErrorHint('not a git repository') ?? '', /--repo/);
  for (const code of [401, 403]) assert.match(formatErrorHint(`Model HTTP ${code}`) ?? '', /是否有效/);
  assert.match(formatErrorHint('Model HTTP 429') ?? '', /配额/);
  assert.match(formatErrorHint('Model network failure') ?? '', /代理/);
  assert.match(formatErrorHint('request timed out') ?? '', /网络/);
  assert.equal(formatErrorHint('invalid input'), undefined);
});

test('interactive cancellation exits 0 while SIGINT during check exits 2', t => {
  const repo = initializeFixture({ base: { a: 'same\n' }, head: { a: 'same\n' } });
  t.after(repo.cleanup);
  const run = (preload: string, args: string[], input?: string) =>
    spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), bin, ...args], {
      cwd: repo.root, encoding: 'utf8', input, timeout: 10_000,
      env: { ...fixtureEnvironment(repo.root), TERM: 'xterm', NO_COLOR: '', DEEPSEEK_API_KEY: 'fixture-value' },
    });
  const menu = run(`
    globalThis.fetch = async () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '123.45' }] });
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    process.stdin.setRawMode = () => process.stdin;
  `, [], '\x03');
  assert.equal(menu.status, 0, menu.stderr);
  assert.match(menu.stdout, /代码审查[\s\S]*运行配置/);
  assert.match(menu.stdout, /余额  ¥123\.45/);
  assert(menu.stdout.endsWith('\x1b[?25h'));
  const refreshed = run(`
    import { PassThrough } from 'node:stream';
    Object.defineProperty(process, 'stdin', { value: new PassThrough() });
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    process.stdin.setRawMode = () => process.stdin;
    let requests = 0;
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== 'GET' || ++requests > 2) process.exit(99);
      return Response.json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: requests === 1 ? '8.00' : '7.00' }] });
    };
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (text, ...args) {
      const key = text.includes('代码审查') ? (requests === 1 ? '3' : 'q') : text.includes('Enter 返回主菜单') ? '\\r' : '';
      if (key) setImmediate(() => process.stdin.emit('data', key));
      return write(text, ...args);
    };
  `, []);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.match(refreshed.stdout, /余额  \$8\.00[\s\S]*Enter 返回主菜单[\s\S]*余额  \$7\.00/);
  const checking = run(`
    Object.defineProperty(process.stderr, 'isTTY', { value: true });
    process.stderr.write = function (text, ...args) {
      const wrote = Object.getPrototypeOf(this).write.call(this, text, ...args);
      if (text.includes('正在准备审查')) process.emit('SIGINT');
      return wrote;
    };
  `, ['check']);
  assert.equal(checking.status, 2, checking.stderr);
  assert.match(checking.stdout, /退出码 2/);
  assert(checking.stderr.endsWith('\r\x1b[2K'));
  assert.match(checking.stderr, /正在准备审查/);
  assert.doesNotMatch(checking.stderr, /\x1b\[[0-9;]*m/);
  for (const flag of ['--json', '--explain']) {
    const result = run("Object.defineProperty(process.stderr, 'isTTY', { value: true });", ['check', flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /\x1b\[2K|正在准备审查/);
    if (flag === '--explain') assert.match(result.stderr, /\[fingerprint\]/);
    else assert.equal(result.stderr, '');
  }
});

test('single-shot check returns 1 for verified blockers and eval preserves success and error codes', t => {
  const repo = initializeFixture({ base: { 'a.ts': 'export const a = 1;\n' }, head: { 'a.ts': `export const a = "${synthetic.secret}";\n` } });
  t.after(repo.cleanup);
  const response = {
    choices: [{ finish_reason: 'tool_calls', message: { reasoning_content: 'Fixture review', tool_calls: [{ id: 'fixture', type: 'function',
      function: { name: 'submit_review', arguments: JSON.stringify({ findings: [], summary: '' }) } }] } }],
  };
  const mock = `globalThis.fetch = async (_url, init) => {
    if (init?.method !== 'POST') process.exit(99);
    return Response.json(${JSON.stringify(response)});
  };`;
  const run = (...args: string[]) => spawnSync(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(mock), bin, ...args], {
      cwd: repo.root, encoding: 'utf8', timeout: 10_000,
      env: { ...fixtureEnvironment(repo.root), DEEPSEEK_API_KEY: 'fixture-value', DEEPSEEK_MODEL: 'deepseek-flash' },
    });
  const blocked = run('check', '--staged', '--json');
  assert.equal(blocked.status, 1, blocked.stderr || blocked.stdout);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.exitCode, 1);
  assert.equal(report.status, 'COMPLETE');
  assert.doesNotMatch(blocked.stdout, new RegExp(synthetic.secret));
  const evaluate = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', sourceCli, 'eval', ...args]);
  assert.equal(evaluate('--dry-run', '--cases', 'case-01').status, 0);
  assert.equal(evaluate('--dry-run', '--suite', 'invalid').status, 3);
  for (const flag of ['-v', '--version', '--help']) assert.equal(run(flag).status, 0);
});

test('config scopes vendor keys to official endpoints and supports explicit deletion and language precedence', t => {
  const file = join(temporary(t), 'settings.env');
  const providers = [
    ['deepseek', 'DEEPSEEK_API_KEY', 'api.deepseek.com'],
    ['openai', 'OPENAI_API_KEY', 'api.openai.com'],
    ['anthropic', 'ANTHROPIC_API_KEY', 'api.anthropic.com'],
  ];
  assert.equal(loadConfig(file, {}).lang, 'zh');
  for (const [provider, vendorKey, host] of providers) {
    saveConfig({ KWCR_PROVIDER: provider, KWCR_BASE_URL: 'https://gateway.example/v1', [vendorKey]: 'vendor-file-fixture' }, file);
    assert.equal(loadConfig(file, { [vendorKey]: 'vendor-env-fixture' }).apiKey, '');
    assert.equal(loadConfig(file, { KWCR_API_KEY: 'gateway-fixture' }).apiKey, 'gateway-fixture');
    assert.equal(loadConfig(file, { KWCR_BASE_URL: 'https://' + host + '/v1' }).apiKey, 'vendor-file-fixture');
    assert.equal(loadConfig(file, { KWCR_BASE_URL: 'https://' + host + ':443/v1' }).apiKey, 'vendor-file-fixture');
    const custom = { KWCR_BASE_URL: 'https://' + host + ':8443/v1' };
    assert.equal(loadConfig(file, custom).apiKey, '');
    assert.equal(loadConfig(file, { ...custom, [vendorKey]: 'vendor-env-fixture' }).apiKey, '');
    assert.equal(loadConfig(file, { KWCR_BASE_URL: 'malformed' }).apiKey, '');
  }
  saveConfig({ KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost/v1', KWCR_LANG: 'en', KWCR_API_KEY: 'local-fixture' }, file);
  saveConfig({ KWCR_API_KEY: undefined }, file);
  assert.equal(loadConfig(file, {}).apiKey, '');
  assert.equal(loadConfig(file, {}).lang, 'en');
  assert.equal(loadConfig(file, { KWCR_LANG: 'zh' }).lang, 'zh');
  for (const bad of ['', 'fr']) {
    assert.throws(() => loadConfig(file, { KWCR_LANG: bad }), /KWCR_LANG 无效。/);
    assert.throws(() => saveConfig({ KWCR_LANG: bad }, file), /KWCR_LANG 无效。/);
  }
  assert.throws(() => saveConfig({ KWCR_API_KEY: '' }, file), /API Key 格式无效。/);
  assert.throws(() => saveConfig({ KWCR_BASE_URL: 'http://gateway.example/v1' }, file), /Invalid model endpoint/);
  saveConfig(deepSeekModel('deepseek-v4-pro'), file);
  assert.equal(loadConfig(file, {}).provider, undefined);
  assert.equal(loadConfig(file, {}).baseUrl, undefined);
  assert.equal(loadConfig(file, {}).apiKey, 'vendor-file-fixture');
});

test('CLI passes language precedence to the model, terminal, archive and errors', t => {
  const repo = initializeFixture({ base: { 'source.ts': 'export const x = 1;\n' }, head: { 'source.ts': 'export const x = 2;\n' } });
  t.after(repo.cleanup);
  const home = temporary(t);
  const reportRoot = join(home, 'reports');
  saveConfig({ KWCR_LANG: 'en' }, join(home, '.kwcr.env'));
  const mock = `globalThis.fetch = async (_url, init) => {
    const english = JSON.parse(init.body).messages[1].content.startsWith('Output language override:');
    if (english !== (process.env.EXPECT_ENGLISH === 'yes')) process.exit(97);
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { reasoning_content: 'Fixture review', tool_calls: [
      { id: 'test-call', type: 'function', function: { name: 'submit_review', arguments: '{"summary":"Reviewed.","findings":[]}' } }
    ] } }] });
  };`;
  const run = (english: boolean, env: NodeJS.ProcessEnv, ...args: string[]) => spawnSync(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(mock), bin, 'check', ...args], {
      cwd: repo.root, encoding: 'utf8', env: { ...fixtureEnvironment(home), DEEPSEEK_API_KEY: 'fixture-key', EXPECT_ENGLISH: english ? 'yes' : 'no', ...env },
    });
  for (const [lang, args] of [['en', ['--lang=en']], ['en', []], ['zh', ['--lang', 'zh']]] as const) {
    const english = lang === 'en';
    const env = args[0] === '--lang=en' ? { KWCR_LANG: 'zh' } : args.length ? { KWCR_LANG: 'en' } : {};
    const result = run(english, env, '--staged', '--out', reportRoot, ...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, english ? /Review complete[\s\S]*Report saved/ : /审查完成[\s\S]*报告已保存/);
    const reportPath = (result.stdout.match(/(?:Report saved|报告已保存)[ \t]+(.+)/)?.[1] ?? '').replace(/^~\//, home + '/');
    assert.match(readFileSync(join(reportPath, 'report.md'), 'utf8'), english ? /^# KWCR Review Report/ : /^# KWCR 审查报告/);
  }
  saveConfig({ KWCR_LANG: 'zh' }, join(home, '.kwcr.env'));
  const byEnv = run(true, { KWCR_LANG: 'en' }, '--staged', '--no-save', '--json');
  assert.equal(byEnv.status, 0, byEnv.stderr);
  assert.equal(JSON.parse(byEnv.stdout).schemaVersion, '1.4');
  const invalid = run(true, { KWCR_LANG: 'en' }, '--lang', 'invalid');
  assert.equal(invalid.status, 3);
  assert.match(invalid.stderr, /Review failed.*exit code 3[\s\S]*Invalid --lang/);
  assert.match(formatStatus('PARTIAL', 2, 'en'), /Review incomplete.*exit code 2/);
  assert.match(formatErrorHint('Invalid model endpoint', 'en') ?? '', /base URL.*HTTPS/);
  assert.match(formatErrorHint('Model HTTP 401', 'en') ?? '', /API key.*endpoint/);
});

test('DeepSeek key replacement removes a stale generic key before reload', async t => {
  const file = join(temporary(t), 'settings.env');
  saveConfig({ KWCR_API_KEY: 'stale-fixture-value' }, file);
  const reload = () => loadConfig(file, {});
  let picks = 0;
  await selectAction(reload(), async () => 'replacement-fixture-value', values => saveConfig(values, file), {
    repo: menuRepo, reload,
    async pick() { return picks++ ? undefined : 8; },
  });
  assert.equal(reload().apiKey, 'replacement-fixture-value');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /KWCR_API_KEY|stale-fixture-value/);
});
