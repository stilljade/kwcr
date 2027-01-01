import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { projectKey, serveSchema, type ServeSettings } from '../config.js';
import type { Delivery, Job } from '../platform/types.js';

export const jobSchema = z.object({
  platform: z.enum(['gitlab', 'github']), projectId: projectKey, path: projectKey, groupId: projectKey.optional(),
  number: z.int().positive(), headSha: z.string().regex(/^(?:[\da-f]{40}|[\da-f]{64})$/i).toLowerCase(),
});
const publication = z.object({
  body: z.string().startsWith('<!-- kwcr:mr-summary -->'),
  notes: z.array(z.tuple([z.string(), z.object({
    path: z.string(), oldPath: z.string(), line: z.int().positive(), side: z.enum(['base', 'head']), body: z.string(),
  })])),
});
const stateSchema = z.strictObject({
  pending: z.array(jobSchema.extend({ attempts: z.int().nonnegative(), ready: z.number(), counted: z.boolean(), publication: publication.optional() })),
  finished: z.array(z.string()), completed: z.int().nonnegative(), failed: z.int().nonnegative(),
  projects: z.record(z.string(), z.object({ failures: z.int().nonnegative(), until: z.number() })),
  day: z.string(), count: z.int().nonnegative(),
});
type State = z.infer<typeof stateSchema>;
type Entry = State['pending'][number];
type LiveHead = (job: Job, signal: AbortSignal) => Promise<string>;
type Worker = ((job: Job, signal: AbortSignal, delivery: Delivery) => Promise<unknown>) & { liveHead?: LiveHead };
const project = (j: Job) => j.platform + ':' + j.projectId;
const request = (j: Job) => project(j) + ':' + j.number;
const identity = (j: Job) => request(j) + ':' + j.headSha;

export class StaleRevisionError extends Error {
  constructor(message = 'Head revision changed') {
    super(message);
    this.name = 'StaleRevisionError';
  }
}

export function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) throw new Error('Unsafe service directory');
  return path;
}

export class ReviewQueue {
  private state: State;
  private readonly finished: Set<string>;
  private readonly checking = new Map<string, AbortController>();
  private readonly checkAfter = new WeakMap<Entry, number>();
  private readonly running = new Map<Entry, AbortController>();
  private readonly settings: ServeSettings;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private broken = false;

