import { platformHost, type Platforms } from '../config.js';
import { safePath } from '../repo/search.js';
import { hash, redactPayload, sanitizeOutput } from '../security/guard.js';
import { inGroup, parseTarget, type Comment, type Inline, type Project, type Provider, type Publication, type PublishOptions, type Report, type Request, type Target } from './types.js';

type Hook = { id: number; url?: string; config?: { url: string }; active?: boolean; events?: string[]; merge_requests_events?: boolean };
const marker = '<!-- kwcr:mr-summary -->';

export abstract class Client {
  abstract readonly provider: Provider;
  abstract readonly api: string;
  abstract listProjects(signal?: AbortSignal): Promise<Project[]>;
  abstract listOpenRequests(projectId: string, signal?: AbortSignal): Promise<Request[]>;
  abstract getRequest(projectId: string, number: number, signal?: AbortSignal): Promise<Request>;
  protected abstract hooks(target: Target): string;
  protected abstract comments(request: Request): string;
  protected abstract inlineComments(request: Request, signal?: AbortSignal): Promise<Comment[]>;
  protected abstract inline(request: Request, note: Inline, signal?: AbortSignal): Promise<void>;
  constructor(readonly settings: Platforms[Provider], private readonly transport: typeof fetch = fetch) {}

  private async send<T>(path: string, signal?: AbortSignal, method = 'GET', body?: object) {
    signal?.throwIfAborted();
    if (!this.settings.token) throw new Error('Missing platform token');
    const auth: Record<string, string> = this.provider === 'gitlab' ? { 'PRIVATE-TOKEN': this.settings.token }
      : { Authorization: 'Bearer ' + this.settings.token };
    try {
      const res = await this.transport(this.api + path, { method, headers: { ...auth, 'Content-Type': 'application/json' },
        redirect: 'error', signal, body: body && JSON.stringify(body) });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error();
      }
      const data = method === 'GET' ? await res.json() as T : undefined as T;
      if (method !== 'GET') await res.body?.cancel();
      return { data, headers: res.headers };
    } catch {
      signal?.throwIfAborted();
      throw new Error(this.provider + ' API request failed (' + method + ')');
    }
  }

  protected async call<T>(path: string, signal?: AbortSignal, method?: string, body?: object) {
    return (await this.send<T>(path, signal, method, body)).data;
  }

  protected async pages<T>(path: string, signal?: AbortSignal) {
    const result: T[] = [];
    for (let page = 1;; page++) {
      const { data, headers } = await this.send<T[]>(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page, signal);
      if (!Array.isArray(data)) throw new Error('Invalid page');
      result.push(...data);
      const next = headers.get('x-next-page'), link = headers.get('link');
      if (next !== null ? !next : link !== null ? !/rel="?next"?/i.test(link) : data.length < 100) return result;
    }
  }

  private async hook(value: string, callback: string, secret: string | undefined, remove: boolean, signal?: AbortSignal) {
    const target = parseTarget(value);
    const cfg = this.settings;
    const permitted = 'allowedRepos' in cfg ? target.kind === 'project' && cfg.allowedRepos.some(repo => repo.toLowerCase() === target.id.toLowerCase())
      : target.kind === 'group' ? cfg.allowedGroups.includes(target.id)
      : cfg.allowedProjects.includes(target.id) || inGroup(cfg.allowedGroups, target.id);
    if (!permitted) throw new Error('Webhook target is outside the allowlist');
    if (!remove && !secret) throw new Error('Missing webhook secret');
    if (!/^https?:\/\//.test(callback) || !platformHost.safeParse(callback).success) throw new Error('Invalid callback URL');
    const path = this.hooks(target);
    const existing = (await this.pages<Hook>(path, signal)).filter(h => (h.config?.url ?? h.url) === callback);
    const lab = this.provider === 'gitlab';
    if (remove) {
      for (const hook of existing) await this.call(path + '/' + hook.id, signal, 'DELETE');
      return;
    }
    const hook = existing[0];
    if (hook && (lab ? hook.merge_requests_events : hook.active && hook.events?.includes('pull_request'))) return;
    const body = lab ? { url: callback, token: secret, merge_requests_events: true, push_events: false }
      : { name: 'web', active: true, events: ['pull_request'], config: { url: callback, content_type: 'json', secret, insecure_ssl: '0' } };
    await this.call(hook ? path + '/' + hook.id : path, signal, hook ? lab ? 'PUT' : 'PATCH' : 'POST', body);
  }

  ensureWebhook(target: string, callbackUrl: string, secret = this.settings.webhookSecret, signal?: AbortSignal) {
    return this.hook(target, callbackUrl, secret, false, signal);
  }

  removeWebhook(target: string, callbackUrl: string, signal?: AbortSignal) {
    return this.hook(target, callbackUrl, undefined, true, signal);
  }

  private prepare(request: Request, report: Report, { diff, secrets = [] }: PublishOptions): Publication {
    const keys = [this.settings.token, this.settings.webhookSecret, ...secrets].filter(Boolean);
    const scrub = (text: string) => redactPayload(sanitizeOutput(text), keys, true, true);
    const clean = (text: string) => scrub(text)
      .replace(/\s+/g, ' ').replaceAll('<', '&lt;').replaceAll('@', '@\u200b').trim();
    const notes = new Map<string, Inline>();
    const summary = [marker, '### KWCR · ' + report.status + ' · ' + request.headSha.slice(0, 12), clean(report.summary)];
    for (const finding of report.findings) {
      if (finding.status !== 'verified' || !['P0', 'P1'].includes(finding.severity)) continue;
      const line = '**' + finding.severity + '** ' + clean(finding.title) + ' — ' + clean(finding.recommendation);
      summary.push('- ' + line);
      for (const anchor of [finding.triggerAnchor, finding.impactAnchor]) {
        if (!anchor || !safePath(anchor.path) || !Number.isSafeInteger(anchor.startLine) || anchor.startLine <= 0
            || scrub(anchor.path) !== anchor.path || !['base', 'head'].includes(anchor.side)) continue;
        const file = diff?.find(file => (anchor.side === 'base' ? file.oldPath ?? file.path : file.path) === anchor.path
          && file.lines.some(row => row[anchor.side] === anchor.startLine && row.kind === (anchor.side === 'base' ? '-' : '+')));
        if (diff && !file || file && [file.path, file.oldPath].some(path => path && (!safePath(path) || scrub(path) !== path))) continue;
        const tag = '<!-- kwcr:inline:' + hash(finding.id) + ' -->';
        notes.set(tag, { path: file?.path ?? anchor.path, oldPath: file?.oldPath ?? anchor.path, line: anchor.startLine,
          side: anchor.side, body: tag + '\n' + line });
        break;
      }
    }
    const body = summary.join('\n').slice(0, 60000);
    return { body, notes: [...notes] };
  }

  async publishReview(request: Request, report: Report, options: PublishOptions) {
    const value = this.prepare(request, report, options);
    if (options.dryRun) return value.body;
    options.delivery?.save(value);
    return this.publish(request, value, options.signal);
  }

  async publish(request: Request, { body, notes }: Publication, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const path = this.comments(request), lab = this.provider === 'gitlab';
    const user = await this.call<{ id: number }>('/user', signal);
    if (!Number.isSafeInteger(user.id)) throw new Error('Missing platform identity');
    const own = (note: Comment) => (note.author ?? note.user)?.id === user.id;
    const existing = (await this.pages<Comment>(path, signal)).find(note => own(note) && note.body?.includes(marker));
    const update = lab ? path : path.replace(/\/issues\/\d+\/comments$/, '/issues/comments');
    if (!existing || existing.body !== body) await this.call(existing ? update + '/' + existing.id : path, signal,
      existing ? lab ? 'PUT' : 'PATCH' : 'POST', { body });
    if (notes.length) {
      const prior = (await this.inlineComments(request, signal)).filter(own);
      for (const [tag, note] of notes) if (!prior.some(row => row.body?.includes(tag))) await this.inline(request, note, signal);
    }
    return body;
  }
}
