import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { formatArchiveMarkdown, serializeReportJson } from './report.js';
import { displayText, hash, type SecretInput } from './security/guard.js';
import { ineligible, loadPreviousReport } from './policy.js';
import type { Language, ReviewMeta, ReviewResult } from './types.js';

type ReportRoot = { root: string; explicit: boolean };
type ArchiveOptions = ReportRoot & {
  repoRoot: string; targetLabel: string; mode: 'working' | 'staged' | 'commit' | 'range';
  model: string; result: ReviewResult; elapsedMs: number; apiKey: SecretInput;
  protectedDirs: readonly string[]; now?: Date; maxRuns?: number; lang?: Language;
};
const outsideError = 'Report output path must be outside the reviewed worktree and Git directories';
const unsafeError = 'Report output requires safe directories and regular files without symbolic links';
const uid = process.getuid?.();
const isWin = process.platform === 'win32';
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

export function resolveReportRoot(out?: string, env = process.env): ReportRoot {
  const requested = out?.trim() ?? env.KWCR_REPORT_DIR?.trim();
  if (out !== undefined && !requested) throw new Error('Invalid --out');
  return requested ? { root: resolve(requested), explicit: true } : { root: join(homedir(), '.kwcr', 'reports'), explicit: false };
}

function inspectPath(path: string): string {
  const parent = dirname(path);
  const entry = parent === path ? path : join(inspectPath(parent), basename(path));
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) return entry;
  // macOS provides these two root-owned aliases; inspect the canonical chain too.
  if (process.platform === 'darwin' && stat.isSymbolicLink() && stat.uid === 0 &&
      (entry === '/tmp' || entry === '/var') && realpathSync.native(entry) === '/private' + entry) {
    return inspectPath('/private' + entry);
  }
  if (!stat.isDirectory() || (!isWin && ((uid !== undefined && stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) && !(stat.mode & 0o1000))))) throw new Error(unsafeError);
  return realpathSync.native(entry);
}
function inside(root: string, path: string): boolean {
  const subpath = relative(root, path);
  return subpath === '' || (subpath !== '..' && !subpath.startsWith('..' + sep) && !isAbsolute(subpath));
}
function checkedPath(path: string, protectedDirs: readonly string[]): string {
  const canonical = inspectPath(resolve(path));
  if (protectedDirs.some(dir => inside(dir, canonical))) throw new Error(outsideError);
  return canonical;
}

export function validateReportRoot(target: ReportRoot, protectedDirs: readonly string[]): 'ok' | 'skip' {
  try {
    checkedPath(target.root, protectedDirs.map(dir => realpathSync.native(dir)));
    return 'ok';
  } catch (error) {
    if (target.explicit) throw archiveError(error);
    return 'skip';
  }
}

function privateDir(path: string, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (!isWin && ((stat.mode & 0o777) !== 0o700 || (uid !== undefined && stat.uid !== uid)))) {
    throw new Error('Report directories must be owned by the current user and have mode 0700');
  }
}

const slug = (value: string, limit: number, fallback: string) =>
  value.replace(/[^A-Za-z0-9._一-鿿-]/g, '-').replace(/-+/g, '-').replace(/^[.-]+/, '').slice(0, limit).replace(/[.-]+$/, '') || fallback;
const pad = (value: number) => String(value).padStart(2, '0');
function timestamp(now: Date): string {
  return [String(now.getFullYear()).padStart(4, '0'), pad(now.getMonth() + 1), pad(now.getDate())].join('-')
    + '_' + [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join('');
}

function createRun(repoDir: string, name: string): string {
  for (let attempt = 1; attempt <= 100; attempt++) {
    const suffix = attempt === 1 ? '' : attempt < 100 ? '-' + attempt : '-' + randomUUID().slice(0, 8);
    const dir = join(repoDir, name + suffix);
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (code(error) === 'EEXIST') continue; throw error; }
    privateDir(dir);
    return dir;
  }
  throw new Error('Could not allocate a unique report directory');
}

