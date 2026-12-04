import { ApiError, type JsonCompact } from '../src/upstream';
import {
  activitySql,
  parseActivity,
  boxesOverlap,
  parseBox,
  parsePath,
  pathSql,
  bandsSql,
  buildSpotsSql,
  callSpotsSql,
  isPlausibleCall,
  parseStats,
  planSampling,
  sanitizeCall,
  seriesSql,
  parseStationAgg,
  stationAggSql,
  STATION_LIMIT,
  stationWindowById,
  toSpot,
  windowById,
  type TimeWindow,
} from '../src/sql';
import { KNOWN_BANDS } from '../src/bands';
import { checkBalloon, isLongRange, isSettled, refreshMinutes, trackBalloon, type BalloonParams } from '../src/balloon';
import { SPOT_BUDGET } from '../src/config';
import { createBucket } from './bucket';
import { Cache, cycleExpiry } from './cache';
import { Overloaded, RateLimited } from './errors';
import { limitKey } from './ip';
import { createRateLimiter } from './ratelimit';
import { createSemaphore } from './semaphore';

export type Upstream = (sql: string, signal?: AbortSignal) => Promise<JsonCompact>;

export interface AppOptions {
  upstream: Upstream;
  /** Upstream calls per minute for user lookups (call, station, stationagg, path, balloon) together (default 30). */
  upstreamPerMinute?: number;
  /** Upstream calls per minute reserved for the shared feeds: stats, spots, activity (default 12). */
  feedPerMinute?: number;
  /** Diagnostic: /api/health also returns the client key derived for the caller. Leave off in normal operation. */
  debugClientIp?: boolean;
  /** Cache misses per minute one client may cause (default 7). */
  missesPerMinute?: number;
  now?: () => number;
  rateLimit?: { max: number; windowMs: number };
  corsOrigin?: string;
}

export class BadRequest extends Error {}

const boxKey = (b: { latMin: number; latMax: number; lonMin: number; lonMax: number }) => `${b.latMin},${b.latMax},${b.lonMin},${b.lonMax}`;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...headers } });

function windowParam(q: URLSearchParams): TimeWindow {
  const w = windowById(q.get('window') ?? '1h');
  if (!w) throw new BadRequest('Unknown window. Use 15m, 1h, 6h or 24h.');
  return w;
}

function stationWindowParam(q: URLSearchParams): TimeWindow {
  const w = stationWindowById(q.get('window') ?? '24h');
  if (!w) throw new BadRequest('Unknown window. Use 6h, 24h or 7d.');
  return w;
}

function callParam(q: URLSearchParams): string {
  const c = sanitizeCall(q.get('call') ?? '');
  if (!isPlausibleCall(c)) throw new BadRequest('Invalid callsign');
  return c;
}

interface Endpoint<P> {
  /** Stricter per-IP limit for expensive endpoints. */
  limit?: { max: number; windowMs: number };
  /** Cache misses count against the client's own allowance and the shared user bucket (not the feed bucket). */
  user?: boolean;
  /** Use this limiter (shared with other endpoints) instead of making one from `limit`. */
  limiter?: ReturnType<typeof createRateLimiter>;
  parse(q: URLSearchParams): P;
  key(p: P): string;
  expiry(p: P): (now: number) => number;
  load(p: P, ctx: Ctx, signal: AbortSignal): Promise<unknown>;
}

interface Ctx {
  /** Take `n` upstream calls from the budget of this request's pool, or throw. Call once before querying. `long` marks a long balloon range: it has its own per-client allowance, counted only when the request is otherwise allowed. */
  charge(n: number, long?: boolean): void;
  upstream: Upstream;
  getStats(win: TimeWindow): Promise<ReturnType<typeof parseStats>>;
}

const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const DEFAULT_COOLDOWN_MS = 60000;
const MAX_COOLDOWN_MS = 10 * 60000;

