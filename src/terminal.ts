import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

type KeyAction = 'up' | 'down' | 'left' | 'right' | 'enter' | 'cancel' | 'm' | 't' | 'r' | 'k'
  | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | null;
export function decodeKey(input: Buffer | string): KeyAction {
  const key = input.toString();
  if (['\x1b[A', '\x1bOA', 'K'].includes(key)) return 'up';
  if (['\x1b[B', '\x1bOB', 'j'].includes(key)) return 'down';
  if (['\x1b[D', '\x1bOD'].includes(key)) return 'left';
  if (['\x1b[C', '\x1bOC'].includes(key)) return 'right';
  if (key === '\r' || key === '\n') return 'enter';
  if (['q', 'Q', '\x03', '\x1b'].includes(key)) return 'cancel';
  return /^[1-9mtrk]$/.test(key) ? key as KeyAction : null;
}
const shortcuts = { m: '6', t: '7', r: '8', k: '9' } as const;
export function menuKey(key: KeyAction, main: boolean): KeyAction {
  if (main && key && key in shortcuts) return shortcuts[key as keyof typeof shortcuts];
  return key === 'k' ? 'up' : key;
}

export type Frame = {
  render: (index: number, moved: boolean, window?: { start: number; end: number }) => string[];
  cycle?: (index: number, step: 1 | -1) => boolean;
  initial?: number;
};
export type Screen = { draw: (lines: string[]) => void; clear: () => void };
export function createScreen(stdout: Pick<NodeJS.WriteStream, 'write'>): Screen {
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
      renderedLines = lines.length;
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
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  rows?: number;
  signal: AbortSignal;
  interrupt?: () => void;
  decode?: typeof decodeKey;
  title?: string;
  hint?: string;
  frame?: Frame;
  screen?: Screen;
};

const identity = (text: string) => text;
export async function pickRaw(items: string[], options: PickOptions, fit = identity,
  style = { bold: identity, brand: identity, muted: identity }): Promise<number | undefined> {
  const { stdin, stdout, signal, frame, screen = createScreen(stdout),
    rows = 40, decode = decodeKey, title = '选择操作', hint = '↑↓ 移动 · Enter 确认 · q / Esc 返回' } = options;
  const wasRaw = stdin.isRaw;
  let index = frame?.initial ?? 0;
  let start = 0;
  const height = Math.max(4, Math.min(12, rows - 4));
  const draw = (moved = false) => {
    if (!frame?.cycle && items.length > height) start = Math.min(index, Math.max(start, index - height + 1));
    const end = !frame?.cycle && items.length > height ? start + height : items.length;
    const window = end < items.length || start ? { start, end } : undefined;
    screen.draw(frame?.render(index, moved, window) ?? [
      style.bold(fit(title)), ...items.slice(start, end).map((item, offset) => {
        const focused = start + offset === index;
        const line = fit(`  ${focused ? '❯' : ' '} ${item}`);
        return focused ? style.brand(line) : line;
      }), style.muted(fit(window ? `${index + 1}/${items.length} · ${hint}` : hint)),
    ]);
  };
  if (signal.aborted || stdin.readableEnded || !items.length) return;
  let detach = () => {};
  try {
    stdin.setRawMode(true);
    stdout.write('\x1b[?25l');
    draw();
    return await new Promise<number | undefined>((resolve, reject) => {
      const cancel = () => resolve(undefined);
      const onData = (input: Buffer | string) => {
        try {
          for (const token of input.toString().match(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Z])|[^]/gu) ?? []) {
            if (token === '\x03') options.interrupt?.();
            const key = decode(token);
            if (frame?.cycle && (key === 'left' || key === 'right')) {
              if (frame.cycle(index, key === 'left' ? -1 : 1)) draw();
              continue;
            }
            const next = reduceSelection(index, menuKey(key, Boolean(frame?.cycle)), items.length);
            if (next.cancelled || next.confirmed !== undefined) return resolve(next.confirmed);
            if (next.index !== index) {
              index = next.index;
              draw(true);
            }
          }
        } catch (error) {
          reject(error);
        }
      };
      detach = () => {
        signal.removeEventListener('abort', cancel);
        stdin.off('end', cancel).off('close', cancel).off('error', reject).off('data', onData);
      };
      signal.addEventListener('abort', cancel, { once: true });
      stdin.once('end', cancel).once('close', cancel).once('error', reject).on('data', onData);
      if (signal.aborted || stdin.readableEnded) cancel();
      else stdin.resume();
    });
  } finally {
    detach();
    try { stdin.setRawMode(Boolean(wasRaw)); }
    finally {
      stdin.pause();
      stdout.write('\x1b[?25h');
    }
  }
}

export function createPrompt({ stdin, stdout, terminal, signal, interrupt, screen }: {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  terminal: boolean;
  signal: AbortSignal;
  interrupt: () => void;
  screen?: Screen;
}) {
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (hidden) done();
      else stdout.write(chunk, done);
    },
  });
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
    current.once('close', onClose);
    signal.addEventListener('abort', close, { once: true });
    try {
      screen?.clear();
      stdout.write((screen ? '\x1b7' : '') + text + (screen ? '\r\n' : '\n'));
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
    } finally {
      hidden = false;
      signal.removeEventListener('abort', close);
      current.off('close', onClose);
      if (terminal) {
        close();
        reader = undefined;
      }
      if (screen) stdout.write('\x1b8\x1b[0J');
      else if (secret) stdout.write('\n');
    }
  }

  return { ask, close };
}

export async function waitNextAction(signal: AbortSignal, stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, fit: (text: string) => string): Promise<'menu' | 'retry' | 'exit'> {
  const prompt = '  Enter 返回主菜单  ·  r 重新审查  ·  q 退出';
  if (signal.aborted || stdin.readableEnded) return 'exit';
  if (stdin.isTTY && stdout.isTTY && typeof stdin.setRawMode === 'function') {
    const choice = await pickRaw(['menu', 'retry'], {
      stdin, stdout, signal,
      frame: { render: () => ['', fit(prompt)] },
      decode: key => {
        const input = key.toString();
        if (/^[rR]$/.test(input)) return '2';
        if (/^[ \r\n]$/.test(input)) return '1';
        return decodeKey(input) === 'cancel' ? 'cancel' : null;
      },
    });
    return choice === 0 ? 'menu' : choice === 1 ? 'retry' : 'exit';
  }
  const reader = createInterface({ input: stdin, terminal: false });
  const close = () => reader.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    stdout.write(`\n${prompt}（1 主菜单 / 2 重新审查 / 3 退出）\n`);
    for await (const line of reader) {
      if (signal.aborted || /^(3|q|\x1b|\x03)$/i.test(line.trim())) break;
      if (/^(2|r)$/i.test(line.trim())) return 'retry';
      if (/^1?$/.test(line.trim())) return 'menu';
    }
    return 'exit';
  } finally { signal.removeEventListener('abort', close); close(); }
}
