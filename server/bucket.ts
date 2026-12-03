/** Token bucket: `capacity` tokens, refilled at `perMinute`. take() returns 0 when allowed, else seconds to wait. */
export function createBucket(capacity: number, perMinute: number, now: () => number = Date.now) {
  let tokens = capacity;
  let last = now();
  return {
    take(): number {
      const t = now();
      tokens = Math.min(capacity, tokens + ((t - last) / 60000) * perMinute);
      last = t;
      if (tokens >= 1) {
        tokens -= 1;
        return 0;
      }
      return Math.max(1, Math.ceil(((1 - tokens) / perMinute) * 60));
    },
  };
}