export function createApp(opts: AppOptions) {
  const now = opts.now ?? Date.now;
  const cache = new Cache({ now });
  const limit = createRateLimiter(opts.rateLimit?.max ?? 120, opts.rateLimit?.windowMs ?? 60000, now);
  const lookupLimit = createRateLimiter(20, 60000, now); // call, station and stationagg share one budget per client
  const cors = { 'access-control-allow-origin': opts.corsOrigin ?? '*', ...SECURITY_HEADERS };
  // Two pools, so a client that burns the user pool cannot starve the feeds every visitor needs.
  const feedBucket = createBucket(24, opts.feedPerMinute ?? 12, now);
  const userBucket = createBucket(40, opts.upstreamPerMinute ?? 30, now);
  const missLimit = createRateLimiter(opts.missesPerMinute ?? 7, 60000, now);
  // A long balloon range reads several GB upstream. The limit is per client so one visitor cannot drain the shared budget.
  const longLimit = createRateLimiter(3, 10 * 60000, now);
  const LONG_MSG = 'Long balloon searches are limited to 3 every 10 minutes. Try again shortly.';
  let cooldownUntil = 0;

  /** A call to WSPR.live. After it answered 429 we stop calling it for the time it asked (at most 10 min). */
  const upstream: Upstream = async (sql, signal) => {
    try {
      return await opts.upstream(sql, signal);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) cooldownUntil = now() + Math.min(err.retryAfterMs ?? DEFAULT_COOLDOWN_MS, MAX_COOLDOWN_MS);
      throw err;
    }
  };

  /** `who` is the client's limit key for user lookups, undefined for the shared feeds. Only cache misses get here. */
  const ctxFor = (who?: string): Ctx => ({
    charge(n, long = false) {
      const t = now();
      const longWho = long ? who : undefined;
      if (longWho !== undefined) {
        const l = longLimit.peek(longWho); // look first: a request refused below must not use up a long-range slot
        if (!l.ok) throw new RateLimited(LONG_MSG, l.retryAfterSec);
      }
      if (t < cooldownUntil) throw new ApiError('WSPR.live is rate limiting requests', 429, cooldownUntil - t);
      if (who !== undefined) {
        const m = missLimit(who);
        if (!m.ok) throw new RateLimited('Too many uncached lookups from you. Try again in a moment.', m.retryAfterSec);
      }
      const wait = (who === undefined ? feedBucket : userBucket).take(n);
      if (wait) throw new Overloaded('Too many uncached queries right now', wait);
      if (longWho !== undefined) longLimit(longWho);
    },
    upstream,
    getStats: (win) => stats.run(win),
  });

  const run = <P>(e: Endpoint<P>) => ({
    limiter: e.limiter ?? (e.limit ? createRateLimiter(e.limit.max, e.limit.windowMs, now) : undefined),
    run: async (p: P) => (await cache.get(e.key(p), e.expiry(p), (s) => e.load(p, ctxFor(), s) as Promise<never>)).value,
    handle: async (q: URLSearchParams, signal?: AbortSignal, who?: string) => {
      const p = e.parse(q);
      return cache.get(e.key(p), e.expiry(p), (s) => e.load(p, ctxFor(e.user ? who : undefined), s), signal);
    },
  });

  const stats = run<TimeWindow>({
    parse: windowParam,
    key: (w) => `stats:${w.id}`,
    expiry: (w) => (t) => cycleExpiry(t, w.cycles),
    async load(w, c, signal) {
      c.charge(2); // both queries or neither
      const ac = new AbortController();
      const both = AbortSignal.any([signal, ac.signal]);
      try {
        const [bands, series] = await Promise.all([c.upstream(bandsSql(w), both), c.upstream(seriesSql(w), both)]);
        return parseStats(bands, series);
      } catch (err) {
        ac.abort();
        throw err;
      }
    },
  });

  const spots = run<TimeWindow>({
    parse: windowParam,
    key: (w) => `spots:${w.id}`,
    expiry: (w) => (t) => cycleExpiry(t, w.cycles),
    async load(w, c, signal) {
      const s = await c.getStats(w);
      c.charge(1);
      const sql = buildSpotsSql(w.minutes, planSampling(s.bands, SPOT_BUDGET), Math.round(SPOT_BUDGET * 1.6));
      return (await c.upstream(sql, signal)).data.map(toSpot);
    },
  });

  const call = run<{ call: string; w: TimeWindow }>({
    user: true,
    limiter: lookupLimit,
    parse: (q) => ({ call: callParam(q), w: windowParam(q) }),
    key: (p) => `call:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    async load(p, c, signal) {
      c.charge(1);
      return (await c.upstream(callSpotsSql(p.call, p.w.minutes), signal)).data.map(toSpot).filter((s) => KNOWN_BANDS.has(s.band));
    },
  });

  const station = run<{ call: string; w: TimeWindow }>({
    user: true,
    limiter: lookupLimit,
    parse: (q) => ({ call: callParam(q), w: stationWindowParam(q) }),
    key: (p) => `station:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    async load(p, c, signal) {
      c.charge(1);
      return (await c.upstream(callSpotsSql(p.call, p.w.minutes, STATION_LIMIT), signal)).data.map(toSpot).filter((s) => KNOWN_BANDS.has(s.band));
    },
  });

  const stationAgg = run<{ call: string; w: TimeWindow }>({
    user: true,
    limiter: lookupLimit,
    parse: (q) => ({ call: callParam(q), w: stationWindowParam(q) }),
    key: (p) => `stationagg:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    async load(p, c, signal) {
      c.charge(1);
      return parseStationAgg(await c.upstream(stationAggSql(p.call, p.w.minutes), signal));
    },
  });

  const activity = run<null>({
    parse: () => null,
    key: () => 'activity',
    expiry: () => (t) => t + 10 * 60000,
    async load(_p, c, signal) {
      c.charge(1);
      return parseActivity(await c.upstream(activitySql(), signal));
    },
  });

  const heavy = createSemaphore(2, { maxWaiting: 10, waitMs: 15000 });
  const path = run<{ a: ReturnType<typeof parseBox> & object; b: ReturnType<typeof parseBox> & object }>({
    user: true,
    limit: { max: 10, windowMs: 60000 },
    parse: (q) => {
      const a = parseBox(q.get('a'));
      const b = parseBox(q.get('b'));
      if (!a || !b) throw new BadRequest('Invalid region. Use a=latMin,latMax,lonMin,lonMax and the same for b.');
      if (boxesOverlap(a, b)) throw new BadRequest('Regions A and B overlap. Choose two separate regions.');
      return { a, b };
    },
    key: (p) => `path:${boxKey(p.a)}|${boxKey(p.b)}`,
    expiry: () => (t) => t + 60 * 60000,
    load: (p, c, signal) =>
      heavy(async () => {
        c.charge(1); // after the wait for a slot, so a refused waiter costs nothing
        return parsePath(await c.upstream(pathSql(p.a, p.b), signal));
      }, signal),
  });

  const balloon = run<BalloonParams>({
    user: true,
    limit: { max: 10, windowMs: 60000 },
    parse: (q) => {
      // `days` is the old rolling-period parameter; it still works, and is ignored when from is given.
      const r = checkBalloon({ call: q.get('call') ?? '', band: Number(q.get('band')), id13: q.get('id13'), channel: q.get('channel'), from: q.get('from'), to: q.get('to'), days: Number(q.get('days') ?? 1) }, now());
      if (!r.ok) throw new BadRequest(r.error);
      return r.p;
    },
    key: (p) => `balloon:${p.call}:${p.band}:${p.channel ?? '-'}:${p.id13 ?? '-'}:${p.from ? `${p.from}..${p.to}` : p.days}`,
    // A range that ended more than 2 days ago cannot change any more: keep it for a day. Anything touching now expires 2 minutes before the page's next poll (3 minutes, or 28 for ranges over 30 days), so each poll gets fresh data.
    expiry: (p) => (t) => t + (isSettled(p, t) ? 24 * 3600000 : Math.max(1, refreshMinutes(p) - 2) * 60000),
    load: (p, c, signal) =>
      heavy(() => {
        c.charge(2, isLongRange(p)); // regular and telemetry query, after the wait for a slot
        return trackBalloon(p, (sql) => c.upstream(sql, signal));
      }, signal),
  });

  const routes: Record<string, { limiter?: ReturnType<typeof createRateLimiter>; handle: (q: URLSearchParams, signal?: AbortSignal, who?: string) => Promise<{ body: string; status: string; age: number }> }> = {
    '/api/stats': stats,
    '/api/spots': spots,
    '/api/call': call,
    '/api/station': station,
    '/api/stationagg': stationAgg,
    '/api/activity': activity,
    '/api/path': path,
    '/api/balloon': balloon,
  };

  async function handle(req: Request, ip: string): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
    if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405, cors);
    if (url.pathname === '/api/health') {
      if (!opts.debugClientIp) return json({ ok: true }, 200, cors);
      // Only what the caller itself sent and the key we derived from it, so confirming the setup leaks nothing.
      const h = req.headers;
      return json({ ok: true, client: { key: limitKey(ip), ip, 'x-real-ip': h.get('x-real-ip'), 'x-forwarded-for': h.get('x-forwarded-for') } }, 200, { ...cors, 'cache-control': 'no-store' });
    }

    const route = routes[url.pathname];
    if (!route) return json({ error: 'Not found' }, 404, cors);

    const key = limitKey(ip);
    const rl = limit(key);
    if (!rl.ok) return json({ error: 'Too many requests. Slow down a little.' }, 429, { ...cors, 'retry-after': String(rl.retryAfterSec) });

    const strict = route.limiter?.(key);
    if (strict && !strict.ok) return json({ error: 'Too many requests for this lookup. Try again in a moment.' }, 429, { ...cors, 'retry-after': String(strict.retryAfterSec) });

    try {
      const r = await route.handle(url.searchParams, req.signal, key);
      return new Response(r.body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...cors, 'x-cache': r.status, 'cache-control': 'public, max-age=20' } });
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: err.message }, 400, cors);
      if (err instanceof RateLimited) return json({ error: err.message }, 429, { ...cors, 'retry-after': String(err.retryAfterSec) });
      if (err instanceof Overloaded) return json({ error: err.message }, 503, { ...cors, 'retry-after': String(err.retryAfterSec) });
      if (err instanceof ApiError && err.status === 429) {
        return json({ error: 'WSPR.live is rate limiting requests' }, 503, { ...cors, 'retry-after': String(Math.ceil(Math.min(err.retryAfterMs ?? DEFAULT_COOLDOWN_MS, MAX_COOLDOWN_MS) / 1000)) });
      }
      const msg = err instanceof ApiError ? err.message : 'Upstream error';
      return json({ error: msg }, 502, cors);
    }
  }

  /** Call from a timer: drops stale cache entries and expired limiter windows. */
  function sweep() {
    cache.sweep();
    limit.sweep();
    lookupLimit.sweep();
    for (const r of Object.values(routes)) r.limiter?.sweep();
  }

  return { handle, cache, sweep };
}
