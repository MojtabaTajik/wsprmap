// Pico balloon telemetry over WSPR (QRP Labs U4B / Traquito "Basic Telemetry").
//
// Sources: qrp-labs.com/u4b/u4bdecoding.html, qrp-labs.com/flights/s4.html (original encoding),
// traquito.github.io/pro/telemetry/basic and /channels (current field table and test vector).
//
// A flight sends a normal WSPR message (callsign, 4-char grid, power) in its start minute and, two
// minutes later, a telemetry message whose callsign, grid and power fields carry packed data.
import { KNOWN_BANDS } from './bands';
import { distanceKm } from './geo';
import { sanitizeCall, isPlausibleCall } from './sql';

/** Legal WSPR power levels in dBm. The telemetry power field is an index into this list (base 19). */
export const POWERS = [0, 3, 7, 10, 13, 17, 20, 23, 27, 30, 33, 37, 40, 43, 47, 50, 53, 57, 60];

const ALT_STEPS = 1068; // 0..21,340 m in 20 m steps
const SUBSQUARES = 576; // 24 x 24

export interface Telemetry {
  grid56: string; // letters A-X
  altitudeM: number;
  tempC: number;
  volts: number;
  speedKn: number;
  gpsValid: boolean;
}

export type DecodeResult = { ok: true; t: Telemetry } | { ok: false; reason: 'format' | 'range' | 'extended' };

const b36 = (c: string) => (c >= '0' && c <= '9' ? c.charCodeAt(0) - 48 : c.charCodeAt(0) - 55);
const b26 = (c: string) => c.charCodeAt(0) - 65;
const ch36 = (n: number) => (n < 10 ? String.fromCharCode(48 + n) : String.fromCharCode(55 + n));
const ch26 = (n: number) => String.fromCharCode(65 + n);

/**
 * Decode a Basic Telemetry message. `call` is the 6-character telemetry callsign (characters 1 and 3 are
 * the channel id13 and carry no data), `grid4` and `powerDbm` are the message's locator and power fields.
 */
export function decodeBasic(call: string, grid4: string, powerDbm: number): DecodeResult {
  if (!/^[01Q][0-9A-Z][0-9][A-Z]{3}$/.test(call) || !/^[A-R]{2}[0-9]{2}$/.test(grid4)) return { ok: false, reason: 'format' };
  const pIdx = POWERS.indexOf(powerDbm);
  if (pIdx < 0) return { ok: false, reason: 'format' };

  // Callsign characters 2, 4, 5, 6 hold grid5, grid6 and altitude.
  const n1 = ((b36(call[1]) * 26 + b26(call[3])) * 26 + b26(call[4])) * 26 + b26(call[5]);
  const sub = Math.floor(n1 / ALT_STEPS);
  if (sub >= SUBSQUARES) return { ok: false, reason: 'range' };
  const altIdx = n1 % ALT_STEPS;

  // Grid and power hold temperature, voltage, speed, GPS validity and the header type.
  let n2 = (((b26(grid4[0]) * 18 + b26(grid4[1])) * 10 + Number(grid4[2])) * 10 + Number(grid4[3])) * 19 + pIdx;
  const hdr = n2 % 2;
  n2 = Math.floor(n2 / 2);
  const gps = n2 % 2;
  n2 = Math.floor(n2 / 2);
  const speedIdx = n2 % 42;
  n2 = Math.floor(n2 / 42);
  const voltIdx = n2 % 40;
  const tempIdx = Math.floor(n2 / 40);
  if (hdr !== 1) return { ok: false, reason: 'extended' }; // HdrTelemetryType 1 = standard
  if (tempIdx >= 90) return { ok: false, reason: 'range' };

  // Voltage: index 0..39 is 2.0 V + 0.05 V steps, and Traquito reads it in the 3.0-4.95 V window.
  let volts = 2 + voltIdx * 0.05;
  if (volts < 3) volts += 2;

  return {
    ok: true,
    t: {
      grid56: ch26(Math.floor(sub / 24)) + ch26(sub % 24),
      altitudeM: altIdx * 20,
      tempC: tempIdx - 50,
      volts: Math.round(volts * 100) / 100,
      speedKn: speedIdx * 2,
      gpsValid: gps === 1,
    },
  };
}

