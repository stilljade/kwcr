import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { initializeFixture } from '../eval/fixture.js';
import { interactive, selectAction } from '../src/interactive.js';
import { blobBatches } from '../src/repo/blobs.js';
import { gitBytes, gitLimit } from '../src/repo/git.js';
import { createSource } from '../src/repo/view.js';

test('batch frames preserve bytes, split at the output budget and isolate missing objects', async t => {
  const repo = initializeFixture({ base: { 'removed.ts': 'gone' }, head: {
    '目录/a b.ts': '\ufeff中文\r\n', 'empty.ts': '', 'binary.ts': 'a\0b\n',
  } });
  t.after(repo.cleanup);
  const buffers = ['\ufeff中文\r\n', '', 'a\0b\n', 'x'.repeat(gitLimit / 2), 'y'.repeat(gitLimit / 2), 'z'.repeat(gitLimit)];
  const items = buffers.map(value => ({ oid: repo.git(['hash-object', '-w', '--stdin'], value), size: Buffer.byteLength(value) }));
  const missing = { oid: 'f'.repeat(items[0].oid.length), size: 0 };
  items.splice(1, 0, missing);
  const lengths = [];
  for await (const { group, data } of blobBatches(repo.root, items, item => [item])) {
    lengths.push(group.length);
    for (const item of group) {
      if (item === missing) assert(!data.has(item.oid));
      else assert.deepEqual(data.get(item.oid), await gitBytes(repo.root, ['cat-file', 'blob', item.oid]));
    }
  }
  assert.deepEqual(lengths, [5, 1, 1]);
  const files = await (await createSource(repo.root, { mode: 'commit', commit: repo.head })).diff();
  assert.equal(files.find(f => f.path === 'binary.ts')?.status, 'skipped_binary');
  assert(files.find(f => f.path === 'removed.ts')?.deleted);
  assert.equal(files.find(f => f.path === 'empty.ts')?.status, 'checked');
  assert(files.some(f => f.path === '目录/a b.ts'));
  const controller = new AbortController();
  const pending = blobBatches(repo.root, items, item => [item], controller.signal).next();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

for (const mode of ['success', '503', 'quit', 'interrupt']) {
  test('interactive accepts input before balance settles and handles ' + mode, async t => {
    const env = process.env;
    const home = env.HOME;
    env.HOME = process.cwd();
    process.env = { PATH: env.PATH, KWCR_NO_TELEMETRY: '1', HOME: process.cwd(), DEEPSEEK_API_KEY: 'fixture-key', TERM: 'xterm' };
    t.after(() => {
      process.env = env;
      if (home === undefined) delete env.HOME;
      else env.HOME = home;
    });
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(v: boolean) { this.isRaw = v; return this; } });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 40 });
    let settle!: (response: Response) => void;
    let signal!: AbortSignal;
    t.mock.method(globalThis, 'fetch', (_url: URL, init: RequestInit) => {
      signal = init.signal!;
      return new Promise<Response>(resolve => { settle = resolve; });
    });
    let screen = '';
    let ready!: () => void;
    const menu = new Promise<void>(resolve => { ready = resolve; });
    output.on('data', chunk => {
      screen += chunk;
      if (screen.includes('设置')) ready();
    });
    const run = interactive(new AbortController().signal, input as unknown as NodeJS.ReadStream,
      output as unknown as NodeJS.WriteStream, process.cwd(), { animate: false });
    await Promise.race([menu, run]);
    assert.match(screen, /正在读取仓库/);
    assert.equal(signal.aborted, false);
    assert(input.isRaw);
    input.write('s');
    input.write('\x1b[B');
    const result = Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.23' }] });
    if (mode === 'quit' || mode === 'interrupt') {
      input.write(mode === 'quit' ? '\x1bq' : '\x03');
      await run;
      assert(signal.aborted);
      const last = screen;
      settle(result);
      await tick();
      assert.equal(screen, last);
    } else {
      screen = '';
      settle(mode === '503' ? new Response(null, { status: 503 }) : result);
      await tick();
      assert.match(screen, mode === '503' ? /暂不可用/ : /88\.23/);
      assert.match(screen, /设置/);
      assert(input.isRaw);
      input.write('\x1bq');
      await run;
    }
    assert(!input.isRaw);
    assert(screen.endsWith('\x1b[?1049l\x1b[?25h'));
  });
}

test('changing key invalidates a late initial balance before the new menu mounts', async () => {
  const controller = new AbortController();
  let resolve!: (info: { text: string; tone: 'ok' }) => void;
  const request = new Promise<{ text: string; tone: 'ok' }>(done => { resolve = done; });
  let picks = 0;
  await selectAction({ apiKey: 'old-key', model: 'test' }, async () => 'new-key', () => {}, {
    initialBalance: { controller, request },
    loadBalance: async () => ({ text: '¥32', tone: 'ok' }),
    pick: async (_, __, frame) => {
      if (!picks++) return 8;
      assert(controller.signal.aborted);
      resolve({ text: '¥99', tone: 'ok' });
      await tick();
      const screen = String(frame.render(0, false));
      assert.match(screen, /¥32/);
      assert.doesNotMatch(screen, /¥99/);
    },
  });
  assert.equal(picks, 2);
});
