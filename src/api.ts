// Client data layer. With VITE_API_BASE set it talks to the cache proxy in /server;
// otherwise it queries WSPR.live directly from the browser.
import { query, ApiError } from './upstream';
import { KNOWN_BANDS } from './bands';
import { SPOT_BUDGET } from './config';
import {
  bandsSql,
  buildSpotsSql,
  callSpotsSql,
  STATION_LIMIT,
  parseStats,
  planSampling,
  sanitizeCall,
  seriesSql,
  toSpot,
  type Spot,
  type TimeWindow,
  type WindowStats,
} from './sql';

export { ApiError } from './upstream';
export { sanitizeCall, WINDOWS } from './sql';
export type { Spot, TimeWindow, WindowStats, BandStat } from './sql';

const BASE = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/+$/, '') || '';
export const usingProxy = BASE !== '';

/** GET a JSON endpoint on the proxy. */
export async function proxyGet<T>(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const url = `${BASE}${path}?${new URLSearchParams(params)}`;
  const timeout = AbortSignal.timeout(35000);
  let res: Response;
  try {
    res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError('Could not reach the Skywave server');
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