/** Inverse of decodeBasic. Used to test the decoder against the published example. */
export function encodeBasic(t: Telemetry, id13: string): { call: string; grid4: string; powerDbm: number } {
  const sub = b26(t.grid56[0]) * 24 + b26(t.grid56[1]);
  const n1 = sub * ALT_STEPS + Math.round(t.altitudeM / 20);
  const c = [n1 % 26, Math.floor(n1 / 26) % 26, Math.floor(n1 / 676) % 26, Math.floor(n1 / 17576)];
  const call = `${id13[0]}${ch36(c[3])}${id13[1]}${ch26(c[2])}${ch26(c[1])}${ch26(c[0])}`;
  let voltIdx = Math.round((t.volts - 2) / 0.05) % 40;
  if (voltIdx < 0) voltIdx += 40;
  const n2 = 1 + 2 * ((t.gpsValid ? 1 : 0) + 2 * (t.speedKn / 2 + 42 * (voltIdx + 40 * (t.tempC + 50))));
  const pIdx = n2 % 19;
  let g = Math.floor(n2 / 19);
  const g4 = g % 10;
  g = Math.floor(g / 10);
  const g3 = g % 10;
  g = Math.floor(g / 10);
  const g2 = g % 18;
  const g1 = Math.floor(g / 18);
  return { call, grid4: `${ch26(g1)}${ch26(g2)}${g3}${g4}`, powerDbm: POWERS[pIdx] };
}

/** Centre of a 6-character Maidenhead locator built from a 4-character grid plus two subsquare letters. */
export function gridToLatLon(grid4: string, grid56: string): { lat: number; lon: number } {
  const lon = (b26(grid4[0]) * 20 + Number(grid4[2]) * 2 + b26(grid56[0]) / 12 + 1 / 24) - 180;
  const lat = (b26(grid4[1]) * 10 + Number(grid4[3]) + b26(grid56[1]) / 24 + 1 / 48) - 90;
  return { lat, lon };
}

// ---- Matching regular messages to telemetry messages ----

export interface RegularSpot {
  t: number; // slot start, unix seconds
  rx: string;
  freq: number; // Hz as reported by this receiver
  grid4: string;
}

export interface TeleSpot {
  t: number;
  rx: string;
  freq: number;
  call: string;
  grid4: string;
  power: number;
}

export interface Fix extends Telemetry {
  t: number;
  lat: number;
  lon: number;
  grid6: string;
  /** Channel id (callsign characters 1 and 3 of the telemetry message). */
  id13: string;
  /** Receivers whose regular and telemetry reports matched on frequency. */
  reporters: number;
}

export interface FixResult {
  fixes: Fix[];
  /** Slots with a regular message but no matching telemetry (position known only to a 4-character grid). */
  partialSlots: number;
  /** Slots with telemetry but no regular message to anchor the position. */
  telemetryOnlySlots: number;
}

export const MAX_FREQ_DIFF_HZ = 12;

/**
 * Pair each regular slot with the telemetry slot two minutes later. A telemetry message belongs to the
 * flight when some receiver reported both at nearly the same frequency ("fingerprinting"): receiver
 * calibration errors are the same for both, so the difference stays small even when the absolute
 * frequency is off. The telemetry message with the most such receivers wins the slot.
 */
