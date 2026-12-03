// In-memory cache of serialized JSON bodies with request coalescing, stale-on-error,
// a byte budget with true LRU eviction, and short negative caching of failures.
import { Overloaded } from './errors';

export interface CacheOptions {
  now?: () => number;
  maxEntries?: number;
  /** Total size of stored bodies. Default 96 MB. */
  maxBytes?: number;
  /** How long an expired entry may still be served when the loader fails. */
  staleMs?: number;
  /** How long a loader failure is remembered, so a broken key does not hit upstream on every request. */
  failMs?: number;
}

interface Entry {
  body: string;
  at: number;
  expires: number;
}

interface Inflight {
  /** Resolves to the value and its serialized body, so waiters share one JSON.stringify. */
  p: Promise<{ value: unknown; body: string }>;
  ctrl: AbortController;
  waiters: number;
}

export type CacheStatus = 'HIT' | 'MISS' | 'STALE' | 'COALESCED';
export interface CacheResult<T> {
  /** The serialized JSON, ready to send. */
  body: string;
  /** Parsed lazily, so a plain HIT never pays for it. */
  readonly value: T;
  status: CacheStatus;
  age: number;
}

const CYCLE_MS = 120000;
const OFFSET_MS = 30000; // spots land a little after their 2-minute slot ends

/**
 * Expiry timestamp for data fetched at `now`: the next WSPR poll point (every `cycles` cycles). Close to a boundary
 * the entry is short-lived instead of being pushed a whole cycle later, so a browser polling 15 s after the boundary
 * never gets last cycle's data from a cold key.
 * Browsers poll 15 s later than this (POLL_OFFSET_MS in src/poller.ts), so a client whose clock runs up to 15 s
 * ahead still lands after the entry has expired instead of getting the previous cycle.
 */
export function cycleExpiry(now: number, cycles = 1): number {
  const period = CYCLE_MS * cycles;
  let at = Math.ceil((now - OFFSET_MS) / period) * period + OFFSET_MS;
  if (at <= now) at += period;
  return at;
}

const result = <T>(body: string, status: CacheStatus, age: number, value?: T): CacheResult<T> => ({
  body,
  status,
  age,
  get value() {
    return (value ?? JSON.parse(body)) as T;
  },
});

export class Cache {
  private entries = new Map<string, Entry>();
  private failures = new Map<string, { until: number; err: unknown }>();
  private inflight = new Map<string, Inflight>();
  private bytes = 0;
  private now: () => number;
  private maxEntries: number;
  private maxBytes: number;
  private staleMs: number;
  private failMs: number;

  constructor(opts: CacheOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.maxEntries = opts.maxEntries ?? 2000;
    this.maxBytes = opts.maxBytes ?? 96 * 1024 * 1024;
    this.staleMs = opts.staleMs ?? 3600000;
    this.failMs = opts.failMs ?? 15000;
  }

  get size() {
    return this.entries.size;
  }

  get totalBytes() {
    return this.bytes;
  }

  /**
   * Return the cached value for `key`, or run `load` once (concurrent callers share the promise).
   * `expiry(now)` gives the absolute expiry of a freshly loaded value. When every caller waiting for a load
   * has gone away (`signal` aborted), the load's own signal is aborted too.
   */
  async get<T>(key: string, expiry: (now: number) => number, load: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<CacheResult<T>> {
    const t = this.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > t) {
      this.entries.delete(key); // true LRU: a read moves the entry to the newest end
      this.entries.set(key, hit);
      return result<T>(hit.body, 'HIT', t - hit.at);
    }

    const bad = this.failures.get(key);
    if (bad && bad.until > t) return this.fallback<T>(hit, bad.err);

    const running = this.inflight.get(key);
    if (running) {
      running.waiters++;
      const off = this.watch(running, signal);
      try {
        const r = await running.p;
        return result<T>(r.body, 'COALESCED', 0, r.value as T);
      } catch (err) {
        return this.fallback<T>(hit, err);
      } finally {
        off();
      }
    }

    const ctrl = new AbortController();
    const p = load(ctrl.signal).then((value) => ({ value, body: JSON.stringify(value) }));
    const flight: Inflight = { p, ctrl, waiters: 1 };
    this.inflight.set(key, flight);
    const off = this.watch(flight, signal);
    try {
      const { value, body } = await p;
      const at = this.now();
      this.failures.delete(key);
      this.store(key, { body, at, expires: expiry(at) });
      return result<T>(body, 'MISS', 0, value);
    } catch (err) {
      // Not worth remembering: we gave up ourselves, or the server was only protecting itself.
      if (!ctrl.signal.aborted && !(err instanceof Overloaded)) this.failures.set(key, { until: this.now() + this.failMs, err });
      return this.fallback<T>(hit, err);
    } finally {
      off();
      if (this.inflight.get(key) === flight) this.inflight.delete(key);
    }
  }

  private watch(f: Inflight, signal?: AbortSignal): () => void {
    if (!signal) return () => {};
    const onAbort = () => {
      if (--f.waiters <= 0) f.ctrl.abort();
    };
    if (signal.aborted) {
      onAbort();
      return () => {};
    }
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  }

  private store(key: string, e: Entry) {
    const old = this.entries.get(key);
    if (old) this.bytes -= old.body.length;
    this.entries.delete(key);
    this.entries.set(key, e);
    this.bytes += e.body.length;
    while ((this.bytes > this.maxBytes || this.entries.size > this.maxEntries) && this.entries.size > 0) {
      const oldest = this.entries.keys().next().value as string;
      this.bytes -= this.entries.get(oldest)!.body.length;
      this.entries.delete(oldest);
    }
  }

  /** Drop entries that are too old to serve even as stale data, and expired failure records. Call from a timer. */
  sweep() {
    const t = this.now();
    for (const [k, e] of this.entries) {
      if (t - e.expires >= this.staleMs) {
        this.bytes -= e.body.length;
        this.entries.delete(k);
      }
    }
    for (const [k, f] of this.failures) if (f.until <= t) this.failures.delete(k);
  }

  private fallback<T>(hit: Entry | undefined, err: unknown): CacheResult<T> {
    const t = this.now();
    if (hit && t - hit.expires < this.staleMs) return result<T>(hit.body, 'STALE', t - hit.at);
    throw err;
  }
}
