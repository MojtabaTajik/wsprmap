import { describe, expect, it, vi } from 'vitest';
import { Cache, cycleExpiry } from './cache';
import { createRateLimiter } from './ratelimit';
import { createApp, type Upstream } from './app';
import { ApiError } from '../src/upstream';
import { createSemaphore } from './semaphore';
import { encodeBasic } from '../src/balloon';

describe('cycleExpiry', () => {
  it('expires at the next poll point, even when it is close', () => {
    const t = Date.parse('2026-12-03T20:00:00Z');
    expect(cycleExpiry(t)).toBe(Date.parse('2026-12-03T20:00:30Z'));
    // 15 s before the boundary: expire AT the boundary. Pushing a whole cycle later would hand a browser that polls
    // at :45 last cycle's data for a cold key.
    expect(cycleExpiry(t + 15_000)).toBe(Date.parse('2026-12-03T20:00:30Z'));
    expect(cycleExpiry(Date.parse('2026-12-03T20:00:30Z'))).toBe(Date.parse('2026-12-03T20:02:30Z')); // never already expired
    expect(cycleExpiry(t + 31_000)).toBe(Date.parse('2026-12-03T20:02:30Z'));
    expect(cycleExpiry(t + 40_000, 3)).toBe(Date.parse('2026-12-03T20:06:30Z'));
  });
});

