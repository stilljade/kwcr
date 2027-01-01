import { closeSync, constants, lstatSync, openSync, realpathSync, writeSync } from 'node:fs';
import { hasLink } from './security/paths.js';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import type { Language, ReviewEvent } from './types.js';
import { redactPayload, type SecretInput } from './security/guard.js';
import { createScreen, decodeKey } from './terminal.js';
import { canvas, createPager, wrapCols, clipCols, displayText, displayWidth, palette, useColor } from './ui.js';

export function inside(root: string, target: string, platform = process.platform): boolean {
  const { relative, sep, isAbsolute } = platform === 'win32' ? win32 : posix;
  const subpath = relative(root, target);
  return subpath === '' || (!isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('..' + sep));
}

export function createTrace(options: { path?: string; explain?: boolean; protectedDirs: string[]; secrets: string[] }) {
  let fd: number | undefined;
  if (options.path) {
    const requested = resolve(options.path);
    const parent = realpathSync.native(dirname(requested));
    const target = join(parent, basename(requested));
    if (options.protectedDirs.some(dir => inside(realpathSync.native(dir), target))) {
      throw new Error('Trace path must be outside the reviewed worktree and Git directories');
    }
    if (hasLink(dirname(requested)) || lstatSync(target, { throwIfNoEntry: false })) throw new Error('Unsafe or existing trace path');
    const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0);
    fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  }
  return {
    emit(event: ReviewEvent) {
      const clean = redactPayload(event, options.secrets, true);
      if (fd !== undefined) writeSync(fd, JSON.stringify(clean) + '\n');
      if (options.explain) process.stderr.write(`[${clean.stage}] ${JSON.stringify(clean.detail)}\n`);
    },
    close() {
      if (fd !== undefined) closeSync(fd);
    },
  };
}

