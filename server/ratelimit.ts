/** Fixed-window per-key rate limiter. */
export function createRateLimiter(max: number, windowMs: number, now: () => number = Date.now) {
  const hits = new Map<string, { start: number; n: number }>();
  return (key: string): { ok: true } | { ok: false; retryAfterSec: number } => {
    const t = now();
    if (hits.size > 10000) for (const [k, v] of hits) if (t - v.start >= windowMs) hits.delete(k);
    let h = hits.get(key);
    if (!h || t - h.start >= windowMs) {
      h = { start: t, n: 0 };
      hits.set(key, h);
    }
    h.n++;
    if (h.n > max) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((h.start + windowMs - t) / 1000)) };
    return { ok: true };
  };
}