describe('Cache', () => {
  it('coalesces concurrent loads and serves hits', async () => {
    const c = new Cache();
    const load = vi.fn(async () => 42);
    const [a, b] = await Promise.all([c.get('k', (n) => n + 1000, load), c.get('k', (n) => n + 1000, load)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect([a.value, b.value]).toEqual([42, 42]);
    expect((await c.get('k', (n) => n + 1000, load)).status).toBe('HIT');
    expect(load).toHaveBeenCalledTimes(1);
  });
  it('serves stale data when the loader fails, and throws when nothing is cached', async () => {
    let t = 0;
    const c = new Cache({ now: () => t });
    await c.get('k', (n) => n + 1000, async () => 'old');
    t = 5000;
    const r = await c.get('k', (n) => n + 1000, async () => {
      throw new Error('boom');
    });
    expect(r).toMatchObject({ value: 'old', status: 'STALE' });
    await expect(c.get('other', (n) => n + 1000, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
  it('stops serving stale after staleMs', async () => {
    let t = 0;
    const c = new Cache({ now: () => t, staleMs: 10_000 });
    await c.get('k', (n) => n + 1000, async () => 'old');
    t = 50_000;
    await expect(c.get('k', (n) => n + 1000, async () => Promise.reject(new Error('boom')))).rejects.toThrow();
  });
  it('evicts the oldest entry past maxEntries', async () => {
    const c = new Cache({ maxEntries: 2 });
    for (const k of ['a', 'b', 'c']) await c.get(k, (n) => n + 1000, async () => k);
    expect(c.size).toBe(2);
  });
});

describe('rate limiter', () => {
  it('blocks past the limit and resets after the window', () => {
    let t = 0;
    const rl = createRateLimiter(2, 1000, () => t);
    expect(rl('ip').ok).toBe(true);
    expect(rl('ip').ok).toBe(true);
    const third = rl('ip');
    expect(third.ok).toBe(false);
    expect(rl('other').ok).toBe(true);
    t = 1001;
    expect(rl('ip').ok).toBe(true);
  });
});

const statsRows = { data: [[14, 100, 10, 20, 5000, 'AA1AA', 'BB2BB']], totals: [0, 100, 10, 20, 5000, 'AA1AA', 'BB2BB'] };
const seriesRows = { data: [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6]] };
const spotRow = [7, 1700000000, 14, 'AA1AA', 'IO91', 51, 0, 'BB2BB', 'FN31', 41, -73, -10, 37, 5000, 280, 60];

function upstreamMock(): { fn: Upstream; sqls: string[] } {
  const sqls: string[] = [];
  const fn: Upstream = async (sql) => {
    sqls.push(sql);
    if (sql.includes('WITH TOTALS')) return statsRows;
    if (sql.includes('toStartOfInterval')) return seriesRows;
    return { data: [spotRow] };
  };
  return { fn, sqls };
}
const get = (app: ReturnType<typeof createApp>, path: string, ip = '1.1.1.1') => app.handle(new Request(`http://x${path}`), ip);

describe('app', () => {
  it('serves stats and spots, building SQL itself, and caches', async () => {
    const u = upstreamMock();
    const app = createApp({ upstream: u.fn });
    const s = await get(app, '/api/stats?window=1h');
    expect(s.status).toBe(200);
    expect((await s.json()).total.count).toBe(100);
    const sp = await get(app, '/api/spots?window=1h');
    const body = await sp.json();
    expect(body[0]).toMatchObject({ tx: 'AA1AA', rx: 'BB2BB', az: 280 });
    const before = u.sqls.length;
    const again = await get(app, '/api/spots?window=1h');
    expect(again.headers.get('x-cache')).toBe('HIT');
    expect(u.sqls.length).toBe(before); // stats were reused by the spot query, then both cached
  });
  it('rejects bad parameters and unknown routes without touching upstream', async () => {
    const u = upstreamMock();
    const app = createApp({ upstream: u.fn });
    expect((await get(app, '/api/stats?window=99y')).status).toBe(400);
    expect((await get(app, '/api/call?call=%27%3B%20DROP&window=1h')).status).toBe(400);
    expect((await get(app, '/api/query?sql=select1')).status).toBe(404);
    expect(u.sqls).toHaveLength(0);
  });
  it('sanitizes the callsign into the SQL it builds', async () => {
    const u = upstreamMock();
    const app = createApp({ upstream: u.fn });
    const r = await get(app, "/api/call?call=k1abc'%20or%201=1&window=15m");
    expect(r.status).toBe(200);
    expect(u.sqls[0]).toContain("tx_sign = 'K1ABCOR11'");
    expect(u.sqls[0]).not.toContain("or 1=1");
  });
  it('serves stale data when upstream fails, and maps upstream 429 to 503 with Retry-After', async () => {
    let t = Date.parse('2026-12-03T20:00:00Z');
    let fail = false;
    const base = upstreamMock();
    const app = createApp({
      now: () => t,
      upstream: async (sql, sig) => {
        if (fail) throw new ApiError('rate', 429, 90000);
        return base.fn(sql, sig);
      },
    });
    await get(app, '/api/stats?window=15m');
    t += 10 * 60_000;
    fail = true;
    const stale = await get(app, '/api/stats?window=15m');
    expect(stale.status).toBe(200);
    expect(stale.headers.get('x-cache')).toBe('STALE');
    const cold = await get(app, '/api/stats?window=1h');
    expect(cold.status).toBe(503);
    expect(cold.headers.get('retry-after')).toBe('90');
  });
  it('serves station spots over the longer windows only', async () => {
    const u = upstreamMock();
    const app = createApp({ upstream: u.fn });
    const r = await get(app, '/api/station?call=k1abc&window=7d');
    expect(r.status).toBe(200);
    expect(u.sqls[0]).toContain("tx_sign = 'K1ABC'");
    expect(u.sqls[0]).toContain('INTERVAL 10080 MINUTE');
    expect(u.sqls[0]).toContain('LIMIT 3000');
    expect((await get(app, '/api/station?call=k1abc&window=15m')).status).toBe(400);
  });
  it('path endpoint: validates regions, runs one aggregate, caches for an hour, limits heavy use', async () => {
    const sqls: string[] = [];
    const app = createApp({
      upstream: async (sql) => {
        sqls.push(sql);
        return { data: [[14, 7, 0, 12, -18, 3], [14, 7, 1, 20, -15, 6]] };
      },
    });
    expect((await get(app, '/api/path?a=36,62,-10,30')).status).toBe(400);
    expect((await get(app, '/api/path?a=36,62,-10,30&b=0,5,0,0')).status).toBe(400);
    expect(sqls).toHaveLength(0);
    const ok = await get(app, '/api/path?a=36,62,-10,30&b=24,46,122,146');
    expect(await ok.json()).toEqual([{ band: 14, hour: 7, dir: 0, n: 12, med: -18, tx: 3 }, { band: 14, hour: 7, dir: 1, n: 20, med: -15, tx: 6 }]);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toContain('GROUP BY band, h, d');
    const again = await get(app, '/api/path?a=36.2,62,-10,30&b=24,46,122,146'); // rounds to the same key
    expect(again.headers.get('x-cache')).toBe('HIT');
    let blocked = 0;
    for (let i = 0; i < 12; i++) if ((await get(app, `/api/path?a=${i},${i + 5},0,10&b=24,46,122,146`, 'z')).status === 429) blocked++;
    expect(blocked).toBeGreaterThan(0);
  });
  it('balloon endpoint: validates, decodes server-side, caches', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 12000, tempC: -20, volts: 3.9, speedKn: 40, gpsValid: true }, '08');
    const sqls: string[] = [];
    const app = createApp({
      upstream: async (sql) => {
        sqls.push(sql);
        if (sql.startsWith('SELECT toUnixTimestamp(time), rx_sign, frequency, tx_loc')) return { data: [[T0, 'DL1AAA', 14097062, 'JN58']] };
        return { data: [[T0 + 120, 'DL1AAA', 14097063, m.call, m.grid4, m.powerDbm]] };
      },
    });
    expect((await get(app, '/api/balloon?call=KR4OGH&band=14&id13=zz&days=1')).status).toBe(400);
    expect((await get(app, '/api/balloon?call=KR4OGH&band=14&days=30')).status).toBe(400);
    expect((await get(app, "/api/balloon?call='%3B--&band=14&days=1")).status).toBe(400);
    expect(sqls).toHaveLength(0);
    const r = await get(app, '/api/balloon?call=kr4ogh&band=14&id13=08&days=1');
    const body = await r.json();
    expect(body.fixes).toHaveLength(1);
    expect(body.fixes[0]).toMatchObject({ altitudeM: 12000, grid6: 'JN58km' });
    expect((await get(app, '/api/balloon?call=KR4OGH&band=14&id13=08&days=1')).headers.get('x-cache')).toBe('HIT');
    expect(sqls).toHaveLength(2);
  });
  describe('balloon date ranges and channels', () => {
    const NOW = Date.parse('2026-12-04T10:00:00Z');
    const T0 = Date.parse('2025-11-10T00:00:00Z') / 1000 + 120; // minute 2: the start minute of channel 7 on 20m
    const m = encodeBasic({ grid56: 'KM', altitudeM: 12000, tempC: -20, volts: 3.9, speedKn: 40, gpsValid: true }, '00');
    const mock = (t: () => number = () => NOW) => {
      const sqls: string[] = [];
      const app = createApp({
        now: t,
        upstream: async (sql) => {
          sqls.push(sql);
          if (sql.startsWith('SELECT toUnixTimestamp(time), rx_sign, frequency, tx_loc')) return { data: [[T0, 'DL1AAA', 14097062, 'JN58']] };
          return { data: [[T0 + 120, 'DL1AAA', 14097063, m.call, m.grid4, m.powerDbm]] };
        },
      });
      return { app, sqls };
    };
    const link = '/api/balloon?call=KM4VXF&band=14&channel=7&from=2025-11-08&to=2025-11-22';

    it('decodes the example flight with the channel minute and an absolute date range', async () => {
      const { app, sqls } = mock();
      const body = await (await get(app, link)).json();
      expect(body).toMatchObject({ channel: 7, from: '2025-11-08', to: '2025-11-22', startMinute: 2 });
      expect(body.fixes).toHaveLength(1);
      expect(sqls[0]).toContain("time BETWEEN '2025-11-08 00:00:00' AND '2025-11-22 23:59:59'");
      expect(sqls[0]).toContain('toMinute(time) % 10 = 2');
      expect(sqls[1]).toContain("match(tx_sign, '^0[0-9A-Z]0[A-Z]{3}$')");
    });
    it('rejects bad input before any upstream query', async () => {
      const { app, sqls } = mock();
      const bad = [
        'call=KM4VXF&band=14&channel=7&from=2025-11-22&to=2025-11-08', // from after to
        'call=KM4VXF&band=14&channel=7&from=2026-12-01&to=2026-12-05', // to in the future
        'call=KM4VXF&band=14&from=2007-12-30&to=2008-01-02', // before the data starts
        'call=KM4VXF&band=14&from=2025-11-01&to=2025-11-08', // 8 days without a channel
        'call=KM4VXF&band=14&channel=7&from=2024-11-30&to=2025-11-30', // 366 days with a channel
        'call=KM4VXF&band=14&channel=600&from=2025-11-08&to=2025-11-09',
        'call=KM4VXF&band=14&channel=7&id13=06&from=2025-11-08&to=2025-11-09', // channel 7 is id13 00
        'call=KM4VXF&band=14&channel=7e1&from=2025-11-08&to=2025-11-09',
        "call=KM4VXF&band=14&from=2025-11-08'%3B--&to=2025-11-09",
        'call=KM4VXF&band=14&from=2025-02-30&to=2025-03-02',
        'call=KM4VXF&band=14&to=2025-11-09', // To without From
        'call=KM4VXF&band=2&channel=7&from=2025-11-08&to=2025-11-09',
      ];
      for (const [i, q] of bad.entries()) expect((await get(app, `/api/balloon?${q}`, `9.9.9.${i}`)).status, q).toBe(400);
      expect(sqls).toHaveLength(0);
      // The same range is fine for a channel and up to 365 days, and without a channel up to 7.
      expect((await get(app, '/api/balloon?call=KM4VXF&band=14&channel=7&from=2025-11-01&to=2025-11-30', '8.8.8.1')).status).toBe(200);
      expect((await get(app, '/api/balloon?call=KM4VXF&band=14&from=2025-11-02&to=2025-11-08', '8.8.8.2')).status).toBe(200);
      expect((await get(app, '/api/balloon?call=KM4VXF&band=14&channel=7&from=2024-12-01&to=2025-11-30', '8.8.8.3')).status).toBe(200);
    });
    it('keeps the old days parameter working, and ignores it when dates are given', async () => {
      const { app, sqls } = mock();
      expect((await get(app, '/api/balloon?call=KM4VXF&band=14&id13=00&days=3')).status).toBe(200);
      expect(sqls[0]).toContain('time > now() - INTERVAL 3 DAY');
      await get(app, '/api/balloon?call=KM4VXF&band=14&channel=7&from=2025-11-08&to=2025-11-09&days=30');
      expect(sqls[2]).toContain("time BETWEEN '2025-11-08");
    });
    it('keys the cache by channel and dates', async () => {
      const { app, sqls } = mock();
      await get(app, link);
      await get(app, link);
      expect(sqls).toHaveLength(2); // second is a hit
      await get(app, link.replace('channel=7', 'channel=8'));
      await get(app, link.replace('to=2025-11-22', 'to=2025-11-21'));
      await get(app, '/api/balloon?call=KM4VXF&band=14&days=1');
      expect(sqls).toHaveLength(8); // four distinct keys, two queries each
    });
    it('keeps a settled range for a day and a recent one for 5 minutes', async () => {
      let t = NOW;
      const { app, sqls } = mock(() => t);
      const settled = '/api/balloon?call=KM4VXF&band=14&channel=7&from=2025-11-08&to=2025-11-22';
      const recent = '/api/balloon?call=KM4VXF&band=14&channel=7&from=2026-12-01&to=2026-12-04';
      await get(app, settled);
      await get(app, recent);
      t += 6 * 60_000;
      expect((await get(app, settled)).headers.get('x-cache')).toBe('HIT');
      expect((await get(app, recent)).headers.get('x-cache')).not.toBe('HIT'); // refreshed: it touches now
      t += 23 * 3600_000;
      expect((await get(app, settled)).headers.get('x-cache')).toBe('HIT');
      t += 2 * 3600_000;
      expect((await get(app, settled)).headers.get('x-cache')).not.toBe('HIT');
      expect(sqls.length).toBeGreaterThan(4);
    });
    it('refreshes a long range that touches now every 30 minutes, not 5', async () => {
      let t = NOW;
      const { app } = mock(() => t);
      const open = '/api/balloon?call=KM4VXF&band=14&channel=7&from=2026-01-01';
      await get(app, open);
      t += 6 * 60_000;
      expect((await get(app, open)).headers.get('x-cache')).toBe('HIT');
      t += 24 * 60_000; // exactly one poll period (15 cycles of 2 minutes) after the first request
      expect((await get(app, open)).headers.get('x-cache')).not.toBe('HIT');
    });
    it('expires a short open range before the next 10 minute poll', async () => {
      let t = NOW;
      const { app } = mock(() => t);
      const open = '/api/balloon?call=KM4VXF&band=14&channel=7&from=2026-12-01';
      await get(app, open);
      t += 10 * 60_000;
      expect((await get(app, open)).headers.get('x-cache')).not.toBe('HIT');
    });
    it('does not use up a long-range slot when the request is refused for another reason', async () => {
      let t = NOW;
      const { app, sqls } = mock(() => t);
      const year = (from: string) => `/api/balloon?call=KM4VXF&band=14&channel=7&from=${from}&to=2025-11-30`;
      // Seven misses a minute are allowed per client. After them the year searches are refused by the miss limit, not by the long limit.
      for (let i = 1; i <= 7; i++) expect((await get(app, `/api/balloon?call=KM4VXF&band=14&channel=7&from=2025-11-0${i}&to=2025-11-0${i}`, '6.6.6.6')).status).toBe(200);
      for (let i = 1; i <= 2; i++) expect((await get(app, year(`2024-12-0${i}`), '6.6.6.6')).status).toBe(429);
      expect(sqls).toHaveLength(14);
      t += 61_000; // the miss window is over, the 10 minute long window is not
      for (let i = 1; i <= 3; i++) expect((await get(app, year(`2024-12-0${i}`), '6.6.6.6')).status, String(i)).toBe(200); // all 3 slots are still free
      expect((await get(app, year('2024-12-04'), '6.6.6.6')).status).toBe(429);
    });
    it('limits long ranges per client, without draining the shared budget or touching short ranges', async () => {
      const { app, sqls } = mock();
      const year = (from: string) => `/api/balloon?call=KM4VXF&band=14&channel=7&from=${from}&to=2025-11-30`;
      for (const [i, from] of ['2024-12-01', '2024-12-02', '2024-12-03'].entries()) expect((await get(app, year(from), '7.7.7.7')).status, String(i)).toBe(200);
      expect((await get(app, year('2024-12-01'), '7.7.7.7')).headers.get('x-cache')).toBe('HIT'); // a hit does not count
      const r = await get(app, year('2024-12-04'), '7.7.7.7');
      expect(r.status).toBe(429);
      expect((await r.json()).error).toMatch(/3 every 10 minutes/);
      expect(sqls).toHaveLength(6);
      expect((await get(app, year('2024-12-04'), '7.7.7.8')).status).toBe(200); // another client
      expect((await get(app, '/api/balloon?call=KM4VXF&band=14&channel=7&from=2025-11-01&to=2025-11-30', '7.7.7.7')).status).toBe(200); // 30 days
      // Each year search costs the shared bucket 2 tokens, the same as a short one, so other lookups still pass.
      expect((await get(app, '/api/call?call=K1ABC&window=24h', '7.7.7.9')).status).toBe(200);
    });
  });
  it('station aggregate endpoint: exact totals, sanitized, cached', async () => {
    const sqls: string[] = [];
    const app = createApp({ upstream: async (sql) => (sqls.push(sql), { data: [[14, 3, 2, 4, 2, 2, 5000, 'VK', 6000, 'JA', 111, 'G', 222, 'DL']], totals: [0, 3, 2, 4, 2, 2, 5000, 'VK', 6000, 'JA', 111, 'G', 222, 'DL'] }) });
    expect((await get(app, '/api/stationagg?call=%27%3B&window=24h')).status).toBe(400);
    expect((await get(app, '/api/stationagg?call=K1ABC&window=15m')).status).toBe(400);
    const r = await get(app, '/api/stationagg?call=k1abc&window=24h');
    expect((await r.json()).total).toMatchObject({ heardMe: 3, iHeard: 2 });
    expect((await get(app, '/api/stationagg?call=K1ABC&window=24h')).headers.get('x-cache')).toBe('HIT');
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toContain("tx_sign = 'K1ABC'");
  });
  it('rate limits per IP', async () => {
    const app = createApp({ upstream: upstreamMock().fn, rateLimit: { max: 2, windowMs: 60000 } });
    expect((await get(app, '/api/stats?window=15m', 'a')).status).toBe(200);
    expect((await get(app, '/api/stats?window=15m', 'a')).status).toBe(200);
    const blocked = await get(app, '/api/stats?window=15m', 'a');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect((await get(app, '/api/stats?window=15m', 'b')).status).toBe(200);
  });
});

describe('semaphore', () => {
  it('never runs more than max tasks at once', async () => {
    const run = createSemaphore(2);
    let active = 0;
    let peak = 0;
    const task = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    };
    await Promise.all(Array.from({ length: 6 }, () => run(task)));
    expect(peak).toBe(2);
  });
});
