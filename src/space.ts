// Space weather from NOAA SWPC public JSON (CORS enabled, so the browser fetches it directly).
import { proxyGet, usingProxy } from './api';
import { query } from './upstream';
import { activitySql, parseActivity, type Activity } from './sql';

const SWPC = 'https://services.swpc.noaa.gov';

export interface Sfi {
  flux: number;
  /** Observation time, ms. */
  at: number;
  mean90: number | null;
}
export interface KpPoint {
  /** Start of the 3-hour interval, ms. */
  at: number;
  kp: number;
}
export interface SpaceData {
  sfi: Sfi | null;
  kpNow: number | null;
  /** Time of the latest 1-minute Kp estimate, ms. */
  kpAt: number | null;
  kp: KpPoint[];
  activity: Activity | null;
  fetchedAt: number;
}

const tagMs = (tag: unknown) => Date.parse(`${String(tag)}Z`); // SWPC times are UTC without a zone suffix

/** Newest 10.7 cm flux reading. The file lists 2800 MHz rows, newest first. */
export function parseSfi(json: unknown): Sfi | null {
  if (!Array.isArray(json)) return null;
  let best: Sfi | null = null;
  for (const r of json as Record<string, unknown>[]) {
    const flux = Number(r.flux);
    const at = tagMs(r.time_tag);
    if (!Number.isFinite(flux) || flux <= 0 || !Number.isFinite(at)) continue;
    if (!best || at > best.at) {
      const m = Number(r.ninety_day_mean);
      best = { flux, at, mean90: Number.isFinite(m) && m > 0 ? m : null };
    }
  }
  return best;
}

/** 3-hourly planetary Kp (products/noaa-planetary-k-index.json). */
export function parseKp3h(json: unknown): KpPoint[] {
  if (!Array.isArray(json)) return [];
  return (json as Record<string, unknown>[])
    .map((r) => ({ at: tagMs(r.time_tag), kp: Number(r.Kp) }))
    .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.kp))
    .sort((a, b) => a.at - b.at);
}

/** Latest 1-minute estimated Kp (json/planetary_k_index_1m.json). */
export function parseKpNow(json: unknown): number | null {
  if (!Array.isArray(json) || !json.length) return null;
  const last = json[json.length - 1] as Record<string, unknown>;
  const kp = Number(last.estimated_kp);
  return Number.isFinite(kp) ? kp : null;
}

export function parseKpNowAt(json: unknown): number | null {
  if (!Array.isArray(json) || !json.length) return null;
  const at = tagMs((json[json.length - 1] as Record<string, unknown>).time_tag);
  return Number.isFinite(at) ? at : null;
}

export interface KpLevel {
  label: string;
  color: string;
}

/** NOAA G-scale starts at Kp 5 (G1). Below that: quiet, unsettled, active. */
export function kpLevel(kp: number): KpLevel {
  // Grey, amber, red: a scale of its own, so it is not mistaken for the band colors.
  if (kp < 3) return { label: 'Quiet', color: '#b3bbcd' };
  if (kp < 4) return { label: 'Unsettled', color: '#f5c04d' };
  if (kp < 5) return { label: 'Active', color: '#f5c04d' };
  if (kp < 6) return { label: 'G1 storm', color: '#ff8a4c' };
  if (kp < 7) return { label: 'G2 storm', color: '#ff8a4c' };
  if (kp < 8) return { label: 'G3 storm', color: '#ff5470' };
  return { label: 'G4+ storm', color: '#ff5470' };
}

export const xFor = (t: number, t0: number, t1: number, width: number) => Math.min(width, Math.max(0, ((t - t0) / (t1 - t0)) * width));

/** Kp bars clipped to the [t0, t1] window, in plot coordinates. */
export function kpBars(points: KpPoint[], t0: number, t1: number, width: number): { x: number; w: number; kp: number; at: number }[] {
  const H3 = 3 * 3600000;
  return points
    .filter((p) => p.at + H3 > t0 && p.at < t1)
    .map((p) => {
      const x = xFor(p.at, t0, t1, width);
      const x2 = xFor(p.at + H3, t0, t1, width);
      return { x, w: Math.max(0, x2 - x), kp: p.kp, at: p.at };
    });
}

/** Sparkline points for hourly counts, positioned by bucket centre on the same time axis. */
export function activityPoints(a: Activity, t0: number, t1: number, width: number, height: number): [number, number][] {
  const max = Math.max(...a.counts, 1);
  return a.start.map((s, i) => [xFor(s * 1000 + 1800000, t0, t1, width), height - (a.counts[i] / max) * height] as [number, number]);
}

async function getJson(path: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(`${SWPC}${path}`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`SWPC HTTP ${res.status}`);
  return res.json();
}

/** Each part fails on its own, so a missing NOAA file does not hide the rest. */
export async function fetchSpace(signal?: AbortSignal): Promise<SpaceData> {
  const activity = usingProxy
    ? proxyGet<Activity>('/api/activity', {}, signal)
    : query(activitySql(), signal).then(parseActivity);
  const [sfi, kp3, kp1, act] = await Promise.allSettled([
    getJson('/json/f107_cm_flux.json', signal),
    getJson('/products/noaa-planetary-k-index.json', signal),
    getJson('/json/planetary_k_index_1m.json', signal),
    activity,
  ]);
  const val = <T>(r: PromiseSettledResult<T>) => (r.status === 'fulfilled' ? r.value : null);
  return {
    sfi: parseSfi(val(sfi)),
    kp: parseKp3h(val(kp3)),
    kpNow: parseKpNow(val(kp1)),
    kpAt: parseKpNowAt(val(kp1)),
    activity: val(act),
    fetchedAt: Date.now(),
  };
}
