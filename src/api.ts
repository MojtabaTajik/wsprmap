// Client data layer. It talks to the cache proxy in /server (same origin in a production build) or queries
// WSPR.live directly from the browser (npm run dev). See apimode.ts.
import { query, ApiError } from './upstream';
import { resolveApiMode } from './apimode';
import { trackBalloon, type BalloonParams, type BalloonResult } from './balloon';
import { KNOWN_BANDS } from './bands';
import { SPOT_BUDGET } from './config';
import {
  bandsSql,
  buildSpotsSql,
  callSpotsSql,
  STATION_LIMIT,
  parseBox,
  boxParam,
  parsePath,
  pathSql,
  parseStats,
  planSampling,
  sanitizeCall,
  seriesSql,
  stationAggSql,
  parseStationAgg,
  toSpot,
  type Box,
  type PathRow,
  type StationAgg,
  type Spot,
  type TimeWindow,
  type WindowStats,
} from './sql';

export { ApiError } from './upstream';
export { sanitizeCall, WINDOWS } from './sql';
export type { Spot, TimeWindow, WindowStats, BandStat } from './sql';

const mode = resolveApiMode(import.meta.env.VITE_API_BASE as string | undefined, import.meta.env.PROD);
const BASE = mode.base;
export const usingProxy = mode.proxy;

/** GET a JSON endpoint on the proxy. */
export async function proxyGet<T>(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const url = `${BASE}${path}?${new URLSearchParams(params)}`;
  const timeout = AbortSignal.timeout(35000);
  let res: Response;
  try {
    res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError('Could not reach the WSPR Map server');
  }
  if (res.ok) return (await res.json()) as T;
  const secs = Number(res.headers.get('Retry-After'));
  const retryAfterMs = Number.isFinite(secs) && secs > 0 ? secs * 1000 : undefined;
  let msg = `Server returned HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: string };
    if (typeof body.error === 'string') msg = body.error;
  } catch {
    /* keep default */
  }
  throw new ApiError(msg, res.status, retryAfterMs);
}

export async function fetchStats(win: TimeWindow, signal?: AbortSignal): Promise<WindowStats> {
  if (usingProxy) return proxyGet('/api/stats', { window: win.id }, signal);
  // If one query fails, cancel its sibling so a struggling server is not asked twice.
  const local = new AbortController();
  const linked = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
  try {
    const [bands, series] = await Promise.all([query(bandsSql(win), linked), query(seriesSql(win), linked)]);
    return parseStats(bands, series);
  } catch (err) {
    local.abort();
    throw err;
  }
}

export async function fetchSpots(win: TimeWindow, bands: { band: number; count: number }[], signal?: AbortSignal): Promise<Spot[]> {
  if (usingProxy) return proxyGet('/api/spots', { window: win.id }, signal);
  const sql = buildSpotsSql(win.minutes, planSampling(bands), Math.round(SPOT_BUDGET * 1.6));
  return (await query(sql, signal)).data.map(toSpot);
}

/** All spots (capped) where `call` transmitted or received inside the window. */
export async function fetchCallSpots(call: string, win: TimeWindow, signal?: AbortSignal): Promise<Spot[]> {
  const c = sanitizeCall(call);
  if (!c) return [];
  const spots = usingProxy
    ? await proxyGet<Spot[]>('/api/call', { call: c, window: win.id }, signal)
    : (await query(callSpotsSql(c, win.minutes), signal)).data.map(toSpot);
  return spots.filter((s) => KNOWN_BANDS.has(s.band));
}

/** Every spot (capped) of one station over a station window. Used by My station. */
export async function fetchStationSpots(call: string, win: TimeWindow, signal?: AbortSignal): Promise<Spot[]> {
  const c = sanitizeCall(call);
  if (!c) return [];
  const spots = usingProxy
    ? await proxyGet<Spot[]>('/api/station', { call: c, window: win.id }, signal)
    : (await query(callSpotsSql(c, win.minutes, STATION_LIMIT), signal)).data.map(toSpot);
  return spots.filter((s) => KNOWN_BANDS.has(s.band));
}

/** Exact totals for a callsign. Returns null when the query fails, so the card can fall back to the sample. */
export async function fetchStationAgg(call: string, win: TimeWindow, signal?: AbortSignal): Promise<StationAgg | null> {
  const c = sanitizeCall(call);
  if (!c) return null;
  try {
    return usingProxy
      ? await proxyGet<StationAgg>('/api/stationagg', { call: c, window: win.id }, signal)
      : parseStationAgg(await query(stationAggSql(c, win.minutes), signal));
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

const pathCache = new Map<string, { at: number; rows: PathRow[] }>();

/** Band x hour x direction aggregate between two regions over 30 days. Cached for 10 minutes in the page. */
export async function fetchPath(a: Box, b: Box, signal?: AbortSignal): Promise<PathRow[]> {
  const key = `${boxParam(a)}|${boxParam(b)}`;
  const hit = pathCache.get(key);
  if (hit && Date.now() - hit.at < 600000) return hit.rows;
  const ra = parseBox(boxParam(a));
  const rb = parseBox(boxParam(b));
  if (!ra || !rb) throw new ApiError('That region is not valid');
  const rows = usingProxy
    ? await proxyGet<PathRow[]>('/api/path', { a: boxParam(ra), b: boxParam(rb) }, signal)
    : parsePath(await query(pathSql(ra, rb), signal, { retries: [], timeoutMs: 60000 }));
  pathCache.set(key, { at: Date.now(), rows });
  return rows;
}

/** Decoded pico balloon track. The proxy does the two queries and the decoding; direct mode does it here. */
export async function fetchBalloon(p: BalloonParams, signal?: AbortSignal): Promise<BalloonResult> {
  if (usingProxy) {
    return proxyGet('/api/balloon', { call: p.call, band: String(p.band), id13: p.id13 ?? '', days: String(p.days) }, signal);
  }
  return trackBalloon(p, (sql) => query(sql, signal, { retries: [], timeoutMs: 60000 }));
}
