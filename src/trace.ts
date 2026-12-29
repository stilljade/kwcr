import { closeSync, constants, lstatSync, openSync, realpathSync, writeSync } from 'node:fs';
import { hasLink } from './security/paths.js';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import type { Language, ReviewEvent } from './types.js';
import { redactPayload } from './security/guard.js';
import { clipCols, palette, useColor } from './ui.js';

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

const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const clearLine = '\r\x1b[2K';

export function createProgress(options: {
  stream?: { write(s: string): unknown; isTTY?: boolean; columns?: number };
  enabled?: boolean; now?: () => number; color?: boolean; intervalMs?: number; lang?: Language;
} = {}) {
  const { stream = process.stderr, enabled = Boolean(stream.isTTY) && process.env.TERM !== 'dumb',
    now = Date.now, color = useColor(stream), intervalMs = 100, lang = 'zh' } = options;
  let active = enabled;
  const started = now();
  let count = 0;
  let frame = 0;
  let phrase = lang === 'en' ? 'Preparing review' : '正在准备审查';
  const style = palette(color);
  const draw = () => {
    const line = `${frames[frame++ % frames.length]} ${phrase} · ${Math.floor((now() - started) / 1000)}s`;
    stream.write(clearLine + style.muted(clipCols(line, (stream.columns || 80) - 1)));
  };
  if (active) draw();
  const timer = active ? setInterval(draw, intervalMs).unref() : undefined;
  return {
    update({ stage, detail }: ReviewEvent) {
      if (!active) return;
      if (stage === 'diff') {
        const files = (detail as { files?: unknown } | null)?.files;
        count = Array.isArray(files) ? files.length : 0;
      }
      phrase = lang === 'en' ? {
        fingerprint: 'Inspecting the repository', diff: count ? `Reviewing ${count} files` : 'No changed files found',
        turn: count ? `Analyzing ${count} files` : 'Analyzing code changes', tool: 'Checking code context',
        verifier: 'Verifying finding evidence', final: 'Preparing the review report',
      }[stage] : {
        fingerprint: '正在识别仓库环境', diff: count ? `正在审查 ${count} 个文件` : '未检测到变更文件',
        turn: count ? `正在深度审查 ${count} 个文件` : '正在深度审查代码变更', tool: '正在交叉核验代码上下文',
        verifier: '正在独立核验问题证据', final: '正在整理审查结论',
      }[stage];
      draw();
    },
    stop() {
      if (!active) return;
      active = false;
      clearInterval(timer);
      stream.write(clearLine);
    },
  };
}
