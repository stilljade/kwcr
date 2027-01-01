import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { fixtureEnvironment, initializeFixture, synthetic } from '../eval/fixture.js';
import { saveReviewReport } from '../src/archive.js';
import { configSecrets } from '../src/security/guard.js';
import { formatSarif } from '../src/sarif.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { cycleThinking, decodeKey, pickRaw, reduceSelection, selectAction, waitNextAction } from '../src/interactive.js';
import { emptyUsage, fetchBalance } from '../src/llm/deepseek.js';
import { previewFrame, summarizeDiff, formatSavedPath, displayReport, resultFrame, formatArchiveMarkdown, formatReport, formatStatus } from '../src/report.js';
import { localFindings } from '../src/review/verify.js';
import { createPrompt, createScreen } from '../src/terminal.js';
import type { Finding, ReviewResult } from '../src/types.js';

import { createProgress } from '../src/trace.js';
import { canvas, clipCols, displayWidth, formatErrorHint, formatThinking, maskKey, probeBases, probeRepo, renderHeader, useColor, type RepoSummary } from '../src/ui.js';

const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));
const sourceCli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const packageVersion = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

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
      else {
        const cancelled = prompt.ask('Cancel this', true);
        stdin.write('discard-this\x1b');
        assert.equal(await cancelled, '\x1b');
        assert.doesNotMatch(output, /discard-this/);
        assert.equal(stdin.listenerCount('keypress'), 0);
        const edited = prompt.ask('Edit input');
        stdin.write('ac\x1b[Db\r');
        assert.equal(await edited, 'abc');
        assert.equal(stdin.listenerCount('keypress'), 0);
      }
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

test('source budget reports the four architecture counts', () => {
  const script = fileURLToPath(new URL('../scripts/check-budget.mjs', import.meta.url));
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const output = execFileSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  assert.match(output, /^Core Engine: \d+ physical lines$/m);
  assert.match(output, /^Delivery: \d+ physical lines$/m);
  assert.match(output, /^UI: \d+ physical lines$/m);
  assert.match(output, /^Total: \d+ physical lines$/m);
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

test('loadConfig accepts unrelated environment assignments but rejects malformed rows', t => {
  const file = join(temporary(t), '.kwcr.env');
  const model = 'DEEPSEEK_MODEL=test-model\n';
  writeFileSync(file, model, { mode: 0o600 });
  const expected = loadConfig(file, {});
  writeFileSync(file, 'HTTP_PROXY = http://localhost\nNO_COLOR=1\n_VAR2=abc=def\n' + model);
  assert.deepEqual(loadConfig(file, {}), expected);
  for (const row of ['NO_COLOR', 'export HTTP_PROXY=x', '1VAR=invalid', 'bad-key=x']) {
    writeFileSync(file, model + row);
    assert.throws(() => loadConfig(file, {}));
  }
});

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

const englishRepo: RepoSummary = {
  ...menuRepo, name: 'acme-payments', branch: 'feat/checkout-retry',
  bases: [{ name: 'develop', mergeBase: 'abcdef1', ahead: 3 }],
  commits: [{ ...menuRepo.commits[0], subject: 'Retry checkout' }],
};
const englishConfig = { apiKey: 'fixture-value', model: 'deepseek-chat', lang: 'en' } as const;
const withoutLanguageHint = (text: string) => text.replace(/(?:^| +)l (?:中文|English|EN)(?= +q | +Bal | +Invalid | +¥| *$)/gm,'');
const cjk = /[\u4e00-\u9fff]/;
const mainHint = /q +Quit/;
const reviewLabels = ['Review current branch', 'Review working tree', 'Review staged changes', 'Review latest commit'];
const englishMenu = [...reviewLabels, 'Other branch or commit', 'Switch model', 'Thinking effort', 'Change repository', 'Configure API key', 'Static checks (--checks)', 'Language'];

test('English headers fit all three layouts and keep status, balance and key state localized', async t => {
  enableTestColor(t);
  assert.equal(maskKey(' ', 'en'), 'Not set');
  assert.equal(formatThinking({ thinking: false }, 'en'), 'off');
  assert.equal(formatThinking({ effort: 'max' }, 'en'), 'on · max');
  const unborn = { ...englishRepo, branch: '未提交', bases: [], commits: [] };
  const outside = { ...unborn, isGit: false };
  const responses: [Response, string][] = [
    [new Response(null, { status: 500 }), 'Unavailable'],
    [new Response(null, { status: 401 }), 'Invalid key'],
    [Response.json({ is_available: false, balance_infos: [] }), 'Low balance'],
    [Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '0.00' }] }), '¥0.00 (low)'],
  ];
  const balances = await Promise.all(responses.map(async ([response, expected]) => {
    const info = await fetchBalance({ ...englishConfig, fetchImpl: async () => response });
    assert(info);
    return { info, expected };
  }));
  for (const [columns, rows, count] of [[60, 18, 2], [64, 20, 2], [80, 23, 2], [80, 24, 6], [124, 41, 6], [88, 32, 6], [120, 36, 6]]) {
    const check = (repo: RepoSummary, config: Parameters<typeof renderHeader>[1], balance?: Parameters<typeof renderHeader>[5]) => {
      const text = stripVTControlCharacters(renderHeader(repo, config, columns, true, rows, balance));
      assert.doesNotMatch(text, cjk);
      assert.equal(text.split('\n').length, count);
      assert.equal(renderHeader(repo, { ...config, lang: 'zh' }, columns, false, rows, balance).split('\n').length, count);
      for (const line of text.split('\n')) assert(displayWidth(line) <= columns, line);
      return text;
    };
    const normal = check(englishRepo, englishConfig, { text: '¥48.20', tone: 'ok' });
    assert.match(normal, /Bal +¥48\.20/);
    assert.match(normal, /vs develop \(\+3\)/);
    assert.equal(normal.match(/Read-only/g)?.length, 1);
    assert.doesNotMatch(normal, /Verified|Zero-Framework|Ready/);
    for (const { info, expected } of balances) {
      for (const repo of [englishRepo, outside]) {
        const warning = check(repo, englishConfig, info);
        assert(warning.includes(expected), warning);
        assert.doesNotMatch(warning, /…|Ready/);
        assert.doesNotMatch(renderHeader(repo, { ...englishConfig, lang: 'zh' }, columns, false, rows, info), /…|已就绪/);
      }
    }
    const empty = check(unborn, { ...englishConfig, apiKey: '', thinking: false });
    for (const value of ['unborn', 'No base branch', 'Not set']) assert(empty.includes(value), empty);
    const local = check(englishRepo, { ...englishConfig, apiKey: '', provider: 'openai', baseUrl: 'http://localhost/v1' });
    assert.match(local, /Local keyless/);
    const missing = check(outside, englishConfig);
    assert.match(missing, /No Git repo \(press r\)/);
    if (count === 6) {
      assert.match(normal, /Kuai Wan Code Review/);
      assert.match(missing, /○ Select repo/);
    } else {
      assert.match(normal, /^◆ KWCR v/);
    }
    assert.match(check(englishRepo, englishConfig), /◉ Read-only/);
    assert.doesNotMatch(check(englishRepo, englishConfig), /Ready/);
    let frameLines: string[] = [];
    await selectAction(englishConfig, async () => assert.fail(), () => assert.fail(), {
      repo: englishRepo, columns, rows, color: true, balance: { text: '¥48.20', tone: 'ok' },
      async pick(_items, _title, frame) {
        frameLines = frame.render(0, false, undefined, { columns, rows }).map(stripVTControlCharacters);
        return undefined;
      },
    });
    assert(frameLines.length < rows);
    assert.doesNotMatch(withoutLanguageHint(frameLines.join('\n')), cjk);
    for (const line of frameLines) assert(displayWidth(line) <= columns, line);
    assert.match(frameLines.at(-1)!, /q +Quit/);
  }
});

async function runEnglish(answers: string[], repo = englishRepo, apiKey = 'fixture-value') {
  const result = await runMenu(answers, { ...englishConfig, apiKey }, repo);
  assert.doesNotMatch([result.output, result.label, ...result.prompts.map(p => p.text)].join('\n'), cjk);
  return result;
}

test('English numbered review menus, baseline choices, manual prompts and review labels agree', async t => {
  for (const [index, label] of reviewLabels.entries()) {
    const result = await runEnglish([String(index + 1)]);
    assert.equal(result.label, index ? label : 'Review current branch (vs develop)');
    assert.equal(result.prompts[0].text, 'Select [1]');
    for (const item of englishMenu) assert(result.output.includes(item), item);
  }
  const base = await runEnglish(['5', '2', '1']);
  assert.equal(base.label, 'Review current branch (vs develop)');
  assert.deepEqual(base.action, ['check', '--range=abcdef1..HEAD']);
  const recent = await runEnglish(['5', '3', '1']);
  assert.deepEqual(recent.action, ['check', '--commit=abcdef1234567890']);
  assert.equal(recent.label, 'Review commit abcdef1');
  const range = await runEnglish(['5', '4', 'HEAD~1..HEAD']);
  assert.deepEqual(range.action, ['check', '--range=HEAD~1..HEAD']);
  assert.equal(range.label, 'Review range HEAD~1..HEAD');
  assert.equal((await runEnglish(['5', '4', 'HEAD~1'])).label, 'Review commit HEAD~1');
  const empty = await runEnglish(['1', 'invalid', '5', '3', 'q'], { ...englishRepo, bases: [], commits: [] });
  assert.match(empty.output, /BASE\.\.HEAD[\s\S]*No recent commits/);
  const zero = await runEnglish(['1', 'q'], { ...englishRepo, bases: [{ ...englishRepo.bases[0], ahead: 0 }] });
  assert.match(zero.output, /No new commits/);

  const fixture = initializeFixture({ base: { a: 'first' }, head: { a: 'next' } });
  t.after(fixture.cleanup);
  const ref = 'refs/heads/release';
  fixture.git(['update-ref', ref, fixture.head]);
  const repo = await probeRepo(fixture.root);
  assert.equal(repo.branches[0].ref, ref);
  const branch = await runEnglish(['5', '1', '1', '1'], repo);
  assert.deepEqual(branch.action, ['check', '--range=' + fixture.base + '..' + ref]);
  assert.match(branch.label, /release/);
  const latest = await runEnglish(['5', '1', '2', 'release', '2'], repo);
  assert.deepEqual(latest.action, ['check', '--commit=' + ref]);
  assert.match(latest.label, /release/);
  const rejected = await runEnglish(['5', '1', '2', '--all', '5', '2', '2', '--all', 'q'], repo);
  assert.match(rejected.output, /Branch not found[\s\S]*Invalid base/);
  const switched = await runEnglish(['8', fixture.root, '3'], { ...englishRepo, isGit: false, bases: [] });
  assert.match(switched.output, /Select a repository[\s\S]*Switched repository/);
  assert.equal(switched.label, 'Review staged changes');
});

