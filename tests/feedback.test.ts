import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { decodeKey, selectAction, reduceSelection } from '../src/interactive.js';
import { redactFeedback } from '../src/security/guard.js';
import { displayWidth } from '../src/ui.js';

const defaultFeedback = 'https://kwcr-error-relay.error-relay-worker.workers.dev/feedback';

test('feedback strips complete home and network paths including spaced components', () => {
  const paths = [
    '~/.kwcr.env', '/root/.ssh/id_rsa', ['', 'Users', 'My Name', 'secret'].join('/'),
    ['', 'home', 'My Name', 'private file.txt'].join('/'),
    ['C:', 'Users', 'My Name', 'private file.txt'].join('\\'),
    ['', '', 'server', 'shared folder', 'private file.txt'].join('\\'),
  ];
  assert.equal(redactFeedback('"' + paths[2] + ", O'Neil" + '" failed', []), '"[path]" failed');
  for (const path of paths) {
    assert.equal(redactFeedback(path, []), '[path]');
    assert.equal(redactFeedback(path + '\r\nretry failed', []), '[path] retry failed');
    for (const quote of ['"', "'"]) {
      assert.equal(redactFeedback('open ' + quote + path + quote + ' failed', []), 'open ' + quote + '[path]' + quote + ' failed');
    }
  }
});

test('feedback strips Basic credentials and short assignments', () => {
  for (const value of ['Authorization: Basic dXNlcjpwYXNz', 'Basic dXNlcjpwYXNz', 'password=hunter2',
    'passwd=a', 'token=b', 'secret=c', 'api_key=d', 'authorization: e', 'Authorization: Bearer abc',
    'password="two words"', 'TOKEN=123']) {
    assert.equal(redactFeedback(value + '; retry', []), '[REDACTED_SECRET]; retry');
  }
});

for (const text of ['Basic usage failed', 'Bearer authentication failed', 'GET ' + ['', 'users', '123'].join('/') + ' failed',
  'src/users/config.ts', 'src/Users/config.ts', 'src/root/config.ts']) {
  test('feedback preserves ' + text, () => assert.equal(redactFeedback(text, []), text));
}

test('feedback keeps diagnostics after path delimiters', () => {
  for (const suffix of [': permission denied', '、重试', '）失败', ') failed', '] failed']) {
    assert.equal(redactFeedback('Error reading /root/.ssh/id_rsa' + suffix, []), 'Error reading [path]' + suffix);
  }
});

test('feedback distinguishes internal apostrophes from closing quotes', () => {
  const path = ['', 'Users', "O'Neil Smith", 'secret'].join('/');
  assert.equal(redactFeedback("open '" + path + "' failed", []), "open '[path]' failed");
  assert.equal(redactFeedback(path + ': denied', []), '[path]: denied');
});

test('feedback strips standalone bearer tokens and explicit short credentials', () => {
  for (const auth of ['Bearer ' + 'x'.repeat(24), 'Authorization: Basic abc', 'Authorization: Bearer abc']) {
    assert.equal(redactFeedback(auth + ' failed', []), '[REDACTED_SECRET] failed');
  }
});

const worker = (await import(new URL('../templates/error-relay-worker/worker.js', import.meta.url).href)).default;
test('feedback relay validates, cleans, forwards and throttles', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  const payload = { category: 'ux', message: 'hello\u0001world', platform: 'linux', arch: 'arm64', nodeVersion: 'v22', version: '1.2.3-beta.1+build' };
  const send = async (changes = {}, ip = 'one', type = 'application/json') => (await worker.fetch(new Request('https://example.org/feedback', {
    method: 'POST', headers: { 'content-type': type, 'CF-Connecting-IP': ip }, body: JSON.stringify({ ...payload, ...changes }),
  }), { ALERT_EMAIL: 'recipient', RESEND_API_KEY: 'fixture' })).status;
  assert.equal(await send({ contact: 'handle' }), 204);
  const [, init] = post.mock.calls[0].arguments as unknown as [string, RequestInit];
  const mail = JSON.parse(String(init.body));
  assert.deepEqual(mail.to, ['recipient']);
  assert.equal(mail.subject, '[kwcr-feedback] v1.2.3-beta.1+build [ux]');
  for (const value of ['hello world', 'handle', 'linux', 'arm64', 'v22']) assert(mail.text.includes(value));
  assert.equal(await send({ category: 'unsupported' }), 400);
  assert.equal(await send({ message: ' \n' }), 400);
  assert.equal(await send({ message: 'a'.repeat(4001) }), 413);
  assert.equal(await send(), 204);
  assert.equal(await send(), 429);
  assert.equal(await send({ message: 'a'.repeat(16385) }, 'two'), 413);
  assert.equal(await send({ version: '1.2.3-01' }, 'two'), 400);
  assert.equal(await send({ contact: null }, 'two'), 400);
  assert.equal(await send({}, 'two', 'text/plain'), 415);
  assert.equal(post.mock.calls.length, 2);
});

