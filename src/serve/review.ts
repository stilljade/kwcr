import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validateReportRoot } from '../archive.js';
import { configuredModel, type loadConfig } from '../config.js';
import { GitLabClient } from '../platform/gitlab.js';
import { GitHubClient } from '../platform/github.js';
import { allowed, key, type Delivery, type Job, type Request } from '../platform/types.js';
import { prepareReviewInputs, applySuppression } from '../policy.js';
import { git, gitEnvironment } from '../repo/git.js';
import { createSource } from '../repo/view.js';
import { review } from '../review/loop.js';
import { configSecrets, hash, redactPayload } from '../security/guard.js';
import { jobSchema, privateDir, StaleRevisionError } from './queue.js';

export type Config = ReturnType<typeof loadConfig>;
export function serviceRoot() {
  const root = join(homedir(), '.kwcr', 'serve');
  validateReportRoot({ root, explicit: true }, []);
  return privateDir(root);
}
export const clientsFor = ({ platforms }: Pick<Config, 'platforms'>, transport?: typeof fetch) => ({
  gitlab: new GitLabClient(platforms.gitlab, transport), github: new GitHubClient(platforms.github, transport),
});
export type Clients = ReturnType<typeof clientsFor>;
const fetchGit = async (cwd: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) => {
  await promisify(execFile)('git', args, { cwd, env, signal });
};
const locks = new Map<string, Promise<void>>();

async function mirror(config: Config, r: Request, dir: string, signal: AbortSignal, run: typeof fetchGit) {
  const { host, token } = config.platforms[r.platform];
  const root = privateDir(join(dir, hash([r.platform, host, r.projectId].join(':')) + '.git'));
  const url = host.replace(/\/api\/v[34]$/, '').replace(/^https:\/\/api\.github\.com$/, 'https://github.com') + '/' + key(r.path) + '.git';
  const lab = r.platform === 'gitlab';
  const ref = 'refs/' + (lab ? 'merge-requests/' : 'pull/') + r.number + '/head';
  const target = 'refs/heads/' + r.targetBranch;
  const local = 'refs/kwcr/' + r.number;
  const credential = Buffer.from((lab ? 'oauth2:' : 'x-access-token:') + token).toString('base64');
  const env: NodeJS.ProcessEnv = { ...gitEnvironment(), GIT_ALLOW_PROTOCOL: new URL(url).protocol.slice(0, -1),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + credential };
  const task = (locks.get(root) ?? Promise.resolve()).catch(() => {}).then(async () => {
    signal.throwIfAborted();
    if (!existsSync(join(root, 'HEAD'))) await git(root, ['init', '--bare', '--template=', '--quiet'], signal);
    await git(root, ['check-ref-format', target], signal);
    await run(root, ['-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'core.hooksPath=' + env.GIT_CONFIG_GLOBAL,
      'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', '--',
      url, '+' + ref + ':' + local + '/head', '+' + target + ':' + local + '/target'], env, signal);
    if ((await git(root, ['rev-parse', local + '/head'], signal)).trim() !== r.headSha) throw new StaleRevisionError();
  });
  locks.set(root, task);
  try { await task; }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof StaleRevisionError) throw error;
    throw new Error('Cannot fetch current review refs');
  }
  finally { if (locks.get(root) === task) locks.delete(root); }
  const base = (await git(root, ['merge-base', r.baseSha, r.headSha], signal)).trim();
  return createSource(root, { mode: 'range', bare: true, base, head: r.headSha }, signal);
}

export function createReviewer(config: Config, clients: Clients, dir: string, dryRun = false, run = fetchGit) {
  const model = configuredModel(config);
  const secrets = configSecrets(config);
  const lookup = async (job: Job, signal: AbortSignal) => {
    if (!allowed(config.platforms, job)) throw new StaleRevisionError('Project is outside the allowlist');
    const id = job.platform === 'gitlab' ? job.projectId : job.path;
    const r = await clients[job.platform].getRequest(id, job.number, signal);
    if (r.projectId !== job.projectId || r.number !== job.number) throw new Error('Unexpected review request');
    if (!r.open || config.serve.skipDraft && r.draft || !allowed(config.platforms, r)) {
      throw new StaleRevisionError('Request is no longer eligible for review');
    }
    return { ...r, headSha: jobSchema.shape.headSha.parse(r.headSha) };
  };
  const check = async (job: Job, signal: AbortSignal) => {
    const r = await lookup(job, signal);
    if (r.headSha !== job.headSha) throw new StaleRevisionError();
    return r;
  };
  const execute = async (input: Job, signal: AbortSignal, delivery?: Delivery) => {
    const job = jobSchema.parse(input);
    const client = clients[job.platform];
    const r = await check(job, signal);
    const preview = dryRun || config.platforms[job.platform].dryRun;
    if (delivery?.saved) return preview ? delivery.saved.body : client.publish(r, delivery.saved, signal);
    if (!jobSchema.shape.headSha.safeParse(r.baseSha).success) throw new Error('Missing base revision');
    const raw = await mirror(config, r, dir, signal, run);
    const prepared = await prepareReviewInputs({ source: raw, signal });
    prepared.source.listPaths = raw.listPaths?.bind(raw);
    prepared.source.searchBatch = raw.searchBatch?.bind(raw);
    const result = await review(prepared.source, model, {
      lang: config.lang, failOn: prepared.failOn, context: prepared.context, routing: config.routing,
      modelDefaults: { model: config.model ?? 'deepseek-flash', thinking: config.thinking,
        effort: config.effort ?? (config.provider === 'openai' ? undefined : 'high') },
    }, undefined, signal);
    signal.throwIfAborted();
    if (result.status === 'STALE') throw new StaleRevisionError();
    if (result.status === 'FAILED') throw new Error('Review failed');
    if (!preview) await check(job, signal);
    const report = applySuppression(result, prepared.ignoreIds, prepared.failOn);
    return client.publishReview(r, redactPayload(report, secrets, true, true), {
      dryRun: preview, signal, secrets, delivery, diff: await raw.diff(signal),
    });
  };
  return Object.assign(execute, { liveHead: async (job: Job, signal: AbortSignal) => (await lookup(job, signal)).headSha });
}
