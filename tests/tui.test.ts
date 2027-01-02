import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { fixtureEnvironment, initializeFixture } from '../eval/fixture.js';
import { retainKey } from '../src/security/guard.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { pickRaw, selectAction } from '../src/interactive.js';
import { createScreen } from '../src/terminal.js';
import { createProgress } from '../src/trace.js';
import { canvas, displayWidth, formatModelBadge, isLightTerminal, palette, renderHeader, type RepoSummary } from '../src/ui.js';

const sampleRepo: RepoSummary = {
  isGit: true,
  root: '.',
  name: '支付核心🚀中文仓库名称特别长',
  branch: 'feat/tui-upgrade-😀',
  workingCount: 4,
  stagedCount: 2,
  branches: [{ name: 'release/v2', ref: 'refs/heads/release/v2', subject: '发布准备' }],
  bases: [],
  commits: [{ sha: '1234567890abcdef', shortSha: '1234567', subject: '修复并发竞争' }],
};

class VirtualTerminal {
  cols: number;
  rows: number;
  mainGrid: string[][];
  altGrid: string[][];
  inAlt = false;
  cursorVisible = true;
  altEnters = 0;
  altExits = 0;
  cx = 0;
  cy = 0;
  savedMain: [number, number] = [0, 0];
  savedCur: [number, number] = [0, 0];

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.mainGrid = Array.from({ length: rows }, () => Array<string>(cols).fill(' '));
    this.altGrid = Array.from({ length: rows }, () => Array<string>(cols).fill(' '));
  }

  get grid() {
    return this.inAlt ? this.altGrid : this.mainGrid;
  }

  resize(cols: number, rows: number) {
    const reflow = (grid: string[][]) => {
      const next: string[][] = [];
      for (const row of grid) {
        const text = row.filter(ch => ch !== '\0').join('').trimEnd();
        if (!text) {
          next.push(Array<string>(cols).fill(' '));
          continue;
        }
        let line: string[] = [];
        let used = 0;
        for (const ch of text) {
          const w = displayWidth(ch);
          if (w === 0) continue;
          if (used + w > cols) {
            while (line.length < cols) line.push(' ');
            next.push(line);
            line = [];
            used = 0;
          }
          line.push(ch);
          if (w === 2) line.push('\0');
          used += w;
        }
        while (line.length < cols) line.push(' ');
        next.push(line);
      }
      while (next.length < rows) next.push(Array<string>(cols).fill(' '));
      return next.length > rows ? next.slice(-rows) : next;
    };
    this.altGrid = reflow(this.altGrid);
    this.cols = cols;
    this.rows = rows;
    while (this.mainGrid.length < rows) this.mainGrid.push(Array<string>(cols).fill(' '));
    this.cx = Math.min(this.cx, cols - 1);
    this.cy = Math.min(this.cy, rows - 1);
  }

  write(data: string) {
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === '\x1b') {
        if (data[i + 1] === '7') { this.savedCur = [this.cx, this.cy]; i += 2; continue; }
        if (data[i + 1] === '8') { [this.cx, this.cy] = this.savedCur; i += 2; continue; }
        if (data[i + 1] === '[') {
          let j = i + 2;
          while (j < data.length && (data.charCodeAt(j) < 0x40 || data.charCodeAt(j) > 0x7e)) j++;
          const seq = data.slice(i + 2, j);
          const cmd = data[j] ?? '';
          i = j + 1;
          if (seq === '?1049' && cmd === 'h') {
            this.savedMain = [this.cx, this.cy];
            this.inAlt = true;
            this.altEnters++;
            this.altGrid = Array.from({ length: this.rows }, () => Array<string>(this.cols).fill(' '));
            this.cx = 0;
            this.cy = 0;
          } else if (seq === '?1049' && cmd === 'l') {
            this.inAlt = false;
            this.altExits++;
            [this.cx, this.cy] = this.savedMain;
          } else if (seq === '?25' && cmd === 'l') this.cursorVisible = false;
          else if (seq === '?25' && cmd === 'h') this.cursorVisible = true;
          else if (cmd === 'H') {
            const [r, c] = seq.split(';');
            this.cy = Math.max(0, Math.min(this.rows - 1, (Number(r) || 1) - 1));
            this.cx = Math.max(0, Math.min(this.cols - 1, (Number(c) || 1) - 1));
          } else if (cmd === 'A') {
            this.cy = Math.max(0, this.cy - (Number(seq) || 1));
          } else if (cmd === 'K') {
            const mode = Number(seq || '0');
            if (mode === 0) for (let x = this.cx; x < this.cols; x++) this.grid[this.cy][x] = ' ';
            else if (mode === 2) this.grid[this.cy] = Array<string>(this.cols).fill(' ');
          } else if (cmd === 'J') {
            const mode = Number(seq || '0');
            if (mode === 0 || mode === 2) {
              const startY = mode === 2 ? 0 : this.cy;
              for (let x = mode === 2 ? 0 : this.cx; x < this.cols; x++) this.grid[startY][x] = ' ';
              for (let y = startY + 1; y < this.rows; y++) this.grid[y] = Array<string>(this.cols).fill(' ');
            }
          }
          continue;
        }
        i += 2;
        continue;
      }
      if (ch === '\r') this.cx = 0;
      else if (ch === '\n') {
        if (this.cy + 1 < this.rows) this.cy++;
        else { this.grid.shift(); this.grid.push(Array<string>(this.cols).fill(' ')); }
      } else if (ch >= ' ') {
        const code = data.codePointAt(i)!;
        const glyph = String.fromCodePoint(code);
        if (glyph.length === 2) i++;
        const w = displayWidth(glyph);
        if (w > 0) {
          if (this.cx + w > this.cols) {
            this.cx = 0;
            if (this.cy + 1 < this.rows) this.cy++;
            else { this.grid.shift(); this.grid.push(Array<string>(this.cols).fill(' ')); }
          }
          this.grid[this.cy][this.cx] = glyph;
          if (w === 2 && this.cx + 1 < this.cols) this.grid[this.cy][this.cx + 1] = '\0';
          this.cx = Math.min(this.cols - 1, this.cx + w);
        }
      }
      i++;
    }
  }

  snapshot() {
    return this.grid.map(row => row.filter(ch => ch !== '\0').join('').trimEnd()).join('\n');
  }
}

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(process.cwd(), '.eval-tui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('alternate screen atomic redraw leaves zero reflow ghosts across 94x30 -> 60x15 -> 40x12 -> 80x24 -> submenu -> 40x12 -> 161x58 -> 94x30', async t => {
  const dir = tempDir(t);
  const file = join(dir, '.kwcr.env');
  saveConfig({ DEEPSEEK_API_KEY: 'fixture-key' }, file);
  const reload = () => loadConfig(file, {});

  const vt = new VirtualTerminal(94, 30);
  vt.write('PRIOR_SHELL_HISTORY_LINE_1\r\nPRIOR_SHELL_HISTORY_LINE_2\r\n');
  const writes: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 94,
    rows: 30,
    write(chunk: string) {
      writes.push(chunk);
      vt.write(chunk);
      return true;
    },
  }) as unknown as NodeJS.WriteStream;
  const screen = createScreen(stdout, true);
  const resizeTo = (cols: number, rows: number) => {
    vt.resize(cols, rows);
    stdout.columns = cols;
    stdout.rows = rows;
    stdout.emit('resize');
  };

  let pickCall = 0;
  stdout.write('\x1b[?1049h\x1b[?25l');
  try {
    await selectAction(reload(), async () => assert.fail('unexpected prompt'), values => saveConfig(values, file), {
      repo: sampleRepo,
      reload,
      columns: 94,
      rows: 30,
      color: true,
      balance: { text: '密钥无效', tone: 'warn' },
      pick(items, title, frame) {
        const step = pickCall++;
        const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => {} });
        const pending = pickRaw(items, {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout,
          color: true,
          columns: stdout.columns,
          rows: stdout.rows,
          signal: new AbortController().signal,
          title,
          frame,
          screen,
        });
        if (step === 0) {
          assert.match(vt.snapshot(), /██╗[\s\S]*Kuai Wan Code Review[\s\S]*密钥无效/);
          stdin.write('s\x1b[A');
          resizeTo(60, 15);
          assert.match(vt.snapshot(), /↑↓/);
          resizeTo(40, 12);
          const lang40 = vt.snapshot();
          assert.match(lang40, /密钥无效/);
          assert.match(lang40, /↑↓.*←→.*Enter.*Esc/);
          assert.doesNotMatch(lang40.split('\n').filter(Boolean).at(-1)!, /…/);
          stdin.write('\x1b[C');
          assert.match(vt.snapshot(), /Invalid key/);
          resizeTo(80, 24);
          stdin.write('\x1b[B');
          assert.equal(vt.snapshot().match(/▌/g)?.length, 1);
          stdin.write('\x1bm');
        } else if (step === 1) {
          assert.match(vt.snapshot(), /◆ Switch model[\s\S]*DeepSeek official +✓ deepseek-flash/);
          stdin.write('qQ\r');
        } else if (step === 2) {
          assert.match(vt.snapshot(), /◆ DeepSeek official[\s\S]*Primary model \(standard\)/);
          resizeTo(40, 12);
          const model40 = vt.snapshot();
          assert((model40.match(/Recommended/g)?.length ?? 0) <= 1, model40);
          assert.equal(model40.match(/◆/g)?.length, 1, model40);
          assert.equal(model40.match(/▌/g)?.length, 1, model40);
          assert.match(model40, /↑↓ Move  Enter Edit\/Select  Esc Back/);
          stdin.write('qQ');
          stdin.write('\x1b[B');
          assert.match(vt.snapshot(), /▌ +Fast tier/);
          stdin.write('\x1b');
        } else if (step === 3) {
          assert.match(vt.snapshot(), /◆ Switch model/);
          stdin.write('\x1b');
        } else {
          resizeTo(161, 58);
          assert.match(vt.snapshot(), /○ Branch.*● Working tree/);
          assert.match(vt.snapshot(), /l 中文/);
          stdin.write('L');
          assert.match(vt.snapshot(), /l English/);
          stdin.write('l');
          assert.match(vt.snapshot(), /l 中文/);
          assert.equal(pickCall, 5);
          resizeTo(94, 30);
          const back94 = vt.snapshot();
          assert.doesNotMatch(back94, /10\/10/, back94);
          assert.doesNotMatch(back94, /▌|Switch model/);
          assert.match(back94, /Space.*Preview/);
          assert.match(back94, /██╗[\s\S]*Kuai Wan Code Review[\s\S]*Invalid key/);
          stdin.write('q');
        }
        return pending;
      },
    });
  } finally {
    stdout.write('\x1b[?1049l\x1b[?25h');
  }

  assert.equal(stdout.listenerCount('resize'), 0);
  assert.equal(vt.inAlt, false);
  assert.equal(vt.cursorVisible, true);
  assert.equal(vt.altEnters, 1);
  assert.equal(vt.altExits, 1);
  const restored = vt.snapshot();
  assert.match(restored, /PRIOR_SHELL_HISTORY_LINE_1[\s\S]*PRIOR_SHELL_HISTORY_LINE_2/);
  assert.doesNotMatch(restored, /Switch model|██╗/);
  const altFrames = writes.filter(chunk => chunk.startsWith('\x1b[H') && chunk !== '\x1b[H\x1b[J');
  assert(altFrames.length >= 8);
  assert(altFrames.every(chunk => chunk.includes('\x1b[K') && chunk.endsWith('\x1b[J')));
});

