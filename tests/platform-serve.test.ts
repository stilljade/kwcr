import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { initializeFixture } from '../eval/fixture.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { selectAction } from '../src/interactive.js';
import type { Job, Provider } from '../src/platform/types.js';
import { redactText } from '../src/security/guard.js';
import { clientsFor, createReviewer } from '../src/serve/review.js';
import { ReviewQueue, StaleRevisionError } from '../src/serve/queue.js';
import { reconcile, webhookServer } from '../src/serve/server.js';
import { displayWidth } from '../src/ui.js';

const labToken = 'glpat-' + randomBytes(18).toString('hex');
const hubToken = 'github_pat_' + randomBytes(20).toString('hex');
const secret = randomBytes(15).toString('hex');
const secrets = [labToken, hubToken, secret];
function assertStateFile(file: string) {
  const stat = lstatSync(file);
  assert(stat.isFile());
  if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600);
}
function safe(text: string) {
  for (const value of [...secrets, Buffer.from('oauth2:' + labToken).toString('base64'), Buffer.from('x-access-token:' + hubToken).toString('base64')]) {
    assert(!text.includes(value), 'credential leaked');
  }
}
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'kwcr-platform-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
      for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!item.isDirectory()) rmSync(join(item.parentPath, item.name));
      }
    }
  });
  return dir;
}
const env = {
  KWCR_GITLAB_HOST: 'https://lab.example.invalid/code', KWCR_GITHUB_HOST: 'https://hub.example.invalid',
  KWCR_GITLAB_TOKEN: labToken, KWCR_GITHUB_TOKEN: hubToken, KWCR_GITLAB_WEBHOOK_SECRET: secret, KWCR_GITHUB_WEBHOOK_SECRET: secret,
  KWCR_GITLAB_ALLOWED_GROUPS: '["team"]', KWCR_GITHUB_ALLOWED_REPOS: '["team/repo"]',
  KWCR_GITLAB_DRY_RUN: 'false', KWCR_GITHUB_DRY_RUN: 'false', DEEPSEEK_API_KEY: 'fixture-model-key',
};
const configAt = (dir: string) => loadConfig(join(dir, 'env'), env);
const signal = () => new AbortController().signal;
const sha = (n: number) => n.toString(16).padStart(40, '0');
const job = (number: number, revision = 1): Job => ({ platform: 'gitlab', projectId: '42', number, path: 'team/repo', headSha: sha(revision) });
async function until(condition: () => boolean) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 60000) assert.fail('Expected state was never reached');
    await delay(10);
  }
}

async function local(t: TestContext, server: Server): Promise<typeof fetch> {
  const network = globalThis.fetch;
  const address = await new Promise<string | undefined>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => error.code === 'EPERM' ? resolve(undefined) : reject(error));
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert(addr && typeof addr === 'object');
      resolve('http://127.0.0.1:' + addr.port);
    });
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return async (url, init) => {
    const target = new URL(String(url));
    if (address) return network(address + target.pathname + target.search, init);
    return new Promise<Response>((resolve, reject) => {
      const req = request('http://localhost' + target.pathname + target.search, {
        method: init?.method, headers: init?.headers as Record<string, string>, signal: init?.signal ?? undefined,
        createConnection() {
          const [client, peer] = duplexPair();
          server.emit('connection', peer);
          return client;
        },
      }, async res => {
        const bytes = [];
        for await (const chunk of res) bytes.push(chunk);
        resolve(new Response(bytes.length ? Buffer.concat(bytes) : null, { status: res.statusCode, headers: res.headers as Record<string, string> }));
      });
      req.on('error', reject);
      req.end(init?.body);
    });
  };
}