export function buildFixes(regular: RegularSpot[], tele: TeleSpot[], maxDiff = MAX_FREQ_DIFF_HZ): FixResult {
  const regBySlot = new Map<number, RegularSpot[]>();
  for (const r of regular) (regBySlot.get(r.t) ?? regBySlot.set(r.t, []).get(r.t)!).push(r);
  const teleBySlot = new Map<number, TeleSpot[]>();
  for (const x of tele) (teleBySlot.get(x.t) ?? teleBySlot.set(x.t, []).get(x.t)!).push(x);

  const fixes: Fix[] = [];
  let partial = 0;
  for (const [t, regs] of [...regBySlot].sort((a, b) => a[0] - b[0])) {
    const candidates = teleBySlot.get(t + 120) ?? [];
    const votes = new Map<string, { x: TeleSpot; rxs: Set<string> }>();
    for (const r of regs) {
      for (const x of candidates) {
        if (x.rx !== r.rx || Math.abs(x.freq - r.freq) > maxDiff) continue;
        const key = `${x.call}|${x.grid4}|${x.power}`;
        const v = votes.get(key) ?? votes.set(key, { x, rxs: new Set() }).get(key)!;
        v.rxs.add(r.rx);
      }
    }
    const ranked = [...votes.values()].sort((a, b) => b.rxs.size - a.rxs.size);
    let fix: Fix | null = null;
    for (const v of ranked) {
      const d = decodeBasic(v.x.call, v.x.grid4, v.x.power);
      if (!d.ok) continue;
      const grid4 = mostCommon(regs.map((r) => r.grid4));
      if (!/^[A-R]{2}[0-9]{2}$/.test(grid4)) continue;
      const pos = gridToLatLon(grid4, d.t.grid56);
      fix = { ...d.t, t, ...pos, grid6: grid4 + d.t.grid56.toLowerCase(), id13: v.x.call[0] + v.x.call[2], reporters: v.rxs.size };
      break;
    }
    if (fix) fixes.push(fix);
    else partial++;
  }
  let telemetryOnly = 0;
  for (const t of teleBySlot.keys()) if (!regBySlot.has(t - 120)) telemetryOnly++;
  return { fixes, partialSlots: partial, telemetryOnlySlots: telemetryOnly };
}

/** A pico balloon cannot move faster than this between fixes (the jet stream tops out near 400 km/h). */
export const MAX_SPEED_KMH = 700;

/**
 * Keep the fixes that belong to one flight: the dominant channel id, and a physically possible path.
 * Without this, a callsign that is not a balloon can match another flight's telemetry by chance.
 */
export function cleanFixes(fixes: Fix[]): Fix[] {
  if (!fixes.length) return fixes;
  const id = mostCommon(fixes.map((f) => f.id13));
  const same = fixes.filter((f) => f.id13 === id);
  const ok = (a: Fix, b: Fix) => {
    const hours = (b.t - a.t) / 3600;
    return hours >= 6 || distanceKm(a.lat, a.lon, b.lat, b.lon) / Math.max(hours, 1 / 60) <= MAX_SPEED_KMH;
  };
  // Longest chain in which every fix is reachable from the one before it. One bad fix, even the first,
  // is left out without taking the good track after it along. Ties go to the more recent chain.
  // Fixes 6 h or more apart are always consistent, so for those only the best chain so far matters (a running
  // maximum); only the fixes of the last 6 h need the speed check. That keeps this near-linear on 7 days of data.
  const len = new Array<number>(same.length).fill(1);
  const from = new Array<number>(same.length).fill(-1);
  let old = -1; // index of the longest chain among fixes at least 6 h older
  let ptr = 0;
  for (let i = 0; i < same.length; i++) {
    while (ptr < i && same[ptr].t <= same[i].t - 6 * 3600) {
      if (old < 0 || len[ptr] >= len[old]) old = ptr;
      ptr++;
    }
    if (old >= 0) (len[i] = len[old] + 1), (from[i] = old);
    for (let j = ptr; j < i; j++) if (len[j] + 1 >= len[i] && ok(same[j], same[i])) (len[i] = len[j] + 1), (from[i] = j);
  }
  let end = 0;
  for (let i = 1; i < same.length; i++) if (len[i] >= len[end]) end = i;
  const out: Fix[] = [];
  for (let i = end; i >= 0; i = from[i]) out.push(same[i]);
  return out.reverse();
}

function mostCommon(xs: string[]): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

// ---- Queries ----