test('English settings localize model and thinking menus, credentials, input errors and confirmations', async t => {
  const onboard = await runEnglish(['bad key', 'sample-auth-value', 'q'], englishRepo, '');
  assert.deepEqual(onboard.prompts.map(p => Boolean(p.hidden)), [true, true, false]);
  assert.doesNotMatch(onboard.output, /sample-auth-value/);
  const result = await runEnglish(['6', '1', '1', '4', 'another-model', '1', '\x1b', '\x1b', '7', '4', '9', 'new-fixture-value', '8', join(temporary(t), 'missing'), 'q']);
  assert.match(result.output, /another-model/);
  assert.match(result.output, /Thinking effort +off/);
  assert.match(result.output, /API key updated[\s\S]*No Git repository found/);
  assert.doesNotMatch(result.output, /new-fixture-value/);
  const local = await runEnglish(['6', '3', 'http://localhost/v1', '', 'local-model', '6', '\x1b', 'q']);
  assert.match(local.output, /OpenAI-compatible/);
  assert.match(local.output, /Local keyless/);
  assert(local.prompts.some(p => p.hidden && /API key/i.test(p.text)));
  const invalid = await runEnglish(['6', '3', 'http://gateway.example/v1', '3', '', 'fixture', 'bad model', '3', '', '', '\x1b', 'q']);
  assert.deepEqual(invalid.saved, []);
  assert.match(invalid.output, /Invalid base URL[\s\S]*valid model name[\s\S]*valid API key/);
  assert(invalid.prompts.some(p => p.hidden && /API key/i.test(p.text)));
  const remote = await runEnglish(['6', '3', '', 'fixture-auth-value', 'remote-model', 'q']);
  assert.equal(remote.saved[0].KWCR_MODEL, 'remote-model');
  assert.doesNotMatch(remote.output, /fixture-auth-value/);
});

test('raw language arrows and Enter redraw the entire 80×24 frame immediately and persist across sessions', async t => {
  enableTestColor(t);
  const file = join(temporary(t), '.kwcr.env');
  saveConfig({ DEEPSEEK_API_KEY: 'fixture-value' }, file);
  const reload = () => loadConfig(file, {});
  const raw = async (...keys: string[]) => {
    const frames: string[] = [];
    await selectAction(reload(), async () => assert.fail('unexpected prompt'), settings => saveConfig(settings, file), {
      repo: englishRepo, reload, columns: 80, rows: 24, color: true, balance: { text: '密钥无效', tone: 'warn' },
      pick(items, title, frame) {
        const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => {} });
        const result = pickRaw(items, {
          stdin: input as unknown as NodeJS.ReadStream, stdout: { write: () => true }, color: true, columns: 80, rows: 24,
          signal: new AbortController().signal, title, frame,
          screen: { clear() {}, draw(lines) {
            assert(lines.length <= 23);
            for (const line of lines) assert(displayWidth(stripVTControlCharacters(line)) <= 80, line);
            if (lines.at(-2)?.includes('✓')) assert.match(lines.at(-2)!, /\x1b\[38;5;114m/);
            frames.push(stripVTControlCharacters(lines.join('\n')));
          } },
        });
        assert(keys.length);
        input.write(keys.shift()!);
        return result;
      },
    });
    assert.deepEqual(keys, []);
    return frames;
  };
  const [first, settings, selected, en, moved, , zh, entered] = await raw('s\x1b[A\x1b[C\x1b[B\x1b[A\x1b[D\r', '\x1bq');
  assert.match(first, /当前分支[\s\S]*设置[\s\S]*密钥无效/);
  assert.match(settings,/界面与输出语言 \/ Language +中文/);
  assert.match(selected, /▌ l 界面与输出语言 \/ Language +◂ 中文 ▸/);
  assert.match(selected, /切换/);
  assert.doesNotMatch(moved, cjk);
  assert.match(moved.split('\n').at(-1)!, /Esc Back/);
  for (const frame of [en, entered]) {
    assert.doesNotMatch(frame, cjk);
    for (const item of ['Settings', ...englishMenu.slice(5), 'Invalid key']) assert(frame.includes(item), item);
    assert.match(frame, /▌ l Language +◂ English ▸/);
    assert.match(frame, /✓ Interface & output language: English/);
  }
  assert.match(zh, /设置[\s\S]+界面与输出语言 \/ Language +◂ 中文 ▸/);
  assert.match(zh, /✓ 界面与输出语言：中文/);
  assert.doesNotMatch(withoutLanguageHint(zh).replace('界面与输出语言 / Language', ''), /Settings|Review current branch|Language|English|Invalid key/);
  assert.equal(reload().lang, 'en');
  const reopened = await raw('m', '\x1b', 't', '\x1b', '5', '2', '\x1b', 'q');
  assert.doesNotMatch(withoutLanguageHint(reopened.join('\n')), cjk);
  assert.match(reopened[0].split('\n').at(-1)!, mainHint);
  for (const index of [1, 3, 5, 6]) assert.match(reopened[index].split('\n').at(-1)!, /↑↓ +Move.*Enter +Edit\/Select +Esc +Back/);
});

test('language change warns in the effective language when KWCR_LANG overrides the saved choice', async t => {
  enableTestColor(t);
  const file = join(temporary(t), '.kwcr.env');
  saveConfig({ DEEPSEEK_API_KEY: 'fixture-value' }, file);
  for (const lang of ['en', 'zh'] as const) {
    const reload = () => loadConfig(file, { KWCR_LANG: lang });
    let rendered = false;
    await selectAction(reload(), async () => assert.fail(), values => saveConfig(values, file), {
      repo: englishRepo, reload, color: true, columns: 80, rows: 24,
      async pick(_items, _title, frame) {
        frame.action!('s',0); frame.action!('up',0); frame.action!('right',0);
        const lines = frame.render(9, false);
        assert.match(lines.at(-2)!, /\x1b\[38;5;215m/);
        const output = stripVTControlCharacters(lines.join('\n'));
        if (lang === 'en') {
          assert.doesNotMatch(output, cjk);
          assert.match(output, /Saved KWCR_LANG=zh, but env KWCR_LANG=en takes precedence/);
        } else assert.match(output, /已保存 KWCR_LANG=en，但当前环境变量 KWCR_LANG=zh 优先级更高/);
        assert.doesNotMatch(output, /✓ (?:Interface & output language|界面与输出语言)/);
        rendered = true;
        return undefined;
      },
    });
    assert(rendered);
    assert.equal(reload().lang, lang);
    assert.equal(loadConfig(file, {}).lang, lang === 'en' ? 'zh' : 'en');
  }
});

test('English raw picker defaults and post-review controls honor explicit language and KWCR_LANG', async t => {
  const previous = process.env.KWCR_LANG;
  t.after(() => {
    if (previous === undefined) delete process.env.KWCR_LANG;
    else process.env.KWCR_LANG = previous;
  });
  for (const lang of ['en', undefined] as const) for (const mode of ['picker', 'tty', 'numbered']) {
    process.env.KWCR_LANG = lang ? 'zh' : 'en';
    const isTTY = mode !== 'numbered';
    const input = Object.assign(new PassThrough(), { isTTY, isRaw: false, setRawMode: () => {} });
    let output = '';
    const stdout = { isTTY, columns: 80, write: (text: string) => { output += text; return true; } };
    const stdin = input as unknown as NodeJS.ReadStream;
    const signal = new AbortController().signal;
    if (mode === 'picker') {
      const picked = pickRaw(['Review'], { stdin, stdout, columns: 80, color: false, signal, lang });
      input.write('\x1b');
      assert.equal(await picked, undefined);
      assert.doesNotMatch(output, cjk);
      assert(output.includes('Select an action'));
      assert(output.includes('↑↓ Move · Enter Select · Esc Back'));
      continue;
    }
    const result = waitNextAction(signal, stdin, stdout as NodeJS.WriteStream, lang);
    input.end(isTTY ? 'r' : '2\n');
    assert.equal(await result, 'retry');
    assert.doesNotMatch(output, cjk);
    assert(output.includes('  Esc Menu  ·  r Re-review  ·  q Quit'));
    assert.equal(output.includes(' (1 Menu / 2 Re-review / 3 Quit)'), !isTTY);
  }
});

test('numbered menu groups review and configuration choices and onboards with a hidden key only', async () => {
  const initial = await runMenu(['invalid key', 'sample-auth-value', '2'], { apiKey: '' });
  assert.deepEqual(initial.action, ['check', '--working']);
  assert.match(initial.prompts[0].text, /粘贴.*Paste DeepSeek API Key.*hidden/);
  assert(displayWidth(initial.prompts[0].text) < 80);
  assert.deepEqual(initial.prompts.map(item => Boolean(item.hidden)), [true, true, false]);
  assert.deepEqual(initial.saved, [{ DEEPSEEK_API_KEY: 'sample-auth-value', KWCR_API_KEY: undefined }]);
  const optional = await runMenu(['', 'q'], { apiKey: '', provider: 'openai' });
  assert.match(optional.prompts[0].text, /API Key.*输入隐藏.*Esc 返回/);
  assert(optional.prompts[0].hidden);
  assert.deepEqual(optional.saved, []);
  assert.match(initial.output, /代码审查[^\n]*\n  1\).*(?:\n  [2-5]\).*){4}\n.*运行配置[^\n]*\n  6\)/);
  assert.doesNotMatch(initial.output, /科学评测集|sample-auth-value/);
  assert.deepEqual((await runMenu(['3'])).action, ['check', '--staged']);
  assert.deepEqual((await runMenu(['4'])).action, ['check', '--commit=HEAD']);
  assert.deepEqual((await runMenu(['5', '3', '1'])).action, ['check', '--commit=abcdef1234567890']);
  assert.deepEqual((await runMenu(['5', '4', 'base..head'])).action, ['check', '--range=base..head']);
  assert.deepEqual((await runMenu(['1', 'develop..HEAD'])).action, ['check', '--range=develop..HEAD']);
  assert.deepEqual((await runMenu(['5', '4', 'release'], undefined, { ...menuRepo, commits: [] })).action, ['check', '--commit=release']);
  assert.deepEqual((await runMenu(['5', '\x1b', '3'])).action, ['check', '--staged']);
});

