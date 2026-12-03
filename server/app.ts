import { ApiError, type JsonCompact } from '../src/upstream';
import {
  activitySql,
  parseActivity,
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
import { Cache, cycleExpiry } from './cache';
import { createRateLimiter } from './ratelimit';
import { createSemaphore } from './semaphore';

export type Upstream = (sql: string, signal?: AbortSignal) => Promise<JsonCompact>;

export interface AppOptions {
  upstream: Upstream;
  now?: () => number;
  rateLimit?: { max: number; windowMs: number };
  corsOrigin?: string;
}

export class BadRequest extends Error {}

const boxKey = (b: { latMin: number; latMax: number; lonMin: number; lonMax: number }) => `${b.latMin},${b.latMax},${b.lonMin},${b.lonMax}`;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });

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
  parse(q: URLSearchParams): P;
  key(p: P): string;
  expiry(p: P): (now: number) => number;
  load(p: P, ctx: Ctx): Promise<unknown>;
}

interface Ctx {
  upstream: Upstream;
  getStats(win: TimeWindow): Promise<ReturnType<typeof parseStats>>;
}

export function createApp(opts: AppOptions) {
  const now = opts.now ?? Date.now;
  const cache = new Cache({ now });
  const limit = createRateLimiter(opts.rateLimit?.max ?? 120, opts.rateLimit?.windowMs ?? 60000, now);
  const cors = { 'access-control-allow-origin': opts.corsOrigin ?? '*' };

  const upstream: Upstream = (sql, signal) => opts.upstream(sql, signal);
  const ctx: Ctx = {
    upstream,
    getStats: (win) => stats.run(win),
  };

  const run = <P>(e: Endpoint<P>) => ({
    limiter: e.limit ? createRateLimiter(e.limit.max, e.limit.windowMs, now) : undefined,
    run: async (p: P) => (await cache.get(e.key(p), e.expiry(p), () => e.load(p, ctx) as Promise<never>)).value,
    handle: async (q: URLSearchParams) => {
      const p = e.parse(q);
      const r = await cache.get(e.key(p), e.expiry(p), () => e.load(p, ctx));
      return r;
    },
  });

  const stats = run<TimeWindow>({
    parse: windowParam,
    key: (w) => `stats:${w.id}`,
    expiry: (w) => (t) => cycleExpiry(t, w.cycles),
    async load(w) {
      const ac = new AbortController();
      try {
        const [bands, series] = await Promise.all([upstream(bandsSql(w), ac.signal), upstream(seriesSql(w), ac.signal)]);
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
    async load(w, c) {
      const s = await c.getStats(w);
      const sql = buildSpotsSql(w.minutes, planSampling(s.bands, SPOT_BUDGET), Math.round(SPOT_BUDGET * 1.6));
      return (await upstream(sql)).data.map(toSpot);
    },
  });

  const call = run<{ call: string; w: TimeWindow }>({
    parse: (q) => ({ call: callParam(q), w: windowParam(q) }),
    key: (p) => `call:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    async load(p) {
      return (await upstream(callSpotsSql(p.call, p.w.minutes))).data.map(toSpot).filter((s) => KNOWN_BANDS.has(s.band));
    },
  });

  const station = run<{ call: string; w: TimeWindow }>({
    parse: (q) => ({ call: callParam(q), w: stationWindowParam(q) }),
    key: (p) => `station:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    async load(p) {
      return (await upstream(callSpotsSql(p.call, p.w.minutes, STATION_LIMIT))).data.map(toSpot).filter((s) => KNOWN_BANDS.has(s.band));
    },
  });

  const stationAgg = run<{ call: string; w: TimeWindow }>({
    parse: (q) => ({ call: callParam(q), w: stationWindowParam(q) }),
    key: (p) => `stationagg:${p.call}:${p.w.id}`,
    expiry: (p) => (t) => cycleExpiry(t, p.w.cycles),
    load: async (p) => parseStationAgg(await upstream(stationAggSql(p.call, p.w.minutes))),
  });

  const activity = run<null>({
    parse: () => null,
    key: () => 'activity',
    expiry: () => (t) => t + 10 * 60000,
    async load() {
      return parseActivity(await upstream(activitySql()));
    },
  });

  const heavy = createSemaphore(2);
  const path = run<{ a: ReturnType<typeof parseBox> & object; b: ReturnType<typeof parseBox> & object }>({
    limit: { max: 10, windowMs: 60000 },
    parse: (q) => {
      const a = parseBox(q.get('a'));
      const b = parseBox(q.get('b'));
      if (!a || !b) throw new BadRequest('Invalid region. Use a=latMin,latMax,lonMin,lonMax and the same for b.');
      return { a, b };
    },
    key: (p) => `path:${boxKey(p.a)}|${boxKey(p.b)}`,
    expiry: () => (t) => t + 60 * 60000,
    load: (p) => heavy(async () => parsePath(await upstream(pathSql(p.a, p.b)))),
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
    load: (p) => heavy(() => trackBalloon(p, upstream)),
  });

  const routes: Record<string, { limiter?: ReturnType<typeof createRateLimiter>; handle: (q: URLSearchParams) => Promise<{ value: unknown; status: string; age: number }> }> = {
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
    if (url.pathname === '/api/health') return json({ ok: true, cached: cache.size }, 200, cors);

    const route = routes[url.pathname];
    if (!route) return json({ error: 'Not found' }, 404, cors);

    const rl = limit(ip);
    if (!rl.ok) return json({ error: 'Too many requests. Slow down a little.' }, 429, { ...cors, 'retry-after': String(rl.retryAfterSec) });

    const strict = route.limiter?.(ip);
    if (strict && !strict.ok) return json({ error: 'Too many path queries. Try again in a moment.' }, 429, { ...cors, 'retry-after': String(strict.retryAfterSec) });

    try {
      const r = await route.handle(url.searchParams);
      return json(r.value, 200, { ...cors, 'x-cache': r.status, 'cache-control': 'public, max-age=20' });
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: err.message }, 400, cors);
      if (err instanceof ApiError && err.status === 429) {
        return json({ error: 'WSPR.live is rate limiting requests' }, 503, { ...cors, 'retry-after': String(Math.ceil((err.retryAfterMs ?? 60000) / 1000)) });
      }
      const msg = err instanceof ApiError ? err.message : 'Upstream error';
      return json({ error: msg }, 502, cors);
    }
  }

  return { handle, cache };
}