const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏', clearLine = '\r\x1b[2K';

export function createProgress(options: {
  stream?: { write(s: string): unknown; isTTY?: boolean; columns?: number };
  session?: { label: string; model: string; effort: string }; enabled?: boolean; now?: () => number; color?: boolean; intervalMs?: number; lang?: Language; apiKey?: SecretInput;
} = {}) {
  const { stream = process.stderr, enabled = process.env.TERM !== 'dumb', apiKey = '',
    now = Date.now, color = useColor(stream), intervalMs = 100, lang = 'zh' } = options;
  const t = (zh: string, en: string) => lang === 'en' ? en : zh;
  const messages = {
    git: t('正在读取 Git 变更与文件清单', 'Reading Git diff and changed files'), policy: t('正在加载审查策略与上下文', 'Loading review policy and context'),
    oracle: t('正在运行本地静态检查', 'Running local static checks'),
    history: t('正在比对历史审查记录', 'Checking previous review history'), analyze: t('正在扫描变更与规划审查', 'Scanning changes and planning review'),
    fingerprint: t('正在识别仓库环境', 'Inspecting the repository'), tool: t('正在交叉核验代码上下文', 'Checking code context'),
    verifier: t('正在独立核验问题证据', 'Verifying finding evidence'), final: t('正在整理审查结论', 'Preparing the review report'),
  };
  const started = now(), style = palette(color);
  let active = enabled && Boolean(stream.isTTY), frame = 0, phrase = messages.git, stem = phrase, progressTag = '';
  let totalCount = 0, checkedCount = 0, shards = 0, completed = 0;
  const live = active && stream === process.stderr && options.session ? createScreen(process.stderr, true) : undefined;
  const recent: string[] = [], nav = createPager();
  const printFindings = (findings: unknown) => {
    if (!Array.isArray(findings)) return;
    const cols = Math.max(1, (typeof stream.columns === 'number' && stream.columns > 0 ? stream.columns : 80) - 1);
    for (const finding of findings) {
      if (finding?.severity !== 'P0' && finding?.severity !== 'P1') continue;
      const { status, title, path, line, severity } = finding;
      if ((status !== undefined && status !== 'verified') || typeof title !== 'string' || typeof path !== 'string' || !Number.isSafeInteger(line) || line < 1) continue;
      const badge = severity === 'P0' ? style.err(`[${severity}]`) : style.warn(`[${severity}]`);
      const text = displayText(title,apiKey) + ' · ' + displayText(path,apiKey) + ':' + line;
      const message = '  ' + badge + ' ' + text;
      if (live) recent.push(message);
      else {
        const rows = wrapCols('  [' + severity + '] ' + text, Math.max(2,cols),true);
        if (color) rows[0] = rows[0].replace('['+severity+']',badge);
        stream.write(clearLine + rows.join('\n') + '\n');
      }
    }
  };
  const draw = (message = phrase, baseStem = message === phrase ? stem : message, tag = message === phrase ? progressTag : '') => {
    if (!active) return;
    phrase = message;
    stem = baseStem;
    progressTag = tag;
    const rawCols = typeof stream.columns === 'number' && stream.columns > 0 ? stream.columns : 80;
    const cols = Math.max(1, rawCols - 1);
    const spin = frames[frame++ % frames.length];
    const elapsed = `${Math.floor((now() - started) / 1000)}s`;
    const barWidth = shards > 0 && completed > 0 && typeof stream.columns === 'number' && stream.columns >= 64 ? Math.min(8, shards) : 0;
    const filled = barWidth ? (completed >= shards ? barWidth : Math.min(barWidth - 1, Math.floor((completed / shards) * barWidth))) : 0;
    const bar = barWidth ? ` ${'▓'.repeat(filled)}${'░'.repeat(barWidth - filled)}` : '';
    if (live && options.session) {
      const { label, model, effort } = options.session;
      const height = process.stderr.rows || 24;
      const { finish, w, center, rule, apart, p } = canvas(rawCols, height, color,'reader');
      const n = Math.min(32, Math.max(1, w - 16)), done = Math.floor(n * completed / (shards || 1));
      const progress = shards ? p.brand('━'.repeat(done)) + p.border('─'.repeat(n - done)) + '  ' + completed + '/' + shards : '';
      const title = apart(p.brand('KWCR') + ' / ' + p.bold(t('审查中','Reviewing')), p.accent(t('◇ 严格只读','◇ Read-only')));
      const current = center(p.brand(spin + ' ') + p.bold(phrase));
      const controls = apart(p.brand(t('Esc 停止审查','Esc Stop review')), elapsed);
      const context = center(p.muted(displayText(model + ' · ' + effort, apiKey)));
      const header = [title, '', displayText(label,apiKey), rule()];
      const events = [...recent.slice().reverse(), ...Array(Math.max(0,3-recent.length)).fill('')];
      const gap = height < 20 ? [] : ['',''];
      live.draw(finish([...header,...gap,current,center(progress),context,...gap,...events,rule(),controls],nav));
      return;
    }
    const fullPlain = `${spin} ${phrase}${bar} · ${elapsed}`;
    if (displayWidth(fullPlain) <= cols) {
      const out = color ? style.brand(spin) + ' ' + phrase + (bar ? style.accent(bar) : '') + style.muted(` · ${elapsed}`) : fullPlain;
      return void stream.write(clearLine + out);
    }
    const noBarPlain = `${spin} ${phrase} · ${elapsed}`;
    if (displayWidth(noBarPlain) <= cols) {
      const out = color ? style.brand(spin) + ' ' + phrase + style.muted(` · ${elapsed}`) : noBarPlain;
      return void stream.write(clearLine + out);
    }
    const tail = `${tag ? ` ${tag}` : ''} · ${elapsed}`;
    if (2 + 1 + displayWidth(tail) <= cols) {
      const body = clipCols(stem, cols - 2 - displayWidth(tail));
      const out = color
        ? style.brand(spin) + ' ' + body + (tag ? ' ' + style.accent(tag) : '') + style.muted(` · ${elapsed}`)
        : `${spin} ${body}${tail}`;
      return void stream.write(clearLine + out);
    }
    const compact = tag ? `${spin} ${tag} ${elapsed}` : `${spin} ${elapsed}`;
    if (displayWidth(compact) <= cols) {
      const out = color
        ? style.brand(spin) + (tag ? ' ' + style.accent(tag) : '') + ' ' + style.muted(elapsed)
        : compact;
      return void stream.write(clearLine + out);
    }
    const mini = clipCols(tag ? `${tag} ${elapsed}` : `${spin} ${elapsed}`, cols);
    stream.write(clearLine + (color ? style.muted(mini) : mini));
  };
  const move = (data: Buffer) => { if (nav.move(decodeKey(data))) draw(); };
  if (live && process.stdin.isRaw) process.stdin.on('data',move);
  if (active) { stream.write((live ? '\x1b[?1049h' : '') + '\x1b[?25l'); draw(); }
  const timer = active ? setInterval(draw, intervalMs).unref() : undefined;
  return {
    phase(step: 'git' | 'policy' | 'oracle' | 'history' | 'analyze') { draw(messages[step]); },
    update({ stage, detail }: ReviewEvent) {
      if (!active || stage === 'route') return;
      const data = detail as { files?: unknown; shards?: unknown; shard?: unknown; completed?: unknown; total?: unknown; verifiedFindings?: unknown } | null;
      if (stage === 'diff') {
        if (data?.shard !== undefined) return;
        const files = Array.isArray(data?.files) ? data.files : [];
        completed = 0;
        totalCount = files.length;
        checkedCount = files.some(f => f?.status !== undefined) ? files.filter(f => f?.status === 'checked').length : totalCount;
        shards = typeof data?.shards === 'number' && data.shards > 1 ? data.shards : 0;
        if (!totalCount) return draw(t('未检测到变更文件', 'No changed files found'));
        if (!checkedCount) return draw(t(`正在核对 ${totalCount} 个变更文件`, `Checking ${totalCount} changed files`));
        const skipped = checkedCount < totalCount;
        const label = t(`正在审查 ${checkedCount} 个${skipped ? '待审' : ''}文件`, `Reviewing ${checkedCount} files`);
        const extra = [skipped && t(`共 ${totalCount} 处变更`, `${totalCount} changed`), shards && t(`${shards} 片`, `${shards} shards`)].filter(Boolean).join(' · ');
        return draw(label + (extra ? t(`（${extra}）`, ` (${extra})`) : ''), label, shards ? `${shards}` : '');
      }
      if (stage === 'shard') {
        if (typeof data?.total === 'number' && Number.isSafeInteger(data.total) && data.total > 0) shards = data.total;
        if (typeof data?.completed === 'number' && Number.isSafeInteger(data.completed) && data.completed > completed && data.completed <= shards) completed = data.completed;
        printFindings(data?.verifiedFindings);
      }
      const doneTag = completed ? `${completed}/${shards}` : '';
      const done = completed ? t(`（已完成 ${completed}/${shards} 片）`, ` (${completed}/${shards} shards done)`) : '';
      if (stage !== 'turn' && stage !== 'shard') {
        const attach = stage === 'tool' || stage === 'verifier';
        return draw(messages[stage] + (attach ? done : ''), messages[stage], attach ? doneTag : '');
      }
      const activeCount = checkedCount || totalCount;
      if (!activeCount) {
        const base = t('正在深度审查代码变更', 'Analyzing code changes');
        return draw(base + done, base, doneTag);
      }
      const shardIndex = typeof data?.shard === 'number' ? data.shard : undefined;
      const tag = doneTag || (shards && shardIndex ? `${shardIndex}/${shards}` : '');
      const suffix = done || (shards && shardIndex ? t(`（分片 ${shardIndex}/${shards}）`, ` (shard ${shardIndex}/${shards})`) : '');
      const base = t(`正在深度审查 ${activeCount} 个文件`, `Analyzing ${activeCount} files`);
      draw(base + suffix, base, tag);
    },
    stop() {
      if (!active) return;
      active = false;
      if (live) process.stdin.off('data',move);
      clearInterval(timer);
      stream.write((live ? '\x1b[?1049l' : clearLine) + '\x1b[?25h');
    },
  };
}