const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (isWin ? 0 : (constants.O_NOFOLLOW ?? 0));
function writeNew(fd: number, body: string) {
  try { if (!isWin) fchmodSync(fd, 0o600); writeFileSync(fd, body); } finally { closeSync(fd); }
}
function checkLatest(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() === false) throw new Error(unsafeError);
}
function replaceLatest(path: string, body: string) {
  const temp = join(dirname(path), '.latest-' + randomUUID());
  const fd = openSync(temp, flags, 0o600);
  try {
    writeNew(fd, body);
    checkLatest(path);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function prune(repoDir: string, maxRuns: number, protectedDirs: readonly string[]) {
  const names = readdirSync(repoDir).filter(name => /^\d{4}-\d{2}-\d{2}_\d{6}__/.test(name)).sort();
  const runs = names.map(name => join(repoDir, name)).filter(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory());
  for (const path of runs.slice(0, Math.max(0, runs.length - maxRuns))) {
    if (!protectedDirs.some(dir => inside(path, dir))) rmSync(path, { recursive: true, force: true });
  }
}

function archiveError(error: unknown): Error {
  return code(error) ? new Error('Could not save review report (' + code(error) + ')') : error as Error;
}

const archiveName = (repo: string, name: string) => slug(name, 32, 'repo') + '-' + hash(repo).slice(0, 6);
export async function findPreviousReport(root: string, repoRoot: string, protectedDirs: readonly string[],
  matcher: Pick<ReviewMeta, 'repoHash' | 'baseSha' | 'headSha' | 'policyHash'>, apiKey: SecretInput = '',
  isEligibleHead?: (headSha: string) => Promise<boolean>): Promise<string | undefined> {
  try {
    const repo = realpathSync.native(repoRoot), dirs = [...protectedDirs, repo].map(dir => realpathSync.native(dir));
    const repoDir = checkedPath(join(checkedPath(root, dirs), archiveName(repo, displayText(basename(repo), apiKey))), dirs);
    privateDir(repoDir);
    const runs = readdirSync(repoDir, { withFileTypes: true }).filter(e => e.isDirectory() && /^\d{4}-\d{2}-\d{2}_\d{6}__/.test(e.name));
    for (const name of runs.map(e => e.name).sort().reverse()) {
      try {
        const dir = checkedPath(join(repoDir, name), dirs);
        privateDir(dir);
        const path = join(dir, 'report.json');
        const report = loadPreviousReport(path), head = report.meta?.headSha?.toLowerCase();
        if (!head || head === matcher.headSha?.toLowerCase() || ineligible(report, matcher)) continue;
        if (!isEligibleHead || await isEligibleHead(head)) return path;
      } catch { /* Skip unsafe or invalid runs. */ }
    }
  } catch { /* No readable archive. */ }
}

export function saveReviewReport(options: ArchiveOptions):
  { dir: string; markdownPath: string; jsonPath: string; latestMarkdownPath: string; latestJsonPath: string } | { skipped: true; warning?: string } {
  const { root, explicit, repoRoot, targetLabel, mode, model, result, elapsedMs, apiKey, now = new Date(), maxRuns = 200 } = options;
  try {
    const repo = realpathSync.native(repoRoot);
    const protectedDirs = [...options.protectedDirs, repo].map(dir => realpathSync.native(dir));
    const archiveRoot = checkedPath(root, protectedDirs);
    const repoName = displayText(basename(repo), apiKey);
    const repoDir = checkedPath(join(archiveRoot, archiveName(repo, repoName)), protectedDirs);
    mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
    checkedPath(archiveRoot, protectedDirs);
    privateDir(repoDir, true);
    const latestMarkdownPath = join(repoDir, 'latest.md'), latestJsonPath = join(repoDir, 'latest.json');
    checkLatest(latestMarkdownPath);
    checkLatest(latestJsonPath);
    const target = displayText(targetLabel, apiKey);
    const verdict = result.status === 'COMPLETE' ? (result.exitCode === 0 ? 'pass' : 'block') : result.status.toLowerCase();
    const markdown = formatArchiveMarkdown(result, { repo: repoName, mode, target, model, verdict, now, elapsedMs }, apiKey, options.lang);
    const json = serializeReportJson(result, apiKey) + '\n';
    const shortTarget = target.replace(/\b([a-f0-9]{7})[a-f0-9]{33}\b/gi, '$1');
    const dir = createRun(repoDir, [timestamp(now), slug(shortTarget, 40, mode), mode, verdict].join('__'));
    const markdownPath = join(dir, 'report.md'), jsonPath = join(dir, 'report.json');
    try {
      writeNew(openSync(markdownPath, flags, 0o600), markdown);
      writeNew(openSync(jsonPath, flags, 0o600), json);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    replaceLatest(latestMarkdownPath, markdown);
    replaceLatest(latestJsonPath, json);
    prune(repoDir, maxRuns, protectedDirs);
    return { dir, markdownPath, jsonPath, latestMarkdownPath, latestJsonPath };
  } catch (error) {
    if (explicit) throw archiveError(error);
    return error instanceof Error && error.message === outsideError ? { skipped: true } : { skipped: true, warning: archiveError(error).message };
  }
}
