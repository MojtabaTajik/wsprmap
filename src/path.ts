import { PATH_DAYS, type Box, type PathRow } from './sql';

export interface Region {
  label: string;
  short?: string;
  box: Box;
}

const reg = (label: string, latMin: number, latMax: number, lonMin: number, lonMax: number, short?: string): Region => ({ label, short, box: { latMin, latMax, lonMin, lonMax } });

export const REGIONS = {
  EU: reg('Europe', 36, 62, -10, 30, 'EU'),
  JA: reg('Japan', 24, 46, 122, 146, 'JA'),
  NA: reg('North America', 25, 55, -125, -65, 'NA'),
  OC: reg('Oceania', -48, -10, 110, 180, 'OC'),
  SA: reg('South America', -55, 12, -80, -35, 'SA'),
} as const;

export const PRESETS: { label: string; a: Region; b: Region }[] = [
  { label: 'EU ↔ JA', a: REGIONS.EU, b: REGIONS.JA },
  { label: 'NA ↔ EU', a: REGIONS.NA, b: REGIONS.EU },
  { label: 'NA ↔ JA', a: REGIONS.NA, b: REGIONS.JA },
  { label: 'EU ↔ OC', a: REGIONS.EU, b: REGIONS.OC },
  { label: 'NA ↔ OC', a: REGIONS.NA, b: REGIONS.OC },
];

const LETTERS = 'ABCDEFGHIJKLMNOPQR';

/** Maidenhead prefix (2 = field, 4 = square) containing a point. */
export function locatorPrefix(lat: number, lon: number, len: 2 | 4 = 2): string {
  const lo = Math.min(359.999, Math.max(0, lon + 180));
  const la = Math.min(179.999, Math.max(0, lat + 90));
  let s = LETTERS[Math.floor(lo / 20)] + LETTERS[Math.floor(la / 10)];
  if (len === 4) s += `${Math.floor((lo % 20) / 2)}${Math.floor(la % 10)}`;
  return s;
}

/** Box covered by a 2 or 4 character Maidenhead prefix, or null if it is not one. */
export function boxFromLocator(text: string): Region | null {
  const t = text.trim().toUpperCase();
  const m = /^([A-R])([A-R])(?:(\d)(\d))?$/.exec(t);
  if (!m) return null;
  const lon0 = (m[1].charCodeAt(0) - 65) * 20 - 180;
  const lat0 = (m[2].charCodeAt(0) - 65) * 10 - 90;
  if (m[3] === undefined) return reg(t, lat0, lat0 + 10, lon0, lon0 + 20);
  const lon = lon0 + Number(m[3]) * 2;
  const lat = lat0 + Number(m[4]);
  return reg(t, lat, lat + 1, lon, lon + 2);
}

export type PathDir = 'ab' | 'ba' | 'both';
export type Metric = 'count' | 'snr';

export interface Cell {
  n: number;
  /** Median SNR (count-weighted mean of the two directions when both are shown). */
  med: number;
  /** Distinct transmitters (summed over the directions shown). */
  tx: number;
  /** 0..1 */
  intensity: number;
}
export interface GridRow {
  band: number;
  cells: (Cell | null)[];
}
export interface Grid {
  rows: GridRow[];
  total: number;
}

export const MIN_SNR_SAMPLES = 3;

export function buildGrid(rows: PathRow[], dir: PathDir, metric: Metric): Grid {
  const acc = new Map<number, ({ n: number; sum: number; tx: number } | null)[]>();
  let total = 0;
  for (const r of rows) {
    if (dir === 'ab' && r.dir !== 0) continue;
    if (dir === 'ba' && r.dir !== 1) continue;
    const line = acc.get(r.band) ?? new Array(24).fill(null);
    const c = line[r.hour] ?? { n: 0, sum: 0, tx: 0 };
    c.n += r.n;
    c.tx += r.tx;
    c.sum += r.med * r.n;
    line[r.hour] = c;
    acc.set(r.band, line);
    total += r.n;
  }
  let maxN = 1;
  for (const line of acc.values()) for (const c of line) if (c) maxN = Math.max(maxN, c.n);
  const out: GridRow[] = [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([band, line]) => ({
      band,
      cells: line.map((c) => {
        if (!c) return null;
        const med = c.sum / c.n;
        if (metric === 'snr') {
          if (c.n < MIN_SNR_SAMPLES) return null;
          return { n: c.n, med, tx: c.tx, intensity: Math.min(1, Math.max(0.08, (med + 30) / 30)) };
        }
        return { n: c.n, med, tx: c.tx, intensity: Math.max(0.08, Math.log1p(c.n) / Math.log1p(maxN)) };
      }),
    }));
  return { rows: out, total };
}

/**
 * One sky-blue hue, dark to bright. Lightness alone carries the value, so it reads in greyscale and for
 * color-vision deficiency, and it never reuses the band colors (those name bands, not intensity).
 */
export function cellColor(intensity: number): string {
  const k = Math.min(1, Math.max(0, intensity));
  return `hsl(205 ${Math.round(55 + 30 * k)}% ${Math.round(14 + 58 * k)}%)`;
}

/** Text that stays readable on a cell of this intensity. */
export const cellInk = (intensity: number) => (14 + 58 * Math.min(1, Math.max(0, intensity)) > 48 ? '#05070d' : '#e9edf7');

export const pathDays = PATH_DAYS;
