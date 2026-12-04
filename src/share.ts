// Shareable view state in the URL hash: window, band solo and selected callsign.
// Everything read from the hash is validated before use. Nothing here reaches SQL except through sanitizeCall.
import { bandFromLabel } from './channel';
import { bandInfo } from './bands';
import type { BalloonInput, BalloonParams } from './balloon';
import { sanitizeCall, isPlausibleCall } from './sql';

export interface ShareState {
  win: string | null;
  /** Bands shown alone. Empty means all bands. */
  solo: number[];
  call: string | null;
}

export function encodeShare(s: { win: string; solo: number[]; call: string | null }, defaultWin: string): string {
  const p = new URLSearchParams();
  if (s.win !== defaultWin) p.set('w', s.win);
  if (s.solo.length) p.set('b', s.solo.join(','));
  if (s.call) p.set('c', s.call);
  return p.toString();
}

export function decodeShare(hash: string, windowIds: string[], knownBands: Set<number>): ShareState {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const w = p.get('w');
  const solo = (p.get('b') ?? '')
    .split(',')
    .filter((x) => /^-?\d{1,4}$/.test(x))
    .map(Number)
    .filter((b) => knownBands.has(b));
  const c = sanitizeCall(p.get('c') ?? '');
  return { win: w && windowIds.includes(w) ? w : null, solo: [...new Set(solo)], call: isPlausibleCall(c) ? c : null };
}

// ---- Balloon links ----
// wsprmap.com/?band=20m&channel=7&callsign=KM4VXF&dtGte=2025-11-08&dtLte=2025-11-22 (the names of Traquito's flight
// search dashboard) opens the Balloon tab with that flight. The same state lives in the hash, in plain names:
// #v=balloon&call=KM4VXF&band=20m&channel=7&from=2025-11-08&to=2025-11-22. Everything here is text from outside; the
// result goes through checkBalloon before it is used for anything.

const first = (ps: URLSearchParams[], names: string[]): string => {
  for (const p of ps) for (const n of names) if (p.has(n)) return (p.get(n) ?? '').slice(0, 40);
  return '';
};

/** The balloon request in a URL (query string first, then hash), or null when the URL does not ask for the Balloon tab. */
export function decodeBalloonLink(search: string, hash: string): BalloonInput | null {
  const q = new URLSearchParams(search);
  const h = new URLSearchParams(hash.replace(/^#/, ''));
  const ps = [q, h];
  const asked = q.has('callsign') || q.get('v') === 'balloon' || h.get('v') === 'balloon';
  if (!asked) return null;
  const bandText = first(ps, ['band', 'b']).trim();
  const band = bandText === '' ? 14 : (bandFromLabel(bandText) ?? (/^-?\d{1,4}$/.test(bandText) ? Number(bandText) : NaN));
  const days = first(ps, ['days']);
  return {
    call: first(ps, ['callsign', 'call']),
    band,
    id13: first(ps, ['id13']),
    channel: first(ps, ['channel', 'ch']),
    from: first(ps, ['dtGte', 'from']),
    to: first(ps, ['dtLte', 'to']),
    days: days === '' ? undefined : Number(days),
  };
}

/** The hash (without #) that reopens this balloon request. */
export function encodeBalloonLink(p: BalloonParams): string {
  const q = new URLSearchParams({ v: 'balloon', call: p.call, band: bandInfo(p.band).label });
  if (p.channel !== null) q.set('channel', String(p.channel));
  else if (p.id13) q.set('id13', p.id13);
  if (p.from) (q.set('from', p.from), q.set('to', p.to!));
  else if (p.days !== 1) q.set('days', String(p.days));
  return q.toString();
}