async function post(send: typeof fetch, platform: Provider, number: number, head: string, opts: { path?: string; draft?: boolean; bad?: boolean; action?: string; event?: string } = {}) {
  const path = opts.path ?? 'team/repo';
  const lab = platform === 'gitlab';
  const body = JSON.stringify(lab ? { object_kind: 'merge_request', project: { id: 42, path_with_namespace: path },
    object_attributes: { iid: number, action: opts.action ?? 'update', last_commit: { id: head }, work_in_progress: opts.draft } }
    : { action: opts.action ?? 'synchronize', number, repository: { id: 42, full_name: path }, pull_request: { draft: opts.draft, head: { sha: head } } });
  const token = opts.bad ? secret.split('').map(() => '-').join('') : secret;
  const headers: Record<string, string> = lab ? { 'X-Gitlab-Event': opts.event ?? 'Merge Request Hook', 'X-Gitlab-Token': token }
    : { 'X-GitHub-Event': opts.event ?? 'pull_request', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', token).update(body).digest('hex') };
  const response = await send('http://localhost/webhook/' + platform, { method: 'POST', headers, body });
  assert.equal(response.status, opts.bad ? 403 : 202);
  return response.json();
}

test('owner-only platform settings, empty defaults, host isolation, PAT and signature redaction', t => {
  const dir = temporary(t), file = join(dir, 'env');
  const config = loadConfig(file, {});
  assert.deepEqual(config.platforms.gitlab.allowedGroups, []);
  assert.deepEqual(config.platforms.gitlab.allowedProjects, []);
  assert.deepEqual(config.platforms.github.allowedRepos, []);
  assert.equal(config.platforms.gitlab.dryRun, true);
  assert.deepEqual([config.serve.host, config.serve.port, config.serve.concurrency, config.serve.skipDraft], ['127.0.0.1', 8787, 3, true]);
  saveConfig(env, file);
  assertStateFile(file);
  safe(JSON.stringify(loadConfig(file, {})));
  assert.equal(loadConfig(file, { KWCR_GITLAB_HOST: 'other.example.invalid' }).platforms.gitlab.token, '');
  assert.throws(() => saveConfig({ KWCR_GITHUB_HOST: 'http://not-local.invalid' }, file));
  assert.throws(() => saveConfig({ KWCR_SERVE: '{"concurrency":0}' }, file));
  for (const name of ['KWCR_GITLAB_WEBHOOK_SECRET=', '"webhookSecret":"', 'X-Gitlab-Token: ', 'X-Hub-Signature-256: sha256=']) {
    safe(redactText([labToken, hubToken, name + secret + '"'].join(' ')));
  }
  assert.throws(() => loadConfig(dir, {}));
  if (process.platform !== 'win32') {
    chmodSync(file, 0o644);
    assert.throws(() => loadConfig(file, {}), /0600/);
  }
});

test('HTTP admission rejects invalid signatures, unrelated events, group prefix lookalikes and WIP before work', async t => {
  const dir = temporary(t), cfg = configAt(dir), runs: Job[] = [];
  const queue = new ReviewQueue(join(dir, 'queue'), cfg.serve, async j => runs.push(j));
  t.after(() => queue.close());
  const send = await local(t, webhookServer(cfg, queue));
  for (const p of ['gitlab', 'github'] as const) {
    await post(send, p, 1, sha(1), { bad: true });
    assert.deepEqual(await post(send, p, 1, sha(1), { event: 'push' }), { ignored: 'event' });
    assert.deepEqual(await post(send, p, 1, sha(1), { action: 'closed' }), { ignored: 'action' });
    assert.deepEqual(await post(send, p, 1, sha(1), { path: 'team2/repo' }), { ignored: 'not_allowed' });
    assert.deepEqual(await post(send, p, 1, sha(1), { draft: true }), { ignored: 'draft' });
  }
  assert.deepEqual(runs, []);
  assert.equal(queue.health().depth, 0);
  cfg.platforms.github.webhookSecret = '';
  await post(send, 'github', 2, sha(1), { bad: true });
  const health = await send('http://localhost/health');
  assert.deepEqual(await health.json(), queue.health());
});

test('queue restart recovers in-flight work and verifies competing queued revisions before dispatch', async t => {
  const dir = temporary(t), file = join(dir, 'queue');
  const a = new ReviewQueue(file, { concurrency: 1 }, async (_, s) => new Promise(resolve => s.addEventListener('abort', resolve)));
  a.enqueue(job(1));
  await until(() => a.health().active === 1);
  a.enqueue(job(2));
  a.enqueue(job(2, 2));
  a.close();
  assertStateFile(file);
  const restored: Job[] = [];
  const b = new ReviewQueue(file, {}, async j => restored.push(j), async () => sha(2));
  await until(() => b.health().completed === 2);
  b.close();
  assert.deepEqual(restored, [job(1), job(2, 2)]);
  const c = new ReviewQueue(file, {}, async j => restored.push(j));
  for (const item of [job(1), job(2, 2)]) assert.equal(c.enqueue(item), false);
  assert.equal(c.health().depth, 0);
  assert.equal(c.enqueue(job(2)), true);
  await until(() => c.health().completed === 3);
  assert.deepEqual(restored, [job(1), job(2, 2), job(2)]);
  c.close();
  writeFileSync(file, 'corrupt');
  assert.throws(() => new ReviewQueue(file, {}, async () => {}), /Invalid queue/);
});

test('retry backoff and project circuit persist while a different project proceeds and daily quota holds', async t => {
  const dir = temporary(t), file = join(dir, 'queue'), attempts: number[] = [];
  const queue = new ReviewQueue(file, { concurrency: 1, retryDelayMs: 35, failureThreshold: 2, cooldownMs: 120, maxDailyReviews: 2, maxRetries: 2 }, async j => {
    if (j.projectId !== '42') return;
    attempts.push(Date.now());
    throw new Error(secret);
  });
  t.after(() => queue.close());
  queue.enqueue(job(1));
  await until(() => queue.health().circuits.length > 0);
  queue.enqueue({ ...job(3), projectId: '43' });
  queue.enqueue(job(2));
  await until(() => queue.health().completed === 1 && queue.health().failed === 1);
  assert.equal(queue.health().depth, 1);
  assert.equal(attempts.length, 3);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).finished, ['gitlab:43:3:' + sha(1)]);
  assert(attempts[1] - attempts[0] >= 35 && attempts[2] - attempts[1] >= 120);
  safe(readFileSync(file, 'utf8') + JSON.stringify(queue.health()));
});

