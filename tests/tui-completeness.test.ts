import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { loadConfig, saveConfig } from '../src/config.js';
import { selectAction } from '../src/interactive.js';
import type { BalanceInfo } from '../src/llm/deepseek.js';
import type { Language } from '../src/types.js';
import { displayWidth, type RepoSummary } from '../src/ui.js';

const repo: RepoSummary = { isGit: true, root: '.', name: 'review-kit', branch: 'main', workingCount: 1, stagedCount: 0,
  branches: [], bases: [], commits: [{ sha: 'abcdef1234567890', shortSha: 'abcdef1', subject: 'Change' }] };

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(process.cwd(), '.eval-tui-complete-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('KWCR_CHECKS config defaults off, round-trips and rejects invalid values', t => {
  const file = join(tempDir(t), '.kwcr.env');
  assert.equal(loadConfig(file, {}).checks, false);
  saveConfig({ KWCR_CHECKS: 'enabled' }, file);
  assert.equal(loadConfig(file, {}).checks, true);
  saveConfig({ KWCR_CHECKS: 'disabled' }, file);
  assert.equal(loadConfig(file, {}).checks, false);
  for (const value of ['on', 'true', 'ENABLED', '']) {
    assert.throws(() => saveConfig({ KWCR_CHECKS: value }, file), /KWCR_CHECKS/);
  }
  for (const value of ['on', 'true', 'ENABLED']) {
    assert.throws(() => loadConfig(file, { KWCR_CHECKS: value }), /KWCR_CHECKS/);
  }
  assert.equal(loadConfig(file, {}).checks, false);
});

test('settings panel has six localized rows and toggles KWCR_CHECKS with arrows, Enter and c', async t => {
  const file = join(tempDir(t), '.kwcr.env');
  saveConfig({ DEEPSEEK_API_KEY: 'fixture-key', KWCR_LANG: 'zh' }, file);
  const reload = () => loadConfig(file, {});
  const saved: Record<string, string | undefined>[] = [];
  let step = 0;
  await selectAction(reload(), async () => assert.fail('unexpected prompt'), values => {
    saved.push({ ...values });
    saveConfig(values, file);
  }, {
    repo, reload, columns: 80, rows: 24,
    async pick(_items, _title, frame) {
      const render = () => {
        const lines = frame.render(frame.initial ?? 0, false, undefined, { columns: 80, rows: 24 }).map(stripVTControlCharacters);
        assert(lines.length < 24);
        for (const line of lines) assert(displayWidth(line) < 80, line);
        return lines.join('\n');
      };
      if (step === 0) {
        step = 1;
        assert.equal(frame.action!('s', 0), 'draw');
        const text = render();
        for (const label of ['切换模型', '切换思考深度', '更换仓库路径', '配置 API Key', '静态检查（--checks）', '界面与输出语言 / Language'])
          assert(text.includes(label), label);
        for (const hotkey of ['m ', 't ', 'r ', 'k ', 'c ', 'l ']) assert(text.includes(hotkey), hotkey);
        assert.match(text, /静态检查（--checks） +关闭/);
        for (let i = 0; i < 4; i++) frame.action!('down', 0);
        assert.match(render(), /▌.*c 静态检查（--checks）.*◂ 关闭 ▸/);
        assert.equal(frame.action!('right', 0), 'draw');
        assert.equal(reload().checks, true);
        assert.match(render(), /开启（tsc \/ ruff \/ go vet） ▸/);
        assert.match(render(), /✓ 已开启静态检查（--checks）/);
        assert.equal(frame.action!('left', 0), 'draw');
        assert.equal(reload().checks, false);
        assert.match(render(), /✓ 已关闭静态检查/);
        assert.equal(frame.action!('enter', 0), 9);
        return 9;
      }
      if (step === 1) {
        step = 2;
        assert.equal(reload().checks, true);
        assert.match(render(), /✓ 已开启静态检查（--checks）/);
        assert.equal(frame.action!('c', 0), 9);
        return 9;
      }
      assert.equal(reload().checks, false);
      assert.match(render(), /✓ 已关闭静态检查/);
      assert.equal(frame.action!('cancel', 0), 'draw');
      assert.equal(frame.action!('c', 0), 9);
      return undefined;
    },
  });
  assert.equal(reload().checks, false);
  assert.deepEqual(saved, [
    { KWCR_CHECKS: 'enabled' }, { KWCR_CHECKS: 'disabled' },
    { KWCR_CHECKS: 'enabled' }, { KWCR_CHECKS: 'disabled' },
  ]);
});