  constructor(private file: string, settings: Partial<ServeSettings>, private work: Worker, private readonly liveHead = work.liveHead) {
    this.settings = serveSchema.parse(settings);
    privateDir(dirname(file));
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600))) {
      throw new Error('Unsafe queue file');
    }
    try {
      this.state = stat ? stateSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
        : { pending: [], finished: [], completed: 0, failed: 0, projects: {}, day: '', count: 0 };
    } catch { throw new Error('Invalid queue data'); }
    this.finished = new Set(this.state.finished);
    this.schedule();
  }

  private save() {
    const temp = join(dirname(this.file), '.' + randomUUID());
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(this.state)); fsyncSync(fd); }
      finally { closeSync(fd); }
      renameSync(temp, this.file);
    } catch {
      this.broken = true;
      this.close();
      rmSync(temp, { force: true });
      throw new Error('Queue persistence failed');
    }
  }

  enqueue(input: Job) {
    if (this.stopped) throw new Error('Queue unavailable');
    const job = jobSchema.parse(input);
    const key = identity(job);
    if (this.finished.has(key) || this.state.pending.some(row => identity(row) === key)) return false;
    this.state.pending.push({ ...job, attempts: 0, ready: 0, counted: false });
    this.save();
    this.schedule();
    return true;
  }

  private async resolveConflict(id: string, entries: Entry[], lookup: LiveHead) {
    const controller = new AbortController();
    this.checking.set(id, controller);
    let head: string;
    try {
      head = jobSchema.shape.headSha.parse(await lookup(jobSchema.parse(entries[0]), controller.signal));
    } catch {
      this.checkAfter.set(entries[0], Date.now() + this.settings.retryDelayMs);
      return;
    } finally {
      this.checking.delete(id);
      this.schedule();
    }
    if (this.stopped) return;
    const stale = new Set(entries.filter(entry => entry.headSha !== head));
    this.state.pending = this.state.pending.filter(entry => !stale.has(entry));
    this.save();
    for (const entry of stale) this.running.get(entry)?.abort(new StaleRevisionError());
  }

  health() {
    const { pending, completed, failed, projects } = this.state;
    const circuits = Object.entries(projects).filter(([, p]) => p.until > Date.now()).map(([id, p]) => ({ id, until: p.until }));
    return { depth: pending.filter(j => !this.running.has(j)).length, active: this.running.size, completed, failed, circuits, broken: this.broken };
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const controller of this.running.values()) controller.abort();
    for (const controller of this.checking.values()) controller.abort();
  }

  private schedule(delay = 0) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      try { this.drain(); }
      catch { this.broken = true; this.close(); }
    }, Math.min(delay, 2147483647));
  }

  private drain() {
    const { concurrency, maxDailyReviews } = this.settings;
    const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
    const state = this.state;
    if (day !== state.day) { state.day = day; state.count = 0; }
    let next = Infinity;
    const groups = new Map<string, Entry[]>();
    for (const entry of state.pending) {
      const id = request(entry), group = groups.get(id);
      if (group) group.push(entry);
      else groups.set(id, [entry]);
    }
    const active = new Set([...this.running.keys()].map(request));
    for (const [id, entries] of groups) {
      if (this.checking.has(id)) continue;
      const entry = entries[0];
      if (this.liveHead && entries.length > 1) {
        const retry = this.checkAfter.get(entry) ?? 0;
        if (retry <= now) {
          if (this.checking.size < concurrency) {
            void this.resolveConflict(id, entries, this.liveHead).catch(() => { this.broken = true; this.close(); });
          }
          continue;
        }
        next = Math.min(next, retry);
      }
      if (this.running.size >= concurrency || active.has(id)) continue;
      const ready = Math.max(entry.ready, state.projects[project(entry)]?.until ?? 0,
        !entry.counted && maxDailyReviews && state.count >= maxDailyReviews ? Date.parse(day) + 86400000 : 0);
      if (ready > now) { next = Math.min(next, ready); continue; }
      if (!entry.counted) { state.count++; entry.counted = true; this.save(); }
      const controller = new AbortController();
      this.running.set(entry, controller);
      void this.run(entry, controller.signal).catch(() => { this.broken = true; this.close(); });
    }
    if (next < Infinity) this.schedule(next - now);
  }

  private async run(entry: Entry, signal: AbortSignal) {
    let outcome: 'completed' | 'stale' | 'failed';
    try {
      signal.throwIfAborted();
      await this.work(jobSchema.parse(entry), signal, {
        saved: entry.publication,
        save: value => {
          signal.throwIfAborted();
          entry.publication = publication.parse(value);
          this.save();
        },
      });
      outcome = 'completed';
    } catch (error) { outcome = error instanceof StaleRevisionError ? 'stale' : 'failed'; }
    this.running.delete(entry);
    if (!signal.aborted && !this.stopped) {
      const state = this.state, id = project(entry);
      let retry = false;
      if (outcome === 'completed') {
        delete state.projects[id];
        state.completed++;
        this.finished.add(identity(entry));
        state.finished.push(identity(entry));
      } else if (outcome === 'failed') {
        const { failureThreshold, cooldownMs, maxRetries, retryDelayMs } = this.settings;
        const circuit = state.projects[id] ??= { failures: 0, until: 0 };
        if (++circuit.failures >= failureThreshold) circuit.until = Date.now() + cooldownMs;
        retry = entry.attempts < maxRetries;
        if (retry) entry.ready = Date.now() + Math.min(2147483647, retryDelayMs * 2 ** entry.attempts++);
        else state.failed++;
      }
      if (!retry) state.pending = state.pending.filter(row => row !== entry);
      this.save();
    }
    this.schedule();
  }
}
