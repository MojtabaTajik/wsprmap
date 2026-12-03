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
import { parseId13, trackBalloon, validateBalloon, type BalloonParams } from '../src/balloon';
import { SPOT_BUDGET } from '../src/config';
import { createBucket } from './bucket';
import { Cache, cycleExpiry } from './cache';
import { Overloaded } from './errors';
import { limitKey } from './ip';
import { createRateLimiter } from './ratelimit';
import { createSemaphore } from './semaphore';

export type Upstream = (sql: string, signal?: AbortSignal) => Promise<JsonCompact>;

export interface AppOptions {
  upstream: Upstream;
  /** Upstream calls allowed per minute for all cache misses together (default 30). */
  upstreamPerMinute?: number;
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
  /** Use this limiter (shared with other endpoints) instead of making one from `limit`. */
  limiter?: ReturnType<typeof createRateLimiter>;
  parse(q: URLSearchParams): P;
  key(p: P): string;
  expiry(p: P): (now: number) => number;
  load(p: P, ctx: Ctx, signal: AbortSignal): Promise<unknown>;
}

interface Ctx {
  upstream: Upstream;
  getStats(win: TimeWindow): Promise<ReturnType<typeof parseStats>>;
}

const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const DEFAULT_COOLDOWN_MS = 60000;