test('late webhook A cannot cancel running live B or seal it before publication', async t => {
  const dir = temporary(t), cfg = configAt(dir), file = join(dir, 'queue');
  const api = await mockApi(t, sha(0), new Map([[1, sha(2)]]));
  const clients = clientsFor(cfg, api.send), reviewer = createReviewer(cfg, clients, dir);
  const runs: string[] = [];
  let release!: () => void, aborted = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queue = new ReviewQueue(file, { concurrency: 1, failureThreshold: 1 }, async (j, signal) => {
    runs.push(j.headSha);
    signal.addEventListener('abort', () => { aborted = true; release(); }, { once: true });
    await gate;
    signal.throwIfAborted();
    const request = await clients.gitlab.getRequest(j.projectId, j.number, signal);
    if (request.headSha !== j.headSha) throw new StaleRevisionError();
    return clients.gitlab.publishReview(request, { status: 'COMPLETE', summary: 'Live revision B', findings: [] }, { dryRun: false, signal });
  }, reviewer.liveHead);
  t.after(() => { queue.close(); release(); });
  const send = await local(t, webhookServer(cfg, queue));
  const state = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(await post(send, 'gitlab', 1, sha(2)), { accepted: true });
  await until(() => runs.length === 1);
  assert.deepEqual(await post(send, 'gitlab', 1, sha(1)), { accepted: true });
  await until(() => aborted || queue.health().depth === 0);
  assert.equal(aborted, false);
  assert.deepEqual(state().finished, []);
  assert.deepEqual(state().pending.map((j: Job) => j.headSha), [sha(2)]);
  assert.equal(state().projects['gitlab:42']?.failures ?? 0, 0);
  assert.deepEqual(queue.health().circuits, []);
  assert.equal(api.writes.length, 0);
  release();
  await until(() => queue.health().completed === 1);
  assert.deepEqual(runs, [sha(2)]);
  assert.deepEqual(state().finished, ['gitlab:42:1:' + sha(2)]);
  assert.equal(api.writes.length, 1);
  assert.match(api.writes[0].body.body, /Live revision B/);
  assert.equal(queue.enqueue(job(1, 2)), false);
});

