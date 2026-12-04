// Real WSPR.live rows (src/__fixtures__/balloon, recorded by scripts/balloon-fixtures.mts) run through trackBalloon.
// The stub database only answers the exact SQL that was recorded, so a change of the query shape fails here
// until the fixtures are recorded again. sondehub.json holds positions from SondeHub (api.v2.sondehub.org/amateur)
// for the same flights and days: our decoder must reproduce them.
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { trackBalloon, type BalloonResult } from './balloon';
import { distanceKm } from './geo';
import { CASES } from './balloon.cases';

const dir = new URL('./__fixtures__/balloon/', import.meta.url);
const refs = JSON.parse(readFileSync(new URL('sondehub.json', dir), 'utf8')) as Record<string, [number, number, number, number][]>;

async function track(name: string): Promise<BalloonResult> {
  const c = CASES.find((x) => x.name === name)!;
  const rec = JSON.parse(gunzipSync(readFileSync(new URL(`${name}.json.gz`, dir))).toString()) as { sql: string; data: unknown[][] }[];
  const sqls: string[] = [];
  const res = await trackBalloon(c.params, async (sql) => {
    sqls.push(sql);
    const hit = rec.find((r) => r.sql === sql);
    if (!hit) throw new Error(`No recorded rows for this SQL. Record the fixtures again.\n${sql}`);
    return hit;
  });
  expect(sqls).toHaveLength(2); // one regular query and one telemetry query, whatever the number of candidate minutes
  return res;
}

/** Compare with the reference track: position within 100 m, altitude equal. The reference is stamped at the regular or the telemetry minute. */
function compare(res: BalloonResult, ref: [number, number, number, number][]) {
  const byT = new Map(res.fixes.map((f) => [f.t, f]));
  let matched = 0;
  for (const [t, lat, lon, alt] of ref) {
    const f = byT.get(t) ?? byT.get(t - 120);
    if (!f) continue;
    matched++;
    expect(Math.abs(f.lat - lat)).toBeLessThan(0.001);
    expect(Math.abs(f.lon - lon)).toBeLessThan(0.001);
    expect(f.altitudeM).toBe(alt);
  }
  checkAllFixes(res, ref);
  return matched;
}

/**
 * Every fix between two reference points that are at most 3 hours apart must lie near the straight line between them
 * (25 km plus half the distance between the two points). The reference has gaps, so fixes it lacks are allowed, but a
 * fix from another flight, or a wrong grid, would be far off the track and fail here.
 */
function checkAllFixes(res: BalloonResult, ref: [number, number, number, number][]) {
  let checked = 0;
  for (const f of res.fixes) {
    const i = ref.findIndex((r) => r[0] >= f.t - 120);
    if (i <= 0) continue;
    const [t0, la0, lo0] = ref[i - 1];
    const [t1, la1, lo1] = ref[i];
    if (t1 - t0 > 3 * 3600 || f.t < t0 - 120 || Math.abs(lo1 - lo0) > 180) continue;
    const k = t1 === t0 ? 0 : Math.min(1, Math.max(0, (f.t - t0) / (t1 - t0)));
    const km = distanceKm(f.lat, f.lon, la0 + (la1 - la0) * k, lo0 + (lo1 - lo0) * k);
    expect(km, `fix at ${new Date(f.t * 1000).toISOString()} (${f.grid6}${f.single ? ', single' : ''}${f.anchored ? ', anchored' : ''})`).toBeLessThan(25 + distanceKm(la0, lo0, la1, lo1) / 2);
    checked++;
  }
  expect(checked).toBeGreaterThan(ref.length / 2);
}

const mostId = (r: BalloonResult) => r.fixes[0]?.id13;

