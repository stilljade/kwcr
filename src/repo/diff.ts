import type { CodeAnchor, CoverageStatus, DiffLine, FileDiff } from '../types.js';
import { sensitive } from '../security/guard.js';

export function linesOf(text: string): string[] {
  return text ? text.replace(/\n$/, '').split('\n') : [];
}

export function isGeneratedPath(path: string): boolean {
  return /\.pb\.(?:go|ts|js|d\.ts)$|_pb2(?:_grpc)?\.pyi?$|\.(?:g|freezed)\.dart$/.test(path)
    || /\.generated\.[^/]+$|\.designer\.cs$/i.test(path)
    || /\.min\.(?:m?c?js|css)$|(?:^|\/)__snapshots__\/[^/]+\.snap$|\.(?:test|spec)\.[^/]+\.snap$/.test(path);
}

const lockfile = /^(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|go\.sum|bun\.lockb?|composer\.lock|Gemfile\.lock)$/;
const ecosystemLockfile = /^(?:npm-shrinkwrap\.json|uv\.lock|poetry\.lock|Pipfile\.lock|Podfile\.lock|Package\.resolved|pubspec\.lock|gradle\.lockfile|packages\.lock\.json|flake\.lock|mix\.lock)$/;

export function classify(path: string, text: string, mode = '', options?: { existingNonGenerated?: boolean }): CoverageStatus {
  if (mode === '160000') return 'unsupported_submodule';
  if (mode === '120000' || sensitive(path) || /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(text)) return 'skipped_sensitive';
  if (text.startsWith('version https://git-lfs.github.com/spec/v1')) return 'unsupported_lfs';
  if (text.includes('\0')) return 'skipped_binary';
  if (text.includes('\ufffd')) return 'skipped_budget';
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (lockfile.test(name) || ecosystemLockfile.test(name)) return 'skipped_lockfile';
  const rows = linesOf(text);
  const generated = rows.slice(0, 10).some(line => /@generated|DO NOT EDIT/i.test(line));
  if (isGeneratedPath(path) || (!options?.existingNonGenerated && generated)) return 'skipped_generated';
  return rows.some(line => line.length > 2000) ? 'skipped_budget' : 'checked';
}

export function hot(file: FileDiff): boolean {
  return file.deleted || /\.sql$/i.test(file.path)
    || /(^|\/)(migrations\/|k8s\/|Dockerfile|nginx|package\.json$|go\.mod$|requirements[^/]*\.txt$|schema\.prisma$|pyproject\.toml$|\.github\/workflows\/)/i.test(file.path);
}

export function renderDiff(file: FileDiff): string {
  return file.lines.map(line => {
    const number = line.kind === '-' ? line.base : line.head;
    return number === undefined ? line.text : `[${line.kind}L${number}] ${line.text}`;
  }).join('\n');
}

export function triggerInDiff(file: FileDiff, anchor: Omit<CodeAnchor, 'code'>): boolean {
  if (file.status !== 'checked') return false;
  const intersects = (line?: number) => line !== undefined && line >= anchor.startLine && line <= anchor.endLine;
  if (anchor.side === 'base') {
    return anchor.path === (file.oldPath ?? file.path) && file.lines.some(row => row.kind === '-' && intersects(row.base));
  }
  if (file.deleted || file.path !== anchor.path) return false;
  if ((file.oldPath || file.lines.length > 0) && file.lines.every(row => row.base === undefined && row.head === undefined)) return true;
  return file.lines.some((row, index) => {
    if (!intersects(row.head)) return false;
    if (row.kind === '+') return true;
    // A removal inside a surviving file may have only adjacent head context.
    return file.lines.slice(Math.max(0, index - 3), index + 4).some(other =>
      other.kind === '-' && row.base !== undefined && other.base !== undefined && Math.abs(row.base - other.base) <= 3);
  });
}