test('a stale revision detected by the reviewer is discarded once without retry, failure or circuit', async t => {
  const dir = temporary(t), cfg = configAt(dir), file = join(dir, 'queue');
  const api = await mockApi(t, sha(0), new Map([[1, sha(2)]]));
  const reviewer = createReviewer(cfg, clientsFor(cfg, api.send), dir);
  const errors: unknown[] = [];
  const queue = new ReviewQueue(file, { failureThreshold: 1, maxRetries: 3 }, async (input, s, delivery) => {
    try { return await reviewer(input, s, delivery); }
    catch (error) { errors.push(error); throw error; }
  });
  t.after(() => queue.close());
  const send = await local(t, webhookServer(cfg, queue));
  assert.deepEqual(await post(send, 'github', 1, sha(1)), { accepted: true });
  await until(() => errors.length > 0 && queue.health().active === 0);
  assert.equal(errors.length, 1);
  assert(errors[0] instanceof StaleRevisionError);
  assert.equal(errors[0].message, 'Head revision changed');
  assert.deepEqual(queue.health(), { depth: 0, active: 0, completed: 0, failed: 0, circuits: [], broken: false });
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.projects['github:42']?.failures ?? 0, 0);
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.finished, []);
  assert.equal(api.writes.length, 0);
  assert.deepEqual(api.reads, ['/repos/team/repo/pulls/1']);
});

test('a failed HEAD lookup keeps the active review and a delayed lookup cannot discard a newer arrival', async t => {
  const file = join(temporary(t), 'queue'), runs: string[] = [];
  let probes = 0, aborted = false, answer!: (head: string) => void;
  const pending = new Promise<string>(resolve => { answer = resolve; });
  const queue = new ReviewQueue(file, { concurrency: 1, failureThreshold: 1, retryDelayMs: 10 }, async (item, signal) => {
    runs.push(item.headSha);
    if (item.headSha === sha(2)) await new Promise<void>(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
    });
  }, async () => {
    probes++;
    if (probes === 1) throw new Error('Unavailable');
    if (probes === 2) return pending;
    return sha(3);
  });
  t.after(() => { queue.close(); answer(sha(2)); });
  queue.enqueue(job(1, 2));
  await until(() => runs.length === 1);
  queue.enqueue(job(1));
  await until(() => probes === 2);
  assert.equal(aborted, false);
  assert.deepEqual(queue.health().circuits, []);
  assert.equal(queue.enqueue(job(1, 3)), true);
  answer(sha(2));
  await until(() => queue.health().completed === 1);
  assert.equal(probes, 3);
  assert.equal(aborted, true);
  assert.deepEqual(runs, [sha(2), sha(3)]);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(state.finished, ['gitlab:42:1:' + sha(3)]);
  assert.equal(state.failed, 0);
});

