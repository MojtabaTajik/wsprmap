import type { Spot, StationAgg, StationAggRow } from './sql';

export type Direction = 'both' | 'heardMe' | 'iHeard';

/** Spots where `call` was the transmitter (heard me) or the receiver (I heard). */
export function filterByDirection(spots: Spot[], call: string, dir: Direction): Spot[] {
  if (dir === 'heardMe') return spots.filter((s) => s.tx === call);
  if (dir === 'iHeard') return spots.filter((s) => s.rx === call);
  return spots.filter((s) => s.tx === call || s.rx === call);
}

export interface StationSummary {
  spots: number;
  /** Distinct other stations. */
  unique: number;
  best: Spot | null;
  lastHeard: Spot | null;
  bands: { band: number; count: number }[];
}

export const otherEnd = (s: Spot, call: string) => (s.tx === call ? s.rx : s.tx);

export function summarize(spots: Spot[], call: string): StationSummary {
  const others = new Set<string>();
  const bands = new Map<number, number>();
  let best: Spot | null = null;
  let last: Spot | null = null;
  for (const s of spots) {
    others.add(otherEnd(s, call));
    bands.set(s.band, (bands.get(s.band) ?? 0) + 1);
    if (!best || s.dist > best.dist) best = s;
    if (!last || s.t > last.t) last = s;
  }
  return {
    spots: spots.length,
    unique: others.size,
    best,
    lastHeard: last,
    bands: [...bands].map(([band, count]) => ({ band, count })).sort((a, b) => b.count - a.count),
  };
}

export function ownPosition(spots: Spot[], call: string): { lat: number; lon: number; loc: string } | null {
  for (const s of spots) {
    if (s.tx === call) return { lat: s.txLat, lon: s.txLon, loc: s.txLoc };
    if (s.rx === call) return { lat: s.rxLat, lon: s.rxLon, loc: s.rxLoc };
  }
  return null;
}

export interface PolarPoint {
  bearing: number; // degrees clockwise from north, as seen from the station
  dist: number;
  band: number;
  snr: number;
  heardMe: boolean;
}

export function polarPoints(spots: Spot[], call: string): PolarPoint[] {
  return spots
    .filter((s) => Number.isFinite(s.az) && Number.isFinite(s.rxAz))
    .map((s) => {
      const heardMe = s.tx === call;
      return { bearing: heardMe ? s.az : s.rxAz, dist: s.dist, band: s.band, snr: s.snr, heardMe };
    });
}

/** Distance rings (km) ending at the first ring that covers `maxDist`. At most 4. */
export function ringDistances(maxDist: number): number[] {
  const cands = [500, 1000, 2500, 5000, 10000, 15000, 20000];
  const idx = cands.findIndex((c) => c >= maxDist);
  const end = idx < 0 ? cands.length - 1 : idx;
  return cands.slice(Math.max(0, end - 3), end + 1);
}

/** Radius in pixels for a distance. Square-root scale gives nearby paths room. */
export function polarRadius(dist: number, maxKm: number, radius: number): number {
  return radius * Math.sqrt(Math.min(1, Math.max(0, dist / maxKm)));
}

export function polarXY(bearing: number, dist: number, maxKm: number, radius: number, cx: number, cy: number): [number, number] {
  const r = polarRadius(dist, maxKm, radius);
  const a = (bearing * Math.PI) / 180;
  return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}

/** Count points per compass sector. Sector 0 is centred on north. */
export function sectorCounts(points: { bearing: number }[], n = 16): number[] {
  const out = new Array<number>(n).fill(0);
  const w = 360 / n;
  for (const p of points) {
    const b = ((p.bearing % 360) + 360) % 360;
    out[Math.floor(((b + w / 2) % 360) / w)]++;
  }
  return out;
}

const KEY = 'skywave.callsign';
export function loadCall(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): string {
  try {
    return storage?.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}
export function saveCall(call: string, storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = safeStorage()) {
  try {
    if (call) storage?.setItem(KEY, call);
    else storage?.removeItem(KEY);
  } catch {
    /* private mode: the call just is not remembered */
  }
}
function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** What the station card shows. Built from exact totals when we have them, else from the capped sample. */
export interface StationView {
  spots: number;
  unique: number;
  best: { dist: number; other: string } | null;
  last: { t: number; other: string } | null;
  bands: { band: number; count: number }[];
  exact: boolean;
}

export function viewFromSample(spots: Spot[], call: string): StationView {
  const s = summarize(spots, call);
  return {
    spots: s.spots,
    unique: s.unique,
    best: s.best ? { dist: s.best.dist, other: otherEnd(s.best, call) } : null,
    last: s.lastHeard ? { t: s.lastHeard.t, other: otherEnd(s.lastHeard, call) } : null,
    bands: s.bands,
    exact: false,
  };
}

const countFor = (r: StationAggRow, dir: Direction) => (dir === 'heardMe' ? r.heardMe : dir === 'iHeard' ? r.iHeard : r.heardMe + r.iHeard);

export function viewFromAgg(agg: StationAgg, dir: Direction): StationView {
  const t = agg.total;
  const cands = dir === 'heardMe' ? [t.bestMe] : dir === 'iHeard' ? [t.bestI] : [t.bestMe, t.bestI];
  const best = cands.filter((c) => c.dist > 0).sort((a, b) => b.dist - a.dist)[0] ?? null;
  const lasts = dir === 'heardMe' ? [t.lastMe] : dir === 'iHeard' ? [t.lastI] : [t.lastMe, t.lastI];
  const last = lasts.filter((c) => c.t > 0).sort((a, b) => b.t - a.t)[0] ?? null;
  return {
    spots: countFor(t, dir),
    unique: dir === 'heardMe' ? t.uniqHeardMe : dir === 'iHeard' ? t.uniqIHeard : t.uniq,
    best,
    last,
    bands: agg.bands.map((b) => ({ band: b.band, count: countFor(b, dir) })).filter((b) => b.count > 0).sort((a, b) => b.count - a.count),
    exact: true,
  };
}