export function parsePatch(patch: string): DiffLine[] {
  const result: DiffLine[] = [];
  let base = 0, head = 0, oldLeft = 0, newLeft = 0;
  for (const row of linesOf(patch)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (header) {
      [base, oldLeft, head, newLeft] = [Number(header[1]), Number(header[2] ?? 1), Number(header[3]), Number(header[4] ?? 1)];
    } else if (row.startsWith('-') && oldLeft > 0) {
      result.push({ kind: '-', base: base++, text: row.slice(1) });
      oldLeft--;
    } else if (row.startsWith('+') && newLeft > 0) {
      result.push({ kind: '+', head: head++, text: row.slice(1) });
      newLeft--;
    } else if (row.startsWith(' ') && oldLeft > 0 && newLeft > 0) {
      result.push({ kind: '=', base: base++, head: head++, text: row.slice(1) });
      oldLeft--;
      newLeft--;
    }
  }
  if (oldLeft || newLeft) throw new Error('Incomplete Git hunk');
  return result;
}

// Worktree comparisons use raw bytes with O(ND) Myers diff, avoiding Git clean filters and O(N*M) matrices.
export function workingPatch(before: string, after: string): DiffLine[] {
  const old = before ? before.match(/[^\n]*\n|[^\n]+$/g) ?? [] : [];
  const next = after ? after.match(/[^\n]*\n|[^\n]+$/g) ?? [] : [];
  let left = 0, tail = 0;
  while (left < Math.min(old.length, next.length) && old[left] === next[left]) left++;
  while (tail < Math.min(old.length, next.length) - left && old.at(-1 - tail) === next.at(-1 - tail)) tail++;
  const n = old.length - tail - left, m = next.length - tail - left;
  if (!n && !m) return [];
  const result: DiffLine[] = [];
  for (let p = Math.max(0, left - 3); p < left; p++) {
    result.push({ kind: '=', base: p + 1, head: p + 1, text: old[p].replace(/\n$/, '') });
  }
  if (!n || !m) {
    for (let i = 0; i < n; i++) result.push({ kind: '-', base: left + i + 1, text: old[left + i].replace(/\n$/, '') });
    for (let j = 0; j < m; j++) result.push({ kind: '+', head: left + j + 1, text: next[left + j].replace(/\n$/, '') });
  } else {
    const maxD = Math.min(n + m, 4096);
    const offset = maxD + 1;
    const v = new Int32Array(2 * offset + 1);
    const trace: Int32Array[] = [];
    let found = -1;
    for (let d = 0; d <= maxD; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x = d === 0 ? 0 : (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
          ? v[offset + k + 1] : v[offset + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && old[left + x] === next[left + y]) { x++; y++; }
        v[offset + k] = x;
        if (x >= n && y >= m) { found = d; break; }
      }
      if (found >= 0) break;
      const snap = new Int32Array(d + 1);
      for (let k = -d; k <= d; k += 2) snap[(k + d) >> 1] = v[offset + k];
      trace.push(snap);
    }
    if (found < 0) throw new Error('Worktree diff exceeds comparison budget');
    const steps: DiffLine[] = [];
    let x = n, y = m;
    for (let d = found; d > 0; d--) {
      const k = x - y, prev = trace[d - 1], s = d - 1;
      const down = k === -d || (k !== d && prev[(k - 1 + s) >> 1] < prev[(k + 1 + s) >> 1]);
      const prevK = down ? k + 1 : k - 1;
      const prevX = prev[(prevK + s) >> 1], prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        x--; y--;
        steps.push({ kind: '=', base: left + x + 1, head: left + y + 1, text: old[left + x].replace(/\n$/, '') });
      }
      if (down) { y--; steps.push({ kind: '+', head: left + y + 1, text: next[left + y].replace(/\n$/, '') }); }
      else { x--; steps.push({ kind: '-', base: left + x + 1, text: old[left + x].replace(/\n$/, '') }); }
    }
    while (x > 0 && y > 0) {
      x--; y--;
      steps.push({ kind: '=', base: left + x + 1, head: left + y + 1, text: old[left + x].replace(/\n$/, '') });
    }
    for (let idx = steps.length - 1; idx >= 0; idx--) result.push(steps[idx]);
  }
  for (let s = 0; s < Math.min(3, tail); s++) {
    result.push({ kind: '=', base: left + n + s + 1, head: left + m + s + 1, text: old[left + n + s].replace(/\n$/, '') });
  }
  return result.filter((line, index) => line.kind !== '=' ||
    result.slice(Math.max(0, index - 3), index + 4).some(row => row.kind !== '='));
}
