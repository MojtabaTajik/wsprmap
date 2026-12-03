import type { Spot } from './sql';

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
