// Pure SQL builders and row parsers shared by the browser (direct mode) and the proxy server.
import { KNOWN_BANDS } from './bands';
import { SPOT_BUDGET } from './config';

export interface TimeWindow {
  id: string;
  label: string;
  minutes: number;
  /** Sparkline bucket size in minutes. */
  bucket: number;
  /** Poll every N WSPR cycles (2 min each). */
  cycles: number;
}

export const WINDOWS: TimeWindow[] = [
  { id: '15m', label: '15 min', minutes: 15, bucket: 2, cycles: 1 },
  { id: '1h', label: '1 h', minutes: 60, bucket: 5, cycles: 1 },
  { id: '6h', label: '6 h', minutes: 360, bucket: 30, cycles: 3 },
  { id: '24h', label: '24 h', minutes: 1440, bucket: 120, cycles: 3 },
];

/** Windows for single-station views. Longer than the live ones because one callsign is a small slice. */
export const STATION_WINDOWS: TimeWindow[] = [
  WINDOWS[2],
  WINDOWS[3],
  { id: '7d', label: '7 d', minutes: 10080, bucket: 720, cycles: 5 },
];

export function stationWindowById(id: string | null): TimeWindow | undefined {
  return STATION_WINDOWS.find((w) => w.id === id);
}

export const STATION_LIMIT = 3000;

export function windowById(id: string | null): TimeWindow | undefined {
  return WINDOWS.find((w) => w.id === id);
}

export interface Spot {
  id: number;
  t: number; // unix seconds
  band: number;
  tx: string;
  txLoc: string;
  txLat: number;
  txLon: number;
  rx: string;
  rxLoc: string;
  rxLat: number;
  rxLon: number;
  snr: number;
  power: number; // dBm
  dist: number; // km
  az: number; // bearing TX -> RX, degrees
  rxAz: number; // bearing RX -> TX, degrees
}

export interface BandStat {
  band: number;
  count: number;
  tx: number;
  rx: number;
  maxDist: number;
  maxTx: string;
  maxRx: string;
  /** Distinct transmitters with a path over 3,000 km (telemetry callsigns excluded). */
  dx: number;
}

export interface WindowStats {
  total: BandStat;
  bands: BandStat[];
  series: number[];
}

export const since = (minutes: number) => `time > now() - INTERVAL ${Math.round(minutes)} MINUTE AND distance > 0`;

function toBandStat(r: unknown[]): BandStat {
  return {
    band: Number(r[0]),
    count: Number(r[1]),
    tx: Number(r[2]),
    rx: Number(r[3]),
    maxDist: Number(r[4]),
    maxTx: String(r[5] ?? ''),
    maxRx: String(r[6] ?? ''),
    dx: Number(r[7] ?? 0),
  };
}

/**
 * Callsigns starting with 0, 1 or Q are pico balloon telemetry (or false decodes), not amateur callsigns.
 * They count as spots but must not set "longest path".
 */
export const REAL_TX = `NOT match(tx_sign, '^[01Q]')`;

/** Only bands we draw, so the WITH TOTALS row adds up to the rows listed. */
const KNOWN_BAND_LIST = [...KNOWN_BANDS].map((b) => Math.trunc(Number(b))).join(',');
export const KNOWN_BAND_SQL = `band IN (${KNOWN_BAND_LIST})`;

export function bandsSql(win: TimeWindow): string {
  return `SELECT band, count() AS c, uniq(tx_sign) AS tx, uniq(rx_sign) AS rx, maxIf(distance, ${REAL_TX}) AS md,
    argMaxIf(tx_sign, distance, ${REAL_TX}) AS mtx, argMaxIf(rx_sign, distance, ${REAL_TX}) AS mrx,
    uniqIf(tx_sign, distance > 3000 AND ${REAL_TX}) AS dx
    FROM wspr.rx WHERE ${since(win.minutes)} AND ${KNOWN_BAND_SQL} GROUP BY band WITH TOTALS ORDER BY band`;
}