test('saved KWCR_CHECKS injects --checks into TUI review args only when enabled', async () => {
  const run = (checks: boolean) => selectAction({ apiKey: 'fixture-key', checks }, async () => assert.fail('unexpected prompt'),
    () => assert.fail('unexpected save'), { repo, async pick() { return 12; } });
  assert.deepEqual(await run(true), ['check', '--working', '--checks']);
  assert.deepEqual(await run(false), ['check', '--working']);
});

test('pickPanel footer uses explicit edit hints, fits compact width and ignores q while Esc goes back', async () => {
  let step = 0;
  await selectAction({ apiKey: 'fixture-key', lang: 'zh' }, async () => assert.fail('unexpected prompt'), () => assert.fail('unexpected save'), {
    repo, columns: 80, rows: 24,
    async pick(_items, _title, frame) {
      if (step++ === 0) return 5;
      if (step === 2) {
        const plain = (columns: number) => {
          const lines = frame.render(frame.initial ?? 0, false, undefined, { columns, rows: 24 }).map(stripVTControlCharacters);
          assert(lines.length < 24);
          for (const line of lines) assert(displayWidth(line) < columns, line);
          return lines.join('\n');
        };
        assert.match(plain(80), /↑↓ 移动  Enter 修改\/选择  Esc 返回/);
        assert.match(plain(24), /↑↓ Enter Esc/);
        assert.equal(frame.action!('quit', 0), 'draw');
        assert.equal(frame.action!('cancel', 0), undefined);
        return undefined;
      }
      return undefined;
    },
  });
});

test('Custom provider panel shows drill-down markers, tests connectivity and switches back to provider picker', async () => {
  let step = 0, loads = 0;
  const config = { apiKey: 'fixture-key', provider: 'openai' as const, model: 'gpt-4.1', effort: 'high' as const,
    baseUrl: 'https://gateway.example/v1', lang: 'en' as const, checks: false };
  await selectAction(config, async () => assert.fail('unexpected prompt'), () => assert.fail('unexpected save'), {
    columns: 161, rows: 58,
    async loadModels(cfg) {
      loads++;
      assert.equal(cfg.provider, 'openai');
      assert.equal(cfg.baseUrl, 'https://gateway.example/v1');
      return { ok: true, models: ['gpt-4.1', 'gpt-6', 'gpt-5'] };
    },
    async pick(_items, _title, frame) {
      const render = () => frame.render(frame.initial ?? 0, false, undefined, { columns: 161, rows: 58 })
        .map(stripVTControlCharacters).join('\n');
      if (step === 0) { step = 1; return 5; }
      if (step === 1) { step = 2; return 2; }
      if (step === 2) {
        step = 3;
        const text = render();
        assert.doesNotMatch(text, /\p{Script=Han}/u);
        assert.match(text, /gpt-4\.1 · high ›/);
        assert.equal(text.match(/Off · uses primary ›/g)?.length, 2);
        assert.match(text, /Endpoint & API key[^\n]*›/);
        assert.match(text, /Test connection/);
        assert.match(text, /Switch provider…[^\n]*DeepSeek \/ Anthropic ›/);
        return 4;
      }
      if (step === 3) {
        step = 4;
        assert.match(render(), /✓ Connected · 3 models found/);
        return 5;
      }
      if (step === 4) {
        step = 5;
        const text = render();
        assert.match(text, /Switch model/);
        assert.match(text, /DeepSeek official/);
        assert.match(text, /Custom · Anthropic/);
        assert.match(text, /Custom · OpenAI-compatible/);
        return undefined;
      }
      return undefined;
    },
  });
  assert.equal(step, 5);
  assert.equal(loads, 1);
});

