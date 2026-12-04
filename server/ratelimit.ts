/** Fixed-window per-key rate limiter. Memory is bounded: a timer calls sweep(), and the map has a hard size cap. */
export function createRateLimiter(max: number, windowMs: number, now: () => number = Date.now, maxKeys = 50000) {
  const hits = new Map<string, { start: number; n: number }>();
  const check = (key: string): { ok: true } | { ok: false; retryAfterSec: number } => {
    const t = now();
    let h = hits.get(key);
    if (!h || t - h.start >= windowMs) {
      hits.delete(key);
      // Map keeps insertion order, so the first key is the oldest window.
      while (hits.size >= maxKeys) hits.delete(hits.keys().next().value as string);
      h = { start: t, n: 0 };
      hits.set(key, h);
    }
    h.n++;
    if (h.n > max) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((h.start + windowMs - t) / 1000)) };
    return { ok: true };
  };
  return Object.assign(check, {
    /** Like a call, but counts nothing: would the next call be refused? */
    peek(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
      const t = now();
      const h = hits.get(key);
      if (!h || t - h.start >= windowMs || h.n < max) return { ok: true };
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((h.start + windowMs - t) / 1000)) };
    },
    sweep() {
      const t = now();
      for (const [k, v] of hits) if (t - v.start >= windowMs) hits.delete(k);
    },
    count: () => hits.size,
  });
}