async function mockApi(t: TestContext, base: string, heads: Map<number, string>) {
  const writes: { method: string; path: string; body: any }[] = [], reads: string[] = [];
  const records = new Map<string, any[]>(), failures: string[] = [];
  const labProject = { id: 42, path_with_namespace: 'team/repo', namespace: { id: 17 }, web_url: 'https://lab.example.invalid/team/repo' };
  const hubRepo = { id: 42, full_name: 'team/repo', html_url: 'https://hub.example.invalid/team/repo' };
  const send = await local(t, createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const lab = url.pathname.startsWith('/code/api/v4/');
    const path = url.pathname.replace(/^\/(code\/api\/v4|api\/v3)/, '');
    const method = req.method!;
    const respond = (value: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (lab ? req.headers['private-token'] !== labToken : req.headers.authorization !== 'Bearer ' + hubToken) {
      failures.push('wrong authentication');
      return respond({}, 403);
    }
    if (method === 'GET') reads.push(path);
    if (path === '/user') return respond({ id: 7 });
    if (path === '/projects' || path === '/user/repos') {
      if (url.searchParams.get('page') === '1') {
        if (lab) res.setHeader('X-Next-Page', '2');
        else res.setHeader('Link', '<https://untrusted.invalid/page2>; rel="next"');
        return respond([lab ? labProject : hubRepo]);
      }
      return respond([lab ? { id: 99, path_with_namespace: 'outside/other' } : { id: 99, full_name: 'outside/other' }]);
    }
    if (path === '/projects/42' || path === '/projects/team%2Frepo') return respond(labProject);
    const root = lab ? '/projects/42/merge_requests' : '/repos/team/repo/pulls';
    const row = (n: number) => lab ? { iid: n, title: 'Update', state: 'opened', source_branch: 'dev', target_branch: 'main',
      diff_refs: { base_sha: base, start_sha: base, head_sha: heads.get(n) }, web_url: labProject.web_url }
      : { number: n, title: 'Update', state: 'open', head: { sha: heads.get(n), ref: 'dev' },
        base: { sha: base, ref: 'main', repo: hubRepo }, html_url: hubRepo.html_url };
    if (path === root) return respond([...heads.keys()].map(row));
    if (path.startsWith(root + '/') && /^\d+$/.test(path.slice(root.length + 1))) return respond(row(+path.slice(root.length + 1)));
    if (!/\/(comments|notes|discussions|hooks)(?:\/\d+)?$/.test(path)) {
      failures.push(path);
      return respond({ error: secrets.join(' ') }, 404);
    }
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const data = body.length ? JSON.parse(Buffer.concat(body).toString()) : {};
    const collection = path.replace(/\/\d+$/, '');
    const existing = records.get(collection) ?? [];
    if (method === 'GET') return respond(existing);
    writes.push({ method, path, body: data });
    if (method === 'POST') {
      const record = { ...data, author: { id: 7 }, user: { id: 7 }, id: writes.length };
      existing.push(path.endsWith('/discussions') ? { notes: [record] } : record);
      records.set(path, existing);
    } else {
      const id = Number(path.split('/').at(-1));
      const record = [...records.values()].flat().find(item => item.id === id);
      if (!record) failures.push('unknown update');
      else if (method === 'DELETE') records.set(collection, existing.filter(x => x !== record));
      else Object.assign(record, data);
    }
    respond({});
  }));
  return { send, writes, reads, records, failures };
}

test('self-hosted pagination, group/project hook idempotence, allowlist and startup reconciliation', async t => {
  const dir = temporary(t), cfg = configAt(dir);
  const mock = await mockApi(t, sha(0), new Map([[1, sha(1)]]));
  const clients = clientsFor(cfg, mock.send);
  const done: Job[] = [];
  const queue = new ReviewQueue(join(dir, 'queue'), {}, async item => done.push(item));
  t.after(() => queue.close());
  for (const p of ['gitlab', 'github'] as const) {
    const client = clients[p];
    assert.deepEqual((await client.listProjects()).map(p => p.path), ['team/repo', 'outside/other']);
    const callback = 'https://receiver.example.invalid/webhook/' + p;
    await assert.rejects(client.ensureWebhook('outside/other', callback), /allowlist/);
    const targets = p === 'gitlab' ? ['group:team', 'team/repo'] : ['team/repo'];
    for (const target of targets) {
      const before = mock.writes.length;
      for (let i = 0; i < 2; i++) await client.ensureWebhook(target, callback);
      for (let i = 0; i < 2; i++) await client.removeWebhook(target, callback);
      assert.deepEqual(mock.writes.slice(before).map(w => w.method), ['POST', 'DELETE']);
    }
  }
  await reconcile(cfg, clients, queue, signal());
  await until(() => done.length === 2);
  await reconcile(cfg, clients, queue, signal());
  assert.deepEqual(done.map(item => item.platform).sort(), ['github', 'gitlab']);
  assert.equal(mock.reads.filter(path => path.includes('outside')).length, 0);
  assert.deepEqual(mock.failures, []);
});

