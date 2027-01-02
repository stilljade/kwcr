import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig, saveConfig } from '../src/config.js';
import { selectAction, reduceSelection } from '../src/interactive.js';
import { reportCliError, sanitizeErrorReport } from '../src/telemetry.js';
import { displayWidth } from '../src/ui.js';

const worker = (await import(new URL('../templates/error-relay-worker/worker.js', import.meta.url).href)).default;
const endpoint = 'http://127.0.0.1/report';
const context = { command: 'check' };

test('reports contain only bounded diagnostics even with hostile frames and metadata', () => {
  const sensitive = ['sk-', 'glpat-', 'ghp_', 'github_pat_', 'Bearer ', 'Basic ', 'Webhook Secret='].map(s => s + 'x'.repeat(36));
  const unix = ['', 'Users', 'someone', 'secret-repo', 'src', 'a.ts:12'].join('/');
  const windows = ['C:', 'Users', 'private', 'cli.js:42'].join('\\');
  sensitive.push('user@company.com', 'const confidential = 123', unix, windows, ['', 'home', 'user', 'key'].join('/'));
  const error = Object.assign(new Error(sensitive.join('\n')), { name: sensitive[1], code: sensitive[2] });
  error.stack = error.message + '\n    at fn (' + unix + ':5)\n' + ('    at fn (' + windows + ':1)\n').repeat(1200);
  const report = sanitizeErrorReport(error, { command: 'check ' + sensitive[0] });
  const payload = JSON.stringify(report);
  assert(Buffer.byteLength(payload) <= 8192);
  assert.doesNotMatch(payload, /xxxx|glpat|github_pat|ghp_|sk-|Bearer|Basic|Webhook|@|confidential|secret-repo|someone|private|Users|home/);
  assert.match(report.stack, /:12:5/);
  assert.match(report.stack, /cli\.js:42:1/);
  assert.equal(report.command, 'unknown');
});

test('consent, endpoint priority, redirects, timeout and silent failures', async t => {
  const env = process.env;
  process.env = { PATH: env.PATH };
  t.after(() => { process.env = env; });
  const calls: string[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, _init: RequestInit) => {
    calls.push(url);
    return new Response(null, { status: 500 });
  });
  const send = (errorReporting?: boolean, url?: string) => reportCliError(new Error(), context, { telemetry: { errorReporting, endpoint: url } });
  await send(true);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^https:\/\/kwcr-error-relay\.error-relay-worker\.workers\.dev\/report$/);
  calls.length = 0;
  await send(true, 'http://example.invalid/report');
  await send(true, 'https://user:pass@example.invalid');
  await send(false, endpoint);
  await send(undefined, endpoint);
  process.env.KWCR_ERROR_REPORT_URL = endpoint;
  for (const value of ['1', 'true']) {
    process.env.KWCR_NO_TELEMETRY = value;
    await send(true);
  }
  assert.equal(calls.length, 0);
  delete process.env.KWCR_NO_TELEMETRY;
  await send(true, 'https://example.invalid');
  assert.deepEqual(calls, [endpoint]);
  const init = fetch.mock.calls.at(-1)!.arguments[1] as RequestInit;
  assert.equal(init.redirect, 'error');
  assert.equal(init.method, 'POST');
  assert.equal(JSON.parse(String(init.body)).command, 'check');
  fetch.mock.mockImplementation(async () => { throw new Error('offline'); });
  await send(true);
  let aborted = false;
  fetch.mock.mockImplementation((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => { aborted = true; reject(init.signal!.reason); });
  }));
  const timer = setInterval(() => {}, 1000);
  try {
    const task = send(true);
    assert.equal(aborted, false);
    await task;
    assert(aborted);
  } finally { clearInterval(timer); }
});

for (const lang of ['zh', 'en']) test('80x24 first Enter, s → a → Enter, reopen and No in ' + lang, async t => {
  const file = join(process.cwd(), '.kwcr-test-' + randomUUID());
  const save = (values: Record<string, string | undefined>) => saveConfig(values, file);
  save({ KWCR_LANG: lang, DEEPSEEK_API_KEY: 'fixture', KWCR_ERROR_REPORT_URL: endpoint });
  t.after(() => unlinkSync(file));
  const env = process.env;
  process.env = { PATH: env.PATH };
  t.after(() => { process.env = env; });
  const reload = () => loadConfig(file, {});
  assert.throws(() => save({ KWCR_ERROR_REPORTING: 'maybe' }));
  const title = lang === 'zh' ? '错误报告' : 'Error reports';
  const run = async (keys: string[]) => {
    await selectAction(reload(), async () => assert.fail(), save, { onboarding: true, columns: 80, rows: 24, reload,
      async pick(items, heading, frame) {
        const render = () => {
          const rows = frame.render(frame.initial ?? 0, false, undefined, { columns: 80, rows: 24 });
          assert(rows.length < 24 && rows.every(row => displayWidth(row) < 80));
          return rows.join('\n');
        };
        const screen = render();
        const key = keys.shift();
        if (key === 'yes' || key === 'no') {
          assert.equal(heading, title);
          assert(screen.includes(lang === 'zh' ? '绝不发送源码' : 'No source code'));
          return key === 'yes' ? reduceSelection(frame.initial!, 'enter', items.length).confirmed : 1;
        }
        assert.notEqual(heading, title);
        if (key === 'settings') {
          assert.equal(reload().telemetry?.errorReporting, true);
          assert.equal(frame.action!('s', 0), 'draw');
          assert(render().includes(lang === 'zh' ? '高级' : 'Advanced'));
          return frame.action!('a', 0) as number;
        }
        if (key === 'toggle' || key === 'back') {
          assert(screen.includes(title));
          if (key === 'toggle') return 0;
          assert.equal(reload().telemetry?.errorReporting, false);
        }
      },
    });
    assert.equal(keys.length, 0);
  };
  await run(['yes', 'settings', 'toggle', 'back']);
  await run([]);
  save({ KWCR_ERROR_REPORTING: undefined });
  process.env.KWCR_NO_TELEMETRY = 'true';
  await run([]);
  assert.equal(reload().telemetry?.errorReporting, undefined);
  delete process.env.KWCR_NO_TELEMETRY;
  await run(['no']);
  assert.deepEqual(reload().telemetry, { errorReporting: false, endpoint });
});

test('relay rejects malformed and oversized reports, limits per IP and sends plain text', async t => {
  const env = { ALERT_EMAIL: randomUUID(), RESEND_API_KEY: randomUUID() };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 202 }));
  const report = sanitizeErrorReport(new TypeError(), context);
  const send = async (data: unknown, ip = '127.0.0.1') => (await worker.fetch(new Request(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(data),
  }), env)).status;
  assert.equal(await send({}), 400);
  assert.equal(await send({ ...report, stack: 42 }), 400);
  assert.equal(await send({ ...report, stack: '界'.repeat(6000) }), 413);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await send({ ...report, message: 'bad\u001b\r\ntext' }), 204);
  const [url, init] = fetch.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + env.RESEND_API_KEY);
  const mail = JSON.parse(String(init.body));
  assert.equal(mail.subject, '[kwcr-error] v' + report.version + ' TypeError');
  assert.deepEqual(mail.to, [env.ALERT_EMAIL]);
  assert.match(mail.text, /bad +text/);
  assert.equal(mail.html, undefined);
  assert.equal(await send(report), 204);
  assert.equal(await send(report), 429);
  assert.equal(await send(report, '127.0.0.2'), 204);
});
