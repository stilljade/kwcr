import { setTimeout as delay } from 'node:timers/promises';

export class ModelError extends Error {
  readonly attempts: number;
  readonly retryable: boolean;

  constructor(message: string, attempts = 1, retryable = false) {
    super(message);
    this.attempts = attempts;
    this.retryable = retryable;
  }
}

export function retryDelay(header: string | null, attempt: number, now = Date.now()): number {
  if (header?.trim()) {
    const seconds = Number(header);
    const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
    if (Number.isFinite(milliseconds)) return Math.max(0, milliseconds);
  }
  return 250 * 2 ** (attempt - 1);
}

export function createRateLimiter() {
  let limitedUntil = 0;
  return {
    backoff(header: string | null, attempt: number): number {
      const wait = retryDelay(header, attempt) + (header?.trim() ? 0 : Math.floor(Math.random() * 150));
      limitedUntil = Math.max(limitedUntil, Date.now() + Math.min(120_000, wait));
      return wait;
    },
    async wait(signal: AbortSignal, attempts: number): Promise<void> {
      try {
        let remaining: number;
        while ((remaining = limitedUntil - Date.now()) > 0) {
          await delay(remaining + Math.floor(Math.random() * 150), undefined, { signal });
        }
      } catch {
        throw new ModelError('Model retry interrupted', attempts, true);
      }
    },
  };
}
