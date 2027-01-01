import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { allowed, type Provider } from '../platform/types.js';
import { jobSchema, ReviewQueue } from './queue.js';
import { clientsFor, createReviewer, serviceRoot, type Clients, type Config } from './review.js';

const id = z.union([z.int().positive(), z.string().regex(/^\d+$/)]).transform(String);
const labPayload = z.object({
  object_kind: z.literal('merge_request'),
  project: z.object({ id, path_with_namespace: z.string(), namespace_id: id.optional() }),
  object_attributes: z.object({
    iid: z.int(), action: z.string(), title: z.string().optional(), draft: z.boolean().optional(),
    work_in_progress: z.boolean().optional(), last_commit: z.object({ id: z.string() }),
  }),
});
const hubPayload = z.object({
  action: z.string(), number: z.int().optional(),
  repository: z.object({ id, full_name: z.string() }),
  pull_request: z.object({ number: z.int().optional(), draft: z.boolean().optional(), head: z.object({ sha: z.string() }) }),
});
const digest = (value: string) => createHash('sha256').update(value).digest();
function event(platform: Provider, payload: unknown) {
  if (platform === 'gitlab') {
    const { project, object_attributes: mr } = labPayload.parse(payload);
    if (!['open', 'reopen', 'update', 'approved', 'unapproved'].includes(mr.action)) return;
    return { job: jobSchema.parse({ platform, projectId: project.id, path: project.path_with_namespace,
      groupId: project.namespace_id, number: mr.iid, headSha: mr.last_commit.id }),
      draft: mr.draft || mr.work_in_progress || /^(?:\[|\()?(?:draft|wip)[:\])]/i.test(mr.title ?? '') };
  }
  const { action, number, repository, pull_request: pr } = hubPayload.parse(payload);
  if (!['opened', 'synchronize', 'reopened'].includes(action)) return;
  return { job: jobSchema.parse({ platform, projectId: repository.id, path: repository.full_name,
    number: number ?? pr.number, headSha: pr.head.sha }), draft: pr.draft };
}

export function webhookServer(config: Config, queue: ReviewQueue) {
  return createServer(async (req, res) => {
    const reply = (status: number, data: object = {}) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && req.url === '/health') {
      const health = queue.health();
      return reply(health.broken ? 503 : 200, health);
    }
    const platform = req.url === '/webhook/gitlab' ? 'gitlab' : req.url === '/webhook/github' ? 'github' : undefined;
    if (req.method !== 'POST' || !platform) return reply(404);
    const lab = platform === 'gitlab', secret = config.platforms[platform].webhookSecret;
    const header = lab ? req.headers['x-gitlab-token'] : req.headers['x-hub-signature-256'];
    if (!secret || typeof header !== 'string' || lab && !timingSafeEqual(digest(header), digest(secret))) return reply(403);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 25 * 1024 * 1024) return reply(413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      if (!lab) {
        const expected = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
        if (!timingSafeEqual(digest(header), digest(expected))) return reply(403);
      }
      if (lab ? req.headers['x-gitlab-event'] !== 'Merge Request Hook' : req.headers['x-github-event'] !== 'pull_request') {
        return reply(202, { ignored: 'event' });
      }
      const parsed = event(platform, JSON.parse(raw.toString('utf8')));
      if (!parsed) return reply(202, { ignored: 'action' });
      if (!allowed(config.platforms, parsed.job)) return reply(202, { ignored: 'not_allowed' });
      if (config.serve.skipDraft && parsed.draft) return reply(202, { ignored: 'draft' });
      try { reply(202, queue.enqueue(parsed.job) ? { accepted: true } : { ignored: 'duplicate' }); }
      catch { reply(503); }
    } catch { reply(400); }
  });
}

export async function reconcile(config: Config, clients: Clients, queue: ReviewQueue, signal: AbortSignal) {
  for (const platform of ['gitlab', 'github'] as const) {
    const cfg = config.platforms[platform], client = clients[platform];
    const targets = new Set('allowedRepos' in cfg ? cfg.allowedRepos : cfg.allowedProjects);
    if ('allowedGroups' in cfg && cfg.allowedGroups.length) {
      for (const p of await client.listProjects(signal)) {
        if (allowed(config.platforms, { platform, projectId: p.id, path: p.path, groupId: p.groupId })) {
          targets.delete(p.path);
          targets.add(p.id);
        }
      }
    }
    for (const target of targets) {
      for (const r of await client.listOpenRequests(target, signal)) {
        if (allowed(config.platforms, r) && (!config.serve.skipDraft || !r.draft)) queue.enqueue(r);
      }
    }
  }
}

export async function serve(config: Config, signal: AbortSignal, options: { host?: string; dryRun?: boolean; reconcile?: boolean }) {
  signal.throwIfAborted();
  const dir = serviceRoot(), clients = clientsFor(config);
  const groups = config.platforms.gitlab.allowedGroups;
  for (const id of groups.filter(group => /^\d+$/.test(group))) {
    const path = await clients.gitlab.groupPath(id, signal);
    if (!groups.includes(path)) groups.push(path);
  }
  signal.throwIfAborted();
  const host = options.host ?? (['127.0.0.1', 'localhost', '::1'].includes(config.serve.host) ? config.serve.host : '127.0.0.1');
  const scope = digest(config.platforms.gitlab.host + '\n' + config.platforms.github.host).toString('hex');
  const queue = new ReviewQueue(join(dir, scope + '.json'), config.serve, createReviewer(config, clients, dir, options.dryRun));
  const server = webhookServer(config, queue);
  const close = () => { queue.close(); server.close(); server.closeAllConnections(); };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.once('close', resolve);
      signal.addEventListener('abort', close, { once: true });
      server.listen(config.serve.port, host, () => {
        console.log(config.lang === 'en' ? 'KWCR listening on port ' + config.serve.port : 'KWCR 正在监听端口 ' + config.serve.port);
        if (options.reconcile) void reconcile(config, clients, queue, signal).catch(reject);
      });
    });
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