const deepSeekModel = (model: string) => ({
  KWCR_PROVIDER: undefined, KWCR_BASE_URL: undefined, KWCR_MODEL: undefined, KWCR_API_KEY: undefined, DEEPSEEK_MODEL: model,
});

const clearCustom = {
  KWCR_FAST_MODEL: undefined, KWCR_FAST_EFFORT: undefined, KWCR_DEEP_MODEL: undefined, KWCR_DEEP_EFFORT: undefined,
  KWCR_CUSTOM_PROFILE: undefined, KWCR_CUSTOM_API_KEY: undefined,
};

test('numbered model menu configures a local endpoint, requires remote credentials, and switches language', async () => {
  const local = await runMenu(['6', '3', 'http://localhost/v1', '', 'local-model', '11', '2']);
  assert.deepEqual(local.action, ['check', '--working']);
  assert.deepEqual(local.saved, [
    { ...clearCustom, KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost/v1', KWCR_MODEL: 'local-model', KWCR_API_KEY: undefined },
    { KWCR_LANG: 'en' },
  ]);
  assert(local.prompts.find(item => item.text.startsWith('API Key'))?.hidden);
  assert.match(local.output, /自定义接入（OpenAI-compatible） +OpenAI \/ Ollama \/ OpenRouter/);
  assert.match(local.output, /本地免密钥/);
  assert.match(local.output, /10\) 静态检查（--checks） +关闭/);
  assert.match(local.output, /11\) 界面与输出语言 \/ Language +中文/);
  assert.match(local.output, /Language +English/);
  assert.equal(local.label, 'Review working tree');
  const rejected = await runMenu(['6', '3', '', '', '\x1b', 'q']);
  assert.deepEqual(rejected.saved, []);
  assert.match(rejected.output, /请输入有效的 API Key/);
  const invalid = await runMenu(['6', '3', 'http://gateway.example/v1', '\x1b', 'q']);
  assert.deepEqual(invalid.saved, []);
  assert.match(invalid.output, /Base URL 无效/);
  const remote = await runMenu(['6', '3', '', 'fixture-auth-value', 'remote-model', '6', '\x1b', 'q']);
  assert.deepEqual(remote.saved, [{ ...clearCustom, KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'https://api.openai.com/v1', KWCR_MODEL: 'remote-model', KWCR_API_KEY: 'fixture-auth-value' }]);
  assert.match(remote.output, /✓ remote-model/);
  assert.doesNotMatch(remote.output, /fixture-auth-value/);
});

test('first DeepSeek activation offers a default or management and discards cancelled model edits', async () => {
  const start = { provider: 'openai', apiKey: '', baseUrl: 'http://localhost', lang: 'en' } as const;
  const esc = '\x1b';
  for (const option of ['1', '2']) {
    const steps = option === '1' ? [] : ['1', '3', 'another-model', esc, '2', esc, '3', '2', esc, esc, esc];
    const result = await runMenu(['m', '1', esc, '1', option, ...steps, 'q'], start);
    assert.match(result.output, /deepseek-flash \/ deepseek-v4-pro[\s\S]*Activate DeepSeek official[\s\S]*Manage models & tiers…/);
    assert.equal(result.output.includes('Primary model (standard)'), option === '2');
    assert.deepEqual(result.saved, [deepSeekModel('deepseek-flash')]);
  }
});

test('DeepSeek model picker deduplicates configured names and defaults to the active model and effort', async () => {
  const esc = '\x1b';
  const result = await runMenu(['m', '1', '3', '', '', esc, esc, 'q'], {
    ...englishConfig, routing: { fast: { model: 'deepseek-chat', thinking: false },
      deep: { model: 'another-model', thinking: true, effort: 'low' } },
  });
  assert.match(result.output, /Select model · deep[\s\S]*1\) Disable tier[\s\S]*2\) deepseek-flash +Recommended[\s\S]*3\) deepseek-v4-pro +Advanced reasoning/);
  assert.match(result.output, /4\) deepseek-chat +standard · fast[\s\S]*5\) another-model +✓ Current deep[\s\S]*6\) Enter model name manually/);
  assert.deepEqual(result.saved, [{ DEEPSEEK_DEEP_MODEL: 'another-model', DEEPSEEK_DEEP_EFFORT: 'low' }]);
});

