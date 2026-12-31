import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { sharedStateCheck, systemPrompt } from './review/prompt.js';
import { validateReportRoot } from './archive.js';
import { hash, redactPayload } from './security/guard.js';
import type { FileDiff, ReviewOptions, ReviewResult } from './types.js';

const week = 7 * 86_400_000, windows = process.platform === 'win32';
const noFollow = windows ? 0 : (constants.O_NOFOLLOW ?? 0);
const resumable = new WeakSet<ReviewResult>();
export const canResume = (result: ReviewResult) => resumable.has(result);

export function runKey(files: readonly FileDiff[], options: ReviewOptions) {
  const diff = files.map(({ path, ...file }) => path + hash(JSON.stringify(file))).sort();
  const { policyHash, model } = options.checkpoint ?? {};
  const policy = hash(JSON.stringify(['routing-v2', systemPrompt, sharedStateCheck, policyHash, options.context, options.diagnostics, options.reReview]));
  return hash(JSON.stringify([diff, policy, options.lang ?? 'zh', model, !!options.deep]));
}

function check(path: string, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !directory) return;
  if (!stat || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    || (!windows && (stat.uid !== process.getuid?.() || (directory ? (stat.mode & 0o022) !== 0 : (stat.mode & 0o7777) !== 0o600))))
    throw new Error('Unsafe checkpoint path, owner or permissions.');
  return stat;
}

export function openCheckpoint(files: FileDiff[], options: ReviewOptions) {
  const override = process.env.KWCR_CHECKPOINT_DIR?.trim(), config = options.checkpoint;
  if (!config && !override) return;
  const explicit = Boolean(override), dir = resolve(override || join(homedir(), '.kwcr', 'checkpoints'));
  const repo = config?.repoHash ?? hash(process.cwd()).slice(0, 16);
  if (!/^[a-f0-9]{16,64}$/.test(repo)) throw new Error('Invalid checkpoint repository identity.');
  const key = runKey(files, options), path = join(dir, repo + '-' + key + '.json');
  function safeDirectory() {
    if (validateReportRoot({ root: dir, explicit }, config?.protectedDirs ?? []) === 'skip') return false;
    try {
      mkdirSync(dir, { mode: 0o700, recursive: true });
      check(dir, true);
      accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
      return true;
    } catch (error) {
      if (explicit) throw error;
      return false;
    }
  }
  if (!safeDirectory()) return;
  const stat = check(path);
  const entries = new Map<string, { content: string; digest: string }>();
  if (options.resume && stat && stat.mtimeMs >= Date.now() - week && stat.size <= 256 * 1024 ** 2) {
    const fd = openSync(path, constants.O_RDONLY | noFollow);
    try {
      const actual = fstatSync(fd);
      if (actual.ino !== stat.ino || actual.dev !== stat.dev) throw new Error('Checkpoint changed during read.');
      const data = JSON.parse(readFileSync(fd, 'utf8'));
      if (data?.runKey === key && data.version === 2 && Array.isArray(data.units)) for (const unit of data.units) {
        if (typeof unit?.id !== 'string' || !unit.data || typeof unit.data !== 'object') continue;
        const content = JSON.stringify(unit.data);
        if (unit.digest === hash(key + unit.id + content)) entries.set(unit.id, { content, digest: unit.digest });
      }
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    finally { closeSync(fd); }
  }
  return {
    get<T>(id: string): T | undefined {
      const unit = entries.get(id);
      return unit && JSON.parse(unit.content);
    },
    save(id: string, data: object) {
      if (!safeDirectory()) return;
      check(path);
      const content = JSON.stringify(redactPayload(data, config?.secrets, true));
      const unit = { content, digest: hash(key + id + content) };
      const previous = entries.get(id);
      const temp = join(dir, '.' + randomUUID() + '.tmp');
      const fd = openSync(temp, constants.O_CREAT | constants.O_WRONLY | constants.O_EXCL | noFollow, 0o600);
      entries.set(id, unit);
      try {
        try {
          writeFileSync(fd, `{"version":2,"runKey":"${key}","units":[`);
          let comma = '';
          for (const [name, { content, digest }] of entries) {
            writeFileSync(fd, `${comma}{"id":${JSON.stringify(name)},"digest":"${digest}","data":${content}}`);
            comma = ',';
          }
          writeFileSync(fd, ']}');
          fsyncSync(fd);
        } finally { closeSync(fd); }
        check(path);
        renameSync(temp, path);
      } catch (error) {
        if (previous) entries.set(id, previous);
        else entries.delete(id);
        try { unlinkSync(temp); } catch {}
        throw error;
      }
    },
    finish(result: ReviewResult) {
      if (result.status === 'PARTIAL' && entries.size) resumable.add(result);
      if (result.status !== 'COMPLETE' || !safeDirectory()) return;
      if (check(path)) unlinkSync(path);
      for (const name of readdirSync(dir)) {
        if (!/^[a-f0-9]{16,64}-[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = join(dir, name);
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.mtimeMs < Date.now() - week && check(file)) unlinkSync(file);
      }
    },
  };
}
