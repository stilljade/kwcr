import type { Key } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import type { Language } from './types.js';
import { displayWidth, canvas, createPager } from './ui.js';

type KeyAction = 'f' | 'a' | 'p' | 'quit' | 'home' | 'end' | 'pageUp' | 'pageDown' | 'space' | 'tab' | 's' | 'b' | 'l' | 'v' | 'up' | 'down' | 'left' | 'right' | 'enter' | 'cancel' | 'm' | 't' | 'r' | 'k' | 'c'
  | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | '11' | null;
export function decodeKey(input: Buffer | string): KeyAction {
  const key = input.toString();
  if (['\x1b[A', '\x1bOA', 'K'].includes(key)) return 'up';
  if (['\x1b[B', '\x1bOB', 'j'].includes(key)) return 'down';
  if (['\x1b[D', '\x1bOD'].includes(key)) return 'left';
  if (['\x1b[C', '\x1bOC'].includes(key)) return 'right';
  if (key === '\r' || key === '\n') return 'enter';
  if (key === '\x1b') return 'cancel';
  if (['q', 'Q', '\x03'].includes(key)) return 'quit';
  if (key === ' ') return 'space';
  if (key === '\t') return 'tab';
  if (key === '\x1b[5~') return 'pageUp';
  if (key === '\x1b[6~') return 'pageDown';
  if (['\x1b[H', '\x1bOH', '\x1b[1~', '\x1b[7~'].includes(key)) return 'home';
  if (['\x1b[F', '\x1bOF', '\x1b[4~', '\x1b[8~'].includes(key)) return 'end';
  if (/^[FALSMTRBCVP]$/.test(key)) return key.toLowerCase() as KeyAction;
  return /^[1-9famtrksblvcp]$/.test(key) ? key as KeyAction : null;
}
const shortcuts = { m: '6', t: '7', r: '8', k: '9', c: '10', l: '11' } as const;
export function menuKey(key: KeyAction, main: boolean): KeyAction {
  if (main && key && key in shortcuts) return shortcuts[key as keyof typeof shortcuts];
  return key === 'k' ? 'up' : key;
}

export type Size = { columns: number; rows: number };
export type Frame = {
  render: (index: number, moved: boolean, window?: { start: number; end: number }, size?: Size) => string[];
  input?: (token: string, index: number) => number | 'exit' | 'draw' | void;
  action?: (key: KeyAction, index: number) => number | 'exit' | 'draw' | void;
  mount?: (draw: () => void) => () => void;
  initial?: number;
};
export type Screen = { draw: (lines: string[], resized?: boolean) => void; clear: () => void };
export function createScreen(stdout: Pick<NodeJS.WriteStream, 'write'> & { columns?: number }, alternate = false): Screen {
  if (alternate) return {
    clear: () => { stdout.write('\x1b[H\x1b[J'); },
    draw(lines, resized) {
      stdout.write((resized ? '\x1b[H\x1b[J' : '\x1b[H') + lines.map(line => line + '\x1b[K').join('\r\n') + '\x1b[J');
    },
  };
  let renderedLines = 0;
  const clear = () => {
    if (renderedLines) stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
    renderedLines = 0;
  };
  return {
    clear,
    draw(lines) {
      clear();
      stdout.write(lines.join('\r\n') + '\r\n');
      const cols = stdout.columns;
      renderedLines = typeof cols === 'number' && cols > 0
        ? lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(displayWidth(stripVTControlCharacters(line)) / cols)), 0)
        : lines.length;
    },
  };
}
export function reduceSelection(index: number, key: KeyAction, count: number): { index: number; confirmed?: number; cancelled?: boolean } {
  if (key === 'cancel') return { index, cancelled: true };
  if (count < 1) return { index };
  if (key === 'up' || key === 'down') return { index: (index + (key === 'up' ? -1 : 1) + count) % count };
  if (key === 'enter') return { index, confirmed: index };
  const choice = Number(key) - 1;
  return choice >= 0 && choice < count ? { index: choice, confirmed: choice } : { index };
}

