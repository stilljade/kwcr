import type { Platforms } from '../config.js';
import { Client } from './client.js';
import { key, type Comment, type Inline, type Project, type Request, type Target } from './types.js';

type Repo = { id: number; full_name: string; html_url: string };
type Ref = { ref: string; sha: string };
type PR = { number: number; title: string; draft: boolean; head: Ref; base: Ref & { repo: Repo }; html_url: string; state: string };
const project = (p: Repo): Project => ({ id: String(p.id), path: key(p.full_name), webUrl: p.html_url });
function root(id: string) {
  if (/^\d+$/.test(id)) return '/repositories/' + id;
  if (key(id).split('/').length !== 2) throw new Error('Expected owner/repository');
  return '/repos/' + id;
}
function request(r: PR): Request {
  const p = project(r.base.repo);
  return { platform: 'github', projectId: p.id, path: p.path, number: r.number, title: r.title, draft: !!r.draft,
    sourceBranch: r.head.ref, targetBranch: r.base.ref, baseSha: r.base.sha, headSha: r.head.sha, webUrl: r.html_url, open: r.state === 'open' };
}
const comments = (r: Request) => root(r.path) + '/pulls/' + r.number + '/comments';

export class GitHubClient extends Client {
  readonly provider = 'github';
  readonly api: string;
  constructor(settings: Platforms['github'], transport?: typeof fetch) {
    super(settings, transport);
    this.api = ['https://github.com', 'https://api.github.com'].includes(settings.host) ? 'https://api.github.com'
      : settings.host.replace(/\/api\/v3$/, '') + '/api/v3';
  }
  async listProjects(signal?: AbortSignal) {
    return (await this.pages<Repo>('/user/repos?sort=full_name&direction=asc', signal)).map(project);
  }

  async getProject(id: string, signal?: AbortSignal) {
    return project(await this.call<Repo>(root(id), signal));
  }

  async listOpenRequests(id: string, signal?: AbortSignal) {
    return (await this.pages<PR>(root(id) + '/pulls?state=open', signal)).map(request).filter(r => r.open);
  }

  async getRequest(id: string, number: number, signal?: AbortSignal) {
    return request(await this.call<PR>(root(id) + '/pulls/' + number, signal));
  }

  protected hooks({ id }: Target) { return root(id) + '/hooks'; }
  protected comments(r: Request) { return root(r.path) + '/issues/' + r.number + '/comments'; }
  protected inlineComments(r: Request, signal?: AbortSignal) { return this.pages<Comment>(comments(r), signal); }
  protected async inline(r: Request, note: Inline, signal?: AbortSignal) {
    await this.call(comments(r), signal, 'POST', { body: note.body, commit_id: r.headSha, path: note.path,
      line: note.line, side: note.side === 'head' ? 'RIGHT' : 'LEFT' });
  }
}
