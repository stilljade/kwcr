import { basename, resolve } from 'node:path';
import { git, inventoryLimit } from './git.js';

export type RepoSummary = {
  isGit: boolean; root: string; name: string; branch: string;
  workingCount: number; stagedCount: number; totalCount?: number;
  bases: { name: string; mergeBase: string; ahead: number }[];
  branches: { name: string; ref: string; subject: string }[];
  commits: { sha: string; shortSha: string; subject: string }[];
};

export async function compareBase(root: string, ref: string, target: string, signal?: AbortSignal) {
  const mergeBase = (await git(root, ['merge-base', '--', ref, target], signal, true)).trim();
  if (mergeBase) return {
    mergeBase,
    ahead: Number(await git(root, ['rev-list', '--count', '--end-of-options', `${mergeBase}..${target}`, '--'], signal)),
  };
}

const branchKey = (ref: string) => ref.replace(/^refs\/(heads|remotes\/origin)\//, '');
async function probeBranches(root: string, exclude: string, signal?: AbortSignal, target = 'HEAD') {
  const [origin, refs] = await Promise.all([
    git(root, ['symbolic-ref', '-q', '--', 'refs/remotes/origin/HEAD'], signal, true),
    git(root, [
      'for-each-ref', '--format=%(refname:short)%09%(refname)%09%(subject)%09%(symref)',
      '--sort=-committerdate', '--', 'refs/heads', 'refs/remotes/origin',
    ], signal, false, { maxBuffer: inventoryLimit, timeout: 15_000 }),
  ]);
  const unique = new Map<string, RepoSummary['branches'][number]>();
  for (const line of refs.split('\n').filter(Boolean)) {
    const [name, ref, ...subject] = line.split('\t');
    const key = branchKey(ref);
    if (subject.pop() || ref === 'refs/remotes/origin/HEAD' || ref === target || [exclude, `origin/${exclude}`, 'HEAD', 'origin/HEAD', 'origin'].includes(name)
        || key === branchKey(target)) continue;
    if (!unique.has(key) || ref.startsWith('refs/heads/')) unique.set(key, { name, ref, subject: subject.join('\t') });
  }
  const branches = [...unique.values()];
  const standard = ['develop', branchKey(origin.trim()), 'main', 'master'].filter(Boolean);
  const rank = (ref: string) => standard.indexOf(branchKey(ref)) < 0 ? standard.length : standard.indexOf(branchKey(ref));
  const candidates = branches.map((branch, order) => ({ ...branch, order })).sort((a, b) => rank(a.ref) - rank(b.ref)).slice(0, 10);
  const matches = await Promise.all(candidates.map(async ({ name, ref, order }) => {
    const match = await compareBase(root, ref, target, signal).catch(() => undefined);
    if (match) return { name, ref, order, ...match };
  }));
  signal?.throwIfAborted();
  const bases = new Map<string, NonNullable<typeof matches[number]>>();
  for (const base of matches) {
    if (!base) continue;
    const key = `${base.mergeBase}:${base.ahead}`;
    const previous = bases.get(key);
    if (!previous || rank(base.ref) < rank(previous.ref) ||
      (rank(base.ref) === rank(previous.ref) && previous.ref.startsWith('refs/remotes/') && base.ref.startsWith('refs/heads/'))) {
      bases.set(key, base);
    }
  }
  const preferred = [...bases.values()].find(base => rank(base.ref) < standard.length);
  return { branches: branches.slice(0, 20), bases: [...bases.values()].sort((a, b) =>
    Number(b === preferred) - Number(a === preferred) ||
    Number(b.ahead > 0) - Number(a.ahead > 0) || rank(a.ref) - rank(b.ref) || a.order - b.order)
    .map(({ name, mergeBase, ahead }) => ({ name, mergeBase, ahead })) };
}

export async function probeBases(root: string, excludeBranch: string, signal?: AbortSignal, targetRef = 'HEAD'): Promise<RepoSummary['bases']> {
  return (await probeBranches(root, excludeBranch, signal, targetRef)).bases;
}

export async function probeRepo(dir: string, signal?: AbortSignal): Promise<RepoSummary> {
  const empty = {
    isGit: false, root: dir, name: basename(resolve(dir)), branch: '',
    workingCount: 0, stagedCount: 0, commits: [], branches: [], bases: [],
  };
  try {
    const root = (await git(dir, ['rev-parse', '--show-toplevel'], signal)).replace(/\r?\n$/, '');
    const head = () => git(root, ['rev-parse', '--short', '-q', '--verify', 'HEAD'], signal, true);
    const [branch, status, log] = await Promise.all([
      (async () => (await git(root, ['symbolic-ref', '--short', '-q', 'HEAD'], signal, true)).trim() || (await head()).trim() || '未提交')(),
      git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], signal, false, { maxBuffer: inventoryLimit, timeout: 15_000 }),
      git(root, ['log', '-n', '5', '--no-show-signature', '-z', '--format=%H%x1f%h%x1f%s'], signal, true)
        .catch(async error => { if (await head()) throw error; return ''; }),
    ]);
    const records = status.split('\0');
    let stagedCount = 0, workingCount = 0, totalCount = 0;
    for (let index = 0; index < records.length && records[index]; index++) {
      const [x, y] = records[index];
      totalCount++;
      if (x !== ' ' && x !== '?') stagedCount++;
      if ((y !== ' ' && y !== '?') || x + y === '??') workingCount++;
      if (/[RC]/.test(x + y)) index++;
    }
    const commits = log.split('\0').filter(Boolean).map(record => {
      const [sha, shortSha, ...subject] = record.split('\x1f');
      return { sha, shortSha, subject: subject.join('\x1f') };
    });
    const refs = await probeBranches(root, branch, signal).catch(() => ({ branches: [], bases: [] }));
    signal?.throwIfAborted();
    return { isGit: true, root, name: basename(root), branch, workingCount, stagedCount, totalCount, commits, ...refs };
  } catch {
    signal?.throwIfAborted();
    return empty;
  }
}