export function seriesSql(win: TimeWindow): string {
  return `SELECT toUnixTimestamp(toStartOfInterval(time, INTERVAL ${win.bucket} MINUTE)) AS t, count() AS c
    FROM wspr.rx WHERE ${since(win.minutes)} GROUP BY t ORDER BY t`;
}

export function parseStats(bands: { data: unknown[][]; totals?: unknown[] }, series: { data: unknown[][] }): WindowStats {
  const rows = bands.data.map(toBandStat).filter((b) => KNOWN_BANDS.has(b.band));
  const total = bands.totals ? toBandStat([0, ...bands.totals.slice(1)]) : { band: 0, count: 0, tx: 0, rx: 0, maxDist: 0, maxTx: '', maxRx: '', dx: 0 };
  // The first bucket is cut off by the window start and the last is still filling.
  const counts = series.data.map((r) => Number(r[1]));
  return { total, bands: rows, series: counts.length > 4 ? counts.slice(1, -1) : counts };
}

/** Round up to a power of two. Samples for powers of two nest, so a step in mod keeps half the arcs. */
export function niceMod(x: number): number {
  return x <= 1 ? 1 : 2 ** Math.ceil(Math.log2(x));
}

export interface SamplePlan {
  band: number;
  mod: number;
}

/**
 * Split a spot budget across bands. Shares follow count^0.6 so quiet bands stay visible
 * next to 20m/40m, then each band is hash-sampled 1-in-`mod`.
 */
export function planSampling(bands: { band: number; count: number }[], target = SPOT_BUDGET): SamplePlan[] {
  const active = bands.filter((b) => b.count > 0);
  const weights = active.map((b) => Math.pow(b.count, 0.6));
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  return active.map((b, i) => {
    const share = Math.max(30, (weights[i] / sum) * target);
    return { band: b.band, mod: niceMod(Math.max(1, b.count / share)) };
  });
}

export const COLS = `id, toUnixTimestamp(time), band, tx_sign, tx_loc, tx_lat, tx_lon, rx_sign, rx_loc, rx_lat, rx_lon, snr, power, distance, azimuth, rx_azimuth`;

export function buildSpotsSql(minutes: number, plan: SamplePlan[], limit: number): string {
  const clauses = plan.map((p) => (p.mod === 1 ? `band = ${p.band}` : `(band = ${p.band} AND cityHash64(id) % ${p.mod} = 0)`));
  return `SELECT ${COLS} FROM wspr.rx WHERE ${since(minutes)} AND (${clauses.join(' OR ') || '0'}) ORDER BY time DESC LIMIT ${limit}`;
}

export function toSpot(r: unknown[]): Spot {
  return {
    id: Number(r[0]),
    t: Number(r[1]),
    band: Number(r[2]),
    tx: String(r[3]),
    txLoc: String(r[4]),
    txLat: Number(r[5]),
    txLon: Number(r[6]),
    rx: String(r[7]),
    rxLoc: String(r[8]),
    rxLat: Number(r[9]),
    rxLon: Number(r[10]),
    snr: Number(r[11]),
    power: Number(r[12]),
    dist: Number(r[13]),
    az: Number(r[14]),
    rxAz: Number(r[15]),
  };
}

/** Keep letters, digits and slash only. This is the single gate for user text going into SQL. */
export function sanitizeCall(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9/]/g, '');
}

/** A plausible amateur callsign: 3 to 12 characters with at least one digit and one letter. */
export function isPlausibleCall(call: string): boolean {
  return call.length >= 3 && call.length <= 12 && /\d/.test(call) && /[A-Z]/.test(call);
}