describe('real flights, 2026-12-01 to 2026-12-04', () => {
  // Fix counts below are the numbers a decoder run with the right start minute gave in the cross-check (3 days),
  // which this window (about 3.3 days of data) must reach or beat.
  it('GOL11 (SQ9GOL, 10m, channel 138): start minute 0, matches SondeHub', async () => {
    const r = await track('GOL11-ch');
    expect(r).toMatchObject({ startMinute: 0, channel: 138, truncated: false });
    expect(r.fixes.length).toBeGreaterThanOrEqual(67);
    expect(mostId(r)).toBe('06');
    // 46 of SondeHub's 55 points have a regular message. Most of the other 9 were heard as telemetry only: anchored on a
    // neighbouring fix they are decoded too (from receivers with a measured offset), and match the reference to the metre.
    expect(compare(r, refs.GOL11)).toBeGreaterThanOrEqual(49);
    expect(r.fixes.filter((f) => f.anchored).length).toBeGreaterThanOrEqual(3);
  });
  it('GOL11 without a channel finds minute 0 on its own (it used to pick minute 6 and return nothing)', async () => {
    const r = await track('GOL11');
    expect(r.startMinute).toBe(0);
    expect(r.fixes.length).toBeGreaterThanOrEqual(67);
    expect(r.otherMinutes).toBeUndefined();
  });
  it('KJ6MEL-6 (20m, channel 316): start minute 0, matches SondeHub', async () => {
    const r = await track('KJ6MEL6-ch');
    expect(r).toMatchObject({ startMinute: 0, truncated: false });
    expect(r.fixes.length).toBeGreaterThanOrEqual(49);
    expect(mostId(r)).toBe('15');
    expect(compare(r, refs['KJ6MEL-6'])).toBe(refs['KJ6MEL-6'].length);
  });
  it('KJ6MEL on 20m without a channel: the callsign flies several balloons, so the other minutes are reported', async () => {
    const r = await track('KJ6MEL6');
    expect(r.fixes.length).toBeGreaterThan(0);
    expect(r.otherMinutes?.find((m) => m.minute === 0)?.fixes).toBeGreaterThanOrEqual(49); // KJ6MEL-6 is one of them
  });
  it('KJ6MEL-107 (30m, channel 77): start minute 8, matches SondeHub', async () => {
    for (const name of ['KJ6MEL107-ch', 'KJ6MEL107']) {
      const r = await track(name);
      expect(r.startMinute).toBe(8);
      expect(r.fixes.length).toBeGreaterThanOrEqual(17);
      expect(compare(r, refs['KJ6MEL-107'])).toBe(refs['KJ6MEL-107'].length);
    }
  });
  it('WF9DHS-253 (20m): no channel and no id13 needed, other flights of the callsign do not take its slots', async () => {
    const r = await track('WF9DHS');
    expect(r.fixes.length).toBeGreaterThanOrEqual(97); // 83 before the dominant-id13 second pass
    expect(mostId(r)).toBe('12');
    expect(r.fixes.every((f) => f.id13 === '12')).toBe(true);
    expect(compare(r, refs['WF9DHS-253'])).toBe(refs['WF9DHS-253'].length);
  });
  it('AE4ZZ-30 (20m): no channel needed', async () => {
    const r = await track('AE4ZZ');
    expect(r.fixes.length).toBeGreaterThanOrEqual(109);
    expect(mostId(r)).toBe('08');
    expect(compare(r, refs['AE4ZZ-30'])).toBe(refs['AE4ZZ-30'].length);
  });
});

describe('KM4VXF, 20m channel 7, 2025-11-08 to 2025-11-22 (the example link from the Traquito dashboard)', () => {
  it('starts at minute 2 with id13 00 and decodes a track', async () => {
    const r = await track('KM4VXF-ch');
    expect(r).toMatchObject({ startMinute: 2, channel: 7, from: '2025-11-08', to: '2025-11-22', truncated: false });
    expect(r.fixes.length).toBeGreaterThanOrEqual(30);
    expect(r.fixes.every((f) => f.id13 === '00')).toBe(true);
    expect(r.fixes[0].t).toBeGreaterThanOrEqual(Date.parse('2025-11-08T00:00:00Z') / 1000);
    expect(r.fixes.at(-1)!.t).toBeLessThanOrEqual(Date.parse('2025-11-22T23:59:59Z') / 1000);
  });
});
