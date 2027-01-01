import { blobBatches } from './blobs.js';
import { hasLink } from '../security/paths.js';
import { binaryPath, searchBatch, searchSource, safePath } from './search.js';
import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdtemp, open, readlink, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix, sep, win32 } from 'node:path';
import { hasCoverageGap, type FileDiff, type Side, type SourceView } from '../types.js';
import { hash, localKeyLines, redactPayload, sensitive } from '../security/guard.js';
import { git, gitBytes, gitDiff, gitLimit, gitOrderArgs, inventoryLimit, type GitOptions } from './git.js';
import { classify, hot, isGeneratedPath, parsePatch, workingPatch } from './diff.js';

type Mode = { mode: 'range'; base: string; head: string; bare?: boolean } | { mode: 'commit'; commit: string; parent?: number }
  | { mode: 'staged' } | { mode: 'working' };
type Entry = { mode: string; oid: string; size?: number };
type PatchTarget = { file: FileDiff; from: string; contentChanged: boolean };
const patchPath = (path: string) => path.includes('"') ? JSON.stringify(path) : path;
const patchHeader = ({ from, file }: PatchTarget) => `${patchPath('a/' + from)} ${patchPath('b/' + file.path)}`;
const modeChange = (from: string, to: string): FileDiff['lines'] => [{ kind: '=', text: `mode change ${from} => ${to}` }];

function recordLocalKeys(file: FileDiff, before: string, after: string) {
  if (file.status !== 'skipped_sensitive' || sensitive(file.path) || /[\0\ufffd]/.test(after)) return;
  if (!before.includes('PRIVATE KEY-----') && !after.includes('PRIVATE KEY-----')) return;
  const old = localKeyLines(before, file.oldPath ?? file.path);
  for (const [digest, head] of localKeyLines(after, file.path)) {
    if (!old.has(digest)) (file.localKeys ??= []).push({ head, digest });
  }
}

function diffStatus(path: string, deleted: boolean, oldStatus: FileDiff['status'], newStatus: FileDiff['status']) {
  if (deleted || (newStatus === 'checked' && hasCoverageGap({ path, status: oldStatus }))) return oldStatus;
  return newStatus;
}