export type PickOptions = {
  stdin: NodeJS.ReadStream;
  stdout: Pick<NodeJS.WriteStream, 'write'> & { columns?: number; rows?: number; on?: NodeJS.EventEmitter['on']; off?: NodeJS.EventEmitter['off'] };
  columns?: number; rows?: number; signal: AbortSignal; interrupt?: () => void; decode?: typeof decodeKey;
  lang?: Language; title?: string; hint?: string; frame?: Frame; screen?: Screen;
};

const identity = (text: string) => text;
export async function pickRaw(items: string[], options: PickOptions, fit = identity,
  style = { bold: identity, brand: identity, muted: identity, activeRow: identity }): Promise<number | undefined> {
  const { stdin, stdout, signal, frame, screen = createScreen(stdout), decode = decodeKey, lang = 'zh',
    title = lang === 'en' ? 'Select an action' : '选择操作',
    hint = lang === 'en' ? '↑↓ Move · Enter Select · Esc Back' : '↑↓ 移动 · Enter 确认 · Esc 返回' } = options;
  const liveSize = (): Size => ({
    columns: typeof stdout.columns === 'number' && stdout.columns > 0 ? stdout.columns : (options.columns || 80),
    rows: typeof stdout.rows === 'number' && stdout.rows > 0 ? stdout.rows : (options.rows || 40),
  });
  const wasRaw = stdin.isRaw, fallback = createPager();
  let index = frame?.initial ?? 0;
  let start = 0;
  const draw = (moved = false, resized = false) => {
    const size = liveSize();
    const height = Math.max(1, Math.min(12, size.rows - 3));
    start = Math.max(0, Math.min(index, Math.max(start, index - height + 1), items.length - height));
    const end = Math.min(items.length, start + height);
    const window = end < items.length || start ? { start, end } : undefined;
    screen.draw(frame?.render(index, moved, window, size) ?? canvas(size.columns,size.rows,false,'reader').finish([
      style.bold(fit(title)), ...items.slice(start, end).map((item, offset) => {
        const focused = start + offset === index;
        const line = fit(`${focused ? '▌' : ' '} ${item}`);
        return focused ? style.brand('▌') + style.activeRow(line.slice(1)) : ' ' + line.slice(1);
      }), style.muted(fit(window ? `${index + 1}/${items.length} · ${hint}` : hint)),
    ],fallback,index-start+1), resized);
  };
  if (signal.aborted || stdin.readableEnded || !items.length) return;
  let detach = () => {}, unmount = () => {};
  try {
    stdin.setRawMode(true);
    stdout.write('\x1b[?25l');
    draw();
    return await new Promise<number | undefined>((resolve, reject) => {
      const cancel = () => resolve(undefined);
      const onResize = () => {
        try { draw(false, true); } catch (error) { reject(error); }
      };
      const onData = (input: Buffer | string) => {
        try {
          for (const token of input.toString().match(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Z])|[^]/gu) ?? []) {
            if (token === '\x03') { options.interrupt?.(); return resolve(undefined); }
            if (frame?.input) {
              const command = frame.input(token, index);
              if (command === 'draw') { draw(); continue; }
              if (command !== undefined) return resolve(command === 'exit' ? undefined : command);
            }
            const key = decode(token);
            if (!frame && fallback.move(key)) { draw(); continue; }
            if (!frame) fallback.reset();
            const command = frame?.action?.(key, index);
            if (command === 'draw') { draw(); continue; }
            if (command !== undefined) return resolve(command === 'exit' ? undefined : command);
            const next = reduceSelection(index, menuKey(key, false), items.length);
            if (next.cancelled || next.confirmed !== undefined) return resolve(next.confirmed);
            if (next.index !== index) { index = next.index; draw(true); }
          }
        } catch (error) {
          reject(error);
        }
      };
      detach = () => {
        signal.removeEventListener('abort', cancel);
        stdout.off?.('resize', onResize);
        stdin.off('end', cancel).off('close', cancel).off('error', reject).off('data', onData);
      };
      unmount = frame?.mount?.(() => { try { draw(); } catch (error) { reject(error); } }) ?? unmount;
      signal.addEventListener('abort', cancel, { once: true });
      stdout.on?.('resize', onResize);
      stdin.once('end', cancel).once('close', cancel).once('error', reject).on('data', onData);
      if (signal.aborted || stdin.readableEnded) cancel();
      else stdin.resume();
    });
  } finally {
    detach(); unmount();
    try { stdin.setRawMode(Boolean(wasRaw)); }
    finally {
      stdin.pause();
      stdout.write('\x1b[?25h');
    }
  }
}

