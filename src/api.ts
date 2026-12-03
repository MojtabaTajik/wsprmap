import { KNOWN_BANDS } from './bands';
import { SPOT_BUDGET } from './config';

const ENDPOINT = 'https://db1.wspr.live/';
const TIMEOUT_MS = 30000;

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
  { id: '15m', label: '15m', minutes: 15, bucket: 2, cycles: 1 },
  { id: '1h', label: '1h', minutes: 60, bucket: 5, cycles: 1 },
  { id: '6h', label: '6h', minutes: 360, bucket: 30, cycles: 3 },
  { id: '24h', label: '24h', minutes: 1440, bucket: 120, cycles: 3 },
];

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
}

export interface BandStat {
  band: number;
  count: number;
  tx: number;
  rx: number;
  maxDist: number;
  maxTx: string;
  maxRx: string;
}

export interface WindowStats {
  total: BandStat;
  bands: BandStat[];
  series: number[];
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status?: number,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

interface JsonCompact {
  data: unknown[][];
  totals?: unknown[];
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const id = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });

/** Run a query against WSPR.live. Retries server errors and timeouts; rate limits are left to the caller's backoff. */
export async function query(sql: string, signal?: AbortSignal): Promise<JsonCompact> {
  const url = `${ENDPOINT}?query=${encodeURIComponent(`${sql} FORMAT JSONCompact`)}`;
  const delays = [1500, 4000];
  for (let attempt = 0; ; attempt++) {
    try {
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (res.ok) return (await res.json()) as JsonCompact;
      if (res.status === 429) {
        const secs = Number(res.headers.get('Retry-After'));
        throw new ApiError('WSPR.live is rate limiting requests', 429, Number.isFinite(secs) && secs > 0 ? secs * 1000 : undefined);
      }
      if (res.status < 500 || attempt >= delays.length) throw new ApiError(`WSPR.live returned HTTP ${res.status}`, res.status);
    } catch (err) {
      if (signal?.aborted || err instanceof ApiError) throw err;
      if (attempt >= delays.length) {
        const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
        throw new ApiError(timedOut ? 'WSPR.live took too long to answer' : 'Could not reach WSPR.live');
      }
    }
    await sleep(delays[attempt], signal);
  }
}

const since = (minutes: number) => `time > now() - INTERVAL ${Math.round(minutes)} MINUTE AND distance > 0`;

function toBandStat(r: unknown[]): BandStat {
  return {
    band: Number(r[0]),
    count: Number(r[1]),
    tx: Number(r[2]),
    rx: Number(r[3]),
    maxDist: Number(r[4]),
    maxTx: String(r[5] ?? ''),
    maxRx: String(r[6] ?? ''),
  };
}

export async function fetchStats(win: TimeWindow, signal?: AbortSignal): Promise<WindowStats> {
  const bandsSql = `SELECT band, count() AS c, uniq(tx_sign) AS tx, uniq(rx_sign) AS rx, max(distance) AS md,
    argMax(tx_sign, distance) AS mtx, argMax(rx_sign, distance) AS mrx
    FROM wspr.rx WHERE ${since(win.minutes)} GROUP BY band WITH TOTALS ORDER BY band`;
  const seriesSql = `SELECT toUnixTimestamp(toStartOfInterval(time, INTERVAL ${win.bucket} MINUTE)) AS t, count() AS c
    FROM wspr.rx WHERE ${since(win.minutes)} GROUP BY t ORDER BY t`;
  // If one query fails, cancel its sibling so a struggling server is not asked twice.
  const local = new AbortController();
  const linked = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
  let bands: JsonCompact;
  let series: JsonCompact;
  try {
    [bands, series] = await Promise.all([query(bandsSql, linked), query(seriesSql, linked)]);
  } catch (err) {
    local.abort();
    throw err;
  }
  const rows = bands.data.map(toBandStat);
  const total = bands.totals ? toBandStat([0, ...bands.totals.slice(1)]) : emptyStat();
  // The first bucket is cut off by the window start and the last is still filling.
  const counts = series.data.map((r) => Number(r[1]));
  return { total, bands: rows, series: counts.length > 4 ? counts.slice(1, -1) : counts };
}

function emptyStat(): BandStat {
  return { band: 0, count: 0, tx: 0, rx: 0, maxDist: 0, maxTx: '', maxRx: '' };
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
export function planSampling(
  bands: { band: number; count: number }[],
  target = SPOT_BUDGET,
): SamplePlan[] {
  const active = bands.filter((b) => b.count > 0);
  const weights = active.map((b) => Math.pow(b.count, 0.6));
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  return active.map((b, i) => {
    const share = Math.max(30, (weights[i] / sum) * target);
    return { band: b.band, mod: niceMod(Math.max(1, b.count / share)) };
  });
}

const COLS = `id, toUnixTimestamp(time), band, tx_sign, tx_loc, tx_lat, tx_lon, rx_sign, rx_loc, rx_lat, rx_lon, snr, power, distance`;

export function buildSpotsSql(minutes: number, plan: SamplePlan[], limit: number): string {
  const clauses = plan.map((p) => (p.mod === 1 ? `band = ${p.band}` : `(band = ${p.band} AND cityHash64(id) % ${p.mod} = 0)`));
  return `SELECT ${COLS} FROM wspr.rx WHERE ${since(minutes)} AND (${clauses.join(' OR ') || '0'}) ORDER BY time DESC LIMIT ${limit}`;
}

function toSpot(r: unknown[]): Spot {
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
  };
}

export async function fetchSpots(win: TimeWindow, plan: SamplePlan[], signal?: AbortSignal): Promise<Spot[]> {
  const res = await query(buildSpotsSql(win.minutes, plan, Math.round(SPOT_BUDGET * 1.6)), signal);
  return res.data.map(toSpot);
}

export function sanitizeCall(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9/]/g, '');
}

/** All spots (capped) where `call` transmitted or received inside the window. */
export async function fetchCallSpots(call: string, win: TimeWindow, signal?: AbortSignal): Promise<Spot[]> {
  const c = sanitizeCall(call);
  if (!c) return [];
  const sql = `SELECT ${COLS} FROM wspr.rx WHERE ${since(win.minutes)} AND (tx_sign = '${c}' OR rx_sign = '${c}') ORDER BY time DESC LIMIT 400`;
  return (await query(sql, signal)).data.map(toSpot).filter((s) => KNOWN_BANDS.has(s.band));
}