export function createApp(opts: AppOptions) {
  const now = opts.now ?? Date.now;
  const cache = new Cache({ now });
  const limit = createRateLimiter(opts.rateLimit?.max ?? 120, opts.rateLimit?.windowMs ?? 60000, now);
  const lookupLimit = createRateLimiter(20, 60000, now); // call, station and stationagg share one budget per client
  const cors = { 'access-control-allow-origin': opts.corsOrigin ?? '*', ...SECURITY_HEADERS };
  const bucket = createBucket(40, opts.upstreamPerMinute ?? 30, now);
  let cooldownUntil = 0;

  /**
   * Every upstream call goes through here: a global budget for cache misses, and a cooldown after WSPR.live
   * answered 429, during which we do not call it at all (callers get stale data or a 503).
   */
  const upstream: Upstream = async (sql, signal) => {
    const t = now();
    if (t < cooldownUntil) throw new ApiError('WSPR.live is rate limiting requests', 429, cooldownUntil - t);
    const wait = bucket.take();
    if (wait) throw new Overloaded('Too many uncached queries right now', wait);
    try {
      return await opts.upstream(sql, signal);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) cooldownUntil = now() + (err.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
      throw err;
    }
  };
  const ctx: Ctx = {
    upstream,
    getStats: (win) => stats.run(win),
  };

  const run = <P>(e: Endpoint<P>) => ({
    limiter: e.limiter ?? (e.limit ? createRateLimiter(e.limit.max, e.limit.windowMs, now) : undefined),
    run: async (p: P) => (await cache.get(e.key(p), e.expiry(p), (s) => e.load(p, ctx, s) as Promise<never>)).value,
    handle: async (q: URLSearchParams, signal?: AbortSignal) => {
      const p = e.parse(q);
      return cache.get(e.key(p), e.expiry(p), (s) => e.load(p, ctx, s), signal);
    },
  });

  const stats = run<TimeWindow>({
    parse: windowParam,
    key: (w) => `stats:${w.id}`,
    expiry: (w) => (t) => cycleExpiry(t, w.cycles),
    async load(w, _c, signal) {
      const ac = new AbortController();
      const both = AbortSignal.any([signal, ac.signal]);
      try {
        const [bands, series] = await Promise.all([upstream(bandsSql(w), both), upstream(seriesSql(w), both)]);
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
      const sql = buildSpotsSql(w.minutes, planSampling(s.bands, SPOT_BUDGET), Math.round(SPOT_BUDGET * 1.6));
      return (await upstream(sql, signal)).data.map(toSpot);
    },
  });

  const call = run<{ call: string; w: TimeWindow }>({
    limiter: lookupLimit,
    parse: (q) => ({ call: callParam(q), w: windowParam(q) }),
    key: (p) => `call:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    async load(p, _c, signal) {
      return (await upstream(callSpotsSql(p.call, p.w.minutes), signal)).data.map(toSpot).filter((s) => KNOWN_BANDS.has(s.band));
    },
  });

  const station = run<{ call: string; w: TimeWindow }>({
    limiter: lookupLimit,
    parse: (q) => ({ call: callParam(q), w: stationWindowParam(q) }),
    key: (p) => `station:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    async load(p, _c, signal) {
      return (await upstream(callSpotsSql(p.call, p.w.minutes, STATION_LIMIT), signal)).data.map(toSpot).filter((s) => KNOWN_BANDS.has(s.band));
    },
  });

  const stationAgg = run<{ call: string; w: TimeWindow }>({
    limiter: lookupLimit,
    parse: (q) => ({ call: callParam(q), w: stationWindowParam(q) }),
    key: (p) => `stationagg:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    load: async (p, _c, signal) => parseStationAgg(await upstream(stationAggSql(p.call, p.w.minutes), signal)),
  });

  const activity = run<null>({
    parse: () => null,
    key: () => 'activity',
    expiry: () => (t) => t + 10 * 60000,
    async load(_p, _c, signal) {
      return parseActivity(await upstream(activitySql(), signal));
    },
  });

  const heavy = createSemaphore(2, { maxWaiting: 10, waitMs: 15000 });
  const path = run<{ a: ReturnType<typeof parseBox> & object; b: ReturnType<typeof parseBox> & object }>({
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
    load: (p, _c, signal) => heavy(async () => parsePath(await upstream(pathSql(p.a, p.b), signal)), signal),
  });

  const balloon = run<BalloonParams>({
    limit: { max: 10, windowMs: 60000 },
    parse: (q) => {
      const p = validateBalloon(q.get('call') ?? '', Number(q.get('band')), parseId13(q.get('id13')), Number(q.get('days') ?? 1));
      if (!p) throw new BadRequest('Invalid balloon query. Use call, band (e.g. 14), optional id13 (e.g. 06 or Q6) and days (1, 3 or 7).');
      return p;
    },
    key: (p) => `balloon:${p.call}:${p.band}:${p.id13 ?? '-'}:${p.days}`,
    expiry: () => (t) => t + 5 * 60000,
    load: (p, _c, signal) => heavy(() => trackBalloon(p, (sql) => upstream(sql, signal)), signal),
  });

  const routes: Record<string, { limiter?: ReturnType<typeof createRateLimiter>; handle: (q: URLSearchParams, signal?: AbortSignal) => Promise<{ body: string; status: string; age: number }> }> = {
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
    if (url.pathname === '/api/health') return json({ ok: true }, 200, cors);

    const route = routes[url.pathname];
    if (!route) return json({ error: 'Not found' }, 404, cors);

    const key = limitKey(ip);
    const rl = limit(key);
    if (!rl.ok) return json({ error: 'Too many requests. Slow down a little.' }, 429, { ...cors, 'retry-after': String(rl.retryAfterSec) });

    const strict = route.limiter?.(key);
    if (strict && !strict.ok) return json({ error: 'Too many path queries. Try again in a moment.' }, 429, { ...cors, 'retry-after': String(strict.retryAfterSec) });

    try {
      const r = await route.handle(url.searchParams, req.signal);
      return new Response(r.body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...cors, 'x-cache': r.status, 'cache-control': 'public, max-age=20' } });
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: err.message }, 400, cors);
      if (err instanceof Overloaded) return json({ error: err.message }, 503, { ...cors, 'retry-after': String(err.retryAfterSec) });
      if (err instanceof ApiError && err.status === 429) {
        return json({ error: 'WSPR.live is rate limiting requests' }, 503, { ...cors, 'retry-after': String(Math.ceil((err.retryAfterMs ?? 60000) / 1000)) });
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