export function createPrompt({ stdin, stdout, terminal, signal, interrupt, screen }: {
  stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream; terminal: boolean; signal: AbortSignal; interrupt: () => void; screen?: Screen;
}) {
  let hidden = false;
  const output = new Writable({ write(chunk, _encoding, done) { if (hidden) done(); else stdout.write(chunk, done); } });
  Object.defineProperty(output, 'columns', { get: () => stdout.columns });
  const open = () => createInterface({ input: stdin, output, terminal, historySize: 0 }).on('SIGINT', interrupt);
  let reader: ReturnType<typeof open> | undefined;
  let input: AsyncIterator<string> | undefined;
  const close = () => reader?.close();

  async function ask(text: string, secret = false): Promise<string> {
    signal.throwIfAborted();
    const current = reader ??= open();
    const closed = new AbortController();
    const onClose = () => closed.abort();
    let escaped = false;
    const onKeypress = (_char: string | undefined, key?: Key) => {
      if (key?.name === 'escape') { escaped = true; closed.abort(); }
    };
    if (terminal) stdin.on('keypress', onKeypress);
    current.once('close', onClose);
    signal.addEventListener('abort', close, { once: true });
    try {
      screen?.clear();
      stdout.write((screen ? '\x1b7\x1b[?25h' : '') + text + (screen ? '\r\n' : '\n'));
      if (secret || !terminal) stdout.write('> ');
      hidden = secret;
      signal.throwIfAborted();
      if (terminal) {
        const questionSignal = AbortSignal.any([signal, closed.signal]);
        return await current.question(secret ? '' : '> ', { signal: questionSignal });
      }
      input ??= current[Symbol.asyncIterator]();
      const line = await input.next();
      if (!line.done) return line.value;
      interrupt();
      signal.throwIfAborted();
      throw new DOMException('Input closed', 'AbortError');
    } catch (error) {
      if (escaped && !signal.aborted) return '\x1b';
      throw error;
    } finally {
      if (terminal) stdin.off('keypress', onKeypress);
      hidden = false;
      signal.removeEventListener('abort', close);
      current.off('close', onClose);
      if (terminal) { close(); reader = undefined; }
      if (screen) stdout.write('\x1b8\x1b[0J');
      else if (secret) stdout.write('\n');
    }
  }

  return { ask, close };
}

export async function waitNextAction(
  signal: AbortSignal, stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, fit: (text: string) => string, lang: Language = 'zh',
): Promise<'menu' | 'retry' | 'exit'> {
  const prompt = lang === 'en' ? '  Esc Menu  ·  r Re-review  ·  q Quit' : '  Esc 返回主菜单  ·  r 重新审查  ·  q 退出';
  if (signal.aborted || stdin.readableEnded) return 'exit';
  if (stdin.isTTY && stdout.isTTY && typeof stdin.setRawMode === 'function') {
    const choice = await pickRaw(['menu', 'retry'], {
      stdin, stdout, signal,
      frame: {
        render: () => ['', fit(prompt)],
        action(key) {
          if (key === 'quit') return 'exit';
          if (key === 'r') return 1;
          if (key === 'cancel' || key === 'enter' || key === 'space') return 0;
          return 'draw';
        },
      },
    });
    return choice === 0 ? 'menu' : choice === 1 ? 'retry' : 'exit';
  }
  const reader = createInterface({ input: stdin, terminal: false });
  const close = () => reader.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    const choices = lang === 'en' ? ' (1 Menu / 2 Re-review / 3 Quit)' : '（1 主菜单 / 2 重新审查 / 3 退出）';
    stdout.write(`\n${prompt}${choices}\n`);
    for await (const line of reader) {
      if (signal.aborted || /^(3|q|\x03)$/i.test(line.trim())) break;
      if (/^(2|r)$/i.test(line.trim())) return 'retry';
      if (/^(1?|\x1b)$/.test(line.trim())) return 'menu';
    }
    return 'exit';
  } finally { signal.removeEventListener('abort', close); close(); }
}