export interface BalloonParams {
  call: string;
  band: number;
  /** Optional two-character channel id (first and third telemetry callsign characters), e.g. "06" or "Q6". */
  id13: string | null;
  days: number;
}

export const BALLOON_DAYS = [1, 3, 7];

export function parseId13(text: string | null | undefined): string | null | undefined {
  const t = (text ?? '').trim().toUpperCase();
  if (t === '') return null;
  return /^[01Q][0-9]$/.test(t) ? t : undefined; // undefined = invalid
}

export function validateBalloon(call: string, band: number, id13: string | null | undefined, days: number): BalloonParams | null {
  const c = sanitizeCall(call);
  if (!isPlausibleCall(c) || c.includes('/')) return null;
  if (!KNOWN_BANDS.has(band) || band < 1) return null;
  if (id13 === undefined) return null;
  if (!BALLOON_DAYS.includes(days)) return null;
  return { call: c, band, id13, days };
}

const intOr = (n: number, d: number) => (Number.isFinite(n) ? Math.round(n) : d);

/** Row limits of the two queries. Rows come back newest first, so a cut-off drops the oldest data. */
export const REGULAR_LIMIT = 20000;
export const TELE_LIMIT = 30000;
/** Telemetry is searched this far (Hz) either side of the regular message frequency. */
const LANE_HZ = 40;

export function regularSql(p: BalloonParams): string {
  return `SELECT toUnixTimestamp(time), rx_sign, frequency, tx_loc FROM wspr.rx WHERE time > now() - INTERVAL ${intOr(p.days, 1)} DAY AND band = ${intOr(p.band, 0)} AND tx_sign = '${sanitizeCall(p.call)}' ORDER BY time DESC LIMIT ${REGULAR_LIMIT}`;
}

/** Telemetry callsigns look like 1?3???: id13 letters at positions 1 and 3, so match on that pattern only. */
export function teleSql(p: BalloonParams, startMinute: number, freqLo: number, freqHi: number): string {
  const pat = p.id13 ? `^${p.id13[0]}[0-9A-Z]${p.id13[1]}[A-Z]{3}$` : '^[01Q][0-9A-Z][0-9][A-Z]{3}$';
  return `SELECT toUnixTimestamp(time), rx_sign, frequency, tx_sign, tx_loc, power FROM wspr.rx WHERE time > now() - INTERVAL ${intOr(p.days, 1)} DAY AND band = ${intOr(p.band, 0)} AND toMinute(time) % 10 = ${(intOr(startMinute, 0) + 2) % 10} AND frequency BETWEEN ${intOr(freqLo, 0)} AND ${intOr(freqHi, 0)} AND match(tx_sign, '${pat}') ORDER BY time DESC LIMIT ${TELE_LIMIT}`;
}

export interface BalloonResult {
  call: string;
  band: number;
  days: number;
  startMinute: number | null;
  freqHz: number | null;
  /** Distinct telemetry callsigns of the matched flight (same channel id) seen in the matched slots. */
  telemetryCalls: string[];
  regularSlots: number;
  partialSlots: number;
  /** Telemetry slots of the matched flight with no regular message before them. */
  telemetryOnlySlots: number;
  /** A query hit its row limit, so the oldest part of the period is missing. */
  truncated?: boolean;
  fixes: Fix[];
}

