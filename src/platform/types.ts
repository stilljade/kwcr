import type { Platforms } from '../config.js';
import type { FileDiff, ReviewResult } from '../types.js';
import { projectKey } from '../config.js';

export type Provider = keyof Platforms;
export type Project = { id: string; path: string; webUrl: string; groupId?: string };
export type Job = { platform: Provider; projectId: string; number: number; headSha: string; path: string; groupId?: string };
export type Request = Job & {
  iid?: number; title: string; draft: boolean; sourceBranch: string; targetBranch: string;
  baseSha: string; startSha?: string; webUrl: string; open: boolean;
};
export type Report = Pick<ReviewResult, 'summary' | 'status' | 'findings'>;
export type Publication = { body: string; notes: [string, Inline][] };
export type Delivery = { saved?: Publication; save: (value: Publication) => void };
export type PublishOptions = { delivery?: Delivery; dryRun: boolean; signal?: AbortSignal; diff?: FileDiff[]; secrets?: string[] };
export type Target = { kind: 'project' | 'group'; id: string };
export type Comment = { id: number; body: string; author?: { id: number }; user?: { id: number } };
export type Inline = { path: string; oldPath: string; line: number; side: 'base' | 'head'; body: string };

export function key(value: string) {
  if (!projectKey.safeParse(value).success) throw new Error('Invalid project identifier');
  return value;
}

export function parseTarget(value: string): Target {
  return value.startsWith('group:') ? { kind: 'group', id: key(value.slice(6)) }
    : { kind: 'project', id: key(value.replace(/^project:/, '')) };
}

export function inGroup(groups: string[], path: string, id?: string) {
  return groups.some(group => /^\d+$/.test(group) ? group === id : path.startsWith(group + '/'));
}

export function allowed(platforms: Platforms, job: Pick<Job, 'platform' | 'projectId' | 'path' | 'groupId'>) {
  const { platform, projectId, path, groupId } = job;
  if (platform === 'github') return platforms.github.allowedRepos.some(repo => repo.toLowerCase() === path.toLowerCase() || repo === projectId);
  const { allowedProjects, allowedGroups } = platforms.gitlab;
  return allowedProjects.includes(projectId) || allowedProjects.includes(path) || inGroup(allowedGroups, path, groupId);
}

export function listUpdate(platforms: Platforms, provider: Provider, value: string, add: boolean, alias?: string) {
  const { kind, id } = parseTarget(value);
  if (kind === 'group' && provider !== 'gitlab') throw new Error('Groups require GitLab');
  const [name, items] = provider === 'github' ? ['KWCR_GITHUB_ALLOWED_REPOS', platforms.github.allowedRepos] as const
    : kind === 'group' ? ['KWCR_GITLAB_ALLOWED_GROUPS', platforms.gitlab.allowedGroups] as const
    : ['KWCR_GITLAB_ALLOWED_PROJECTS', platforms.gitlab.allowedProjects] as const;
  const same = (item: string) => item === id || item === alias || provider === 'github' && item.toLowerCase() === id.toLowerCase();
  const next = items.filter(item => !same(item));
  if (add) next.push(id);
  return { [name]: JSON.stringify(next) };
}
