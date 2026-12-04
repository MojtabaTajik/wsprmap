// Pico balloon telemetry over WSPR (QRP Labs U4B / Traquito "Basic Telemetry").
//
// Sources: qrp-labs.com/u4b/u4bdecoding.html, qrp-labs.com/flights/s4.html (original encoding),
// traquito.github.io/pro/telemetry/basic and /channels (current field table and test vector).
//
// A flight sends a normal WSPR message (callsign, 4-char grid, power) in its start minute and, two
// minutes later, a telemetry message whose callsign, grid and power fields carry packed data.
import { KNOWN_BANDS } from './bands';
import { channelDetails } from './channel';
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
  /** The temperature index was 90 or 91, beyond the 39 C top of the scale: `tempC` is then 40 and means "40 C or more". */
  tempCapped?: boolean;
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
  // The scale runs from -50 C (index 0) to 39 C (index 89). Grid and power can still carry 90 and 91; the position,
  // altitude and speed of such a message are valid, so keep the fix and flag the temperature.
  const tempCapped = tempIdx >= 90;

  // Voltage: index 0..39 is 2.0 V + 0.05 V steps, and Traquito reads it in the 3.0-4.95 V window.
  let volts = 2 + voltIdx * 0.05;
  if (volts < 3) volts += 2;

  return {
    ok: true,
    t: {
      grid56: ch26(Math.floor(sub / 24)) + ch26(sub % 24),
      altitudeM: altIdx * 20,
      tempC: tempCapped ? 40 : tempIdx - 50,
      volts: Math.round(volts * 100) / 100,
      speedKn: speedIdx * 2,
      gpsValid: gps === 1,
      ...(tempCapped ? { tempCapped: true } : {}),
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
  /** Accepted without a shared receiver: the only in-lane telemetry message of the slot with the flight's id13. */
  single?: true;
  /** No regular message was heard in this slot: the 4-character grid was taken from the nearest fix within 10 minutes. */
  anchored?: true;
}

export interface FixResult {
  fixes: Fix[];
  /** Slots with a regular message but no matching telemetry (position known only to a 4-character grid). */
  partialSlots: number;
  /** Slots with telemetry but no regular message to anchor the position. */
  telemetryOnlySlots: number;
}

export const MAX_FREQ_DIFF_HZ = 12;
/** A transmitter counts as "in the lane" when it is this close (Hz) to the lane centre, after the receiver's own error. */
const LANE_HZ = 40;
/**
 * Stricter test for telemetry accepted without a fingerprint. Lanes of one id13 and minute are only 40 Hz apart, so
 * the next lane's flight must not pass: the receiver needs its own offset (measured from a confirmed pair of this
 * flight) and the message must be within 20 Hz of the lane centre after that correction.
 */
const OWN_LANE_HZ = 20;

export interface BuildOptions {
  maxDiff?: number;
  /**
   * Set once the flight's id13 is known and `tele` holds only that id13. A slot with no shared receiver then accepts
   * the one in-lane telemetry message it has, from a receiver listed in `offsets` (its own frequency error against
   * `center`, measured on this flight). A receiver without an offset is never trusted for this.
   */
  lane?: { center: number; offsets: Map<string, number> };
}

const key = (x: TeleSpot) => `${x.call}|${x.grid4}|${x.power}`;

function toFix(t: number, regs: RegularSpot[], x: TeleSpot, reporters: number, single: boolean): Fix | null {
  const d = decodeBasic(x.call, x.grid4, x.power);
  if (!d.ok) return null;
  const grid4 = mostCommon(regs.map((r) => r.grid4));
  if (!/^[A-R]{2}[0-9]{2}$/.test(grid4)) return null;
  const pos = gridToLatLon(grid4, d.t.grid56);
  return { ...d.t, t, ...pos, grid6: grid4 + d.t.grid56.toLowerCase(), id13: x.call[0] + x.call[2], reporters, ...(single ? { single: true as const } : {}) };
}

/**
 * Pair each regular slot with the telemetry slot two minutes later. A telemetry message belongs to the
 * flight when some receiver reported both at nearly the same frequency ("fingerprinting"): receiver
 * calibration errors are the same for both, so the difference stays small even when the absolute
 * frequency is off. The telemetry message with the most such receivers wins the slot.
 */
export function buildFixes(regular: RegularSpot[], tele: TeleSpot[], opts: BuildOptions = {}): FixResult {
  const maxDiff = opts.maxDiff ?? MAX_FREQ_DIFF_HZ;
  const regBySlot = new Map<number, RegularSpot[]>();
  for (const r of regular) (regBySlot.get(r.t) ?? regBySlot.set(r.t, []).get(r.t)!).push(r);
  const teleBySlot = new Map<number, TeleSpot[]>();
  for (const x of tele) (teleBySlot.get(x.t) ?? teleBySlot.set(x.t, []).get(x.t)!).push(x);

  const fixes: Fix[] = [];
  let partial = 0;
  for (const [t, regs] of [...regBySlot].sort((a, b) => a[0] - b[0])) {
    const candidates = teleBySlot.get(t + 120) ?? [];
    const byRx = new Map<string, TeleSpot[]>();
    for (const x of candidates) (byRx.get(x.rx) ?? byRx.set(x.rx, []).get(x.rx)!).push(x);
    const votes = new Map<string, { x: TeleSpot; rxs: Set<string> }>();
    for (const r of regs) {
      for (const x of byRx.get(r.rx) ?? []) {
        if (Math.abs(x.freq - r.freq) > maxDiff) continue;
        const k = key(x);
        const v = votes.get(k) ?? votes.set(k, { x, rxs: new Set() }).get(k)!;
        v.rxs.add(r.rx);
      }
    }
    let fix: Fix | null = null;
    for (const v of [...votes.values()].sort((a, b) => b.rxs.size - a.rxs.size)) {
      fix = toFix(t, regs, v.x, v.rxs.size, false);
      if (fix) break;
    }
    if (!fix && opts.lane) {
      // No receiver heard both messages. With the id13 known, one decodable in-lane message is unambiguous.
      const { center, offsets } = opts.lane;
      const inLane = candidates.filter((x) => offsets.has(x.rx) && Math.abs(x.freq - center - offsets.get(x.rx)!) <= OWN_LANE_HZ && decodeBasic(x.call, x.grid4, x.power).ok);
      const keys = new Set(inLane.map(key));
      if (keys.size === 1) fix = toFix(t, regs, inLane[0], new Set(inLane.map((x) => x.rx)).size, true);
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
  // maximum); only the fixes of the last 6 h need the speed check. That keeps this near-linear on long ranges.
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


/** The 3 x 3 block of 4-character grids around `grid4` (itself first). Longitude wraps, latitude stops at the poles. */
export function gridBlock(grid4: string): string[] {
  const lonCell = (b26(grid4[0]) * 10 + Number(grid4[2]));
  const latCell = (b26(grid4[1]) * 10 + Number(grid4[3]));
  const out: string[] = [];
  for (const [dx, dy] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]]) {
    const x = (lonCell + dx + 180) % 180;
    const y = latCell + dy;
    if (y < 0 || y > 179) continue;
    out.push(`${ch26(Math.floor(x / 10))}${ch26(Math.floor(y / 10))}${x % 10}${y % 10}`);
  }
  return out;
}

/** An anchored position must be this close (km) to the fix it is anchored on, and under half the spacing of the candidate grids so only one grid can fit. */
const ANCHOR_MAX_KM = 45;
/** Grids are 1 degree (111 km) tall and 2 degrees wide, which is 222 km times cos(latitude) across. Stay under 80% of half of the smaller side. */
export const anchorLimitKm = (latDeg: number) => Math.min(ANCHOR_MAX_KM, 0.8 * Math.min(55.6, 111.2 * Math.cos((latDeg * Math.PI) / 180)));
const ANCHOR_WINDOW_S = 600;

/**
 * Telemetry heard without its regular message has the 6-character part of the position but not the 4-character grid.
 * Take the grid from the nearest fix of the same flight within 10 minutes: of the 3 x 3 grids around it, the one whose
 * position is nearest the fix, and only when that is within 45 km (a balloon moves less in 10 minutes, and grids are
 * more than 100 km apart, so no other grid can fit). One in-lane message per slot, from the known id13, is required.
 */
export function anchorTelemetryOnly(fixes: Fix[], tele: TeleSpot[], haveRegular: Set<number>, lane: { center: number; offsets: Map<string, number> }): Fix[] {
  if (!fixes.length) return [];
  const slots = new Map<number, TeleSpot[]>();
  for (const x of tele) if (!haveRegular.has(x.t - 120) && lane.offsets.has(x.rx) && Math.abs(x.freq - lane.center - lane.offsets.get(x.rx)!) <= OWN_LANE_HZ) (slots.get(x.t) ?? slots.set(x.t, []).get(x.t)!).push(x);
  const out: Fix[] = [];
  for (const [teleT, xs] of [...slots].sort((a, b) => a[0] - b[0])) {
    const t = teleT - 120;
    const msgs = new Map(xs.map((x) => [key(x), x] as const));
    if (msgs.size !== 1) continue;
    const x = xs[0];
    const d = decodeBasic(x.call, x.grid4, x.power);
    if (!d.ok) continue;
    let near = fixes[0];
    for (const f of fixes) if (Math.abs(f.t - t) < Math.abs(near.t - t)) near = f;
    const dt = Math.abs(near.t - t);
    if (dt > ANCHOR_WINDOW_S) continue;
    let best: { grid4: string; km: number; lat: number; lon: number } | null = null;
    for (const g of gridBlock(near.grid6.slice(0, 4).toUpperCase())) {
      const pos = gridToLatLon(g, d.t.grid56);
      const km = distanceKm(near.lat, near.lon, pos.lat, pos.lon);
      if (!best || km < best.km) best = { grid4: g, km, ...pos };
    }
    if (!best || best.km > Math.min(anchorLimitKm(near.lat), (MAX_SPEED_KMH * Math.max(dt, 60)) / 3600)) continue;
    out.push({ ...d.t, t, lat: best.lat, lon: best.lon, grid6: best.grid4 + d.t.grid56.toLowerCase(), id13: x.call[0] + x.call[2], reporters: new Set(xs.map((y) => y.rx)).size, anchored: true });
  }
  return out;
}

// ---- Parameters ----

export interface BalloonParams {
  call: string;
  band: number;
  /** Two-character channel id (first and third telemetry callsign characters), e.g. "06" or "Q6". Set from the channel when there is one. */
  id13: string | null;
  /** Channel number 0 to 599 on the band: gives the start minute, the lane and the id13. */
  channel: number | null;
  /** Rolling period ending now. Null when the range is given as dates. */
  days: number | null;
  /** Calendar days in UTC, both ends included (YYYY-MM-DD). Null when the period is rolling. */
  from: string | null;
  to: string | null;
}

export const BALLOON_DAYS = [1, 3, 7];
/** Longest date range: without a channel the queries are broad (all minutes, every telemetry callsign shape), with one they are narrow. */
export const MAX_RANGE_DAYS = 7;
export const MAX_RANGE_DAYS_CHANNEL = 365;
/** The first day WSPR.live has spots for (its oldest rows are from 2008). */
export const DATA_START = '2008-01-01';
/** A range that ended this long ago no longer changes (late uploads included). */
const SETTLE_MS = 48 * 3600 * 1000;
const DAY_MS = 86400000;

export function parseId13(text: string | null | undefined): string | null | undefined {
  const t = (text ?? '').trim().toUpperCase();
  if (t === '') return null;
  return /^[01Q][0-9]$/.test(t) ? t : undefined; // undefined = invalid
}

/** Channel number from text: null for empty, undefined for anything but a whole number from 0 to 599. */
export function parseChannel(text: string | null | undefined): number | null | undefined {
  const t = (text ?? '').trim();
  if (t === '') return null;
  if (!/^[0-9]{1,3}$/.test(t)) return undefined;
  const n = Number(t);
  return n <= 599 ? n : undefined;
}

/**
 * A calendar date from text: null for empty, undefined when invalid. Accepts YYYY-MM-DD, and a trailing time
 * (as in Traquito's dtGte links) is dropped.
 */
export function parseDate(text: string | null | undefined): string | null | undefined {
  const t = (text ?? '').trim();
  if (t === '') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?Z?)?$/.exec(t);
  if (!m) return undefined;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const iso = d.toISOString().slice(0, 10);
  return iso === `${m[1]}-${m[2]}-${m[3]}` ? iso : undefined; // rejects 2025-02-30 and the like
}

export interface BalloonInput {
  call: string;
  band: number;
  /** Text as typed or as found in a URL. Empty or absent means not given. */
  id13?: string | null;
  channel?: string | null;
  days?: number | null;
  from?: string | null;
  to?: string | null;
}

export type BalloonCheck = { ok: true; p: BalloonParams } | { ok: false; error: string };

const today = (now: number) => new Date(now).toISOString().slice(0, 10);
const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;

/** Check and normalise balloon parameters. Everything that reaches a query passes through here. */
export function checkBalloon(i: BalloonInput, now = Date.now()): BalloonCheck {
  const bad = (error: string): BalloonCheck => ({ ok: false, error });
  const id13 = parseId13(i.id13);
  const channel = parseChannel(i.channel);
  const from = parseDate(i.from);
  const toText = parseDate(i.to);
  const c = sanitizeCall(i.call);
  if (!isPlausibleCall(c) || c.includes('/')) return bad('Enter the flight callsign: 3 to 12 letters and digits, with at least one of each.');
  if (!KNOWN_BANDS.has(i.band) || i.band < 1) return bad('Unknown band.');
  if (id13 === undefined) return bad('The channel id is two characters: 0, 1 or Q, then a digit (for example 06 or Q6). Leave it empty if unsure.');
  if (channel === undefined) return bad('The channel is a whole number from 0 to 599.');
  if (from === undefined || toText === undefined) return bad('Dates are year-month-day, for example 2025-11-08.');
  let resolved = id13;
  if (channel !== null) {
    const d = channelDetails(i.band, channel);
    if (!d) return bad('That band has no channel map.');
    if (id13 !== null && id13 !== d.id13) return bad(`Channel ${channel} on this band uses channel id ${d.id13}, not ${id13}. Leave the channel id empty.`);
    resolved = d.id13;
  }
  const base = { call: c, band: i.band, id13: resolved, channel };
  if (from === null && toText === null) {
    const days = i.days ?? 1;
    if (!BALLOON_DAYS.includes(days)) return bad('Period must be 1, 3 or 7 days.');
    return { ok: true, p: { ...base, days, from: null, to: null } };
  }
  if (from === null) return bad('Give a From date as well as the To date.');
  const end = toText ?? today(now);
  const max = channel !== null ? MAX_RANGE_DAYS_CHANNEL : MAX_RANGE_DAYS;
  if (from < DATA_START) return bad(`WSPR.live has no spots before ${DATA_START}.`);
  if (end > today(now)) return bad('The To date is in the future (dates are UTC).');
  if (from > end) return bad('The From date is after the To date.');
  if (dayNumber(end) - dayNumber(from) + 1 > max) {
    return bad(channel !== null ? `With a channel the range can span up to ${max} days.` : `Without a channel the range can span up to ${max} days. Add the channel number to look further back (up to ${MAX_RANGE_DAYS_CHANNEL} days).`);
  }
  return { ok: true, p: { ...base, days: null, from, to: end } };
}

/** Null when the parameters are not valid (`id13` undefined counts as invalid, as `parseId13` returns it). Use `checkBalloon` for the reason. */
export function validateBalloon(call: string, band: number, id13: string | null | undefined, days: number, now = Date.now()): BalloonParams | null {
  const r = checkBalloon({ call, band, id13: id13 === undefined ? '!' : id13, days }, now);
  return r.ok ? r.p : null;
}

/** True when the whole range ended long enough ago that its data can no longer change. */
export function isSettled(p: BalloonParams, now = Date.now()): boolean {
  return p.to !== null && Date.parse(`${p.to}T23:59:59Z`) + SETTLE_MS < now;
}

/** Same parameters as a flat string map, in the names the proxy API uses. */
export function balloonQuery(p: BalloonParams): Record<string, string> {
  const q: Record<string, string> = { call: p.call, band: String(p.band) };
  if (p.id13 && p.channel === null) q.id13 = p.id13;
  if (p.channel !== null) q.channel = String(p.channel);
  if (p.from) (q.from = p.from), (q.to = p.to!);
  else q.days = String(p.days);
  return q;
}

// ---- Queries ----

/** Row limits of the two queries for ranges up to LONG_RANGE_DAYS. Rows come back newest first, so a cut-off drops the oldest data. */
export const REGULAR_LIMIT = 40000;
export const TELE_LIMIT = 120000;
/** Limits for longer ranges: a busy flight sends about 290 regular rows a day, so a year needs about 106,000. */
export const LONG_REGULAR_LIMIT = 150000;
export const LONG_TELE_LIMIT = 250000;
/** Ranges longer than this read more rows, refresh less often and count more against a client's query budget. */
export const LONG_RANGE_DAYS = 30;

/** Number of days a request covers, both ends included (the rolling period for `days`). */
export function spanDays(p: BalloonParams): number {
  return p.from !== null && p.to !== null ? dayNumber(p.to) - dayNumber(p.from) + 1 : (p.days ?? 1);
}
export const regularLimit = (p: BalloonParams) => (spanDays(p) > LONG_RANGE_DAYS ? LONG_REGULAR_LIMIT : REGULAR_LIMIT);
export const teleLimit = (p: BalloonParams) => (spanDays(p) > LONG_RANGE_DAYS ? LONG_TELE_LIMIT : TELE_LIMIT);
/** Minutes between refreshes of a range that still touches now. Used for the proxy cache time and the page's polling. */
export const refreshMinutes = (p: BalloonParams) => (spanDays(p) > LONG_RANGE_DAYS ? 30 : 5);
/** How many two-query lookups of 30 days a request costs: one per 30 days, at least one. */
export const chargeWeight = (p: BalloonParams) => Math.max(1, Math.ceil(spanDays(p) / LONG_RANGE_DAYS));
/** Distinct slots a start minute needs before it is a candidate when the channel is not known. */
const MIN_CANDIDATE_SLOTS = 3;

const intOr = (n: number, d: number) => (Number.isFinite(n) ? Math.round(n) : d);

/** The time condition. Dates are checked again here, so nothing but a calendar date ever reaches the SQL text. */
function timeSql(p: BalloonParams, extraSeconds = 0): string {
  if (p.from !== null && p.to !== null) {
    if (parseDate(p.from) !== p.from || parseDate(p.to) !== p.to) throw new Error('Invalid date');
    // Telemetry follows its regular message by 2 minutes, so a regular message at 23:58 on the last day has its telemetry at 00:00.
    if (extraSeconds) return `time BETWEEN '${p.from} 00:00:00' AND toDateTime('${p.to} 23:59:59') + ${intOr(extraSeconds, 0)}`;
    return `time BETWEEN '${p.from} 00:00:00' AND '${p.to} 23:59:59'`;
  }
  return `time > now() - INTERVAL ${intOr(p.days ?? 1, 1)} DAY`;
}

/** Regular messages of the callsign. With a channel only its start minute is read. */
export function regularSql(p: BalloonParams, startMinute: number | null = null): string {
  const minute = startMinute === null ? '' : ` AND toMinute(time) % 10 = ${intOr(startMinute, 0)}`;
  return `SELECT toUnixTimestamp(time), rx_sign, frequency, tx_loc FROM wspr.rx WHERE ${timeSql(p)} AND band = ${intOr(p.band, 0)} AND tx_sign = '${sanitizeCall(p.call)}'${minute} ORDER BY time DESC LIMIT ${regularLimit(p)}`;
}

/**
 * Telemetry callsigns look like 1?3???: id13 letters at positions 1 and 3, so match on that pattern only. There is
 * no frequency condition: receivers with a large calibration error report a frequency far from the lane, and the
 * matching judges each receiver against its own regular message. Without a channel the rows are limited to
 * receivers that heard the callsign (a subquery, so no receiver name is ever put into the SQL text).
 */
export function teleSql(p: BalloonParams, startMinutes: number[], id13: string | null, ofHeardReceivers: boolean): string {
  const pat = id13 ? `^${id13[0]}[0-9A-Z]${id13[1]}[A-Z]{3}$` : '^[01Q][0-9A-Z][0-9][A-Z]{3}$';
  if (id13 && !/^[01Q][0-9]$/.test(id13)) throw new Error('Invalid id13');
  const minutes = [...new Set(startMinutes.map((m) => (intOr(m, 0) + 2) % 10))].sort((a, b) => a - b).join(', ');
  const heard = ofHeardReceivers ? ` AND rx_sign IN (SELECT rx_sign FROM wspr.rx WHERE ${timeSql(p)} AND band = ${intOr(p.band, 0)} AND tx_sign = '${sanitizeCall(p.call)}')` : '';
  return `SELECT toUnixTimestamp(time), rx_sign, frequency, tx_sign, tx_loc, power FROM wspr.rx WHERE ${timeSql(p, 120)} AND band = ${intOr(p.band, 0)} AND toMinute(time) % 10 IN (${minutes}) AND match(tx_sign, '${pat}')${heard} ORDER BY time DESC LIMIT ${teleLimit(p)}`;
}

export interface BalloonResult {
  call: string;
  band: number;
  channel: number | null;
  days: number | null;
  from: string | null;
  to: string | null;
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
  /** Without a channel: other start minutes that also gave fixes (the callsign may fly several balloons on the band). */
  otherMinutes?: { minute: number; fixes: number }[];
  fixes: Fix[];
}

export type RunQuery = (sql: string) => Promise<{ data: unknown[][] }>;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

interface MinuteAnalysis {
  minute: number;
  center: number;
  slots: Set<number>;
  r: FixResult;
  fixes: Fix[];
  /** Telemetry (all callsigns, clipped) of the minute. */
  tele: TeleSpot[];
  id13: string | null;
}

/**
 * Decode one start minute. `reg` and `tele` are the regular messages of that minute and the telemetry two minutes later.
 * A regular message counts as the flight's when it is in the lane, or when its receiver also reported a telemetry
 * message within the frequency tolerance two minutes later (a receiver with a large calibration error reports the
 * lane far away, but still reports both messages alike). Without an id13, the dominant id13 of the first pass is
 * used for a second pass over the same rows, so other flights' telemetry cannot take slots from this one.
 */
function analyzeMinute(minute: number, reg: RegularSpot[], tele: TeleSpot[], knownCenter: number | null, id13: string | null): MinuteAnalysis {
  let center = knownCenter;
  if (center === null) {
    // One vote per transmit slot, not per spot: a home station on the same call and minute is heard by many receivers
    // in few slots. Median of the per-slot medians.
    const bySlot = new Map<number, number[]>();
    for (const r of reg) (bySlot.get(r.t) ?? bySlot.set(r.t, []).get(r.t)!).push(r.freq);
    center = median([...bySlot.values()].map(median));
  }
  const teleAt = new Map<string, TeleSpot[]>();
  for (const x of tele) (teleAt.get(`${x.t}|${x.rx}`) ?? teleAt.set(`${x.t}|${x.rx}`, []).get(`${x.t}|${x.rx}`)!).push(x);
  const offsetSamples = new Map<string, number[]>();
  const mine = reg.filter((r) => {
    const dev = r.freq - center!;
    const confirmed = (teleAt.get(`${r.t + 120}|${r.rx}`) ?? []).some((x) => Math.abs(x.freq - r.freq) <= MAX_FREQ_DIFF_HZ);
    if (Math.abs(dev) > LANE_HZ && !confirmed) return false;
    if (confirmed) (offsetSamples.get(r.rx) ?? offsetSamples.set(r.rx, []).get(r.rx)!).push(dev);
    return true;
  });
  const offsets = new Map([...offsetSamples].map(([rx, d]) => [rx, median(d)] as const));
  const ofId = (id: string) => tele.filter((x) => x.call[0] + x.call[2] === id);
  let id = id13;
  let r = buildFixes(mine, tele, { lane: id ? { center, offsets } : undefined });
  if (!id && r.fixes.length) {
    id = mostCommon(r.fixes.map((f) => f.id13));
    r = buildFixes(mine, ofId(id), { lane: { center, offsets } });
  }
  const slots = new Set(mine.map((x) => x.t));
  let fixes = cleanFixes(r.fixes);
  if (id && fixes.length) {
    const anchored = anchorTelemetryOnly(fixes, ofId(id), slots, { center, offsets });
    if (anchored.length) fixes = cleanFixes([...fixes, ...anchored].sort((a, b) => a.t - b.t));
  }
  return { minute, center, slots, r, fixes, tele, id13: id };
}

/** Run the two queries, then match and decode. Shared by the browser (direct mode) and the proxy. */
export async function trackBalloon(p: BalloonParams, run: RunQuery): Promise<BalloonResult> {
  const ch = p.channel !== null ? channelDetails(p.band, p.channel) : null;
  const known = ch?.id13 ?? p.id13;
  const empty: BalloonResult = { call: p.call, band: p.band, channel: p.channel, days: p.days, from: p.from, to: p.to, startMinute: ch?.startMinute ?? null, freqHz: null, telemetryCalls: [], regularSlots: 0, partialSlots: 0, telemetryOnlySlots: 0, fixes: [] };
  const regRows = (await run(regularSql(p, ch?.startMinute ?? null))).data;
  // Newest first from the database: put them back in time order.
  const regAll = regRows.map((r) => ({ t: Number(r[0]), rx: String(r[1]), freq: Number(r[2]), grid4: String(r[3]).slice(0, 4) })).reverse();
  if (!regAll.length) return empty;

  // Candidate start minutes. With a channel there is one. Without, every even minute with enough distinct transmit
  // times (counting slots, not spots: a home station on the same call is heard by many receivers in few slots);
  // telemetry for all of them comes back from one query, and the minute that decodes the most fixes wins.
  const regMinute = (t: number) => Math.floor(t / 60) % 10;
  let minutes: number[];
  if (ch) minutes = [ch.startMinute];
  else {
    const slots = new Map<number, Set<number>>();
    for (const r of regAll) if (regMinute(r.t) % 2 === 0) (slots.get(regMinute(r.t)) ?? slots.set(regMinute(r.t), new Set()).get(regMinute(r.t))!).add(r.t);
    const ranked = [...slots].sort((a, b) => b[1].size - a[1].size);
    minutes = ranked.filter(([, s]) => s.size >= MIN_CANDIDATE_SLOTS).map(([m]) => m);
    if (!minutes.length && ranked.length) minutes = [ranked[0][0]];
    if (!minutes.length) return empty;
  }

  const teleRows = (await run(teleSql(p, minutes, known, !ch))).data;
  const teleAll = teleRows
    .map((r) => ({ t: Number(r[0]), rx: String(r[1]), freq: Number(r[2]), call: String(r[3]), grid4: String(r[4]), power: Number(r[5]) }))
    .reverse();
  // When a query hit its row limit it only reaches back to some time. Look at the span both cover, or older
  // slots would show up as "without telemetry" (or telemetry without a regular message) just because of the cut.
  const regCut = regRows.length >= regularLimit(p) ? regAll[0].t + 1 : -Infinity; // the oldest slot of a cut-off list may be incomplete
  const teleCut = teleRows.length >= teleLimit(p) && teleAll.length ? teleAll[0].t - 120 + 1 : -Infinity;
  // A telemetry message at 00:00 of the first day belongs to a regular message of the day before, which was not read.
  const rangeStart = p.from ? Date.parse(`${p.from}T00:00:00Z`) / 1000 : -Infinity;
  const from = Math.max(regCut, teleCut, rangeStart);

  const runs = minutes.map((m) =>
    analyzeMinute(
      m,
      regAll.filter((r) => regMinute(r.t) === m && r.t >= from),
      teleAll.filter((x) => regMinute(x.t) === (m + 2) % 10 && x.t - 120 >= from),
      ch?.freqHz ?? null,
      known,
    ),
  );
  // Most fixes first, then most transmit slots.
  runs.sort((a, b) => b.fixes.length - a.fixes.length || b.slots.size - a.slots.size);
  const best = runs[0];
  const others = runs.slice(1).filter((a) => a.fixes.length > 0).map((a) => ({ minute: a.minute, fixes: a.fixes.length }));

  // Other balloons share the lane when no channel id was given: count only the flight that matched.
  const flightId = best.id13 ?? (best.fixes.length ? best.fixes[0].id13 : null);
  const own = flightId ? best.tele.filter((x) => x.call[0] + x.call[2] === flightId) : [];
  const calls = [...new Set(own.filter((x) => best.slots.has(x.t - 120)).map((x) => x.call))];
  const telemetryOnlySlots = new Set(own.filter((x) => !best.slots.has(x.t - 120)).map((x) => x.t)).size;
  return {
    ...empty,
    startMinute: best.minute,
    freqHz: best.center,
    telemetryCalls: calls.slice(0, 8),
    regularSlots: best.slots.size,
    partialSlots: best.r.partialSlots,
    telemetryOnlySlots,
    truncated: regRows.length >= regularLimit(p) || teleRows.length >= teleLimit(p),
    ...(others.length ? { otherMinutes: others } : {}),
    fixes: best.fixes,
  };
}

/** Ground speed in km/h from knots. */
export const knToKmh = (kn: number) => kn * 1.852;

/** Read back what was saved for the balloon form. Anything malformed is ignored. Dates are never saved. */
export function parseSavedBalloon(text: string | null): { call: string; band: number; id13: string | null; channel: number | null } | null {
  if (!text) return null;
  try {
    const o = JSON.parse(text) as { call?: unknown; band?: unknown; id13?: unknown; channel?: unknown };
    const r = checkBalloon({ call: typeof o.call === 'string' ? o.call : '', band: Number(o.band), id13: typeof o.id13 === 'string' ? o.id13 : '', channel: typeof o.channel === 'number' ? String(o.channel) : '' });
    if (r.ok) return { call: r.p.call, band: r.p.band, id13: r.p.id13, channel: r.p.channel };
    // A channel that is out of range is dropped rather than trusted; the rest of the entry still counts.
    const n = checkBalloon({ call: typeof o.call === 'string' ? o.call : '', band: Number(o.band), id13: typeof o.id13 === 'string' ? o.id13 : '' });
    return n.ok && typeof o.channel === 'number' && parseChannel(String(o.channel)) === undefined ? { call: n.p.call, band: n.p.band, id13: n.p.id13, channel: null } : null;
  } catch {
    return null;
  }
}
