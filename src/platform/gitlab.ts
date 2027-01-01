import type { Platforms } from '../config.js';
import { Client } from './client.js';
import { key, type Comment, type Inline, type Project, type Request, type Target } from './types.js';

type LabProject = { id: number; path_with_namespace: string; web_url: string; namespace?: { id: number } };
type MR = {
  iid: number; title: string; draft?: boolean; work_in_progress?: boolean; source_branch: string; target_branch: string;
  web_url: string; sha: string; state: string; diff_refs?: { base_sha: string; start_sha: string; head_sha: string };
};
const project = (p: LabProject): Project => ({ id: String(p.id), path: key(p.path_with_namespace),
  webUrl: p.web_url, groupId: p.namespace?.id.toString() });
const root = (id: string) => '/projects/' + encodeURIComponent(key(id));
const requests = (id: string) => root(id) + '/merge_requests';
const mrPath = (r: Request) => requests(r.projectId) + '/' + r.number;
function request(p: Project, m: MR): Request {
  return { platform: 'gitlab', projectId: p.id, path: p.path, groupId: p.groupId, number: m.iid, iid: m.iid, title: m.title,
    draft: !!(m.draft || m.work_in_progress || /^(?:\[|\()?(?:draft|wip)[:\])]/i.test(m.title)),
    sourceBranch: m.source_branch, targetBranch: m.target_branch, webUrl: m.web_url, open: m.state === 'opened',
    baseSha: m.diff_refs?.base_sha ?? '', startSha: m.diff_refs?.start_sha, headSha: m.diff_refs?.head_sha || m.sha };
}

export class GitLabClient extends Client {
  readonly provider = 'gitlab';
  readonly api: string;
  constructor(settings: Platforms['gitlab'], transport?: typeof fetch) {
    super(settings, transport);
    this.api = settings.host.replace(/\/api\/v4$/, '') + '/api/v4';
  }

  async listProjects(signal?: AbortSignal) {
    return (await this.pages<LabProject>('/projects?order_by=id&sort=asc', signal)).map(project);
  }

  async groupPath(id: string, signal?: AbortSignal) {
    const group = await this.call<{ full_path: string }>('/groups/' + encodeURIComponent(key(id)), signal);
    return key(group.full_path);
  }

  async getProject(id: string, signal?: AbortSignal) {
    return project(await this.call<LabProject>(root(id), signal));
  }

  async listOpenRequests(id: string, signal?: AbortSignal) {
    const p = await this.getProject(id, signal);
    const rows = await this.pages<MR>(requests(p.id) + '?state=opened', signal);
    const result: Request[] = [];
    for (const row of rows) result.push(request(p, row.diff_refs?.base_sha ? row :
      await this.call<MR>(requests(p.id) + '/' + row.iid, signal)));
    return result.filter(r => r.open);
  }

  async getRequest(id: string, number: number, signal?: AbortSignal) {
    const p = await this.getProject(id, signal);
    return request(p, await this.call<MR>(requests(p.id) + '/' + number, signal));
  }

  protected hooks({ kind, id }: Target) {
    return (kind === 'group' ? '/groups/' + encodeURIComponent(id) : root(id)) + '/hooks';
  }

  protected comments(r: Request) { return mrPath(r) + '/notes'; }
  protected async inlineComments(r: Request, signal?: AbortSignal) {
    return (await this.pages<{ notes: Comment[] }>(mrPath(r) + '/discussions', signal)).flatMap(d => d.notes);
  }

  protected async inline(r: Request, note: Inline, signal?: AbortSignal) {
    await this.call(mrPath(r) + '/discussions', signal, 'POST', { body: note.body, position: {
      position_type: 'text', base_sha: r.baseSha, start_sha: r.startSha || r.baseSha, head_sha: r.headSha,
      old_path: note.oldPath, new_path: note.path, [note.side === 'head' ? 'new_line' : 'old_line']: note.line,
    } });
  }
}
