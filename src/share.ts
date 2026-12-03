// Shareable view state in the URL hash: window, band solo and selected callsign.
// Everything read from the hash is validated before use. Nothing here reaches SQL except through sanitizeCall.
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