test('real bare Git, engine, four concurrent hooks, stale cancellation, summary updates, inline dedup and dry run', async t => {
  const dir = temporary(t), cfg = configAt(dir);
  cfg.serve.concurrency = 2;
  cfg.serve.maxRetries = 0;
  const files = (n: number) => ({ 'app.ts': 'export const credential = "' + labToken + '";\nexport const n = ' + n + ';\n' });
  const repo = initializeFixture({ base: { 'app.ts': 'export const n = 0;\n' }, head: files(1) }, dir);
  const heads = new Map<number, string>();
  function setHead(n: number, sha: string) {
    heads.set(n, sha);
    for (const type of ['merge-requests', 'pull']) repo.git(['update-ref', 'refs/' + type + '/' + n + '/head', sha]);
  }
  repo.git(['update-ref', 'refs/heads/main', repo.base]);
  for (const n of [1, 2, 3, 4, 5]) setHead(n, repo.head);
  const api = await mockApi(t, repo.base, heads), clients = clientsFor(cfg, api.send);
  const fetches: string[] = [], prompts: string[] = [], errors: string[] = [];
  const pull: NonNullable<Parameters<typeof createReviewer>[4]> = async (cwd, args, env, signal) => {
    const url = args.indexOf('--') + 1;
    fetches.push(args[url]);
    assert.match(args[url], /^https:\/\/(?:hub.example.invalid|lab.example.invalid\/code)\/team\/repo.git$/);
    safe(args.join(' '));
    assert(env.GIT_CONFIG_VALUE_0?.startsWith('Authorization: Basic '));
    args[url] = repo.root;
    await promisify(execFile)('git', args, { cwd, signal, env: { ...env, GIT_ALLOW_PROTOCOL: 'file' } });
  };
  let release!: () => void, hang = false, cancelled = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  cfg.fetchImpl = async (_url, init) => {
    prompts.push(String(init!.body));
    await gate;
    if (hang) {
      hang = false;
      await new Promise<void>((_, reject) => init!.signal!.addEventListener('abort', () => { cancelled++; reject(init!.signal!.reason); }, { once: true }));
    }
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { reasoning_content: 'fixture', tool_calls: [{
      id: 'fixture', type: 'function', function: { name: 'submit_review', arguments: JSON.stringify({ findings: [], summary: secret }) },
    }] } }] });
  };
  const worker = createReviewer(cfg, clients, dir, false, pull);
  let active = 0, peak = 0;
  const queue = new ReviewQueue(join(dir, 'queue'), cfg.serve, async (input, s, delivery) => {
    peak = Math.max(peak, ++active);
    try { return await worker(input, s, delivery); }
    catch (e) { if (!s.aborted) errors.push(String(e)); throw e; }
    finally { active--; }
  }, worker.liveHead);
  t.after(() => { release(); queue.close(); });
  const send = await local(t, webhookServer(cfg, queue));
  const wait = async (condition: () => boolean) => {
    await until(() => condition() || errors.length > 0);
    safe(JSON.stringify(errors));
    assert.deepEqual(errors, []);
  };
  const arrive = async (n: number) => post(send, n === 4 ? 'github' : 'gitlab', n, heads.get(n)!);
  const start = Date.now();
  const responses = await Promise.all([1, 2, 3, 4].map(arrive));
  assert(Date.now() - start < 2000);
  assert(responses.every(r => r.accepted));
  await wait(() => prompts.length === 2);
  assert.equal(queue.health().depth, 2);
  assert.equal(api.writes.length, 0);
  assert.deepEqual(await post(send, 'gitlab', 1, repo.base), { accepted: true });
  await wait(() => queue.health().depth === 2);
  const beforeRelease = JSON.parse(readFileSync(join(dir, 'queue'), 'utf8'));
  assert.deepEqual(beforeRelease.finished, []);
  assert.equal(beforeRelease.pending.find((item: Job) => item.number === 1).headSha, repo.head);
  assert.deepEqual(beforeRelease.projects, {});
  release();
  await wait(() => queue.health().completed === 4);
  assert.equal(peak, 2);
  assert.equal(fetches.length, 4);
  const summaries = () => api.writes.filter(w => w.body.body?.includes('<!-- kwcr:mr-summary -->'));
  const inline = () => api.writes.filter(w => w.body.body?.includes('<!-- kwcr:inline:'));
  assert.equal(summaries().length, 4);
  assert.equal(inline().length, 4);
  for (const { body } of inline()) {
    assert.equal(body.position?.new_line ?? body.line, 1);
    assert.equal(body.position?.new_path ?? body.path, 'app.ts');
    assert.equal(body.position?.head_sha ?? body.commit_id, repo.head);
  }
  assert.deepEqual(await arrive(1), { ignored: 'duplicate' });
  assert.equal(prompts.length, 4);
  const newer = repo.storeSnapshot(files(2), 'second', [repo.head]);
  for (const n of [1, 4]) {
    setHead(n, newer);
    await arrive(n);
  }
  await wait(() => queue.health().completed === 6);
  assert.deepEqual(summaries().slice(4).map(w => w.method).sort(), ['PATCH', 'PUT']);
  assert.equal(inline().length, 4);
  hang = true;
  await arrive(5);
  await wait(() => !hang);
  setHead(5, newer);
  await arrive(5);
  await wait(() => queue.health().completed === 7);
  assert.equal(cancelled, 1);
  assert.equal(summaries().length, 7);
  assert(summaries().at(-1)!.body.body.includes(newer.slice(0, 12)));
  setHead(6, newer);
  const startReviews = prompts.length;
  const flaky = clientsFor(cfg, async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/discussions')) return new Response(secret, { status: 502 });
    return api.send(url, init);
  });
  const path = join(dir, 'retry');
  const failed = new ReviewQueue(path, { retryDelayMs: 100, failureThreshold: 1, cooldownMs: 200 }, createReviewer(cfg, flaky, dir, false, pull));
  failed.enqueue({ ...job(6), headSha: newer });
  await until(() => failed.health().circuits.length === 1);
  failed.close();
  safe(readFileSync(path, 'utf8'));
  assert.equal(summaries().length, 8);
  const recovered = new ReviewQueue(path, {}, worker);
  await until(() => recovered.health().completed === 1);
  recovered.close();
  assert.equal(prompts.length, startReviews + 1);
  assert.equal(summaries().length, 8);
  assert.equal(inline().length, 6);
  const before = api.writes.length;
  const preview = await createReviewer(cfg, clients, dir, true, pull)({ ...job(5), headSha: newer }, signal());
  assert(preview?.includes('P0'));
  assert.equal(api.writes.length, before);
  assert.deepEqual(api.failures, []);
  safe(JSON.stringify([prompts, api.writes, preview, errors, readFileSync(join(dir, 'queue'), 'utf8')]));
  const mirrors = readdirSync(dir).filter(path => path.endsWith('.git'));
  assert.equal(mirrors.length, 2);
  for (const mirror of mirrors) safe(readFileSync(join(dir, mirror, 'config'), 'utf8'));
  safe(readFileSync(join(repo.root, '.git/config'), 'utf8'));
});

