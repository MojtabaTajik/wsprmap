import { describe, expect, it, vi } from 'vitest';
import { createApp, type Upstream } from './app';
import { createBucket } from './bucket';
import { Cache, cycleExpiry } from './cache';
import { Overloaded } from './errors';
import { clientIp, limitKey } from './ip';
import { createRateLimiter } from './ratelimit';
import { createSemaphore } from './semaphore';
import { csp, serveStatic } from './static';
import { ApiError } from '../src/upstream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const get = (app: ReturnType<typeof createApp>, path: string, ip = '1.1.1.1', signal?: AbortSignal) => app.handle(new Request(`http://x${path}`, { signal }), ip);
const rows = { data: [[14, 100, 10, 20, 5000, 'AA1AA', 'BB2BB', 4]], totals: [0, 100, 10, 20, 5000, 'AA1AA', 'BB2BB', 4] };

describe('client IP', () => {
  it('takes the XFF entry N hops from the right, so a spoofed leftmost entry changes nothing', () => {
    expect(clientIp('10.0.0.1', '6.6.6.6, 203.0.113.9', 1)).toBe('203.0.113.9');
    expect(clientIp('10.0.0.1', 'random, 6.6.6.6, 203.0.113.9', 1)).toBe('203.0.113.9');
    expect(clientIp('10.0.0.1', '6.6.6.6, 203.0.113.9, 10.0.0.5', 2)).toBe('203.0.113.9');
  });
  it('falls back to the socket address when the header is short, missing or not an IP', () => {
    expect(clientIp('10.0.0.1', '203.0.113.9', 2)).toBe('10.0.0.1');
    expect(clientIp('10.0.0.1', undefined, 1)).toBe('10.0.0.1');
    expect(clientIp('10.0.0.1', 'garbage', 1)).toBe('10.0.0.1');
    expect(clientIp('10.0.0.1', '203.0.113.9', 0)).toBe('10.0.0.1'); // not behind a proxy: never trust the header
  });
  it('keys IPv6 by its /64 and unwraps IPv4-mapped addresses', () => {
    expect(limitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(limitKey('2001:db8:1:2::1'));
    expect(limitKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(limitKey('2001:db8:1:3::1')).not.toBe(limitKey('2001:db8:1:2::1'));
    expect(limitKey('::1')).toBe('0:0:0:0::/64');
    expect(limitKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(limitKey('1.2.3.4')).toBe('1.2.3.4');
  });
  it('applies the /64 key in the app, so rotating addresses inside one /64 shares a budget', async () => {
    const app = createApp({ upstream: async () => rows, rateLimit: { max: 2, windowMs: 60000 } });
    expect((await get(app, '/api/stats?window=15m', '2001:db8::1')).status).toBe(200);
    expect((await get(app, '/api/stats?window=15m', '2001:db8::2')).status).toBe(200);
    expect((await get(app, '/api/stats?window=15m', '2001:db8::3')).status).toBe(429);
  });
});

describe('rate limiter memory', () => {
  it('sweeps expired windows on demand and caps the key count', () => {
    let t = 0;
    const rl = createRateLimiter(5, 1000, () => t, 100);
    for (let i = 0; i < 1000; i++) rl(`k${i}`);
    expect(rl.count()).toBe(100); // hard cap, oldest dropped
    t = 2000;
    rl.sweep();
    expect(rl.count()).toBe(0);
  });
});

describe('token bucket', () => {
  it('allows a burst, then one per refill interval, and says how long to wait', () => {
    let t = 0;
    const b = createBucket(2, 60, () => t); // 1 token per second
    expect(b.take()).toBe(0);
    expect(b.take()).toBe(0);
    expect(b.take()).toBeGreaterThanOrEqual(1);
    t = 1000;
    expect(b.take()).toBe(0);
    expect(b.take()).toBeGreaterThanOrEqual(1);
  });
});

describe('semaphore queue', () => {
  const gate = () => {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { p, open };
  };
  it('refuses callers beyond the waiting limit', async () => {
    const run = createSemaphore(1, { maxWaiting: 1, waitMs: 5000 });
    const g = gate();
    const first = run(() => g.p);
    const second = run(async () => 'second');
    await expect(run(async () => 'third')).rejects.toBeInstanceOf(Overloaded);
    g.open();
    await first;
    expect(await second).toBe('second');
  });
  it('times out a waiter and hands a freed slot straight to the next one', async () => {
    vi.useFakeTimers();
    try {
      const run = createSemaphore(1, { maxWaiting: 5, waitMs: 1000 });
      const g = gate();
      const first = run(() => g.p);
      const waiter = run(async () => 'late');
      const caught = waiter.catch((e) => e);
      await vi.advanceTimersByTimeAsync(1001);
      expect(await caught).toBeInstanceOf(Overloaded);
      g.open();
      await first;
      expect(await run(async () => 'after')).toBe('after'); // the timed-out waiter left no stuck slot
    } finally {
      vi.useRealTimers();
    }
  });
  it('lets a waiter leave when its request is aborted', async () => {
    const run = createSemaphore(1, { maxWaiting: 5, waitMs: 5000 });
    const g = gate();
    const first = run(() => g.p);
    const ac = new AbortController();
    const waiter = run(async () => 'x', ac.signal).catch((e) => e);
    ac.abort();
    expect(await waiter).toBeInstanceOf(Error);
    g.open();
    await first;
  });
});

describe('cache budget, LRU, sweep and failures', () => {
  it('evicts by total bytes, oldest first', async () => {
    const c = new Cache({ maxBytes: 100 });
    const big = (n: number) => 'x'.repeat(n);
    await c.get('a', () => Date.now() + 1e6, async () => big(40)); // body is 42 bytes with quotes
    await c.get('b', () => Date.now() + 1e6, async () => big(40));
    await c.get('c', () => Date.now() + 1e6, async () => big(40));
    expect(c.size).toBe(2);
    expect(c.totalBytes).toBeLessThanOrEqual(100);
    expect((await c.get('a', () => Date.now() + 1e6, async () => big(40))).status).toBe('MISS'); // a was evicted
  });
  it('is a true LRU: reading an entry protects it', async () => {
    const c = new Cache({ maxEntries: 2 });
    const exp = () => Date.now() + 1e6;
    await c.get('a', exp, async () => 1);
    await c.get('b', exp, async () => 2);
    await c.get('a', exp, async () => 1); // touch a
    await c.get('c', exp, async () => 3); // evicts b, not a
    expect((await c.get('a', exp, async () => 9)).status).toBe('HIT');
    expect((await c.get('b', exp, async () => 9)).status).toBe('MISS');
  });
  it('stores the serialized body and parses the value lazily', async () => {
    const c = new Cache();
    await c.get('k', () => Date.now() + 1e6, async () => ({ a: [1, 2] }));
    const r = await c.get('k', () => Date.now() + 1e6, async () => ({ a: [] }));
    expect(r.body).toBe('{"a":[1,2]}');
    expect(r.value).toEqual({ a: [1, 2] });
  });
  it('sweeps entries once they are too old to serve as stale data', async () => {
    let t = 0;
    const c = new Cache({ now: () => t, staleMs: 1000 });
    await c.get('k', () => 100, async () => 'v');
    t = 500;
    c.sweep();
    expect(c.size).toBe(1); // expired, but still within staleMs
    t = 1200;
    c.sweep();
    expect(c.size).toBe(0);
    expect(c.totalBytes).toBe(0);
  });
  it('remembers a failing key briefly instead of calling upstream again', async () => {
    let t = 0;
    const c = new Cache({ now: () => t, failMs: 10_000 });
    const load = vi.fn(async () => {
      throw new ApiError('boom', 502);
    });
    await expect(c.get('k', () => 1e9, load)).rejects.toThrow('boom');
    await expect(c.get('k', () => 1e9, load)).rejects.toThrow('boom');
    expect(load).toHaveBeenCalledTimes(1);
    t = 10_001;
    await expect(c.get('k', () => 1e9, load)).rejects.toThrow('boom');
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('does not remember a self-protection refusal as a failure', async () => {
    const c = new Cache();
    const load = vi.fn(async () => {
      throw new Overloaded('busy', 5);
    });
    await expect(c.get('k', () => 1e9, load)).rejects.toBeInstanceOf(Overloaded);
    await expect(c.get('k', () => 1e9, load)).rejects.toBeInstanceOf(Overloaded);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('serves stale data when the loader fails, even during the failure memory', async () => {
    let t = 0;
    const c = new Cache({ now: () => t });
    await c.get('k', () => 100, async () => 'old');
    t = 200;
    const r = await c.get('k', () => 1e9, async () => {
      throw new Error('x');
    });
    expect(r.status).toBe('STALE');
    expect(r.value).toBe('old');
  });
  it('aborts the load when its only caller goes away, but not while another still waits', async () => {
    const c = new Cache();
    let seen!: AbortSignal;
    const never = (s: AbortSignal) => {
      seen = s;
      return new Promise<string>((_r, rej) => s.addEventListener('abort', () => rej(new Error('aborted'))));
    };
    const a = new AbortController();
    const b = new AbortController();
    const p1 = c.get('k', () => 1e9, never, a.signal).catch((e) => e);
    const p2 = c.get('k', () => 1e9, never, b.signal).catch((e) => e);
    a.abort();
    expect(seen.aborted).toBe(false); // b still waits
    b.abort();
    expect(seen.aborted).toBe(true);
    expect((await p1) instanceof Error && (await p2) instanceof Error).toBe(true);
  });
  it('expires 15 s before the browser poll point', () => {
    const t = Date.parse('2026-12-03T20:00:00Z');
    expect(Date.parse('2026-12-03T20:00:45Z') - cycleExpiry(t)).toBe(15_000); // browsers poll at :45 (POLL_OFFSET_MS)
  });
});

describe('app protection', () => {
  it('serves a 503 with Retry-After when the global upstream budget is spent, and stale data when it has some', async () => {
    let t = Date.parse('2026-12-03T20:00:00Z');
    const upstream = vi.fn<Upstream>(async () => rows);
    const app = createApp({ upstream, now: () => t, upstreamPerMinute: 1 });
    // The bucket holds 40 tokens: one for /api/activity, 39 for distinct lookups.
    expect((await get(app, '/api/activity')).status).toBe(200);
    for (let i = 0; i < 39; i++) expect((await get(app, `/api/call?call=K2AB${i}&window=15m`, `fill${i}`)).status).toBe(200);
    t += 11 * 60_000; // /api/activity expired (10 min); the bucket refilled by 11 tokens only
    const before = upstream.mock.calls.length;
    const codes: number[] = [];
    for (let i = 0; i < 15; i++) codes.push((await get(app, `/api/call?call=K1AB${i}&window=15m`, `x${i}`)).status);
    expect(upstream.mock.calls.length - before).toBe(11);
    expect(codes.filter((c) => c === 503)).toHaveLength(4);
    const r = await get(app, `/api/call?call=Z9ZZZ&window=15m`, 'new-ip');
    expect(r.status).toBe(503);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const stale = await get(app, '/api/activity', 'ipS'); // had a cached copy, now expired: stale instead of 503
    expect(stale.status).toBe(200);
    expect(stale.headers.get('x-cache')).toBe('STALE');
    expect(upstream.mock.calls.length - before).toBe(11); // the refused loads never reached upstream
  });
  it('after WSPR.live answers 429, stops calling it for retryAfterMs and serves stale or 503 (simulated)', async () => {
    let t = Date.parse('2026-12-03T20:00:00Z');
    let mode: 'ok' | '429' = 'ok';
    const upstream = vi.fn<Upstream>(async () => {
      if (mode === '429') throw new ApiError('rate limited', 429, 90_000);
      return rows;
    });
    const app = createApp({ upstream, now: () => t });
    expect((await get(app, '/api/activity')).status).toBe(200);
    t += 11 * 60_000; // entry expired
    mode = '429';
    const calls0 = upstream.mock.calls.length;
    const first = await get(app, '/api/activity');
    expect(first.headers.get('x-cache')).toBe('STALE'); // the one call that discovered the 429
    for (let i = 0; i < 5; i++) await get(app, `/api/call?call=K1AB${i}&window=15m`, `ip${i}`); // no stale copy: 503
    const r = await get(app, '/api/call?call=K1ABX&window=15m', 'ipz');
    expect(r.status).toBe(503);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(upstream.mock.calls.length - calls0).toBe(1); // cooldown: no further upstream calls
    t += 91_000;
    mode = 'ok';
    expect((await get(app, '/api/call?call=K1ABX&window=15m', 'ipz')).status).toBe(200);
  });
  it('gives call, station and stationagg one shared strict budget per client', async () => {
    const app = createApp({ upstream: async () => ({ data: [] }) });
    let ok = 0;
    for (let i = 0; i < 30; i++) {
      const path = ['/api/call?call=K1AB%d&window=15m', '/api/station?call=K1AB%d&window=24h', '/api/stationagg?call=K1AB%d&window=24h'][i % 3].replace('%d', String(i));
      if ((await get(app, path, 'same')).status === 200) ok++;
    }
    expect(ok).toBe(20);
    const blocked = await get(app, '/api/call?call=K1ABQ&window=15m', 'same');
    expect(blocked.status).toBe(429);
    expect((await get(app, '/api/call?call=K1ABQ&window=15m', 'other')).status).toBe(200);
    expect((await get(app, '/api/stats?window=15m', 'same')).status).toBe(200); // other routes keep their own budget
  });
  it('aborts the upstream query when the client leaves and nobody else waits', async () => {
    let signal!: AbortSignal;
    const app = createApp({
      upstream: (_sql, s) => {
        signal = s!;
        return new Promise((_r, rej) => s!.addEventListener('abort', () => rej(new Error('aborted'))));
      },
    });
    const ac = new AbortController();
    const pending = get(app, '/api/activity', '1.1.1.1', ac.signal);
    await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    const res = await pending;
    expect(signal.aborted).toBe(true);
    expect(res.status).toBe(502);
  });
  it('sends nosniff and a referrer policy on every API response, and hides cache size in /api/health', async () => {
    const app = createApp({ upstream: async () => rows });
    for (const path of ['/api/health', '/api/stats?window=15m', '/api/stats?window=bad', '/api/nope']) {
      const r = await get(app, path);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    }
    expect(await (await get(app, '/api/health')).json()).toEqual({ ok: true });
  });
});

describe('path regions', () => {
  it('rejects overlapping regions with a 400 and no upstream call', async () => {
    const upstream = vi.fn<Upstream>(async () => ({ data: [] }));
    const app = createApp({ upstream });
    const r = await get(app, '/api/path?a=40,60,-10,30&b=50,70,20,50');
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/overlap/i);
    expect(upstream).not.toHaveBeenCalled();
    expect((await get(app, '/api/path?a=40,60,-10,30&b=30,50,-100,-60', 'other')).status).toBe(200);
  });
});

describe('static headers and CSP', () => {
  it('serves files with nosniff, referrer policy and the extra CSP header', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skywave-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html>');
    const r = await serveStatic(dir, '/', { 'content-security-policy': csp() });
    expect(r!.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r!.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r!.headers.get('content-security-policy')).toContain("default-src 'self'");
  });
  it('builds a policy that allows only the known data hosts and forbids framing and plugins', () => {
    const p = csp(['https://api.example.com']);
    expect(p).toContain("script-src 'self'");
    expect(p).toContain("connect-src 'self' https://db1.wspr.live https://services.swpc.noaa.gov https://api.example.com");
    expect(p).toContain("frame-ancestors 'none'");
    expect(p).toContain("object-src 'none'");
    expect(p).toContain("base-uri 'none'");
    expect(p).not.toContain("'unsafe-eval'");
    expect(p).not.toMatch(/script-src[^;]*unsafe-inline/);
  });
});
