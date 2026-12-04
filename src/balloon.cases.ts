// The flights of the real-data tests: fixed date ranges, so the recorded rows (src/__fixtures__/balloon) stay valid.
import type { BalloonParams } from './balloon';

const base = { id13: null, days: null, from: '2026-12-01', to: '2026-12-04' };
const km = { call: 'KM4VXF', band: 14, channel: 7, id13: '00', days: null, from: '2025-11-08', to: '2025-11-22' };

export const CASES: { name: string; params: BalloonParams }[] = [
  { name: 'GOL11-ch', params: { ...base, call: 'SQ9GOL', band: 28, channel: 138, id13: '06' } },
  { name: 'GOL11', params: { ...base, call: 'SQ9GOL', band: 28, channel: null } },
  { name: 'KJ6MEL6-ch', params: { ...base, call: 'KJ6MEL', band: 14, channel: 316, id13: '15' } },
  { name: 'KJ6MEL6', params: { ...base, call: 'KJ6MEL', band: 14, channel: null } },
  { name: 'KJ6MEL107-ch', params: { ...base, call: 'KJ6MEL', band: 10, channel: 77, id13: '03' } },
  { name: 'KJ6MEL107', params: { ...base, call: 'KJ6MEL', band: 10, channel: null } },
  { name: 'WF9DHS', params: { ...base, call: 'WF9DHS', band: 14, channel: null } },
  { name: 'AE4ZZ', params: { ...base, call: 'AE4ZZ', band: 14, channel: null } },
  { name: 'KM4VXF-ch', params: { ...km } },
];