export type RunQuery = (sql: string) => Promise<{ data: unknown[][] }>;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Run the two queries, then match and decode. Shared by the browser (direct mode) and the proxy. */
export async function trackBalloon(p: BalloonParams, run: RunQuery): Promise<BalloonResult> {
  const empty: BalloonResult = { call: p.call, band: p.band, days: p.days, startMinute: null, freqHz: null, telemetryCalls: [], regularSlots: 0, partialSlots: 0, telemetryOnlySlots: 0, fixes: [] };
  const regRows = (await run(regularSql(p))).data;
  // Newest first from the database: put them back in time order.
  const reg = regRows.map((r) => ({ t: Number(r[0]), rx: String(r[1]), freq: Number(r[2]), grid4: String(r[3]).slice(0, 4) })).reverse();
  if (!reg.length) return empty;

  // The start minute is the 2-minute slot of the 10-minute cycle with the most DISTINCT transmit times. Counting
  // spots would let a callsign that is also heard from a home station, by many receivers, win the vote.
  const times: Set<number>[] = Array.from({ length: 5 }, () => new Set());
  for (const r of reg) times[Math.floor(r.t / 60 / 2) % 5].add(r.t);
  const startMinute = times.reduce((best, s, i) => (s.size > times[best].size ? i : best), 0) * 2;
  const inSlot = reg.filter((r) => Math.floor(r.t / 60) % 10 === startMinute);
  // One vote per transmit slot, not per spot: a home station on the same call and minute is heard by many receivers
  // in few slots. Median of the per-slot medians.
  const bySlot = new Map<number, number[]>();
  for (const r of inSlot) (bySlot.get(r.t) ?? bySlot.set(r.t, []).get(r.t)!).push(r.freq);
  const f = median([...bySlot.values()].map(median));
  // Spots far from that frequency belong to something else (the home station): out of the slots, the grid and the matching.
  const mineAll = inSlot.filter((r) => Math.abs(r.freq - f) <= LANE_HZ);

  const teleRows = (await run(teleSql(p, startMinute, f - LANE_HZ, f + LANE_HZ))).data;
  const teleAll = teleRows
    .map((r) => ({ t: Number(r[0]), rx: String(r[1]), freq: Number(r[2]), call: String(r[3]), grid4: String(r[4]), power: Number(r[5]) }))
    .reverse();
  // When a query hit its row limit it only reaches back to some time. Look at the span both cover, or older
  // slots would show up as "without telemetry" (or telemetry without a regular message) just because of the cut.
  const regCut = regRows.length >= REGULAR_LIMIT ? reg[0].t + 1 : -Infinity; // the oldest slot of a cut-off list may be incomplete
  const teleCut = teleRows.length >= TELE_LIMIT && teleAll.length ? teleAll[0].t - 120 + 1 : -Infinity;
  const from = Math.max(regCut, teleCut);
  const mine = mineAll.filter((r) => r.t >= from);
  const tele = teleAll.filter((x) => x.t - 120 >= from);
  const slots = new Set(mine.map((r) => r.t));
  const r = buildFixes(mine, tele);
  const fixes = cleanFixes(r.fixes);

  // Other balloons share the lane when no channel id was given: count only the flight that matched.
  const flightId = p.id13 ?? (fixes.length ? fixes[0].id13 : null);
  const own = flightId ? tele.filter((x) => x.call[0] + x.call[2] === flightId) : [];
  const calls = [...new Set(own.filter((x) => slots.has(x.t - 120)).map((x) => x.call))];
  const telemetryOnlySlots = new Set(own.filter((x) => !slots.has(x.t - 120)).map((x) => x.t)).size;
  return {
    ...empty,
    startMinute,
    freqHz: f,
    telemetryCalls: calls.slice(0, 8),
    regularSlots: slots.size,
    partialSlots: r.partialSlots,
    telemetryOnlySlots,
    truncated: regRows.length >= REGULAR_LIMIT || teleRows.length >= TELE_LIMIT,
    fixes,
  };
}

/** Ground speed in km/h from knots. */
export const knToKmh = (kn: number) => kn * 1.852;

/** Read back what was saved for the balloon form. Anything malformed is ignored. */
export function parseSavedBalloon(text: string | null): { call: string; band: number; id13: string | null } | null {
  if (!text) return null;
  try {
    const o = JSON.parse(text) as { call?: unknown; band?: unknown; id13?: unknown };
    const id13 = parseId13(typeof o.id13 === 'string' ? o.id13 : '');
    const p = validateBalloon(typeof o.call === 'string' ? o.call : '', Number(o.band), id13, 1);
    return p ? { call: p.call, band: p.band, id13: p.id13 } : null;
  } catch {
    return null;
  }
}