/** Spots (capped) where `call` transmitted or received inside the window. Sanitizes at the sink. */
export function callSpotsSql(call: string, minutes: number, limit = 400): string {
  const c = sanitizeCall(call);
  return `SELECT ${COLS} FROM wspr.rx WHERE ${since(minutes)} AND (tx_sign = '${c}' OR rx_sign = '${c}') ORDER BY time DESC LIMIT ${Math.round(limit)}`;
}

/** Spots per hour for the last 24 hours (time column only, so it is cheap). */
export const activitySql = () =>
  `SELECT toUnixTimestamp(toStartOfHour(time)) AS t, count() AS c FROM wspr.rx WHERE time > now() - INTERVAL 24 HOUR GROUP BY t ORDER BY t`;

export interface Activity {
  /** Hour start, unix seconds. */
  start: number[];
  counts: number[];
}

/** Drops the first (cut off) and last (still filling) hour. */
export function parseActivity(res: { data: unknown[][] }): Activity {
  const rows = res.data.map((r) => [Number(r[0]), Number(r[1])]);
  const trimmed = rows.length > 4 ? rows.slice(1, -1) : rows;
  return { start: trimmed.map((r) => r[0]), counts: trimmed.map((r) => r[1]) };
}

// ---- Path explorer ----

export interface Box {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, ''));

/** Longitude test. A box with lonMin > lonMax wraps across the antimeridian. */
function boxCond(p: 'tx' | 'rx', b: Box): string {
  const lon = b.lonMin <= b.lonMax ? `${p}_lon BETWEEN ${num(b.lonMin)} AND ${num(b.lonMax)}` : `(${p}_lon >= ${num(b.lonMin)} OR ${p}_lon <= ${num(b.lonMax)})`;
  return `(${p}_lat BETWEEN ${num(b.latMin)} AND ${num(b.latMax)} AND ${lon})`;
}

/**
 * True when the two regions share area. Regions that only touch along an edge or at a corner do not overlap:
 * adjacent locator squares (JN vs JO, FN31 vs FN32, FN31 vs FN42) are fine. Spot positions are locator centres and
 * box edges are whole degrees, so a touching edge cannot hold an ambiguous spot. A region with lonMin > lonMax
 * crosses the antimeridian; -180 and 180 are the same meridian, so regions on either side of it only touch.
 */
export function boxesOverlap(a: Box, b: Box): boolean {
  if (a.latMin >= b.latMax || b.latMin >= a.latMax) return false;
  const spans = (x: Box): [number, number][] => (x.lonMin < x.lonMax ? [[x.lonMin, x.lonMax]] : [[x.lonMin, 180], [-180, x.lonMax]]);
  return spans(a).some(([a0, a1]) => spans(b).some(([b0, b1]) => a0 < b1 && b0 < a1));
}

export const PATH_DAYS = 30;

/**
 * One aggregate over both directions: band x UTC hour x direction (0 = A to B, 1 = B to A).
 * Only numbers from `Box` reach the SQL, and they are validated by parseBox.
 */
export function pathSql(a: Box, b: Box, days = PATH_DAYS): string {
  return `SELECT band, toHour(time) AS h, if(${boxCond('tx', a)}, 0, 1) AS d, count() AS n, quantile(0.5)(snr) AS med, uniq(tx_sign) AS u
    FROM wspr.rx WHERE time > now() - INTERVAL ${Math.round(days)} DAY AND distance > 0
    AND ((${boxCond('tx', a)} AND ${boxCond('rx', b)}) OR (${boxCond('tx', b)} AND ${boxCond('rx', a)}))
    GROUP BY band, h, d ORDER BY band, h`;
}

export interface PathRow {
  band: number;
  hour: number;
  dir: 0 | 1;
  n: number;
  med: number;
  /** Distinct transmitters heard in this cell. */
  tx: number;
}