test('Custom connection failures show localized redacted reasons in ZH and EN', async () => {
  const messages = {
    zh: { auth: '× 鉴权失败', network: '× 请求超时', invalid: '× 无法连接端点', unsupported: '× 端点不支持模型列表' },
    en: { auth: '× Authentication failed', network: '× Request timed out', invalid: '× Cannot connect to endpoint', unsupported: '× Endpoint lacks /v1/models' },
  } as const;
  for (const [lang, reason] of [['zh', 'auth'], ['zh', 'network'], ['zh', 'invalid'], ['zh', 'unsupported'], ['en', 'auth'], ['en', 'network']] as const) {
    let step = 0;
    const config = { apiKey: 'fixture-secret', provider: 'anthropic' as const, model: 'claude-sonnet-4-5',
      baseUrl: 'https://gateway.example/v1', lang, checks: false };
    await selectAction(config, async () => assert.fail('unexpected prompt'), () => assert.fail('unexpected save'), {
      columns: 161, rows: 58,
      async loadModels() { return { ok: false, reason }; },
      async pick(_items, _title, frame) {
        const render = () => frame.render(frame.initial ?? 0, false, undefined, { columns: 161, rows: 58 })
          .map(stripVTControlCharacters).join('\n');
        if (step === 0) { step = 1; return 5; }
        if (step === 1) { step = 2; return 1; }
        if (step === 2) { step = 3; return 4; }
        if (step === 3) {
          step = 4;
          const text = render();
          assert(text.includes(messages[lang][reason]), `${lang} ${reason}: ${text}`);
          assert(!text.includes('fixture-secret'));
          if (lang === 'en') assert.doesNotMatch(text, /\p{Script=Han}/u);
          return undefined;
        }
        return undefined;
      },
    });
    assert.equal(step, 4);
  }
});

test('DeepSeek official connection test probes balance and falls back without crashing', async () => {
  const cases: [Language, (() => Promise<BalanceInfo | undefined>) | undefined, string][] = [
    ['zh', async () => ({ text: '¥12.34', tone: 'ok' }), '✓ DeepSeek 连接正常 · ¥12.34'],
    ['en', async () => undefined, '× Cannot connect to DeepSeek'],
    ['zh', undefined, '× 无法连接 DeepSeek'],
  ];
  for (const [lang, balance, expected] of cases) {
    let step = 0;
    const config = { apiKey: 'fixture-secret', lang, model: 'deepseek-flash', checks: false };
    await selectAction(config, async () => assert.fail('unexpected prompt'), () => assert.fail('unexpected save'), {
      columns: 161, rows: 58, loadBalance: balance,
      async pick(_items, _title, frame) {
        const render = () => frame.render(frame.initial ?? 0, false, undefined, { columns: 161, rows: 58 })
          .map(stripVTControlCharacters).join('\n');
        if (step === 0) { step = 1; return 5; }
        if (step === 1) { step = 2; return 0; }
        if (step === 2) { step = 3; return 4; }
        if (step === 3) {
          step = 4;
          const text = render();
          assert(text.includes(expected), text);
          assert(!text.includes('fixture-secret'));
          if (lang === 'en') assert.doesNotMatch(text, /\p{Script=Han}/u);
          return undefined;
        }
        return undefined;
      },
    });
    assert.equal(step, 4);
  }
});

test('settings panel labels and notes stay bilingual with zero stray CJK in English', async () => {
  for (const lang of ['zh', 'en'] as const) {
    let checked = false;
    await selectAction({ apiKey: 'fixture-key', lang }, async () => assert.fail('unexpected prompt'), () => assert.fail('unexpected save'), {
      repo, columns: 161, rows: 58,
      async pick(_items, _title, frame) {
        if (checked) return undefined;
        checked = true;
        assert.equal(frame.action!('s', 0), 'draw');
        const text = frame.render(0, false, undefined, { columns: 161, rows: 58 }).map(stripVTControlCharacters).join('\n');
        const expected = lang === 'en'
          ? ['Settings', 'Switch model', 'Static checks (--checks)', 'Off', 'Language', 'c Static checks (--checks)']
          : ['设置', '切换模型', '静态检查（--checks）', '关闭', '界面与输出语言 / Language', 'c 静态检查（--checks）'];
        for (const item of expected) assert(text.includes(item), `${lang}: ${item}`);
        if (lang === 'en') assert.doesNotMatch(text, /\p{Script=Han}/u);
        return undefined;
      },
    });
    assert.equal(checked, true);
  }
});
