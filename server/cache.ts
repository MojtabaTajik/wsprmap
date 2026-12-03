// In-memory cache with request coalescing and stale-on-error.

export interface CacheOptions {
  now?: () => number;
  maxEntries?: number;
  /** How long an expired entry may still be served when the loader fails. */
  staleMs?: number;
}

interface Entry<T> {
  value: T;
  at: number;
  expires: number;
}

export type CacheStatus = 'HIT' | 'MISS' | 'STALE' | 'COALESCED';

const CYCLE_MS = 120000;
const OFFSET_MS = 30000; // spots land a little after their 2-minute slot ends

/** Expiry timestamp for data fetched at `now`: the next WSPR poll point (every `cycles` cycles), at least 20 s away. */
export function cycleExpiry(now: number, cycles = 1): number {
  const period = CYCLE_MS * cycles;
  let at = Math.ceil((now - OFFSET_MS) / period) * period + OFFSET_MS;
  if (at - now < 20000) at += period;
  return at;
}

export class Cache {
  private entries = new Map<string, Entry<unknown>>();
  private inflight = new Map<string, Promise<unknown>>();
  private now: () => number;
  private maxEntries: number;
  private staleMs: number;

  constructor(opts: CacheOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.maxEntries = opts.maxEntries ?? 500;
    this.staleMs = opts.staleMs ?? 3600000;
  }

  get size() {
    return this.entries.size;
  }

  /**
   * Return the cached value for `key`, or run `load` once (concurrent callers share the promise).
   * `expiry(now)` gives the absolute expiry of a freshly loaded value.
   */
  async get<T>(key: string, expiry: (now: number) => number, load: () => Promise<T>): Promise<{ value: T; status: CacheStatus; age: number }> {
    const t = this.now();
    const hit = this.entries.get(key) as Entry<T> | undefined;
    if (hit && hit.expires > t) return { value: hit.value, status: 'HIT', age: t - hit.at };

    const pending = this.inflight.get(key) as Promise<T> | undefined;
    if (pending) {
      try {
        return { value: await pending, status: 'COALESCED', age: 0 };
      } catch (err) {
        return this.fallback(hit, err);
      }
    }

    const p = load();
    this.inflight.set(key, p);
    try {
      const value = await p;
      const at = this.now();
      this.entries.delete(key);
      this.entries.set(key, { value, at, expires: expiry(at) });
      while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
      return { value, status: 'MISS', age: 0 };
    } catch (err) {
      return this.fallback(hit, err);
    } finally {
      this.inflight.delete(key);
    }
  }

  private fallback<T>(hit: Entry<T> | undefined, err: unknown): { value: T; status: CacheStatus; age: number } {
    const t = this.now();
    if (hit && t - hit.expires < this.staleMs) return { value: hit.value, status: 'STALE', age: t - hit.at };
    throw err;
  }
}
