/** Token bucket: `capacity` tokens, refilled at `perMinute`. take(n) takes n tokens all at once or none, and returns 0 when allowed, else seconds to wait. */
export function createBucket(capacity: number, perMinute: number, now: () => number = Date.now) {
  let tokens = capacity;
  let last = now();
  return {
    take(n = 1): number {
      const t = now();
      tokens = Math.min(capacity, tokens + ((t - last) / 60000) * perMinute);
      last = t;
      if (tokens >= n) {
        tokens -= n;
        return 0;
      }
      return Math.max(1, Math.ceil(((n - tokens) / perMinute) * 60));
    },
  };
}