export function parsePath(res: { data: unknown[][] }): PathRow[] {
  return res.data
    .map((r) => ({ band: Number(r[0]), hour: Number(r[1]), dir: (Number(r[2]) ? 1 : 0) as 0 | 1, n: Number(r[3]), med: Number(r[4]), tx: Number(r[5] ?? 0) }))
    .filter((r) => KNOWN_BANDS.has(r.band) && r.hour >= 0 && r.hour < 24 && r.n > 0);
}

/** "latMin,latMax,lonMin,lonMax" as whole degrees (rounded, so the cache key space stays small). */
export function boxParam(b: Box): string {
  return [b.latMin, b.latMax, b.lonMin, b.lonMax].map(Math.round).join(',');
}

export function parseBox(text: string | null): Box | null {
  if (!text) return null;
  const parts = text.split(',');
  if (parts.length !== 4 || !parts.every((p) => /^-?\d{1,3}(\.\d+)?$/.test(p))) return null;
  const [latMin, latMax, lonMin, lonMax] = parts.map((p) => Math.round(Number(p)));
  if (![latMin, latMax].every((v) => v >= -90 && v <= 90) || ![lonMin, lonMax].every((v) => v >= -180 && v <= 180)) return null;
  if (latMin >= latMax) return null;
  if (lonMin === lonMax) return null;
  return { latMin, latMax, lonMin, lonMax };
}

// ---- Exact station totals ----

export interface StationAggRow {
  heardMe: number;
  iHeard: number;
  /** Distinct other stations, both directions. */
  uniq: number;
  uniqHeardMe: number;
  uniqIHeard: number;
  bestMe: { dist: number; other: string };
  bestI: { dist: number; other: string };
  lastMe: { t: number; other: string };
  lastI: { t: number; other: string };
}
export interface StationAgg {
  total: StationAggRow;
  bands: (StationAggRow & { band: number })[];
}

/** Exact per-band totals for one callsign. The spot list is capped, so numbers that must be right come from here. */
export function stationAggSql(call: string, minutes: number): string {
  const c = sanitizeCall(call);
  const tx = `tx_sign = '${c}'`;
  const rx = `rx_sign = '${c}'`;
  return `SELECT band, countIf(${tx}), countIf(${rx}), uniq(if(${tx}, rx_sign, tx_sign)), uniqIf(rx_sign, ${tx}), uniqIf(tx_sign, ${rx}),
    maxIf(distance, ${tx}), argMaxIf(rx_sign, distance, ${tx}), maxIf(distance, ${rx}), argMaxIf(tx_sign, distance, ${rx}),
    maxIf(toUnixTimestamp(time), ${tx}), argMaxIf(rx_sign, time, ${tx}), maxIf(toUnixTimestamp(time), ${rx}), argMaxIf(tx_sign, time, ${rx})
    FROM wspr.rx WHERE ${since(minutes)} AND (${tx} OR ${rx}) AND ${KNOWN_BAND_SQL} GROUP BY band WITH TOTALS ORDER BY band`;
}

function toAggRow(r: unknown[]): StationAggRow {
  return {
    heardMe: Number(r[1]),
    iHeard: Number(r[2]),
    uniq: Number(r[3]),
    uniqHeardMe: Number(r[4]),
    uniqIHeard: Number(r[5]),
    bestMe: { dist: Number(r[6]), other: String(r[7] ?? '') },
    bestI: { dist: Number(r[8]), other: String(r[9] ?? '') },
    lastMe: { t: Number(r[10]), other: String(r[11] ?? '') },
    lastI: { t: Number(r[12]), other: String(r[13] ?? '') },
  };
}

export function parseStationAgg(res: { data: unknown[][]; totals?: unknown[] }): StationAgg {
  const bands = res.data.filter((r) => KNOWN_BANDS.has(Number(r[0]))).map((r) => ({ band: Number(r[0]), ...toAggRow(r) }));
  const total = res.totals ? toAggRow([0, ...res.totals.slice(1)]) : toAggRow([0, ...new Array(13).fill(0)]);
  return { total, bands };
}