test('raw model menu switches back from keyless OpenAI-compatible and fits 80×24', async t => {
  enableTestColor(t);
  const signal = new AbortController().signal;
  const keys = ['m', '1', '\r', 's\x1b[A\x1b[D\x1bq'];
  const frames: string[][] = [];
  let lastFrame = '';
  const saved: Record<string, string | undefined>[] = [];
  const balances: (string | undefined)[] = [];
  const action = await selectAction({ apiKey: '', provider: 'openai', baseUrl: 'http://127.0.0.1/v1', model: 'local-model',
    savedDeepSeek: { model: 'deepseek-v4-pro' } }, async () => assert.fail('unexpected prompt'), values => saved.push(values), {
      repo: englishRepo, columns: 80, rows: 24, color: true,
      async loadBalance(config) { balances.push(config.provider); return { text: '¥5.00', tone: 'ok' }; },
      pick(items, title, frame) {
        const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => {} });
        frames.push(frame.render(frames.length === 1 ? frame.initial ?? 0 : 5, false));
        const result = pickRaw(items, {
          stdin: input as unknown as NodeJS.ReadStream, stdout: { write: () => true },
          color: true, columns: 80, signal, title, frame,
          screen: { clear() {}, draw(lines) { lastFrame = stripVTControlCharacters(lines.join('\n')); } },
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
  assert.equal(frames.length, 4);
  assert.equal(frames[3].length, frames[0].length);
  assert(frames.every(lines => lines.length <= 24 && lines.every(line => displayWidth(line.replace(/\x1b\[[0-9;]+m/g, '')) < 80)));
  for (const index of [0, 3]) {
    assert(frames[index].length >= 17 && frames[index].length <= 23);
    assert.match(frames[index].join('\n'),/设置/);
    assert.doesNotMatch(frames[index].join('\n'),/▌|Configure API key/);
  }
  assert.match(frames[0].join('\n'), /本地免密钥/);
  assert.match(frames[1].join('\n'), /自定义接入（OpenAI-compatible）[^\n]*✓ local-model/);
  assert.match(frames[3].join('\n'), /模型已切换为 deepseek-v4-pro/);
  assert.doesNotMatch(withoutLanguageHint(lastFrame), cjk);
  assert.match(lastFrame, /Set API key[\s\S]*deepseek-v4-pro[\s\S]*Bal ¥5\.00/);
});

test('Esc leaves manual inputs without warnings, saves or a review', async () => {
  const paths = [['r'], ['k'], ['1'], ['5', '4'], ['5', '1', '1'], ['5', '2', '1']];
  for (const lang of ['zh', 'en'] as const) {
    const config = { lang, apiKey: 'existing-value' };
    const home = (await runMenu(['q'], config)).output;
    for (const path of paths) {
      const result = await runMenu([...path, '\x1b', 'q'], config);
      assert.equal(result.action, undefined);
      assert.deepEqual(result.saved, []);
      assert.match(result.prompts.at(-2)!.text, lang === 'en' ? /Esc Back/ : /Esc 返回/);
      assert(result.output.endsWith(home), result.output);
    }
    assert.equal((await runMenu(['5', 'q', '\x1b', 'q'], config)).action, undefined);
    assert.deepEqual((await runMenu(['\x1b', '3'], config)).action, ['check', '--staged']);
  }
});

test('model, thinking and key actions save independent settings', async () => {
  for (const choice of ['6', 'm']) {
    const result = await runMenu([choice, '1', '1', '2', '1', '\x1b', '\x1b', 'q']);
    assert.deepEqual(result.saved, [{ DEEPSEEK_MODEL: 'deepseek-v4-pro', DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'high' }]);
    assert(result.prompts.every(item => !item.hidden));
    assert.match(result.output, /✓ 主模型已更新 · deepseek-v4-pro · high/);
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
        const lines = frame.render(0, false, undefined, { columns: 80, rows: 24 });
        assert(lines.length <= 23);
        assert(lines.every(line => displayWidth(line) < 80));
        const text = lines.join('\n');
        if (frames++ === 0 && apiKey) {
          assert.match(text, /余额 +¥12\.34/);
          return 8;
        }
        assert.match(text, /余额 +\$8\.76/);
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
    assert.match((await runMenu(['q'], config)).output, new RegExp(`切换思考深度 +${expected}`));
  }
  const outside = { ...menuRepo, isGit: false, workingCount: 0 };
  const result = await runMenu(['q'], undefined, outside);
  assert.match(result.output, /未在 Git 仓库（按 r 指定）/);
  assert.doesNotMatch(result.output, /工作区 0 · 暂存区 0/);
  assert.doesNotMatch(result.output, /需指定仓库/);
  assert.equal(result.output.match(/请选择仓库/g)?.length, 1);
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
  for (const lang of ['zh', 'en']) {
    const help = run('check', '--help', '--lang', lang);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--json/);
    assert.match(help.stdout, /--max-steps N.*1\.\.200/);
    assert.match(help.stdout, /--max-tokens N.*>=20000/);
    assert.match(help.stdout, /--max-duration N.*10\.\.86400/);
  }
  const human = run('check', '--staged');
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, '');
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
  assert.match(output, /参考问题 6/);
  assert.doesNotMatch(output,/另有 .*项已核验 P2/);
  assert.equal(output.match(/待人工核验，不阻断/g)?.length, 7);
  assert.match(output, /\[P0\] 待查 线索 5 \[REDACTED_SECRET:[\da-f]{8}\]（待人工核验，不阻断）/);
  assert.match(output, /影响 src\/\[REDACTED_SECRET:[\da-f]{8}\]\.ts:3-4（head）\n    建议  核对 旧字段 \[REDACTED_SECRET:[\da-f]{8}\]/);
  assert.match(output, /待查 线索 6[\s\S]*待查 线索 7/);
  assert.doesNotMatch(output, /另有 .*项待人工核验/);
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

function reportFixture(fields: Partial<ReviewResult>): ReviewResult {
  return { status: 'COMPLETE', exitCode: 0, findings: [], summary: '', limitations: [],
    coverage: [{ path: 'src/main.ts', status: 'checked' }], usage: emptyUsage(), ...fields };
}

const credentialFinding = () => localFindings([{ path: 'src/main.ts', status: 'checked', deleted: false, lines: [],
  localKeys: [{ head: 7, digest: '0123456789abcdef' }] }], new Map())[0];
const archiveText = (result: ReviewResult, lang: 'zh' | 'en') => formatArchiveMarkdown(result, {
  repo: 'sample', mode: 'staged', target: 'HEAD', model: 'stub', verdict: result.status, now: new Date(0), elapsedMs: 0,
}, '', lang);

test('80-column colored report wraps complete verified and suspected findings on aligned rails', t => {
  enableTestColor(t);
  const base = credentialFinding();
  const prefix = 'a'.repeat(65) + '/' + 'b'.repeat(64) + '中/模块/';
  const title = '标题' + 'e\u0301😀变更'.repeat(24) + '标题结束';
  const regression = '旧版已校验边界。'.repeat(12) + '归因结束';
  const recommendation = '恢复输入边界检查。'.repeat(12) + '建议结束';
  const finding: Finding = { ...base, title, regression, recommendation,
    triggerAnchor: { ...base.triggerAnchor, path: prefix + 'Source.ts', startLine: 117, endLine: 123 },
    impactAnchor: { ...base.impactAnchor, path: prefix + 'Target.ts', startLine: 456, endLine: 456 } };
  const pending: Finding = { ...finding, id: 'pending', status: 'suspected', severity: 'P1',
    impactAnchor: { ...finding.impactAnchor, path: prefix + 'Pending.ts' }, recommendation: recommendation + '待查结束' };
  const result = reportFixture({ exitCode: 1, findings: [finding, pending] });
  for (const lang of ['zh', 'en'] as const) {
    const output = stripVTControlCharacters(formatReport(result, 0, false, '', true, 80, lang));
    const rails = output.split('\n').filter(line => line.startsWith('  │ '));
    for (const line of rails) {
      assert(displayWidth(line) < 80, line);
      assert.doesNotMatch(line, /…|^  │ +\p{Mark}|\p{Surrogate}/u);
    }
    const joined = rails.map(line => line.slice(4).trimStart()).join('');
    for (const text of [regression, prefix + 'Source.ts:117-123', prefix + 'Target.ts:456', prefix + 'Pending.ts:456', pending.recommendation])
      assert(joined.includes(text), text);
    const first = rails.findIndex(line => line.includes('标题'));
    assert(first >= 0);
    assert.equal(rails[first + 1].search(/[^ │]/), rails[first].indexOf('标题'));
    assert.equal(joined.split(title).length - 1, 2);
    assert.equal(joined.split(recommendation).length - 1, 2);
  }
});

test('human reports preserve every gap, including the final path, in both languages', () => {
  const coverage: ReviewResult['coverage'] = Array.from({length:50},(_,i) => ({path:`gap-${i}.ts`,status:'skipped_budget'}));
  coverage[47].status = 'skipped_sensitive';
  coverage[48].status = 'unsupported_submodule';
  coverage[49].status = 'unsupported_lfs';
  const result = reportFixture({status:'PARTIAL',exitCode:2,coverage});
  const paths = (text: string) => text.match(/gap-\d+\.ts/g) ?? [];
  const expected = coverage.map(file=>file.path);
  for (const lang of ['zh','en'] as const) {
    const output = formatReport(result,0,false,'',false,80,lang);
    assert.deepEqual(paths(output),[...expected.slice(-3), ...expected.slice(0,-3)]);
    assert.doesNotMatch(output,/折叠|collapsed|…/);
    assert.deepEqual(paths(archiveText(result, lang)),expected);
    assert.deepEqual(JSON.parse(formatReport(result,0,true,'',false,80,lang)).coverage,coverage);
  }
});

test('terminal shard summaries retain clean and risk statements past the old 420-column limit', () => {
  for (const lang of ['zh','en'] as const) {
    const clean = lang === 'zh' ? '未发现回归问题。' : 'No regressions found. ';
    const risk = lang === 'zh' ? '发现可能导致数据丢失的回归。' : 'Regression risks data loss.';
    const summary = clean.repeat(60) + risk + 'a'.repeat(500) + ' SUMMARYEND';
    const result = reportFixture({shards:18,summary});
    const output = formatReport(result,0,false,'',false,80,lang);
    assert(output.includes(summary));
    assert(archiveText(result,lang).includes(summary));
    assert.equal(JSON.parse(formatReport(result,0,true,'',false,80,lang)).summary,summary);
  }
});


test('only Chinese human and archive reports localize exact credential and engine messages', () => {
  const finding = credentialFinding();
  const messages = [
    ['Git patch exceeded the output or execution budget.', 'Git 补丁体积或执行时间超出预算，部分文件未完整展开。'],
    ['Automatic sharding stopped at 18 shards. Lower-priority files were skipped.', '自动分片已达 18 片上限，其余低优先级文件已跳过。'],
    ['Some changed files were unavailable for full review.', '部分变更文件未能完成完整审查。'],
    ['Excluded by policy: 72 file(s).', '已按策略排除 72 个文件。'],
    ['Review interrupted or time budget expired.', '审查已中断或达到耗时上限。'],
    ['Model network failure', '模型网络请求失败。'],
    ['Some content changes had no matching Git text patch.', '部分内容变更未匹配到 Git 文本补丁。'],
    ['Generated marker newly added to existing file; reviewed anyway.', '已有文件新增了生成代码标记，仍已纳入审查。'],
    ['Root commit compared with the empty tree.', '根提交已与空树进行对比。'],
    ['Merge commit compared with parent 2.', '合并提交已与第 2 个父提交对比。'],
  ];
  const unknown = 'Merge commit compared with parent 2. Additional details.';
  const result = reportFixture({ status: 'PARTIAL', exitCode: 2, findings: [finding], limitations: [...messages.map(([en]) => en), unknown] });
  const expected = [...messages, [finding.title, '新增疑似密钥凭据'], [finding.regression, '相对基线，本次新增代码行引入了该密钥暴露风险。'],
    [finding.recommendation, '请立即移除该凭据；若已签发或外泄，请尽快轮换吊销。']];
  for (const lang of ['zh', 'en'] as const) {
    const detail = displayReport(result, '', lang).findings[0];
    assert.equal(detail.trigger, lang === 'zh' ? '有仓库读取权限的人可以看到这次变更。' : finding.trigger);
    assert.equal(detail.impact, lang === 'zh' ? '凭据可能泄露给仓库的其他读者。' : finding.impact);
    for (const text of [formatReport(result, 0, false, '', false, 80, lang), archiveText(result, lang)]) {
      assert(text.includes(unknown));
      for (const [en, zh] of expected) {
        assert(text.includes(lang === 'zh' ? zh : en), en);
        assert(!text.replace(unknown, '').includes(lang === 'zh' ? en : zh), en);
      }
    }
    assert.deepEqual(JSON.parse(formatReport(result, 0, true, '', false, 80, lang)), { schemaVersion: '1.4', ...result });
  }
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
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8', env: fixtureEnvironment(root) });
  const unbuilt = run('--version');
  assert.equal(unbuilt.status, 3, unbuilt.stderr);
  assert.match(unbuilt.stderr, /缺少编译产物.*Run pnpm run build/);

  cpSync(new URL('../dist', import.meta.url), join(pkg, 'dist'), { recursive: true });
  cpSync(new URL('../node_modules/zod', import.meta.url), join(modules, 'zod'), { recursive: true, dereference: true });
  const version = run('--version');
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), `kwcr v${packageVersion}`);
  const help = run('--help');
  assert.match(help.stdout, /English: --lang en/);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /kwcr check/);
  for (const args of [['-h'], ['-h', '--lang', 'en'], ['--lang', 'en', '-h'], ['check', '-h'], ['eval', '-h']]) {
    const short = run(...args);
    const long = run(...args.map(arg => arg === '-h' ? '--help' : arg));
    assert.equal(short.status, 0, short.stderr);
    assert.equal(long.status, 0, long.stderr);
    assert.equal(short.stdout, long.stdout);
  }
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
  const stripColor = (line: string) => line.replace(/\x1b\[[0-9;]+m/g, '');
  const tallHero = renderHeader(wideRepo, { apiKey }, 80, true, 28).split('\n');
  assert.equal(tallHero.length, 6);
  assert(tallHero.every(line => /[█╔╗╚╝═║]/.test(line)));
  for (const shade of [51, 45, 75, 141, 37, 31, 61, 97]) assert(tallHero.some(line => line.includes(`\x1b[38;5;${shade}m`)));
  assert.match(tallHero[1], /\x1b\[1mKuai Wan Code Review/);
  assert(tallHero[1].includes(`\x1b[0m\x1b[38;5;245m  v${packageVersion}\x1b[0m`));
  assert.match(tallHero[2], /◉ 严格只读/);
  assert.doesNotMatch(tallHero.join('\n'), /Verified|Zero-Framework|已就绪/);
  assert.match(renderHeader(wideRepo, { apiKey }, 100, true, 30), /feature\/v2\.35\.0/);
  assert.deepEqual(renderHeader(wideRepo, { apiKey }, 80, true, 24).split('\n'), tallHero);
  assert.deepEqual(renderHeader(wideRepo, { apiKey }, 124, true, 41).split('\n'), tallHero);
  const standard = renderHeader(wideRepo, { apiKey }, 80, true, 23).split('\n');
  assert.equal(standard.length, 2);
  const standardPlain = standard.map(stripColor);
  assert.match(standardPlain[0], new RegExp(`^◆ KWCR v${packageVersion} +◉ 严格只读$`));
  assert.match(standardPlain[1], /^项目 · feature\/v2\.35\.0 +无对比基线$/);
  assert.deepEqual(standardPlain.map(displayWidth), [78, 78]);
  const outside = { ...wideRepo, isGit: false };
  const outsideHeader = renderHeader(outside, { apiKey, thinking: false }, 80, false, 23).split('\n');
  assert.equal(outsideHeader.length, 2);
  assert.match(outsideHeader[1], /未在 Git 仓库（按 r 指定）/);
  for (const tallRepo of [wideRepo, outside]) {
    assert.equal(renderHeader(tallRepo, { apiKey }, 80, false, 28).split('\n').length, 6);
  }
  for (const [columns, rows] of [[80, 18], [80, 19], [58, 24], [63, 65]]) {
    const compact = renderHeader(wideRepo, { apiKey }, columns, false, rows).split('\n');
    assert.equal(compact.length, 2);
    assert(compact[0].startsWith(`◆ KWCR v${packageVersion}`));
  }
  let frameRendered = false;
  await selectAction({ apiKey }, async () => assert.fail('unexpected prompt'), () => assert.fail('unexpected save'), {
    repo: wideRepo, columns: 80, rows: 24, color: true,
    async pick(_items, _title, frame) {
      const lines = frame.render(0, false, undefined, { columns: 80, rows: 24 });
      assert.equal(lines.filter(line => stripColor(line).includes('█')).length,5);
      assert.match(stripColor(lines.join('\n')), /Kuai Wan Code Review.*v[\d.]+[\s\S]*项目.*工作区/);
      assert(lines.length <= 23);
      frame.action!('s',0);
      assert.match(stripColor(frame.render(0,false).join('\n')), /更换仓库路径 +项目/);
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
  const plain = renderHeader(repo, { apiKey }, 80, false, 28);
  const styled = renderHeader(repo, { apiKey }, 80, true, 28);
  assert.match(styled, /\x1b\[38;5;51m/);
  assert.doesNotMatch(styled, /\x1b\[31m|known-fixture-key/);
  assert.equal(styled.replace(/\x1b\[[0-9;]+m/g, ''), plain);
  const clipped = renderHeader(repo, { apiKey }, 68, false, 22).split('\n')[1];
  assert.match(clipped, /^猫猫仓库.*… +无对比基线$/);
  assert.doesNotMatch(clipped, /\x1b|known-fixture-key/);
  assert.equal(displayWidth(clipped), 66);
  for (const columns of [21, 40, 61, 62, 66, 80]) {
    const lines = renderHeader(repo, { apiKey }, columns, false, 24).split('\n');
    assert(lines.every(line => displayWidth(line) < columns));
    if (columns < 68) {
      assert.match(lines[0], /^◆ KWCR/);
      assert.equal(lines.length, 2);
    }
  }
});

test('balance fits standard, tall and compact headers and is scrubbed before rendering', t => {
  enableTestColor(t);
  const config = { apiKey: 'sk-' + 'fixture-balance-0000' };
  const balance = { text: '¥123.45', tone: 'ok' } as const;
  const render = (columns: number, rows: number, color = false, info: Parameters<typeof renderHeader>[5] = balance) =>
    renderHeader(menuRepo, config, columns, color, rows, info).split('\n');
  const standard = render(80, 23);
  assert.equal(standard.length, 2);
  assert.match(standard[0], /余额 ¥123\.45/);
  assert.deepEqual(standard.map(displayWidth), [78, 78]);
  const warn = { text: '¥2.50', tone: 'warn' } as const;
  assert(render(80, 23, true, warn)[0].includes('\x1b[38;5;215m余额 ¥2.50'));
  assert.match(render(58, 24)[0], /余额 ¥123\.45/);
  assert.match(render(58, 24)[1], /无对比基线/);
  assert.equal(render(58, 24).length, 2);
  for (const [columns, rows] of [[80, 24], [124, 41], [110, 32], [181, 65]]) {
    const tall = render(columns, rows);
    assert.equal(tall.length, 6);
    assert.match(tall[2], /◉ 严格只读 · 余额 ¥123\.45/);
    for (const [tone, code] of [['ok', 114], ['warn', 215], ['muted', 245]] as const)
      assert(render(columns, rows, true, { ...balance, tone })[2].includes(`\x1b[38;5;${code}m余额 ${balance.text}`));
  }
  assert.match(renderHeader(menuRepo, { apiKey: '' }, 110, false, 32), /密钥 未配置/);
  assert.match(renderHeader(menuRepo, config, 110, false, 32), /◉ 严格只读/);
  assert.doesNotMatch(renderHeader(menuRepo, config, 110, false, 32), /已就绪/);
  process.env.NO_COLOR = '';
  const dirty = render(110, 32, true, { text: `\x1b[31m\x07${config.apiKey}\n`, tone: 'warn' });
  assert.equal(dirty.length, 6);
  assert.match(dirty[2], /余额 \[REDACTED_SECRET:/);
  assert(!dirty.join('\n').includes(config.apiKey));
  assert.doesNotMatch(dirty.join('\n'), /\x1b|\x07/);
});

test('raw picker decodes navigation and restores the terminal on selection, cancellation, error and abort', async () => {
  assert.equal(decodeKey('\x1bOA'), 'up');
  assert.equal(decodeKey('\x1bOB'), 'down');
  assert.equal(decodeKey('L'), 'l');
  for (const key of 'SMTRBV') assert.equal(decodeKey(key), key.toLowerCase());
  assert.equal(decodeKey('\x1b'), 'cancel');
  for (const key of ['q', 'Q', '\x03']) assert.equal(decodeKey(key), 'quit');
  assert.deepEqual(reduceSelection(0, 'quit', 3), { index: 0 });
  assert.equal(decodeKey('K'), 'up');
  for (const key of ['m', 't', 'r', 'k', '8']) assert.equal(decodeKey(key), key);
  assert.equal(decodeKey('\x1b[D'), 'left');
  assert.equal(decodeKey('\x1b[C'), 'right');
  assert.equal(decodeKey('j'), 'down');
  assert.equal(decodeKey('z'), null);
  assert.deepEqual(reduceSelection(0, 'up', 3), { index: 2 });
  assert.deepEqual(reduceSelection(2, 'down', 3), { index: 0 });
  assert.deepEqual(reduceSelection(0, '3', 3), { index: 2, confirmed: 2 });
  for (const exit of ['enter', '\x03', '\x1b', 'error', 'abort']) {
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
    let interrupts = 0;
    const pick = pickRaw(['第一项', '第二项', '第三项'], {
      interrupt: () => { interrupts++; },
      stdin: stdin as unknown as NodeJS.ReadStream, stdout, color: true, columns: 60, signal: abort.signal,
    });
    if (exit === 'abort') abort.abort();
    else if (exit === 'enter') stdin.write(Buffer.from('qQ\x1b[B\x1b[A\x1b[A\r'));
    else stdin.write(Buffer.from(exit === 'error' ? '\x1b[B' : exit));
    if (exit === 'error') await assert.rejects(pick, /render failed/);
    else assert.equal(await pick, exit === 'enter' ? 2 : undefined);
    assert.equal(interrupts, Number(exit === '\x03'));
    assert.deepEqual(modes, [true, false]);
    assert.equal(stdin.listenerCount('data'), 0);
    assert(stdin.isPaused());
    assert(screen.endsWith('\x1b[?25h'));
    if (exit === 'enter') {
      assert.match(screen, /\x1b\[5A\x1b\[0J/);
      assert.match(screen, /▌.*第三项/);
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
  assert.deepEqual(await run(right + down + left + right + '\r'), ['check', '--staged']);
  assert.equal(writes.filter(text => text.includes('Kuai Wan Code Review')).length, 5);
  assert.match(stripVTControlCharacters(writes.join('')), /develop +→ +main[\s\S]+工作区[\s\S]+暂存区/);
  assert.deepEqual(await run('s\x1b[A\x1b[A\x1b[A' + left + right + '\x1bq'), undefined);
  assert.deepEqual(saved, []);
  assert.deepEqual(await run('b\r'), ['check', '--range=bbb..HEAD']);
  assert.match(stripVTControlCharacters(writes.join('')), /release\/stable +→ +main[\s\S]*2 次提交/);
  assert.deepEqual(await run('s' + right + left + down + right + left + '\x1bq'), undefined);
  assert.deepEqual(saved, [
    deepSeekModel('deepseek-v4-pro'), deepSeekModel('deepseek-flash'),
    { DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'max' },
    { DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'high' },
  ]);
  assert.doesNotMatch(writes.join(''), /多模型供应商|多模型接入正在迭代中/);
  assert.match(writes.join(''), /\x1b\[1;38;5;255;48;5;24m k 配置 API Key/);
  assert.match(writes.join(''), /✓ 思考深度已切换为 开启 · max/);
  const zero = { ...repo, bases: [{ ...repo.bases[0], ahead: 0 }, repo.bases[1]] };
  const result = await runMenu(['1', '5', '2', '2'], undefined, zero);
  assert.match(result.output, /无新增提交.*当前分支相对 develop/);
  assert.deepEqual(result.action, ['check', '--range=bbb..HEAD']);
});

test('post-review controls restore raw mode and cursor and support numbered input', async () => {
  for (const [keys, expected] of [['\r', 'menu'], [' ', 'menu'], ['r', 'retry'], ['R', 'retry'], ['q', 'exit'], ['Q', 'exit'], ['\x1b', 'menu'], ['\x03', 'exit']]) {
    const modes: boolean[] = [];
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: (value: boolean) => modes.push(value) });
    let output = '';
    const stdout = { isTTY: true, columns: 181, write: (text: string) => { output += text; return true; } };
    const action = waitNextAction(new AbortController().signal, input as unknown as NodeJS.ReadStream, stdout as NodeJS.WriteStream, 'zh');
    input.write(keys);
    assert.equal(await action, expected);
    assert.deepEqual(modes, [true, false]);
    assert.equal(input.listenerCount('data'), 0);
    assert.match(output, /Esc 返回主菜单  ·  r 重新审查  ·  q 退出/);
    assert(output.endsWith('\x1b[?25h'));
  }
  for (const [key, expected] of [['\x1b', 'menu'], ['1', 'menu'], ['r', 'retry'], ['2', 'retry'], ['3', 'exit'], ['q', 'exit'], ['\x03', 'exit']]) {
    const input = new PassThrough();
    const action = waitNextAction(new AbortController().signal, input as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream, 'zh');
    input.end(key + '\n');
    assert.equal(await action, expected);
  }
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
      stdin.write('j'.repeat(16) + '\x1b');
      assert.equal(await action, undefined);
    },
  });
  assert.equal(frames.length, 17);
  for (const frame of frames) {
    const text = stripVTControlCharacters(frame.join('\n'));
    assert.match(text,/PgUp\/PgDn/);
    assert.match(text,/▌/);
    assert.doesNotMatch(text,/中文…/);
    assert(frame.length <= 23);
    assert.doesNotMatch(frame.join(''), /\x1b\[(?:31|32)m|fixture-sensitive-value/);
    assert(frame.every(line => displayWidth(line.replace(/\x1b\[[0-9;]+m/g, '')) < 80));
  }
  assert.match(frames[2].at(-1)!, /3\/17/);
  assert.doesNotMatch(frames[0].join(''), /手动输入分支名/);
  assert.match(frames.at(-1)!.join(''), /手动输入分支名/);
  assert.match(frames.at(-1)!.at(-1)!, /17\/17/);
});

const hideCursor = '\x1b[?25l', clearProgress = '\r\x1b[2K', restoreCursor = clearProgress + '\x1b[?25h';

test('progress hides the cursor before the first Git frame and immediately shows each phase in both languages', () => {
  for (const lang of ['zh', 'en'] as const) {
    const output: string[] = [];
    const stream = { write: (text: string) => output.push(text), isTTY: true, columns: 80 };
    const progress = createProgress({ stream, enabled: true, color: false, lang, now: () => 0 });
    const git = lang === 'en' ? 'Reading Git diff and changed files' : '正在读取 Git 变更与文件清单';
    assert.deepEqual(output, [hideCursor, clearProgress + '⠋ ' + git + ' · 0s']);
    for (const [phase, zh, en] of [
      ['policy', '正在加载审查策略与上下文', 'Loading review policy and context'],
      ['history', '正在比对历史审查记录', 'Checking previous review history'],
      ['analyze', '正在扫描变更与规划审查', 'Scanning changes and planning review'],
      ['git', git, git],
    ] as const) {
      const before = output.length;
      progress.phase(phase);
      assert.equal(output.length, before + 1);
      assert.equal(output.at(-1)!.slice(clearProgress.length + 2), (lang === 'en' ? en : zh) + ' · 0s');
    }
    progress.stop();
    assert.equal(output.at(-1), restoreCursor);
    const stopped = output.length;
    progress.phase('git');
    progress.update({ stage: 'final', detail: null });
    progress.stop();
    assert.equal(output.length, stopped);
  }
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
  assert.deepEqual(output.slice(1, -1).map(line => line.replace(/^\r\x1b\[2K\S /, '')), [
    '正在读取 Git 变更与文件清单 · 0s', '正在识别仓库环境 · 2s', '正在审查 1 个文件 · 2s', '正在深度审查 1 个文件 · 2s',
    '正在交叉核验代码上下文 · 2s', '正在独立核验问题证据 · 2s', '正在整理审查结论 · 2s',
  ]);
  assert(output.slice(1).every(line => line.startsWith(clearProgress) && !line.includes('\n')));
  assert.equal(output.at(-1), restoreCursor);
});

test('progress counts checked files, resets shard state on each diff and fits 80 columns', () => {
  const checked = ['a.ts', 'b.ts'].map(path => ({ path, status: 'checked' }));
  const skipped = Array.from({ length: 8 }, (_, i) => ({ path: i + '.png', status: 'skipped_binary' }));
  const files = [...checked, ...skipped];
  for (const lang of ['zh', 'en'] as const) {
    const output: string[] = [];
    const stream = { write: (text: string) => output.push(text), isTTY: true, columns: 80 };
    const progress = createProgress({ stream, enabled: true, color: false, lang, now: () => 0 });
    for (const [stage, detail, zh, en] of [
      ['diff', { files, shards: 3 }, '正在审查 2 个待审文件（共 10 处变更 · 3 片）', 'Reviewing 2 files (10 changed · 3 shards)'],
      ['turn', { shard: 2 }, '正在深度审查 2 个文件（分片 2/3）', 'Analyzing 2 files (shard 2/3)'],
      ['turn', { shard: '2' }, '正在深度审查 2 个文件', 'Analyzing 2 files'],
      ['shard', { shard: 3, completed: 1, total: 3 }, '正在深度审查 2 个文件（已完成 1/3 片） ▓░░', 'Analyzing 2 files (1/3 shards done) ▓░░'],
      ['turn', { shard: 2 }, '正在深度审查 2 个文件（已完成 1/3 片） ▓░░', 'Analyzing 2 files (1/3 shards done) ▓░░'],
      ['diff', { files }, '正在审查 2 个待审文件（共 10 处变更）', 'Reviewing 2 files (10 changed)'],
      ['turn', { shard: 2 }, '正在深度审查 2 个文件', 'Analyzing 2 files'],
      ['diff', { files: checked, shards: 2 }, '正在审查 2 个文件（2 片）', 'Reviewing 2 files (2 shards)'],
      ['diff', { files: checked, shards: 1 }, '正在审查 2 个文件', 'Reviewing 2 files'],
      ['diff', { files: skipped }, '正在核对 8 个变更文件', 'Checking 8 changed files'],
      ['turn', null, '正在深度审查 8 个文件', 'Analyzing 8 files'],
      ['diff', { files: [{ path: 'a' }, { path: 'b' }], shards: '3' }, '正在审查 2 个文件', 'Reviewing 2 files'],
      ['diff', { files: [] }, '未检测到变更文件', 'No changed files found'],
      ['turn', {}, '正在深度审查代码变更', 'Analyzing code changes'],
    ] as const) {
      progress.update({ stage, detail });
      const frame = output.at(-1)!.replace(/^\r\x1b\[2K/, '');
      assert.equal(frame.slice(2), (lang === 'en' ? en : zh) + ' · 0s');
      assert(displayWidth(frame) < 80);
    }
    progress.stop();
  }
});

test('shard summaries sanitize terminal controls and credentials before fitting the width', () => {
  const output: string[] = [];
  const stream = { isTTY: true, columns: 64, write: (text: string) => output.push(text) };
  const progress = createProgress({ stream, enabled: true, color: false, apiKey: 'fixture-sensitive-value' });
  progress.update({ stage: 'shard', detail: { completed: 1, total: 2, verifiedFindings: [
    { severity: 'P1', title: '\x1b[31mfixture-sensitive-value\x1b[0m\nissue', path: '\u202eapp.ts', line: 7 },
    { severity: 'P0', title: '较长的标题'.repeat(20), path: 'module/'.repeat(20) + 'file.ts', line: 25 },
  ] } });
  progress.stop();
  const summaries = output.filter(text => text.endsWith('\n')).map(text => text.slice(clearProgress.length, -1));
  assert.equal(summaries.length, 2);
  assert.match(summaries[0], /^  \[P1\] \[REDACTED_SECRET:\w+\] issue · app.ts:7$/);
  assert.equal(summaries[1].replaceAll('\n',''),'  [P0] ' + '较长的标题'.repeat(20) + ' · ' + 'module/'.repeat(20) + 'file.ts:25');
  assert(summaries.flatMap(s=>s.split('\n')).every(line => displayWidth(line) < stream.columns));
});

test('disabled or non-TTY progress never writes a frame, finding or cursor sequence', () => {
  for (const isTTY of [true, false, undefined]) {
    const stream = { isTTY, write: () => assert.fail('unexpected progress output') };
    const silent = createProgress({ stream, enabled: !isTTY });
    for (const phase of ['git', 'policy', 'history', 'analyze'] as const) silent.phase(phase);
    for (const stage of ['fingerprint', 'diff', 'turn', 'tool', 'verifier', 'final'] as const) silent.update({ stage, detail: null });
    silent.update({ stage: 'shard', detail: { completed: 1, total: 2, verifiedFindings: [{ severity: 'P1', title: 'test', path: 'sample.ts', line: 2 }] } });
    silent.stop();
    silent.stop();
  }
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

const ttyStderr = "Object.defineProperty(process.stderr, 'isTTY', { value: true });";
function terminalFixture(t: TestContext) {
  const repo = initializeFixture({ base: { a: 'same\n' }, head: { a: 'same\n' } });
  t.after(repo.cleanup);
  return (preload: string, args: string[], input?: string) =>
    spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), bin, ...args], {
      cwd: repo.root, encoding: 'utf8', input, timeout: 10_000,
      env: { ...fixtureEnvironment(repo.root), KWCR_NO_TELEMETRY: '1', TERM: 'xterm', NO_COLOR: '', DEEPSEEK_API_KEY: 'fixture-value' },
    });
}

test('TTY initialization clears the spinner and restores the cursor before printing errors', t => {
  const run = terminalFixture(t);
  for (const [flag, value, lastPhase, reason] of [
    ['--repo', 'missing', 'Reading Git diff and changed files', /Git rev-parse failed/],
    ['--trace', 'inside.jsonl', 'Reading Git diff and changed files', /Trace path must be outside/],
    ['--config', 'a', 'Loading review policy and context', /Invalid policy config/],
    ['--previous', 'missing.json', 'Checking previous review history', /previous report/i],
  ] as const) {
    const result = run(ttyStderr, ['check', '--lang', 'en', '--no-save', flag, value]);
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.stdout, '');
    assert(result.stderr.startsWith(hideCursor + clearProgress + '⠋ Reading Git diff and changed files'));
    const [frames, error, duplicate] = result.stderr.split(restoreCursor);
    assert.equal(duplicate, undefined);
    assert(frames.split(clearProgress).at(-1)!.includes(lastPhase), frames);
    assert(error.startsWith(formatStatus('FAILED', 3, 'en')), result.stderr);
    assert.match(error, reason);
    assert.doesNotMatch(error, /\x1b/);
  }
});

test('TTY review shows history only when requested and keeps machine and dumb terminal output clean', t => {
  const run = terminalFixture(t);
  for (const args of [[], ['--previous', 'auto']]) {
    const result = run(ttyStderr, ['check', '--no-save', ...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /正在读取 Git 变更与文件清单.*正在加载审查策略与上下文.*正在扫描变更与规划审查.*未检测到变更文件/s);
    assert.equal(result.stderr.includes('正在比对历史审查记录'), args.length > 0);
    assert(result.stderr.endsWith(restoreCursor));
    assert.equal(result.stderr.split(restoreCursor).length, 2);
    assert.match(result.stdout, /审查完成/);
  }
  const dumb = run(ttyStderr + "process.env.TERM = 'dumb';", ['check', '--no-save']);
  assert.equal(dumb.status, 0, dumb.stderr);
  assert.equal(dumb.stderr, '');
  for (const flag of ['--json', '--sarif', '--explain']) {
    const result = run(ttyStderr, ['check', '--no-save', flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /\x1b|正在读取 Git/);
    if (flag === '--explain') assert.match(result.stderr, /^\[fingerprint\]/);
    else {
      assert.equal(result.stderr, '');
      const data = JSON.parse(result.stdout);
      if (flag === '--json') assert.equal(data.status, 'COMPLETE');
      else assert.equal(data.version, '2.1.0');
    }
  }
});

test('interactive cancellation exits 0 while SIGINT during check exits 2', t => {
  const run = terminalFixture(t);
  const menu = run(`
    globalThis.fetch = async () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '123.45' }] });
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    process.stdin.setRawMode = () => process.stdin;
  `, [], '\x03');
  assert.equal(menu.status, 0, menu.stderr);
  assert.match(menu.stdout, /Kuai Wan Code Review[\s\S]*设置/);
  assert.match(menu.stdout, /余额 +¥123\.45/);
  assert(menu.stdout.includes('\x1b[?1049h'));
  assert(menu.stdout.endsWith('\x1b[?1049l\x1b[?25h'));
  const refreshed = run(`
    import { PassThrough } from 'node:stream';
    Object.defineProperty(process, 'stdin', { value: new PassThrough() });
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    process.stdin.setRawMode = () => process.stdin;
    let requests = 0, ready = false;
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== 'GET' || ++requests > 2) process.exit(99);
      return Response.json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: requests === 1 ? '8.00' : '7.00' }] });
    };
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (text, ...args) {
      let key = '';
      if (text.includes('设置') && !ready) { ready = true; key = '3'; }
      else if (text.includes('仅已暂存') && requests === 1) key = '\\r';
      else if (text.includes('审查结果')) key = '\\r';
      else if (text.includes('设置') && requests === 2) key = 'q';
      if (key) setImmediate(() => process.stdin.emit('data', key));
      return write(text, ...args);
    };
  `, []);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.match(refreshed.stdout, /余额 +\$8\.00[\s\S]*审查结果[\s\S]*余额 +\$7\.00/);
  const checking = run(`
    Object.defineProperty(process.stderr, 'isTTY', { value: true });
    process.stderr.write = function (text, ...args) {
      const wrote = Object.getPrototypeOf(this).write.call(this, text, ...args);
      if (text.includes('正在扫描变更与规划审查')) process.emit('SIGINT');
      return wrote;
    };
  `, ['check']);
  assert.equal(checking.status, 2, checking.stderr);
  assert.match(checking.stdout, /退出码 2/);
  assert(checking.stderr.endsWith(restoreCursor));
  assert.match(checking.stderr, /正在扫描变更与规划审查/);
  assert.doesNotMatch(checking.stderr, /\x1b\[[0-9;]*m/);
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


function inspectPages(result: ReviewResult, lang: 'en'|'zh', nested = false) {
  const frame = resultFrame(displayReport(result,'sensitive-fixture',lang),'Scope '+ 'feature/'.repeat(17)+'BRANCHEND',lang,true,nested,1910,['reports/'+'folder/'.repeat(16)+'FILEEND']);
  const key = (input: string) => frame.action!(decodeKey(input),0);
  const draw = (columns: number, rows: number) => {
    const data = frame.render(0,false,undefined,{columns,rows});
    const lines = data.map(stripVTControlCharacters);
    assert(lines.length < rows && lines.every(s=>displayWidth(s)<columns));
    assert.doesNotMatch(lines.join(''),/…|sensitive-fixture|\x07/);
    return lines;
  };
  const read = (cols: number, rows: number) => {
    key('\x1b[H');
    const all = new Map<number,string>();
    for (;;) {
      const lines = draw(cols,rows);
      const pos = /PgUp\/PgDn  (\d+)–(\d+) \/ (\d+)/.exec(lines.join('\n'));
      if (!pos) return lines.map(v=>v.slice(1)).join('');
      const [,start,end,total] = pos.map(Number);
      assert(start<=all.size+1 && end>all.size,JSON.stringify({cols,rows,received:all.size,start,end,total,first:lines[0]}));
      for (let j=start;j<=end;j++) all.set(j,lines[j-start+1].slice(1));
      if (end===total) break;
      key('\x1b[6~');
    }
    return [...all.values()].join('');
  };
  return { key, draw, read };
}
test('all results, both code anchors, verification, restrictions and paths survive wrapping and navigation', () => {
  const seed=credentialFinding();
  const findings=Array.from({length:19},(_,i): Finding=>({
    ...seed, id:'id'+i, title:'并发重试与重复更新 '.repeat(11)+'TITLEEND'+i, severity:i===0?'P1':'P2',status:i>10?'suspected':'verified',
    triggerAnchor:{...seed.triggerAnchor,path:'src/'+'nested/'.repeat(23)+'TRIGGEREND.ts',code:'    first  line\n\t'+'文'.repeat(100)+'CODEEND'},
    impactAnchor:{...seed.impactAnchor,path:'lib/'+'nested/'.repeat(25)+'IMPACTEND.ts',code:'    apply()    SECONDEND'},
    change:'changed CHANGEEND', regression:'because REGRESSIONEND', impact:'impacted IMPACTEND'+i,
    guardCheck:{checked:true,note:'verified '.repeat(13)+'GUARDEND',evidenceIds:['PROOFEND']},
    evidenceIds:['DATAEND'], recommendation:'try '.repeat(96)+'FIXEND'+i+' sensitive-fixture\x07',
  }));
  const result=reportFixture({exitCode:1,findings,summary:'Summary '.repeat(111)+'SUMMARYEND',limitations:Array.from({length:9},(_,i)=>'Limit #'+i),
    coverage:Array.from({length:35},(_,i)=>({path:'gap'+i+'.ts',status:'skipped_budget'}))});
  for (const lang of ['zh','en'] as const) for (const [cols,rows] of [[40,12],[80,24],[124,41],[170,55]]) {
    const {key,draw,read}=inspectPages(result,lang,lang==='en');
    const overview=read(cols,rows);
    for (let i=0;i<19;i++) assert(overview.includes('TITLEEND'+i) && overview.includes('IMPACTEND'+i));
    assert(overview.includes('BRANCHEND'));
    key('\x1b[F');
    const chosen=draw(cols,rows);
    assert(chosen[0].includes('19 / 19'));
    key('\r');
    const detail=read(cols,rows);
    for (const part of ['TITLEEND18','TRIGGEREND.ts','    first  line','CODEEND','IMPACTEND.ts','    apply()    SECONDEND','CHANGEEND','REGRESSIONEND','GUARDEND','PROOFEND','DATAEND','FIXEND18']) assert(detail.includes(part),part);
    const previous=draw(cols,rows);
    key(' ');
    const report=read(cols,rows);
    for (const part of ['FILEEND','SUMMARYEND','FIXEND18','TITLEEND10','Limit #8','gap34.ts']) assert(report.includes(part),part);
    key('\x1b'); assert.deepEqual(draw(cols,rows),previous);
    key('\x1b'); assert.deepEqual(draw(cols,rows),chosen);
    key('\x1b[A'); key('\r'); key('\x1b[6~');
    const old=draw(cols,rows);
    assert(draw(170,55)[0].includes('18 / 19'));
    assert.deepEqual(draw(cols,rows),old);
  }
});
test('empty results advertise Esc and accept Enter, with quit and retry on the main report', () => {
  for (const lang of ['en','zh'] as const) for (const nested of [true,false]) {
    const {key,read} = inspectPages(reportFixture({}),lang,nested);
    const text = read(124,41);
    assert.match(text, lang === 'en' ? /Esc +Back to home  ›/ : /Esc +返回首页  ›/);
    assert.match(text, lang === 'en' ? /Esc Back/ : /Esc 返回/);
    if (!nested) {
      assert.match(text, lang === 'en' ? /r Retry   Esc Back   q Quit/ : /r 重审   Esc 返回   q 退出/);
      assert.equal(key('R'),1);
      assert.equal(key('Q'),'exit');
    } else assert.equal(key('q'),'draw');
    assert.equal(key('\x1b'),0);
    assert.equal(key('\r'),0);
  }
});

test('a result with no findings keeps all limitations and the final paragraph for every status', () => {
  for (const status of ['COMPLETE','PARTIAL','STALE','FAILED'] as const) {
    const result=reportFixture({status,exitCode:status==='COMPLETE'?0:status==='FAILED'?3:2,summary:'摘要'.repeat(840)+'ENDSUMMARY',
      limitations:Array.from({length:24},(_,i)=>'Limit '+i+' '+ '检查失败'.repeat(16)+'ENDLIMIT'+i)});
    const {read}=inspectPages(result,'zh');
    const text=read(80,24);
    assert(text.includes(status) && text.includes('ENDSUMMARY'));
    for (const [i] of result.limitations.entries()) assert(text.includes('ENDLIMIT'+i));
  }
});
test('long account messages, branch names, repository, commits and model names are fully readable without exposing credentials', async () => {
  const long='数据同步/'.repeat(25);
  const repo={...englishRepo,name:long+'REPOEND',branch:long+'BRANCHEND',commits:[{...englishRepo.commits[0],subject:long+'SUBJECTEND'}]};
  await selectAction({apiKey:'sensitive-fixture',model:long+'MODELEND'}, async()=>assert.fail(),()=>assert.fail(),{
    repo,color:true,balance:{text:'¥123.45 / $8.00',tone:'ok'},async pick(_,__,frame) {
      const read=()=>{
        frame.action!('home',0);
        const parts:string[]=[];
        let last=0;
        for (;;) {
          const screen=frame.render(0,false,undefined,{columns:80,rows:24}).map(stripVTControlCharacters);
          assert(screen.length<24 && screen.every(v=>displayWidth(v)<80));
          const text=screen.join('\n');
          assert.doesNotMatch(text,/sensitive-fixture|…/);
          parts.push(text);
          const pos=/PgUp\/PgDn  (\d+)–(\d+) \/ (\d+)/.exec(text);
          if (!pos || pos[2]===pos[3])break;
          assert(Number(pos[2])>last);
          last=Number(pos[2]); frame.action!('pageDown',0);
        }
        return parts.join('').replace(/\s/g,'');
      };
      const text=read();
      for (const part of ['REPOEND','BRANCHEND','MODELEND','¥123.45/$8.00'])assert(text.includes(part),part);
      frame.action!('tab',0);assert(read().includes('SUBJECTEND'));
      frame.action!('s',0);assert(read().includes('MODELEND'));
      return undefined;
    },
  });
});

test('Never round a lower bound up or display a positive subtotal as zero.', () => {
  for (const [value, expected] of [[0.012399, '0.0123'],[0.00000008, '8e-8']] as const) {
    const result = reportFixture({status:'PARTIAL',exitCode:2,usage:{...emptyUsage(),unknownBilling:true,knownCostCny:value}});
    const page = inspectPages(result,'zh');
    const amount = '≥ ¥' + expected;
    assert(formatReport(result,0,false).includes(amount));
    assert(page.read(80,24).includes(amount));
    page.key(' ');
    assert(page.read(40,12).includes(amount));
  }
});

test('saved custom key stays out of DeepSeek previews, progress, reports, SARIF and archives', t => {
  const active = 'active-ds-key', retained = 'retained-custom-secret-val';
  const config = loadConfig(join(temporary(t), '.kwcr.env'), {
    DEEPSEEK_API_KEY: active, KWCR_CUSTOM_PROFILE: JSON.stringify({ provider: 'openai' }), KWCR_CUSTOM_API_KEY: retained,
  });
  const keys = configSecrets(config);
  assert.deepEqual(keys, [active, retained]);
  const text = active + ' ' + retained;
  const result = reportFixture({ summary: text, findings: [{ ...credentialFinding(), title: text }] });
  const view = summarizeDiff([{ path: retained + '.ts', status: 'checked', deleted: false, lines: [{ kind: '+', head: 1, text }] }]);
  const screen = canvas(124, 41, false);
  assert(previewFrame(view, active, 'en', screen, 41).join('').includes(retained));
  const saved = saveReviewReport({ root: temporary(t), repoRoot: temporary(t), explicit: true, protectedDirs: [],
    mode: 'staged', targetLabel: text, model: retained, elapsedMs: 0, result, apiKey: keys });
  assert(!('skipped' in saved));
  const progress: string[] = [];
  const display = createProgress({ enabled: true, color: false, apiKey: keys,
    stream: { isTTY: true, columns: 124, write: line => progress.push(line) } });
  try {
    display.update({ stage: 'shard', detail: { verifiedFindings: [{ title: text, path: retained, severity: 'P0', line: 1 }] } });
  } finally { display.stop(); }
  for (const output of [
    previewFrame(view, keys, 'en', screen, 41).join('\n'), progress.join(''), formatReport(result, 0, false, keys),
    formatReport(result, 0, true, keys), formatSarif(result, keys), JSON.stringify(displayReport(result, keys, 'en')),
    formatSavedPath(text, keys, 'en', false, 80), saved.dir,
    ...[saved.jsonPath, saved.markdownPath, saved.latestJsonPath, saved.latestMarkdownPath].map(path => readFileSync(path, 'utf8')),
  ]) {
    assert(!output.includes(retained) && !output.includes(active));
    assert.match(output, /REDACTED/);
  }
});

test('CLI redacts the saved key from disk and environment in JSON, trace and explain output', t => {
  const retained = 'retained-custom-secret-val';
  const path = retained + '.ts';
  const repo = initializeFixture({ base: { [path]: 'export const a = 1;\n' }, head: { [path]: 'export const a = 2;\n' } });
  t.after(repo.cleanup);
  const response = { choices: [{ finish_reason: 'tool_calls', message: { reasoning_content: 'Fixture review', tool_calls: [
    { id: 'fixture', type: 'function', function: { name: 'submit_review', arguments: JSON.stringify({ findings: [], summary: retained }) } },
  ] } }] };
  const mock = 'globalThis.fetch = async () => Response.json(' + JSON.stringify(response) + ');';
  for (const fromFile of [true, false]) {
    const home = temporary(t), trace = join(home, 'trace.jsonl');
    const env = { ...fixtureEnvironment(home), DEEPSEEK_API_KEY: 'active-ds-key', KWCR_CUSTOM_API_KEY: fromFile ? undefined : retained };
    if (fromFile) saveConfig({ KWCR_CUSTOM_PROFILE: JSON.stringify({ provider: 'anthropic' }), KWCR_CUSTOM_API_KEY: retained }, join(home, '.kwcr.env'));
    const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), bin, 'check',
      '--staged', '--json', '--trace', trace, '--explain', '--no-save'], { cwd: repo.root, encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    for (const output of [run.stdout, run.stderr, readFileSync(trace, 'utf8')]) {
      assert(!output.includes(retained));
      assert.match(output, /REDACTED_SECRET/);
    }
  }
});