test('CLI feedback is explicit, redacted and reports failures', async () => {
  const base = 'http://127.0.0.1';
  const requests: string[] = [];
  const capture = 'data:text/javascript,' + encodeURIComponent(`
    import { writeSync } from 'node:fs';
    globalThis.fetch = async (url, init) => {
      writeSync(3, url + ' ' + init.body + '\\n');
      if (url.endsWith('/slow')) throw new DOMException('timeout', 'TimeoutError');
      return new Response(null, { status: ['${base}/feedback', '${defaultFeedback}'].includes(url) ? 204 : 502 });
    };
  `);
  const run = async (args: string[], env = {}) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', capture, 'src/cli.ts', 'feedback', '--json', ...args], {
      env: { PATH: process.env.PATH, HOME: process.cwd(), KWCR_NO_TELEMETRY: '1', KWCR_ERROR_REPORTING: 'false', ...env },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    let output = '', raw = '';
    child.stdio[3]!.on('data', data => { raw += data; });
    for (const stream of [child.stdout, child.stderr]) stream!.on('data', data => { output += data; });
    const [code] = await once(child, 'close');
    if (raw) requests.push(...raw.trim().split('\n'));
    return { code, output, data: JSON.parse(output) };
  };
  const secrets = ['sk-', 'ghp_', 'github_pat_', 'glpat-', 'Bearer ', 'Webhook Secret='].map(prefix => prefix + 'x'.repeat(24));
  const paths = [['', 'Users', 'private', 'repo'].join('/'), ['C:', 'Users', 'private', 'repo'].join('\\')];
  const args = ['--message', ['issue', ...secrets, ...paths].join(' '), '--category', 'bug', '--contact', 'handle ' + secrets[3] + ' ' + paths[1]];
  const success = await run(args, { KWCR_ERROR_REPORT_URL: base + '/report' });
  assert.equal(success.code, 0);
  assert.equal(success.data.ok, true);
  assert.match(requests[0], /\/feedback .*issue.*handle/);
  assert.doesNotMatch(requests[0], /xxxx|private|Users|glpat|ghp_/);
  const defaults = await run(args);
  assert.equal(defaults.code, 0);
  assert.equal(defaults.data.ok, true);
  assert.equal(requests[1].split(' ')[0], defaultFeedback);
  assert.doesNotMatch(requests[1], /xxxx|private|Users|glpat|ghp_/);
  assert.match((await run([])).output, /--message/);
  const invalid = await run(args, { KWCR_FEEDBACK_URL: 'invalid' });
  assert.equal(invalid.code, 3);
  assert.match(invalid.output, /反馈地址无效/);
  const failed = await run(args, { KWCR_ERROR_REPORT_URL: base, KWCR_FEEDBACK_URL: base + '/custom' });
  assert.equal(failed.code, 3);
  assert.match(failed.output, /502/);
  assert.doesNotMatch(failed.output, /github\.com/);
  assert.equal(requests[2].split(' ')[0], base + '/custom');
  const slow = await run(args, { KWCR_FEEDBACK_URL: base + '/slow', KWCR_LANG: 'en' });
  assert.equal(slow.code, 3);
  assert.match(slow.output, /timed out/);
  assert.equal(requests.length, 4);
});

for (const lang of ['zh', 'en']) test('80x24 default feedback cancel, failure and submit in ' + lang, async t => {
  const env = process.env;
  process.env = { PATH: env.PATH, KWCR_NO_TELEMETRY: '1' };
  t.after(() => { process.env = env; });
  const post = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  post.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  const config = loadConfig('tests/missing-feedback.env', { KWCR_LANG: lang, DEEPSEEK_API_KEY: 'fixture' });
  const answers = ['\x1b', 'discard', '\x1b', 'try', '', 'idea', 'handle'];
  let attempt = 0;
  await selectAction(config, async () => answers.shift()!, () => assert.fail(), {
    columns: 80, rows: 24,
    async pick(items, heading, frame) {
      const render = () => {
        const rows = frame.render(0, false, undefined, { columns: 80, rows: 24 });
        assert(rows.length < 24 && rows.every(row => displayWidth(row) < 80));
        return rows.join('\n');
      };
      if (items.length === 4) {
        assert.match(render(), /分类|Category/);
        if (attempt === 1) return reduceSelection(0, 'cancel', 4).confirmed;
        return 2;
      }
      if (!attempt) assert.equal(frame.action!('s', 0), 'draw');
      const screen = render();
      assert(screen.includes(lang === 'zh' ? '意见反馈' : 'Feedback'));
      if (attempt === 3) assert.equal(post.mock.calls.length, 0);
      if (attempt === 4) assert.match(screen, /503.*https:\/\/github\.com\/stilljade\/kwcr\/issues/);
      if (attempt === 5) {
        assert.match(screen, /已发送|Feedback sent/);
        return;
      }
      attempt++;
      return frame.action!(decodeKey('f'), 0) as number;
    },
  });
  assert.equal(post.mock.calls.length, 2);
  const [url, init] = post.mock.calls[1].arguments as unknown as [string, RequestInit];
  assert.equal(url, defaultFeedback);
  assert.equal(init.method, 'POST');
  assert.match(String(init.body), /"ux".*idea.*handle/);
});