test('CLI persists explicit allow/disallow with private mode, rejects impossible flags and masks provider errors', t => {
  const home = temporary(t);
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, KWCR_GITLAB_TOKEN: labToken, KWCR_GITLAB_WEBHOOK_SECRET: secret },
  });
  const file = join(home, '.kwcr.env');
  assert.equal(run('platform', 'allow', 'team/repo').status, 0);
  assert.deepEqual(loadConfig(file, {}).platforms.gitlab.allowedProjects, ['team/repo']);
  assert.equal(run('platform', 'allow', 'group:team', '--provider', 'gitlab').status, 0);
  assert.equal(run('platform', 'disallow', 'team/repo').status, 0);
  assert.deepEqual(loadConfig(file, {}).platforms.gitlab.allowedProjects, []);
  assert.deepEqual(loadConfig(file, {}).platforms.gitlab.allowedGroups, ['team']);
  safe(readFileSync(file, 'utf8'));
  assert.equal(run('serve', '--port', '0').status, 3);
  const failure = run('platform', 'projects', '--json', '--unknown=' + secret);
  assert.equal(failure.status, 3);
  safe(failure.stdout + failure.stderr);
});

test('bilingual live platform panel configures hidden credentials, toggles a project and dry run at 80x24', async t => {
  const dir = temporary(t);
  const mock = await mockApi(t, sha(0), new Map());
  const original = globalThis.fetch;
  globalThis.fetch = mock.send;
  t.after(() => { globalThis.fetch = original; });
  for (const lang of ['zh', 'en'] as const) {
    const file = join(dir, lang);
    saveConfig({ KWCR_LANG: lang, DEEPSEEK_API_KEY: 'model-fixture' }, file);
    const reload = () => loadConfig(file, {});
    const inputs = [env.KWCR_GITLAB_HOST, labToken, secret];
    const actions = [13, 0, 0, 1, 2, 0, undefined, 3, undefined, undefined];
    await selectAction(reload(), async (_, hidden) => {
      assert.equal(!!hidden, inputs.length < 3);
      return inputs.shift()!;
    }, values => saveConfig(values, file), {
      columns: 80, rows: 24, reload,
      async pick(_items, _title, frame) {
        const next = actions.shift();
        if (next === 13) {
          assert.equal(frame.action!('s', 0), 'draw');
          assert.equal(frame.action!('p', 0), 13);
        }
        const rows = frame.render(0, false, undefined, { columns: 80, rows: 24 });
        assert(rows.length < 24);
        for (const row of rows) assert(displayWidth(row) < 80);
        const output = rows.join('\n');
        safe(output);
        if (lang === 'en') assert.doesNotMatch(output, /[\u4e00-\u9fff]/);
        if (next === 13) assert.match(output, /GitLab \/ GitHub/);
        if (actions.length === 3) assert.match(output, /\[x\] team\/repo/);
        if (actions.length === 1) assert.match(output, /Off · post reviews|关闭 · 写入评论/);
        return next;
      },
    });
    assert.equal(actions.length, 0);
    const lab = reload().platforms.gitlab;
    assert.deepEqual(lab.allowedProjects, ['team/repo']);
    assert.equal(lab.dryRun, false);
    assert(lab.token === labToken && lab.webhookSecret === secret);
  }
});

