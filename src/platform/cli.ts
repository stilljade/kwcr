import { parseArgs } from 'node:util';
import { loadConfig, saveConfig, serveSchema } from '../config.js';
import { configSecrets, redactPayload } from '../security/guard.js';
import { clientsFor, createReviewer, serviceRoot } from '../serve/review.js';
import { serve } from '../serve/server.js';
import { allowed, key, listUpdate, type Provider } from './types.js';

export const platformHelp = [
  'kwcr serve [--host ADDR] [--port PORT] [--concurrency N] [--dry-run] [--reconcile]',
  'kwcr platform projects [--provider gitlab|github] [--json]',
  'kwcr platform allow|disallow <project|group:PATH> [--provider gitlab|github]',
  'kwcr platform review --provider gitlab|github --project ID --mr N [--dry-run]',
  'kwcr platform webhook install|remove --provider gitlab|github --target ID --url URL',
].join('\n');

export async function platformCommand(command: 'platform' | 'serve', args: string[], signal: AbortSignal) {
  const str = { type: 'string' } as const, flag = { type: 'boolean' } as const;
  const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, lang: str, host: str, port: str, concurrency: str, 'dry-run': flag,
    reconcile: flag, provider: str, project: str, mr: str, json: flag, target: str, url: str,
  } });
  if (v.help) { console.log(platformHelp); return 0; }
  const invalid = () => new Error('Invalid arguments. See kwcr ' + command + ' --help');
  if (v.lang !== undefined && !['zh', 'en'].includes(v.lang)) throw invalid();
  const config = loadConfig(undefined, v.lang ? { ...process.env, KWCR_LANG: v.lang } : process.env, true);
  const { platforms } = config;
  const dryRun = v['dry-run'] ?? false;
  const check = (...names: string[]) => {
    if (Object.keys(v).some(k => k !== 'lang' && !names.includes(k))) throw invalid();
  };
  if (command === 'serve') {
    check('host', 'port', 'concurrency', 'dry-run', 'reconcile');
    if (positionals.length || v.host === '' || [v.port, v.concurrency].some(n => n !== undefined && !/^\d+$/.test(n))) throw invalid();
    const settings = serveSchema.safeParse({ ...config.serve, port: Number(v.port ?? config.serve.port),
      concurrency: Number(v.concurrency ?? config.serve.concurrency) });
    if (!settings.success) throw invalid();
    await serve({ ...config, serve: settings.data }, signal, { host: v.host, dryRun, reconcile: v.reconcile });
    return 0;
  }
  const [action, arg, extra] = positionals;
  if (extra !== undefined || v.provider !== undefined && v.provider !== 'gitlab' && v.provider !== 'github') throw invalid();
  const clients = clientsFor(config);
  const defaults = (['gitlab', 'github'] as const).filter(p => platforms[p].token);
  const provider: Provider = v.provider ?? defaults[0] ?? 'gitlab';
  const client = clients[provider];
  if (action === 'projects' && arg === undefined) {
    check('provider', 'json');
    const projects = [];
    for (const p of v.provider || !defaults.length ? [provider] : defaults) {
      for (const project of await clients[p].listProjects(signal)) {
        projects.push({ provider: p, ...project, allowed: allowed(platforms, { platform: p, projectId: project.id, ...project }) });
      }
    }
    const safe = redactPayload(projects, configSecrets(config), true, true);
    console.log(v.json ? JSON.stringify(safe) : safe.map(p => [p.allowed ? '[x]' : '[ ]', p.provider, p.id, p.path].join(' ')).join('\n'));
  } else if ((action === 'allow' || action === 'disallow') && arg) {
    check('provider');
    if (!v.provider && defaults.length > 1) throw invalid();
    const updates = listUpdate(platforms, provider, arg, action === 'allow');
    if (Object.keys(updates).some(k => process.env[k]?.trim())) throw new Error('Allowlist is managed by the environment');
    saveConfig(updates);
    console.log(config.lang === 'en' ? 'Allowlist saved' : '白名单已保存');
  } else if (action === 'review' && arg === undefined && v.provider && v.project && v.mr && /^[1-9]\d*$/.test(v.mr) && Number.isSafeInteger(+v.mr)) {
    check('provider', 'project', 'mr', 'dry-run');
    const request = await client.getRequest(key(v.project), Number(v.mr), signal);
    if (!allowed(platforms, request)) throw new Error('Project is outside the allowlist');
    const result = await createReviewer(config, clients, serviceRoot(), dryRun)(request, signal);
    if (!result) throw new Error('Request is closed, draft or out of date');
    console.log(result);
  } else if (action === 'webhook' && v.provider && v.target && v.url && (arg === 'install' || arg === 'remove')) {
    check('provider', 'target', 'url');
    if (arg === 'install') await client.ensureWebhook(v.target, v.url, undefined, signal);
    else await client.removeWebhook(v.target, v.url, signal);
    console.log(config.lang === 'en' ? 'Webhook updated' : 'Webhook 已更新');
  } else throw invalid();
  return 0;
}