function* patchBatches(targets: PatchTarget[]) {
  let batch: PatchTarget[] = [], bytes = 0;
  for (const target of targets) {
    const cost = Buffer.byteLength(target.file.path) + (target.from === target.file.path ? 0 : Buffer.byteLength(target.from)) + 2;
    if (batch.length === 110 || (batch.length && bytes + cost >= 16_000)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(target);
    bytes += cost;
  }
  if (batch.length) yield batch;
}
class SkippedFile extends Error {
  readonly status: FileDiff['status'];
  constructor(status: FileDiff['status']) {
    super(`File unavailable: ${status}`);
    this.status = status;
  }
}
type Disk = { mode: string; text: string; digest: string; oversized?: boolean };

export { safePath };
const isWin = process.platform === 'win32';
const openFlags = constants.O_RDONLY | (isWin ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
const generatedNote = 'Generated marker newly added to existing file; reviewed anyway.';
const nul = (value: string) => value.split('\0').filter(Boolean);
const absent: Disk = { mode: '', text: '', digest: '' };
const ignoreLimit = 64 * 1024;
const inventoryBudget: GitOptions = { maxBuffer: inventoryLimit, timeout: 60_000 };
const patchBudget: GitOptions = { maxBuffer: 8 * 1024 * 1024, timeout: 60_000 };
const binaryAsset = (path: string) => binaryPath(path) && classify(path, '') === 'checked';

async function userIgnore(path: string): Promise<Buffer | undefined> {
  try {
    if (hasLink(path, homedir())) return;
    const real = realpathSync.native(path);
    if (!withinRoot(realpathSync.native(homedir()), real)) return;
    const entry = await lstat(path);
    if (!entry.isFile() || (!isWin && entry.uid !== process.getuid?.()) || entry.size > ignoreLimit) return;
    const file = await open(path, openFlags);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.ino !== entry.ino || stat.dev !== entry.dev || stat.uid !== entry.uid ||
          stat.size > ignoreLimit || hasLink(path, homedir()) || !samePath(realpathSync.native(path), real)) return;
      const bytes = Buffer.alloc(ignoreLimit + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead === stat.size && !bytes.subarray(0, bytesRead).includes(0)) return bytes.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

const windowsPath = (path: string): string => win32.normalize(path).toLowerCase();

export function withinRoot(root: string, target: string, platform = process.platform): boolean {
  if (platform !== 'win32') return target === root || target.startsWith(root + posix.sep);
  const parent = windowsPath(root).replace(/\\+$/, '');
  const child = windowsPath(target);
  return child === parent || child.startsWith(parent + win32.sep);
}

const samePath = (a: string, b: string): boolean => isWin ? windowsPath(a) === windowsPath(b) : a === b;

export async function createSource(directory: string, input: Mode, signal?: AbortSignal): Promise<SourceView> {
  const root = realpathSync.native(input.mode === 'range' && input.bare ? directory
    : (await git(directory, ['rev-parse', '--show-toplevel'], signal)).replace(/\r?\n$/, ''));
  const run = (args: string[], active = signal, allowEmpty = false, options?: GitOptions) =>
    git(root, args, active, allowEmpty, options);
  const runInventory = (args: string[], active = signal, allowEmpty = false) =>
    run(args, active, allowEmpty, inventoryBudget);
  const activeSignal = (request?: AbortSignal) =>
    signal && request && signal !== request ? AbortSignal.any([signal, request]) : request ?? signal;
  const rev = async (ref: string) => {
    const oid = (await run(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
    if (!/^[a-f0-9]{40,64}$/.test(oid)) throw new Error('Invalid object ID');
    return oid;
  };
  const limitations: string[] = [];
  const working = input.mode === 'working';
  const staged = input.mode === 'staged';
  const currentHead = async (active?: AbortSignal) => {
    const resolve = async (ref: string) => (await run(['rev-parse', '--verify', '--quiet', ref], active, true)).trim();
    const commit = await resolve('HEAD^{commit}');
    if (!commit && await resolve('HEAD')) throw new Error('Cannot read HEAD commit');
    return commit;
  };
  const head = input.mode === 'range' ? await rev(input.head) : input.mode === 'commit' ? await rev(input.commit) : undefined;
  let base: string;
  if (input.mode === 'commit') {
    if (input.parent !== undefined && (!Number.isSafeInteger(input.parent) || input.parent < 1)) throw new Error('Invalid parent');
    // Git's %P hides parents at a shallow boundary. Read the actual commit header.
    const header = (await run(['cat-file', 'commit', head!])).split('\n\n', 1)[0];
    const parents = header.split('\n').filter(row => row.startsWith('parent ')).map(row => row.slice(7));
    const parent = input.parent ?? 1;
    if (parents.length === 0 && input.parent === undefined) {
      base = '';
      limitations.push('Root commit compared with the empty tree.');
    } else {
      if (!parents[parent - 1]) throw new Error('Commit parent does not exist');
      base = parents[parent - 1];
      if (base.length !== head!.length || /[^a-f0-9]/.test(base)) throw new Error('Invalid commit parent');
      try { await run(['cat-file', '-e', base + '^{commit}']); }
      catch {
        signal?.throwIfAborted();
        throw new Error('Commit parent unavailable. For shallow history, run git fetch --unshallow or set fetch-depth: 0.');
      }
      if (parents.length > 1) limitations.push(`Merge commit compared with parent ${parent}.`);
    }
  } else {
    base = input.mode === 'range' ? await rev(input.base) : await currentHead();
  }

  async function inventory(args: string[], active?: AbortSignal): Promise<Map<string, Entry>> {
    return new Map(nul(await runInventory(args, active)).map(row => {
      const tab = row.indexOf('\t');
      const [mode, second, third, bytes] = row.slice(0, tab).split(/ +/);
      if (args[0] === 'ls-files' && third !== '0') throw new Error('Unmerged index');
      return [row.slice(tab + 1), { mode, oid: args[0] === 'ls-files' ? second : third, size: /^\d+$/.test(bytes ?? '') ? Number(bytes) : undefined }];
    }));
  }
  const baseTree = base ? await inventory(['ls-tree', '-rlz', base]) : new Map<string, Entry>();
  const headTree = head ? await inventory(['ls-tree', '-rlz', head]) : await inventory(['ls-files', '--stage', '-z']);
  async function untracked(active?: AbortSignal) {
    active?.throwIfAborted();
    const args = ['ls-files', '--others', '--exclude-standard', '-z'];
    const rules = (await Promise.all(['.config/git/ignore', '.gitignore_global'].map(path => userIgnore(join(homedir(), path)))))
      .filter(rule => rule !== undefined);
    if (!rules.length) return runInventory(args, active);
    // Pass validated copies so Git never reopens a user path that could have been replaced.
    const temporary = await mkdtemp(join(tmpdir(), 'kwcr-ignore-'));
    try {
      for (const [index, rule] of rules.entries()) {
        const path = join(temporary, String(index));
        await writeFile(path, rule, { mode: 0o600 });
        args.push(`--exclude-from=${path}`);
      }
      return await runInventory(args, active);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  const flaggedPaths = async (active?: AbortSignal) => nul(await runInventory(['ls-files', '-v', '-z'], active))
    .filter(row => {
      if (/^[a-z] /.test(row)) return true;
      if (!/^S /.test(row)) return false;
      const candidate = row.slice(2);
      return safePath(candidate) && lstatSync(join(root, candidate), { throwIfNoEntry: false }) !== undefined;
    }).map(row => row.slice(2));
  const rawWorking = (active?: AbortSignal) => runInventory(['diff', '--no-ext-diff', '--no-textconv', '--no-color',
    '--ignore-submodules=none', '--no-renames', ...gitOrderArgs, '--raw', '-z', '--no-abbrev', '--no-relative', base, '--'], active);
  const initialUntracked = working ? await untracked() : '';
  const initialTracked = working && base ? await rawWorking() : '';
  const initialFlagged = working ? await flaggedPaths() : [];
  const extra = [...initialFlagged, ...nul(initialUntracked)];
  const workPaths = new Set([...baseTree.keys(), ...headTree.keys(), ...nul(initialUntracked)]);
  const snapshots = new Map<string, Disk>();

  async function disk(path: string, active?: AbortSignal): Promise<Disk> {
    active?.throwIfAborted();
    if (!safePath(path)) return { ...absent, mode: '120000', digest: 'unsafe' };
    const full = join(root, path);
    try {
      if (hasLink(dirname(full), root)) return { ...absent, mode: '120000', digest: 'alias' };
      const stat = await lstat(full);
      active?.throwIfAborted();
      if (stat.isSymbolicLink()) return { ...absent, mode: '120000', digest: hash(await readlink(full, { encoding: 'buffer' })) };
      const real = realpathSync.native(full);
      if (!withinRoot(root, real)) return { ...absent, mode: '120000', digest: 'alias' };
      if (stat.isDirectory() && headTree.get(path)?.mode === '160000') return { ...absent, mode: '160000', digest: 'submodule' };
      if (stat.isDirectory()) return absent;
      if (!stat.isFile()) return { ...absent, mode: '120000', digest: 'special' };
      const mode = !isWin && (stat.mode & 0o100) ? '100755' : '100644';
      if (stat.size > gitLimit && binaryAsset(path)) {
        return { mode, text: '', oversized: true, digest: hash(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`) };
      }
      const file = await open(full, openFlags);
      try {
        const opened = await file.stat();
        active?.throwIfAborted();
        if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || hasLink(full, root) || !samePath(realpathSync.native(full), real)) {
          throw new Error('File changed during read');
        }
        const oversizedDigest = async () => {
          const cur = await file.stat();
          const cap = 64 * 1024;
          const headBuf = Buffer.alloc(Math.min(cap, cur.size));
          const tailBuf = Buffer.alloc(Math.min(cap, cur.size));
          if (headBuf.length) await file.read(headBuf, 0, headBuf.length, 0);
          if (tailBuf.length) await file.read(tailBuf, 0, tailBuf.length, Math.max(0, cur.size - tailBuf.length));
          const fp = createHash('sha256').update(`oversized:${cur.size}:${cur.mtimeMs}:`).update(headBuf).update(tailBuf).digest('hex');
          return { digest: fp, oversized: true, text: '' };
        };
        const digest = await (async () => {
          if (opened.size > gitLimit) return oversizedDigest();
          const hasher = createHash('sha256');
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of file.createReadStream({ autoClose: false, signal: active })) {
            const bytes = chunk as Buffer;
            length += bytes.length;
            if (length > gitLimit) break;
            hasher.update(bytes);
            chunks.push(bytes);
          }
          if (length > gitLimit) return oversizedDigest();
          return { digest: hasher.digest('hex'), oversized: false, text: Buffer.concat(chunks).toString('utf8') };
        })();
        return { mode, ...digest };
      } finally {
        await file.close();
      }
    } catch (error) {
      active?.throwIfAborted();
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return absent;
      throw error;
    }
  }

  async function snapshot(path: string, active?: AbortSignal): Promise<Disk> {
    active?.throwIfAborted();
    if (!snapshots.has(path)) {
      const value = await disk(path, active);
      if (!snapshots.has(path)) snapshots.set(path, value);
    }
    return snapshots.get(path)!;
  }
  for (const path of initialFlagged) await snapshot(path, signal);
  async function object(entry: Entry | undefined, active?: AbortSignal): Promise<string> {
    return entry?.mode.startsWith('100') ? run(['cat-file', 'blob', entry.oid], active) : '';
  }
  async function read(path: string, side: Side, request?: AbortSignal): Promise<string> {
    const active = activeSignal(request);
    active?.throwIfAborted();
    if (!safePath(path) || sensitive(path) || (side === 'head' && working && !workPaths.has(path))) {
      throw new Error('Path unavailable');
    }
    const entry = side === 'head' && working ? await snapshot(path, active) : (side === 'head' ? headTree : baseTree).get(path);
    if (!entry?.mode) throw new Error('File does not exist in snapshot');
    const known = classify(path, '', entry.mode);
    if (known !== 'checked') throw new SkippedFile(known);
    if (binaryPath(path) && ('text' in entry ? entry.oversized : (entry.size ?? Number(await run(['cat-file', '-s', entry.oid], active))) > gitLimit)) {
      throw new SkippedFile('skipped_binary');
    }
    const text = 'text' in entry ? entry.text : await object(entry, active);
    let status = ('oversized' in entry && entry.oversized) ? 'skipped_budget' : classify(path, text, entry.mode);
    if (side === 'head' && status === 'skipped_generated' && !isGeneratedPath(path)) {
      if (!working && baseTree.size > 0 && !baseTree.has(path) && !cachedDiff) await diff(active);
      const basePath = cachedDiff?.find(f => f.path === path)?.oldPath ?? path;
      const baseEntry = baseTree.get(basePath);
      if (baseEntry?.mode.startsWith('100') && classify(basePath, '', baseEntry.mode) === 'checked') {
        const baseText = (baseEntry.size ?? 0) > gitLimit && binaryAsset(basePath) ? '' : await object(baseEntry, active);
        if (classify(basePath, baseText, baseEntry.mode) !== 'skipped_generated') {
          status = classify(path, text, entry.mode, { existingNonGenerated: true });
        }
      }
    }
    if (status !== 'checked') throw new SkippedFile(status);
    return text;
  }

  async function workingDiff(active?: AbortSignal): Promise<FileDiff[]> {
    const files: FileDiff[] = [];
    const tracked = base ? nul(initialTracked).filter((_, index) => index % 2 === 1) : headTree.keys();
    const paths = new Set([...tracked, ...initialFlagged, ...nul(initialUntracked)]);
    const batches = blobBatches(root, paths, path => {
      const entry = baseTree.get(path);
      return safePath(path) && entry?.size !== undefined && /^(100|120000)/.test(entry.mode)
        ? [{ oid: entry.oid, size: entry.size }] : [];
    }, active);
    for await (const { group, data } of batches) for (const path of group) {
      const left = baseTree.get(path), right = await snapshot(path, active);
      if (!left && !right.mode) continue;
      let before = '';
      let sameBytes = false;
      let status: FileDiff['status'] = !safePath(path) ? 'skipped_sensitive' : 'checked';
      const oldBinary = left?.mode.startsWith('100') && (left.size ?? 0) > gitLimit && binaryAsset(path);
      try {
        if (!oldBinary && safePath(path) && left && /^(100|120000)/.test(left.mode)) {
          const bytes = data.get(left.oid) ?? await gitBytes(root, ['cat-file', 'blob', left.oid], active);
          sameBytes = !right.oversized && hash(bytes) === right.digest;
          if (left.mode === right.mode && sameBytes) continue;
          before = bytes.toString('utf8');
          if (left.mode === right.mode && !right.oversized && status === 'checked'
              && !before.includes('\ufffd') && !right.text.includes('\ufffd')
              && !before.includes('\x00') && !right.text.includes('\x00')
              && before.replace(/\r\n/g, '\n') === right.text.replace(/\r\n/g, '\n')) continue;
        }
      } catch {
        active?.throwIfAborted();
        status = 'skipped_budget';
      }
      if (status === 'checked') {
        const oldStatus = oldBinary ? 'skipped_binary' : left ? classify(path, before, left.mode) : 'checked';
        const existingNonGenerated = Boolean(left?.mode.startsWith('100')) && oldStatus !== 'skipped_generated';
        const newStatus = right.oversized ? (binaryAsset(path) ? 'skipped_binary' : 'skipped_budget')
          : classify(path, right.text, right.mode || left?.mode, { existingNonGenerated });
        if (existingNonGenerated && newStatus === 'checked' && classify(path, right.text, right.mode) === 'skipped_generated') {
          if (!limitations.includes(generatedNote)) limitations.push(generatedNote);
        }
        status = diffStatus(path, !right.mode, oldStatus, newStatus);
        if (status === 'checked' && oldStatus === 'skipped_binary') before = '';
      }
      const file: FileDiff = { path, status, deleted: !right.mode, lines: [] };
      try {
        if (status === 'checked') file.lines = sameBytes ? modeChange(left!.mode, right.mode) : workingPatch(before, right.text);
        else if (right.mode.startsWith('100')) recordLocalKeys(file, before, right.text);
      } catch {
        file.status = 'skipped_budget';
      }
      files.push(file);
    }
    return files;
  }

  async function objectDiff(active?: AbortSignal): Promise<FileDiff[]> {
    if (staged && await runInventory(['ls-files', '--stage', '-z'], active) !== indexSignature()) {
      throw new Error('Index changed during snapshot creation');
    }
    const target = staged ? ['--cached', ...(base ? [base] : [])] : base ? [base, head!] : [head!];
    const command = base || staged ? gitDiff : ['show', '--root', '--no-show-signature', '--format=', ...gitDiff.slice(1)];
    const raw = nul(await runInventory([...command, '--raw', '-z', '--no-abbrev', '--no-relative', ...target, '--'], active));
    const entries = [];
    for (let i = 0; i < raw.length;) {
      const [oldMode, newMode, , , change] = raw[i++].slice(1).split(' ');
      const from = raw[i++];
      entries.push({ oldMode, newMode, change, from, path: /^[RC]/.test(change) ? raw[i++] : from });
    }
    const sizes = new Map<string, number>();
    if (staged) {
      const unknown = new Set<string>();
      for (const { from, path } of entries) {
        if (!safePath(from) || !safePath(path)) continue;
        for (const entry of [baseTree.get(from), headTree.get(path), ...(from !== path ? [headTree.get(from)] : [])]) {
          if (entry?.mode.startsWith('100') && entry.size === undefined) unknown.add(entry.oid);
        }
      }
      if (unknown.size) {
        const output = await run(['cat-file', '--batch-check=%(objectsize)'], active, false, {
          ...inventoryBudget, input: [...unknown].join('\n') + '\n',
        });
        const rows = output.trimEnd().split('\n');
        [...unknown].forEach((oid, index) => {
          if (/^\d+$/.test(rows[index] ?? '')) sizes.set(oid, Number(rows[index]));
        });
      }
    }
    const sizeStatus = (path: string, entry?: Entry) => {
      if (!entry?.mode.startsWith('100')) return;
      const size = entry.size ?? sizes.get(entry.oid);
      if (size === undefined || size > gitLimit) return size !== undefined && binaryAsset(path) ? 'skipped_binary' : 'skipped_budget';
    };
    let budgetGap = false, unmatchedPatch = false;
    const batches = blobBatches(root, entries, ({ oldMode, newMode, from, path }) => {
      if (!safePath(path) || !safePath(from)) return [];
      const blobs = [];
      for (const [name, mode, entry] of [[from, oldMode, baseTree.get(from)], [path, newMode, headTree.get(path)]] as const) {
        if (!entry?.mode.startsWith('100') || classify(name, '', mode) !== 'checked') continue;
        const size = entry.size ?? sizes.get(entry.oid);
        if (size !== undefined && size <= gitLimit) blobs.push({ oid: entry.oid, size });
      }
      return blobs;
    }, active);
    const targets: PatchTarget[] = [];
    for await (const { group, data } of batches) {
      const text = async (entry?: Entry) => entry && data.has(entry.oid) ? data.get(entry.oid)!.toString('utf8') : object(entry, active);
      for (const { oldMode, newMode, change, from, path } of group) {
        active?.throwIfAborted();
        const left = baseTree.get(from), right = headTree.get(path);
        const file: FileDiff = { path, oldPath: from === path ? undefined : from, deleted: change === 'D', status: 'checked', lines: [] };
        const result = { file, from, contentChanged: false };
        const oldKnown = sizeStatus(from, left) ?? classify(from, '', oldMode);
        const newKnown = sizeStatus(path, right) ?? classify(path, '', newMode);
        if (!safePath(path) || !safePath(from)) file.status = 'skipped_sensitive';
        else if (oldKnown === 'skipped_budget' || newKnown === 'skipped_budget' || (from !== path && sizeStatus(from, headTree.get(from)) === 'skipped_budget')) {
          file.status = 'skipped_budget';
          budgetGap = true;
        } else {
          try {
            const probeOld = oldKnown === 'checked' || (oldKnown !== 'skipped_binary' && !file.deleted && newKnown === 'checked' && !hasCoverageGap({ path: from, status: oldKnown }));
            const oldText = probeOld ? await text(left) : '';
            const oldStatus = probeOld ? classify(from, oldText, oldMode) : oldKnown;
            const existingNonGenerated = Boolean(left?.mode.startsWith('100')) && oldStatus !== 'skipped_generated';
            const skippedMove = from !== path && oldStatus === 'checked' && (newKnown === 'skipped_generated' || newKnown === 'skipped_lockfile');
            const newText = newKnown === 'checked' || skippedMove ? await text(right) : '';
            const newStatus = newKnown === 'checked' ? classify(path, newText, newMode, { existingNonGenerated }) : newKnown;
            if (existingNonGenerated && newStatus === 'checked' && classify(path, newText, newMode) === 'skipped_generated') {
              if (!limitations.includes(generatedNote)) limitations.push(generatedNote);
            }
            file.status = diffStatus(from, file.deleted, oldStatus, newStatus);
            // A rename into a skipped path can retain a credential without adding a single patch line.
            if (skippedMove && localKeyLines(newText, path).size) file.status = 'skipped_sensitive';
            result.contentChanged = oldText !== newText;
            if (file.status === 'checked' && left && right && left.oid === right.oid && oldMode !== newMode) file.lines = modeChange(oldMode, newMode);
            if (probeOld || oldKnown === 'skipped_binary') recordLocalKeys(file, oldText, newText);
          } catch {
            active?.throwIfAborted();
            file.status = 'skipped_budget';
            budgetGap = true;
          }
        }
        targets.push(result);
      }
    }

    const candidates = targets.filter(entry => entry.file.status === 'checked' && entry.contentChanged);
    let retries = Math.max(200, candidates.length * 2);
    const skip = (target: PatchTarget) => {
      target.file.status = 'skipped_budget';
      budgetGap = true;
    };
    const plainCommand = [...command.filter(arg => arg !== '-M' && arg !== '-C'), '--no-renames'];
    async function loadPatches(batch: PatchTarget[], patchCommand: string[]): Promise<void> {
      const paths = [...new Set(batch.flatMap(({ from, file }) => [from, file.path]))];
      let patch: string;
      try {
        patch = await run([...patchCommand, '--patch', '--no-relative', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/',
          ...target, '--', ...paths], active, false, patchBudget);
      } catch {
        active?.throwIfAborted();
        if (batch.length === 1 || retries < 2) {
          batch.forEach(skip);
          return;
        }
        retries -= 2;
        const middle = Math.ceil(batch.length / 2);
        await loadPatches(batch.slice(0, middle), patchCommand);
        await loadPatches(batch.slice(middle), patchCommand);
        return;
      }
      const chunks = new Map<string, string[]>();
      for (const chunk of patch.split(/^diff --git /m).slice(1)) {
        const header = chunk.split('\n', 1)[0];
        const matches = chunks.get(header);
        if (matches) matches.push(chunk);
        else chunks.set(header, [chunk]);
      }
      const counts = new Map<string, number>();
      for (const entry of batch) {
        const header = patchHeader(entry);
        counts.set(header, (counts.get(header) ?? 0) + 1);
      }
      for (const entry of batch) {
        const header = patchHeader(entry);
        const matches = chunks.get(header);
        try {
          if (counts.get(header) === 1 && matches?.length === 1) {
            if (Buffer.byteLength(matches[0]) + 'diff --git '.length > gitLimit) {
              skip(entry);
              continue;
            }
            entry.file.lines = parsePatch(matches[0]);
          }
          if (!entry.file.lines.some(line => line.kind !== '=')) {
            entry.file.status = 'skipped_budget';
            unmatchedPatch = true;
          }
        } catch {
          skip(entry);
        }
      }
    }
    // A smaller path set can re-enable rename detection skipped by the full raw diff.
    const plain = candidates.filter(entry => entry.from === entry.file.path);
    for (const batch of patchBatches(plain)) await loadPatches(batch, plainCommand);
    for (const entry of candidates) {
      if (entry.from !== entry.file.path) await loadPatches([entry], command);
    }
    if (budgetGap) limitations.push('Git patch exceeded the output or execution budget.');
    if (unmatchedPatch) limitations.push('Some content changes had no matching Git text patch.');
    const files = targets.map(entry => entry.file);
    if (staged && await runInventory(['ls-files', '--stage', '-z'], active) !== indexSignature()) {
      throw new Error('Index changed during diff construction');
    }
    return files;
  }

  const indexSignature = () => [...headTree].map(([p, e]) => `${e.mode} ${e.oid} 0\t${p}\0`).join('');
  let cachedDiff: FileDiff[] | undefined;
  let pendingDiff: Promise<FileDiff[]> | undefined;
  async function diff(request?: AbortSignal) {
    const active = activeSignal(request);
    active?.throwIfAborted();
    if (cachedDiff) return cachedDiff;
    // Concurrent search samples can all encounter a new generated header in the same batch.
    pendingDiff ??= (working ? workingDiff(active) : objectDiff(active)).then(files => {
      cachedDiff = files.sort((a, b) => Number(hot(b)) - Number(hot(a)) || a.path.localeCompare(b.path));
      return cachedDiff;
    }).finally(() => { pendingDiff = undefined; });
    const files = await pendingDiff;
    active?.throwIfAborted();
    return files;
  }
  return {
    limitations, meta: { mode: input.mode, ...(base && { baseSha: base }), ...(head && { headSha: head }) },
    hasHeadFile: path => working ? (snapshots.has(path) ? !!snapshots.get(path)!.mode : undefined) : headTree.has(path),
    ...(input.mode === 'range' && head && {
      async inspectDelta(prev: string, request?: AbortSignal) {
        const active = activeSignal(request);
        active?.throwIfAborted();
        const invalid = { ancestor: false, deltaPaths: [], deletedPaths: [], unchangedPaths: new Set<string>() };
        if (!/^[a-f0-9]{40}$/i.test(prev) || prev.toLowerCase() === head) return invalid;
        try { await run(['merge-base', '--is-ancestor', prev, head], active); }
        catch { active?.throwIfAborted(); return invalid; }
        const deltaPaths = nul(await runInventory([...gitDiff, '--name-only', '-z', prev + '..' + head, '--'], active));
        const previous = await inventory(['ls-tree', '-rlz', prev], active);
        const unchangedPaths = new Set<string>();
        for (const [path, entry] of headTree) {
          const old = previous.get(path);
          if (old?.oid === entry.oid && old.mode === entry.mode && !path.includes('\ufffd')) unchangedPaths.add(path);
        }
        return { ancestor: true, deltaPaths, deletedPaths: deltaPaths.filter(p => !headTree.has(p)), unchangedPaths };
      },
    }),
    diff,
    read,
    async readRawBase(path, maxBytes, request) {
      const active = activeSignal(request);
      active?.throwIfAborted();
      if (!safePath(path) || sensitive(path)) throw new Error('Path unavailable');
      const entry = baseTree.get(path);
      if (!entry) {
        for (const child of baseTree.keys()) if (child.startsWith(path + '/')) throw new Error(`Expected a regular base file: ${path}`);
        return;
      }
      if (!entry.mode.startsWith('100') || entry.size === undefined) throw new Error(`Unreadable base file: ${path}`);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || entry.size > maxBytes) throw new Error(`Base ${path} exceeds byte limit`);
      const bytes = await gitBytes(root, ['cat-file', 'blob', entry.oid], active, false, { maxBuffer: maxBytes });
      if (bytes.length !== entry.size) throw new Error(`Incomplete base file: ${path}`);
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { throw new Error(`Invalid UTF-8 in base ${path}`); }
    },
    searchBatch: (symbols, request) => searchBatch(symbols, activeSignal(request), {
      rev: head, cached: staged, paths: headTree.keys(), runInventory, extra, snapshot,
    }),
    search(query, pathPrefix, request, options) {
      const left = options?.side === 'base', diskHead = working && !left;
      return searchSource(query, pathPrefix, activeSignal(request), options, {
        rev: left ? base : head, cached: staged && !left, runInventory, read,
        paths: left ? baseTree.keys() : diskHead ? workPaths : headTree.keys(),
        async skippedMatch(path, matches, signal) {
          if (!diskHead || !safePath(path) || sensitive(path)) return false;
          const entry = await snapshot(path, signal);
          if (entry.oversized) return true;
          const status = classify(path, entry.text, entry.mode);
          return (status === 'skipped_generated' || status === 'skipped_lockfile') && matches(entry.text);
        },
        extra: diskHead ? extra : [],
      });
    },
    async listPaths(prefix, request) {
      activeSignal(request)?.throwIfAborted();
      if (prefix && !safePath(prefix)) throw new Error('Invalid path prefix');
      const removed = new Set<string>();
      const raw = nul(initialTracked);
      for (let i = 0; i < raw.length; i += 2) if (raw[i].endsWith(' D')) removed.add(raw[i + 1]);
      const paths = [...(working ? workPaths : headTree.keys())].filter(path =>
        (!prefix || path === prefix || path.startsWith(prefix + '/')) && safePath(path) && !sensitive(path)
        && (!working || (snapshots.has(path) ? !!snapshots.get(path)!.mode : !removed.has(path))));
      return redactPayload(paths, [], true).sort();
    },
    async listFingerprintPaths(request) {
      const active = activeSignal(request);
      active?.throwIfAborted();
      const paths = working ? workPaths : headTree.keys();
      return [...paths].filter(path => safePath(path) && !sensitive(path));
    },
    async checkFreshness(request) {
      if (!working && !staged) return true;
      const active = activeSignal(request);
      if (await currentHead(active) !== base || await runInventory(['ls-files', '--stage', '-z'], active) !== indexSignature()) return false;
      if (working && (await untracked(active) !== initialUntracked || (base && await rawWorking(active) !== initialTracked))) return false;
      if (working && (await flaggedPaths(active)).join('\0') !== initialFlagged.join('\0')) return false;
      for (const [path, initial] of snapshots) {
        const currentFile = await disk(path, active);
        if (currentFile.digest !== initial.digest || currentFile.mode !== initial.mode) return false;
      }
      return true;
    },
  };
}