test('interactive() pairs 1049h/1049l on cold boot, onboarding prompt, review selection and abort, and skips alt screen on dumb/non-TTY', async t => {
  const repo = initializeFixture({ base: { 'a.ts': 'same\n' }, head: { 'a.ts': 'same\n' } });
  t.after(repo.cleanup);
  const home = tempDir(t);
  const bin = fileURLToPath(new URL('../bin/kwcr.mjs', import.meta.url));

  const runCli = (preload: string, env: NodeJS.ProcessEnv = {}, input = 'q') =>
    spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), bin], {
      cwd: repo.root,
      encoding: 'utf8',
      input,
      timeout: 10_000,
      env: { ...fixtureEnvironment(home), KWCR_NO_TELEMETRY: '1', HOME: home, USERPROFILE: home, TERM: 'xterm-256color', ...env },
    });

  const slowBoot = runCli(`
    import { PassThrough } from 'node:stream';
    Object.defineProperty(process, 'stdin', { value: new PassThrough() });
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    process.stdin.setRawMode = () => process.stdin;
    globalThis.fetch = async () => {
      await new Promise(r => setTimeout(r, 40));
      return new Response(null, { status: 401 });
    };
    const write = process.stdout.write.bind(process.stdout);
    let resized = false;
    let quit = false;
    process.stdout.write = function (text, ...args) {
      if (!resized && String(text).includes('正在读取仓库与账户状态')) {
        resized = true;
        queueMicrotask(() => {
          Object.assign(process.stdout, { columns: 161, rows: 58 });
          process.stdout.emit('resize');
        });
      }
      if (!quit && String(text).includes('设置')) {
        quit = true;
        setImmediate(() => process.stdin.emit('data', 'q'));
      }
      return write(text, ...args);
    };
  `, { DEEPSEEK_API_KEY: 'fixture-key' }, '');
  assert.equal(slowBoot.status, 0, slowBoot.stderr);
  assert(slowBoot.stdout.startsWith('\x1b[?1049h\x1b[?25l'));
  assert.match(slowBoot.stdout, /正在读取仓库与账户状态[\s\S]*\x1b\[H\x1b\[J[\s\S]*正在读取仓库与账户状态/);
  assert(slowBoot.stdout.endsWith('\x1b[?1049l\x1b[?25h'));

  const dumb = runCli(`
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    process.stdin.setRawMode = () => process.stdin;
    globalThis.fetch = async () => Response.json({ is_available: true, balance_infos: [] });
  `, { TERM: 'dumb', DEEPSEEK_API_KEY: 'fixture-key' }, 'q\n');
  assert.equal(dumb.status, 0, dumb.stderr);
  assert.doesNotMatch(dumb.stdout, /\x1b\[\?1049[hl]/);

  const onboarding = runCli(`
    import { PassThrough } from 'node:stream';
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode(v) { this.isRaw = v; return this; } });
    Object.defineProperty(process, 'stdin', { value: input });
    Object.assign(process.stdout, { isTTY: true, columns: 80, rows: 24 });
    let stage = 0;
    globalThis.fetch = async url => {
      if (stage !== 1 || new URL(url).pathname !== '/user/balance') process.exit(2);
      stage = 2;
      return new Response(null, { status: 401 });
    };
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (text, ...args) {
      const result = write(text, ...args);
      if (stage === 0 && String(text).includes('输入隐藏 / hidden')) {
        stage = 1;
        setImmediate(() => input.write('onboarding-placeholder\\r'));
      } else if (stage === 2 && String(text).includes('设置')) {
        stage = 3;
        setImmediate(() => input.write('q'));
      }
      return result;
    };
  `, {}, '');
  assert.equal(onboarding.status, 0, onboarding.error?.message ?? onboarding.stderr);
  const captured = onboarding.stdout;
  assert(captured.startsWith('\x1b[?1049h\x1b[?25l'));
  assert.match(stripVTControlCharacters(captured), /输入隐藏 \/ hidden[\s\S]*设置[\s\S]*密钥无效/);
  assert(captured.endsWith('\x1b[?1049l\x1b[?25h'));
  assert.doesNotMatch(stripVTControlCharacters(captured + onboarding.stderr), /onboarding-placeholder/);
});

test('focus-aware hints cover 60x15 Move, 40x12 Exit/Back, non-Git repo guidance and status preservation', async () => {
  for (const isGit of [true, false]) {
    const repo = { ...sampleRepo, isGit };
    for (const [cols, rows, _headerRows] of [[94, 30, 6], [80, 24, 6], [80, 23, 2], [60, 15, 2], [40, 12, 2]] as const) {
      let step = 0;
      await selectAction({ apiKey: 'fixture-key' }, async () => assert.fail(), () => {}, {
        repo,
        columns: cols,
        rows,
        color: true,
        balance: { text: '密钥无效', tone: 'warn' },
        async pick(_items, _title, frame) {
          if (step++ === 0) {
            const render = () => {
              const lines = frame.render(0,false,undefined,{columns:cols,rows});
              assert(lines.length < rows);
              const plain = lines.map(stripVTControlCharacters);
              for (const line of plain) assert(displayWidth(line) < cols, line);
              assert.match(plain.join('\n'), /密钥无效/);
              assert.doesNotMatch(lines.join('\n'), /\x1b\[38;5;(?:114|28)m|已就绪|Ready/);
              return plain;
            };
            const home = render();
            assert.match(home.join('\n'), isGit ? /Enter.*开始审查/ : /Enter.*选择仓库/);
            assert.match(home.at(-1)!, /q/);
            if (!isGit) assert.doesNotMatch(home.join('\n'), /需指定仓库|基线/);
            else {
              frame.action!('1',0);
              assert.match(render().join('\n'), /手动输入范围/);
            }
            frame.action!('s',0);
            for (let row=5;row<11;row++) {
              const settings = render(), hint = settings.at(-1)!;
              assert.match(hint,/↑↓.*Enter.*Esc/);
              assert.doesNotMatch(hint,/…/);
              if ([5,6,9,10].includes(row)) assert.match(hint,/←→/);
              frame.action!('down',0);
            }
            frame.action!('down',0); frame.action!('right',0);
            const withStatus = frame.render(0,false).map(stripVTControlCharacters);
            assert.match(withStatus.at(-2)!, /✓ 思考深度已切换为/);
            assert.match(withStatus.at(-1)!, /←→.*Esc/);
            frame.action!('cancel',0);
            return 5;
          }
          if (step === 3) {
            const back = frame.render(0, false, undefined, { columns: cols, rows }).map(stripVTControlCharacters);
            assert.match(back.at(-1)!, /q/);
            return undefined;
          }
          const sub = frame.render(0, false, undefined, { columns: cols, rows }).map(stripVTControlCharacters);
          assert(sub.length < rows);
          const subHint = sub.at(-1)!;
          assert.doesNotMatch(subHint, /…/);
          assert.match(subHint, /↑↓ 移动  Enter 修改\/选择  Esc 返回/);
          const narrow = frame.render(0, false, undefined, { columns: 24, rows: 24 }).map(stripVTControlCharacters);
          assert.match(narrow.at(-1)!, /↑↓ Enter Esc/);
          return undefined;
        },
      });
      assert.equal(step, 3);
    }
  }
});

test('headers and palette adapt cleanly across 80x24 hero, 80x23 compact, light COLORFGBG and NO_COLOR', () => {
  assert.equal(isLightTerminal({ COLORFGBG: '0;15' }), true);
  assert.equal(isLightTerminal({ COLORFGBG: '12;7' }), true);
  assert.equal(isLightTerminal({ TERM_BACKGROUND: 'light' }), true);
  assert.equal(isLightTerminal({ COLORFGBG: '15;0' }), false);
  assert.equal(isLightTerminal({}), false);

  const dark = palette(true, { TERM: 'xterm-256color' });
  const light = palette(true, { TERM: 'xterm-256color', COLORFGBG: '0;15' });
  const plain = palette(true, { TERM: 'xterm-256color', COLORFGBG: '0;15', NO_COLOR: '' });
  assert.equal(dark.bold('Title'), '\x1b[1mTitle\x1b[0m');
  assert.equal(light.bold('Title'), '\x1b[1mTitle\x1b[0m');
  assert.doesNotMatch(dark.bold('Title') + light.bold('Title'), /1;97/);
  assert.notEqual(dark.brand('KWCR'), light.brand('KWCR'));
  assert.notEqual(dark.activeRow(' item '), light.activeRow(' item '));
  assert.equal(plain.brand('KWCR'), 'KWCR');
  assert.equal(plain.activeRow('item'), 'item');

  for (const [cols, rows] of [[100, 32], [80, 24], [80, 23], [60, 15], [40, 12], [32, 8]]) {
    for (const lang of ['zh', 'en'] as const) {
      const rendered = renderHeader(sampleRepo, { apiKey: '', provider: 'openai', baseUrl: 'http://localhost/v1', lang }, cols, false, rows, { text: '¥1.00（不足）', tone: 'warn' });
      const text = stripVTControlCharacters(rendered);
      for (const line of text.split('\n')) assert(displayWidth(line) <= cols, `${cols}x${rows} ${lang}: ${line}`);
      assert(text.includes('KWCR') || text.includes('Kuai Wan Code Review'));
      if (cols === 32) {
        assert.equal(text.split('\n').length, 1);
        assert.match(text, lang === 'en' ? /^◆ KWCR .*… · ¥1\.00 \(low\)$/ : /^◆ KWCR .*… · ¥1\.00（不足）$/);
      } else assert.match(text, lang === 'en' ? /1\.00 \(low\)/ : /1\.00（不足）/);
      assert.doesNotMatch(text, /Verified|Zero-Framework|已就绪|Ready/);
    }
  }
});

test('createScreen reuses displayWidth for CJK/emoji wrapping and supports single-write alternate screen mode', () => {
  const writes: string[] = [];
  const stdout = { columns: 10, write: (text: string) => { writes.push(text); return true; } };
  const inline = createScreen(stdout);
  inline.draw(['中文😀测a'.repeat(2)]);
  inline.clear();
  assert.equal(writes.at(-1), '\x1b[2A\x1b[0J');

  const altWrites: string[] = [];
  const alt = createScreen({ columns: 40, write: (text: string) => { altWrites.push(text); return true; } }, true);
  alt.draw(['first', 'second']);
  assert.deepEqual(altWrites, ['\x1b[Hfirst\x1b[K\r\nsecond\x1b[K\x1b[J']);
  alt.clear();
  assert.equal(altWrites.at(-1), '\x1b[H\x1b[J');
});

test('progress floors shard bar until 25/25, preserves 24/25 and time on 40 columns, and never overflows ultra-narrow widths', () => {
  const files = Array.from({ length: 25 }, (_, i) => ({ path: `f-${i}.ts`, status: 'checked' }));

  const wideOut: string[] = [];
  const wide = createProgress({ stream: { isTTY: true, columns: 80, write: s => wideOut.push(s) }, enabled: true, color: false, now: () => 0 });
  wide.update({ stage: 'diff', detail: { files, shards: 25 } });
  wide.update({ stage: 'shard', detail: { completed: 24, total: 25 } });
  const at24 = wideOut.at(-1)!.replace(/^\r\x1b\[2K/, '');
  assert.match(at24, /24\/25/);
  assert.match(at24, /▓▓▓▓▓▓▓░/);
  assert.doesNotMatch(at24, /▓▓▓▓▓▓▓▓/);
  wide.update({ stage: 'shard', detail: { completed: 25, total: 25 } });
  const at25 = wideOut.at(-1)!.replace(/^\r\x1b\[2K/, '');
  assert.match(at25, /25\/25/);
  assert.match(at25, /▓▓▓▓▓▓▓▓/);
  wide.stop();

  let now = 0;
  const col40Out: string[] = [];
  const col40 = createProgress({ stream: { isTTY: true, columns: 40, write: s => col40Out.push(s) }, enabled: true, color: false, now: () => now });
  col40.update({ stage: 'diff', detail: { files, shards: 25 } });
  now = 12_000;
  col40.update({ stage: 'shard', detail: { completed: 24, total: 25 } });
  const narrow24 = col40Out.at(-1)!.replace(/^\r\x1b\[2K/, '');
  assert(displayWidth(narrow24) < 40, narrow24);
  assert.match(narrow24, /24\/25/);
  assert.match(narrow24, /12s/);
  assert.doesNotMatch(narrow24, /已完成 2…|▓|░|%/);
  col40.stop();

  for (const columns of [28, 18, 12, 6, 2, 1]) {
    const tinyOut: string[] = [];
    const tiny = createProgress({ stream: { isTTY: true, columns, write: s => tinyOut.push(s) }, enabled: true, color: true, now: () => 9_000 });
    tiny.update({ stage: 'diff', detail: { files, shards: 25 } });
    tiny.update({ stage: 'shard', detail: { completed: 24, total: 25 } });
    const plain = stripVTControlCharacters(tinyOut.at(-1)!.replace(/^\r\x1b\[2K/, ''));
    assert(displayWidth(plain) <= Math.max(1, columns - 1), `cols=${columns}: "${plain}"`);
    if (columns >= 12) assert.match(plain, /24\/25/);
    tiny.stop();
  }
});

test('model badges distinguish providers and count only configured tiers', () => {
  const routing = { fast: { thinking: false }, deep: { thinking: true } };
  assert.equal(formatModelBadge({}, 'en'), 'deepseek-flash');
  assert.equal(formatModelBadge({ provider: 'deepseek', model: 'deepseek-v4-pro', routing }, 'zh'), 'deepseek-v4-pro (3档)');
  assert.equal(formatModelBadge({ routing }, 'en'), 'deepseek-flash (3 tiers)');
  assert.equal(formatModelBadge({ provider: 'anthropic', model: 'claude' }, 'en'), 'Anthropic · claude');
  assert.equal(formatModelBadge({ provider: 'openai', model: 'gpt-5', routing }, 'en'), 'OpenAI · gpt-5 (3 tiers)');
  assert.equal(formatModelBadge({ provider: 'openai', routing: { deep: routing.deep } }, 'zh'), 'OpenAI · gpt-5 (2档)');
});

const viewports = [[40, 12], [60, 15], [80, 24], [124, 41], [161, 58]];
const esc = '\x1b';
for (const lang of ['zh', 'en'] as const) {
  const en = lang === 'en';
  const checkFrame = (lines: string[], columns: number, rows: number) => {
    const plain = lines.map(stripVTControlCharacters);
    assert(plain.length < rows && plain.every(line => displayWidth(line) < columns), plain.join('\n'));
    const text = plain.join('\n');
    if (en) assert.doesNotMatch(text.replaceAll('l 中文', ''), /\p{Script=Han}/u);
    return text;
  };
  const tierLabels = en ? ['Primary model (standard)', 'Fast tier (screening / low-risk)', 'Deep tier (high-risk / P0)']
    : ['主模型（standard）', '轻审模型（fast · 筛查/低风险）', '深审模型（deep · 高风险/P0）'];
  const reset = en ? 'Reset to single model (clear tiers)' : '恢复单模型模式（清空分档）';
  const enable = en ? 'Enable recommended tiers (low / high / max)' : '一键启用推荐分档（low / high / max）';
  const testLabel = en ? 'Test connection' : '测试连接';
  const switchLabel = en ? 'Switch provider…' : '切换服务商…';
  const endpointLabel = en ? 'Endpoint & API key' : '端点与密钥';
  const native = en ? 'DeepSeek official' : 'DeepSeek 官方';
  const saved = en ? 'Saved · ' : '已保存 · ';
  const suffix = en ? ' · 3 tiers' : ' · 3档';
  test(lang + ' native mixed tiers edit atomically, preselect, disable and reset without reloading', async () => {
    const writes: unknown[] = [];
    const steps = [
      5, 0, 0, undefined, 0, 1, undefined, 1, 0, undefined, 2, 1, undefined,
      3, undefined, 0, 0, 0, 0, 1, 1, 0, 2, 2, 0, 2, 2, undefined, 1, 0, 2, 0,
      3, 3, undefined, undefined, undefined,
    ];
    const cursors = [0, -1, -1, 0, 0, 0, 0];
    const flash = 'deepseek-flash', pro = 'deepseek-v4-pro';
    await selectAction({ lang, apiKey: 'fixture' }, async () => assert.fail(), values => writes.push(values), {
      color: true,
      async pick(items, title, frame) {
        assert(steps.length, title);
        const index = frame.initial ?? 0;
        const render = (columns: number, rows: number, focus = index) =>
          checkFrame(frame.render(focus, false, undefined, { columns, rows }), columns, rows);
        for (const [columns, rows] of viewports) {
          render(columns, rows);
          if (items.length < 10) render(columns, rows, items.length - 1);
        }
        const text = render(161, 58);
        const n = writes.length;
        if (title === native) {
          assert.deepEqual(items, [...tierLabels, [0, 6, 8].includes(n) ? enable : reset, testLabel, switchLabel]);
          assert(text.includes(flash + ' · high'), text);
          if (n === 0) assert(text.includes(en ? 'Off · uses primary' : '未启用（跟随主模型）'));
          if (n === 1 && steps[0] === undefined) {
            const notice = en ? '✓ Recommended tiers enabled · low / high / max' : '✓ 已启用推荐分档 · low / high / max';
            for (const [w, h] of viewports) assert(render(w, h).replace(/\s+/g, ' ').includes(notice), render(w, h));
          }
          if (n === 4) assert(text.includes(flash + ' · low') && text.includes(pro + ' · max'), text);
        } else if (title === (en ? 'Switch model' : '切换模型') && n === 1) {
          assert(text.includes('✓ ' + flash + suffix), text);
        } else if (title.startsWith(en ? 'Select model · ' : '选择模型 · ')) {
          assert.equal(items.at(-1), en ? 'Enter model name manually…' : '手动输入模型名…');
          if (n > 0) {
            assert.equal(items[index], n >= 4 && title.endsWith('deep') ? pro : flash);
            assert.match(text, /▌[^\n]*✓/);
            if (!title.endsWith('standard')) assert.equal(items[0], en ? 'Disable tier (use primary)' : '关闭此档（跟随主模型）');
          }
          if (n === 1) assert(text.includes('standard · fast · deep'));
        } else if (title.endsWith(en ? 'Thinking effort' : '思考深度')) {
          const active = cursors.shift()!;
          assert.equal(index, Math.max(0, active));
          assert.equal(text.includes('✓'), active >= 0);
          if (active >= 0) assert.match(text, /▌[^\n]*✓/);
          if (title.startsWith('fast')) assert.deepEqual(items, ['low', 'off', 'high', 'max']);
          if (title.startsWith('deep')) assert.deepEqual(items, ['max', 'high', 'low']);
        }
        return steps.shift();
      },
    });
    assert.deepEqual([steps, cursors], [[], []]);
    const clearFast = { DEEPSEEK_FAST_MODEL: undefined, DEEPSEEK_FAST_EFFORT: undefined };
    const clearDeep = { DEEPSEEK_DEEP_MODEL: undefined, DEEPSEEK_DEEP_EFFORT: undefined };
    const standard = { DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'high' };
    const recommended = { ...standard, ...clearFast, ...clearDeep, DEEPSEEK_FAST_EFFORT: 'low', DEEPSEEK_DEEP_EFFORT: 'max' };
    assert.deepEqual(writes, [recommended, { ...standard, DEEPSEEK_MODEL: flash },
      { DEEPSEEK_FAST_MODEL: flash, DEEPSEEK_FAST_EFFORT: 'low' }, { DEEPSEEK_DEEP_MODEL: pro, DEEPSEEK_DEEP_EFFORT: 'max' },
      clearFast, clearDeep, recommended, { ...clearFast, ...clearDeep }]);
  });

  test(lang + ' saved providers share a panel, retain model and tiers and cancel both edits', async t => {
    const root = tempDir(t);
    for (const provider of ['anthropic', 'openai'] as const) {
      const path = join(root, provider), reload = () => loadConfig(path, {});
      saveConfig({ KWCR_LANG: lang, KWCR_PROVIDER: provider, KWCR_MODEL: 'primary', KWCR_BASE_URL: 'http://localhost',
        KWCR_FAST_MODEL: 'screen', KWCR_FAST_EFFORT: 'off', KWCR_DEEP_MODEL: 'reason', KWCR_DEEP_EFFORT: 'max',
        DEEPSEEK_MODEL: 'deepseek-v4-pro', DEEPSEEK_FAST_MODEL: 'deepseek-flash', DEEPSEEK_FAST_EFFORT: 'low',
        DEEPSEEK_DEEP_EFFORT: 'max' }, path);
      const before = reload(), custom = provider === 'anthropic' ? 1 : 2;
      const steps = [5, custom, 0, undefined, 0, 1, undefined, 1, 1, undefined, 2, 1, undefined,
        undefined, 0, undefined, 0, 1, 0, undefined, undefined, custom, 0, undefined];
      let writes = 0, balances = 0;
      await selectAction(before, async () => assert.fail(), values => { saveConfig(values, path); writes++; }, {
        reload, async loadBalance(cfg) { balances++; assert.equal(cfg.model, 'deepseek-v4-pro'); return undefined; },
        async pick(items, title, frame) {
          assert(steps.length, title);
          const render = (columns: number, rows: number) =>
            checkFrame(frame.render(frame.initial ?? 0, false, undefined, { columns, rows }), columns, rows);
          for (const [columns, rows] of viewports) render(columns, rows);
          const text = render(161, 58);
          if (items[0] === tierLabels[0]) {
            if (title === native) {
              assert.equal(writes, 1);
              assert.deepEqual(items, [...tierLabels, reset, testLabel, switchLabel]);
              assert.match(text, /deepseek-v4-pro · high[\s\S]*deepseek-flash · low[\s\S]*deepseek-v4-pro · max/);
            } else {
              assert.equal(writes, 0);
              assert.equal(title, (en ? 'Custom · ' : '自定义接入 · ') + (custom === 1 ? 'Anthropic' : 'OpenAI-compatible'));
              assert.deepEqual(items, [...tierLabels, endpointLabel, reset, testLabel, switchLabel]);
              assert.match(text, /primary · high[\s\S]*screen · off[\s\S]*reason · max[\s\S]*localhost · /);
            }
          } else if (items[0] === native) {
            assert(text.includes(saved + (writes ? 'primary' : 'deepseek-v4-pro') + suffix), text);
          } else if (title === native) {
            assert.deepEqual(items, en ? ['Activate saved config', 'Manage models & tiers…'] : ['启用已保存配置', '管理模型与分档…']);
            assert(text.includes('deepseek-v4-pro' + suffix));
          }
          return steps.shift();
        },
      });
      assert.deepEqual([steps, writes, balances, reload()], [[], 2, 1, before]);
    }
  });

  test(lang + ' three-tier dashboard keeps the read-only badge on the settings row', async () => {
    await selectAction({ lang, apiKey: 'fixture-key', provider: 'anthropic', model: 'claude-sonnet-4-5',
      routing: { fast: { thinking: false }, deep: { thinking: true } } }, async () => assert.fail(), () => assert.fail(), {
      repo: { ...sampleRepo, name: 'example', commits: [], branches: [] }, color: true,
      async pick(_, __, frame) {
        for (const [columns, rows] of viewports) {
          const lines = frame.render(0, false, undefined, { columns, rows });
          const text = checkFrame(lines, columns, rows);
          const summary = text.split('\n').filter(line => line.includes('◇'));
          assert.equal(summary.length, 1, text);
          assert.match(summary[0], en ? /s Settings .*Anthropic.*  ◇ (Read-only|RO) *$/ : /s 设置 .*Anthropic.*  ◇ (严格只读|只读) *$/);
          assert(displayWidth(summary[0].trim()) <= canvas(columns, rows, false).w);
        }
        return undefined;
      },
    });
  });

  test(lang + ' standard writes once per confirmation and tier cursors follow active efforts', async () => {
    const long = 'example-' + 'long-model-'.repeat(12);
    const writes: unknown[] = [];
    const steps = [
      6, undefined, 5, 2,
      0, undefined, 0, 0, undefined,
      0, 0, 4, 0, 1, 2,
      1, 1, 2, 1, 2, undefined,
      2, 1, 1, 2, 2, undefined,
      undefined, undefined, undefined,
    ];
    const depths = [1, 1, 1, 4, -1, 2, -1, 1];
    const panels = ['primary · medium', 'primary · medium', 'primary · medium', long + ' · off', 'primary · max'];
    await selectAction({ lang, apiKey: '', baseUrl: 'http://localhost', provider: 'openai', model: 'primary', effort: 'medium' },
      async () => assert.fail(), values => writes.push(values), {
        async loadModels() { return { ok: true, models: [long, 'primary'] }; },
        async pick(items, title, frame) {
          assert(steps.length, title);
          const initial = frame.initial ?? 0;
          const render = (columns: number, rows: number) => checkFrame(frame.render(initial, false, undefined, { columns, rows }), columns, rows);
          if (items.length < 10) for (const [columns, rows] of viewports) render(columns, rows);
          const text = render(161, 58);
          if (items[0].includes('standard') && panels.length) {
            const expected = panels.shift()!;
            const first = text.split(items[1])[0];
            assert(first.replace(/\s/g, '').includes(expected.replace(/\s/g, '')), text);
            if (expected.endsWith('max')) assert(text.includes((en ? '✓ Primary model updated' : '✓ 主模型已更新') + ' · ' + expected));
            if (expected.endsWith('medium')) assert.equal(writes.length, 0);
          }
          if (title.endsWith(en ? 'Thinking effort' : '思考深度')) {
            const active = depths.shift()!;
            assert.equal(frame.initial, Math.max(0, active));
            assert.equal(text.match(/✓/g)?.length ?? 0, Number(active >= 0));
            if (active >= 0) assert.match(text, /▌[^\n]*✓/);
            assert.match(text, en ? /Recommended/ : /推荐/);
          }
          return steps.shift();
        },
      });
    assert.deepEqual([steps, depths, panels], [[], [], []]);
    assert.deepEqual(writes, [
      { KWCR_MODEL: long, KWCR_THINKING: 'disabled' },
      { KWCR_MODEL: 'primary', KWCR_THINKING: 'enabled', KWCR_REASONING_EFFORT: 'max' },
      { KWCR_FAST_MODEL: 'primary', KWCR_FAST_EFFORT: 'medium' },
      { KWCR_DEEP_MODEL: 'primary', KWCR_DEEP_EFFORT: 'max' },
    ]);
  });

  test(lang + ' raw provider hub, live filtering, tier edits, refresh and cancellation fit all viewports', async t => {
    const root = tempDir(t);
    for (const [columns, rows] of viewports) {
      const file = join(root, String(columns));
      const reload = () => loadConfig(file, {});
      saveConfig({ KWCR_LANG: lang, KWCR_PROVIDER: 'openai', KWCR_BASE_URL: 'http://localhost', KWCR_MODEL: 'primary' }, file);
      const frames: string[] = [];
      const snapshots: ReturnType<typeof reload>[] = [];
      const keys = [
        'sm', 'qQ\r',
        '1', 'gpt-5\r', esc,
        '1', 'qQ\x7f\x1b\x1b',
        '1', '\x1b[6~\x1b[5~\x1b[F\x1b[H\x1b[B\x1b[Agpt-5x\b\r', '2',
        '2', 'claude\r', esc,
        '2', 'claude\r', 'q\r',
        '3', 'new-id\r', '2',
        '2', '\x1b[H\r',
        '1', '\x1b[F\r', esc,
        '5', esc, esc, 'q\x1bq',
      ];
      const remote = ['gpt-5', 'claude', ...Array.from({ length: 25 }, (_, i) => 'sample-' + i), 'primary'];
      let loads = 0;
      await selectAction(reload(), async () => assert.fail(), changes => {
        saveConfig(changes, file);
        snapshots.push(reload());
      }, {
        columns, rows, reload, color: true,
        async loadModels(cfg) {
          assert.equal(cfg.provider, 'openai');
          return ++loads === 1 ? { ok: true, models: remote } : { ok: false, reason: 'unsupported' };
        },
        pick(items, title, frame) {
          const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode() {} });
          const pending = pickRaw(items, {
            stdin: input as unknown as NodeJS.ReadStream, stdout: { write: () => true }, columns, rows, title,
            frame, signal: new AbortController().signal, color: true,
            screen: { clear() {}, draw(lines) { frames.push(checkFrame(lines, columns, rows)); } },
          });
          assert(keys.length, title);
          input.write(keys.shift()!);
          return pending;
        },
      });
      assert.deepEqual(keys, []);
      assert.equal(loads, 2);
      assert.equal(snapshots.length, 5);
      assert.equal(snapshots[0].model, 'gpt-5');
      assert.deepEqual(snapshots[1].routing?.fast, { model: 'claude', thinking: false });
      assert.deepEqual(snapshots[2].routing?.deep, { model: 'new-id', thinking: true, effort: 'max' });
      assert.equal(snapshots[3].routing?.fast, undefined);
      assert.deepEqual(snapshots[3].routing?.deep, snapshots[2].routing?.deep);
      assert.equal(snapshots[4].routing, undefined);
      const hub = frames.find(text => text.includes(en ? 'DeepSeek official' : 'DeepSeek 官方'))!;
      assert.match(hub, en ? /Custom · Anthropic/ : /自定义接入（Anthropic）/);
      assert.match(hub, /▌ +.*OpenAI-compatible[\s\S]*✓ primary/);
      assert.equal(hub.match(/✓/g)?.length, 1);
      const output = frames.join('\n');
      const firstPicker = frames.find(text => text.includes(en ? 'Filter: ' : '筛选: '))!;
      assert.match(firstPicker, /▌ +primary +✓/);
      assert.match(firstPicker, columns >= 60 ? en ? /Type to filter/ : /输入筛选/ : /↑↓ Enter Esc/);
      assert.match(output, /: qQ +(\(0\/28\))/);
      assert.match(output, /: gpt-5 +\(1\/28\)/);
      assert.match(output, en ? /Use "new-id"/ : /使用 "new-id"/);
      assert.match(output, /\/v1\/models/);
      assert.match(output, en ? /Current standard/ : /当前 standard/);
    }
  });

  test(lang + ' numbered custom setup, endpoint edit, cache invalidation and manual fallback', async t => {
    const root = tempDir(t);
    for (const [columns, rows] of viewports) {
      const file = join(root, String(columns)), reload = () => loadConfig(file, {});
      saveConfig({ KWCR_LANG: lang, DEEPSEEK_API_KEY: 'fixture' }, file);
      const answers = ['m', 'q', '2', '', 'fixture-value', '2', 'm', '', '1', '1', '1',
        '2', '2', '3', '3', '1', '1', '4', 'https://gateway.example/v1', '', '1', '3', 'manual', '1', esc, esc,
        'm', '3', 'http://localhost', '', 'fallback', 'q'];
      const loads: string[] = [], screens: string[] = [];
      const snapshots: ReturnType<typeof reload>[] = [];
      await selectAction(reload(), async (text, hidden) => {
        assert(answers.length, text);
        if (en) assert.doesNotMatch(text, /\p{Script=Han}/u);
        if (/api key/i.test(text)) assert(hidden);
        return answers.shift()!;
      }, changes => {
        saveConfig(changes, file);
        snapshots.push(reload());
      }, {
        columns, rows, reload,
        write(text) { screens.push(checkFrame(text.trimEnd().split('\n'), columns, rows)); },
        async loadModels(cfg) {
          loads.push(cfg.baseUrl!);
          if (cfg.provider === 'openai') return { ok: false, reason: 'network' };
          assert.equal(cfg.apiKey, 'fixture-value');
          if (cfg.baseUrl?.includes('gateway')) return { ok: false, reason: 'auth' };
          return { ok: true, models: ['first', 'second', 'first'] };
        },
      });
      assert.deepEqual(answers, []);
      assert.deepEqual(loads, ['https://api.anthropic.com/v1', 'https://api.anthropic.com/v1', 'https://gateway.example/v1', 'http://localhost']);
      assert.equal(snapshots[0].model, 'second');
      assert.equal(snapshots[1].model, 'first');
      assert.equal(snapshots[2].routing?.fast?.effort, 'medium');
      assert.equal(snapshots[3].routing?.deep?.effort, 'high');
      assert.equal(snapshots[4].apiKey, 'fixture-value');
      assert.equal(snapshots[5].model, 'manual');
      assert.equal(reload().model, 'fallback');
      assert.equal(reload().routing, undefined);
      assert.match(screens.join('\n'), en ? /Authentication failed/ : /认证失败/);
      assert(!screens.join('').includes('fixture-value'));
    }
  });

  test(lang + ' Esc returns through model prompts and submenus without changes or warnings', async () => {
    const cancel = async (config: Parameters<typeof selectAction>[0], ...answers: string[]) => {
      await selectAction({ lang, ...config }, async text => {
        assert(answers.length, text);
        if (en) assert.doesNotMatch(text, /\p{Script=Han}/u);
        return answers.shift()!;
      }, () => assert.fail('unexpected write'), {
        write(text) {
          assert.doesNotMatch(text, /无效|请输入有效|Invalid|Enter a valid|✓ .*已更新|updated|saved-key-value/);
          if (en) assert.doesNotMatch(text, /\p{Script=Han}/u);
        },
      });
      assert.deepEqual(answers, []);
    };
    await cancel({ apiKey: '' }, esc, 'q');
    await cancel({ apiKey: 'fixture' }, 'm', '1', '1', '3', esc, esc,
      '2', esc, '2', '', esc, '3', '', 'fixture', esc, '3', 'http://localhost', '', esc, esc, 'q');
    await cancel({ apiKey: 'fixture', savedCustom: retainKey({ provider: 'anthropic' as const, model: 'saved-key-value' }, 'saved-key-value') },
      'm', '2', esc, esc, 'q');
    await cancel({ apiKey: 'fixture', provider: 'openai', model: 'primary' }, 'm', '3',
      '4', esc, '4', '', esc, '1', '2', esc, esc, '2', '1', esc, '3', '1', esc, esc, esc, 'q');
  });
}

test('native tiers survive an in-memory custom round trip and primary effort changes', async () => {
  const steps = [5, 1, 0, 5, 0, 0, 6, 2, 5, 0, 0, 1, 3, undefined, undefined, undefined];
  const snapshots: unknown[] = [];
  const writes: unknown[] = [];
  await selectAction({ apiKey: 'fixture', lang: 'en', model: 'deepseek-v4-pro', effort: 'high', savedCustom: {
    provider: 'anthropic', model: 'primary', fastEffort: 'off', deepEffort: 'high',
  }, routing: { fast: { effort: 'low', thinking: true }, deep: { effort: 'max', thinking: true },
    standard: { effort: 'high', thinking: true } } }, async () => assert.fail(), v => writes.push(v), {
    async loadBalance(cfg) { snapshots.push(cfg.routing); return undefined; },
    async pick(items, title, frame) {
      assert(steps.length, title);
      if (title === 'DeepSeek official' && items.length === 6) {
        const text = frame.render(0, false, undefined, { columns: 80, rows: 24 }).join('\n');
        assert(text.includes(writes.length === 3 ? 'deepseek-v4-pro · low' : 'deepseek-v4-pro · off'), text);
      }
      return steps.shift();
    },
  });
  assert.deepEqual(steps, []);
  assert.deepEqual(snapshots, [{ fast: { effort: 'low', thinking: true }, deep: { effort: 'max', thinking: true },
    standard: { model: 'deepseek-v4-pro', effort: 'high', thinking: true } }]);
  assert.deepEqual(writes.slice(2), [{ DEEPSEEK_THINKING: 'enabled', DEEPSEEK_REASONING_EFFORT: 'low' },
    { DEEPSEEK_MODEL: 'deepseek-v4-pro', DEEPSEEK_THINKING: 'disabled' }]);
});
