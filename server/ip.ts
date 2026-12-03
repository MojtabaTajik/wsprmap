import { isIP } from 'node:net';

/**
 * Client IP for rate limiting. With `hops` > 0 the address is the entry `hops` places from the RIGHT of
 * X-Forwarded-For: that is the one our own reverse proxy appended. Entries further left are client-controlled.
 * If the header is shorter than expected, or the entry is not an IP, fall back to the socket address.
 */
export function clientIp(remote: string, xff: string | undefined, hops: number): string {
  if (hops > 0 && xff) {
    const parts = xff.split(',').map((p) => p.trim());
    const pick = parts[parts.length - hops];
    if (pick && isIP(pick)) return pick;
  }
  return remote;
}

/**
 * Client IP from a single-address header that the edge proxy sets itself (Railway: X-Real-IP, which its docs describe as
 * the client's remote IP and which its edge replaces). A value with several entries is read from the right, like XFF.
 * A missing or non-IP value falls back to the socket address, which behind a proxy is the proxy: clients then share one
 * bucket, which is safe but coarse.
 */
export function clientIpFromHeader(remote: string, value: string | undefined): string {
  const pick = value?.split(',').pop()?.trim();
  return pick && isIP(pick) ? pick : remote;
}

/** Rate-limit key: IPv4 as is, IPv6 reduced to its /64 (one subscriber can hold billions of addresses). */
export function limitKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (isIP(ip) !== 6) return ip;
  const [head, tail = ''] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...a, ...new Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return `${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}
