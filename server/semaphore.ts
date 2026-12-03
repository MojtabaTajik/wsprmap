import { Overloaded } from './errors';

export interface SemaphoreOptions {
  /** Callers allowed to wait for a free slot. More than this are refused at once. */
  maxWaiting?: number;
  /** How long a caller may wait for a slot. */
  waitMs?: number;
}

/** Limit how many heavy upstream queries run at once. The queue is bounded and waiting has a timeout. */
export function createSemaphore(max: number, opts: SemaphoreOptions = {}) {
  const maxWaiting = opts.maxWaiting ?? 10;
  const waitMs = opts.waitMs ?? 15000;
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let handedOff = false;
    if (active >= max) {
      if (waiting.length >= maxWaiting) throw new Overloaded('Too many heavy queries are waiting', 15);
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const leave = (err: Error) => {
          const i = waiting.indexOf(grant);
          if (i >= 0) waiting.splice(i, 1);
          clearTimeout(timer);
          reject(err);
        };
        const timer = setTimeout(() => leave(new Overloaded('Timed out waiting for a heavy query slot', 15)), waitMs);
        const onAbort = () => leave(new Error('aborted'));
        signal?.addEventListener('abort', onAbort, { once: true });
        waiting.push(grant);
      });
      handedOff = true; // the slot of the caller that finished moved straight to us
    }
    if (!handedOff) active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