test('publication preserves foreign markers, validates locations and suppresses suspected or low severity notes', async t => {
  const cfg = configAt(temporary(t)), mock = await mockApi(t, sha(1), new Map([[1, sha(2)]]));
  const client = clientsFor(cfg, mock.send).github;
  const r = await client.getRequest('team/repo', 1);
  const path = '/repos/team/repo/issues/1/comments';
  mock.records.set(path, [{ id: 99, user: { id: 99 }, body: '<!-- kwcr:mr-summary -->' }]);
  const anchor = { path: 'app.ts', side: 'head', startLine: 2 };
  const finding = { id: 'high', title: 'A', status: 'verified', severity: 'P1', triggerAnchor: anchor, recommendation: 'B' };
  const findings = [finding, { ...finding, id: 'p2', severity: 'P2' }, { ...finding, id: 'maybe', status: 'suspected' },
    { ...finding, id: 'unsafe', triggerAnchor: { ...anchor, path: '../app.ts' } },
    { ...finding, id: 'invalid', triggerAnchor: { ...anchor, startLine: 0 } }] as import('../src/types.js').Finding[];
  const report = { status: 'COMPLETE' as const, summary: secrets.join(' '), findings };
  safe(await client.publishReview(r, report, { dryRun: true }));
  assert.equal(mock.writes.length, 0);
  await client.publishReview(r, report, { dryRun: false });
  assert.deepEqual(mock.writes.map(row => row.method), ['POST', 'POST']);
  assert.equal(mock.writes[1].body.line, 2);
  safe(JSON.stringify(mock.writes));
  const boom = clientsFor(cfg, async () => { throw new Error(secrets.join(' ')); });
  await assert.rejects(boom.gitlab.listProjects(), error => { safe(String(error)); return true; });
});
