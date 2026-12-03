import { describe, expect, it } from 'vitest';
import { circlePoints, GLOBE_RADIUS } from './geo';
import { filterByDirection, loadCall, otherEnd, ownPosition, polarPoints, polarXY, ringDistances, saveCall, sectorCounts, summarize, viewFromAgg, viewFromSample } from './station';
import type { Spot } from './sql';

const spot = (o: Partial<Spot>): Spot => ({
  id: 1, t: 1000, band: 14, tx: 'K1ABC', txLoc: 'FN31', txLat: 41, txLon: -73, rx: 'DL1XYZ', rxLoc: 'JO31', rxLat: 51, rxLon: 7,
  snr: -10, power: 37, dist: 6000, az: 50, rxAz: 290, ...o,
});
const ME = 'K1ABC';
const spots = [
  spot({ id: 1, t: 1000, dist: 6000 }),
  spot({ id: 2, t: 3000, tx: 'JA1AAA', txLat: 35, txLon: 139, rx: ME, rxLoc: 'FN31', rxLat: 41, rxLon: -73, dist: 10900, band: 7, rxAz: 330 }),
  spot({ id: 3, t: 2000, rx: 'G4ABC', dist: 5500, band: 14 }),
];

describe('station', () => {
  it('filters by direction', () => {
    expect(filterByDirection(spots, ME, 'heardMe').map((s) => s.id)).toEqual([1, 3]);
    expect(filterByDirection(spots, ME, 'iHeard').map((s) => s.id)).toEqual([2]);
    expect(filterByDirection(spots, ME, 'both')).toHaveLength(3);
  });
  it('summarizes spots, unique stations, best DX, last heard and bands', () => {
    const s = summarize(spots, ME);
    expect(s.spots).toBe(3);
    expect(s.unique).toBe(3);
    expect(s.best?.id).toBe(2);
    expect(s.lastHeard?.id).toBe(2);
    expect(s.bands).toEqual([{ band: 14, count: 2 }, { band: 7, count: 1 }]);
    expect(otherEnd(spots[1], ME)).toBe('JA1AAA');
    expect(summarize([], ME)).toMatchObject({ spots: 0, best: null, lastHeard: null });
  });
  it('finds the own position from either end', () => {
    expect(ownPosition(spots, ME)).toEqual({ lat: 41, lon: -73, loc: 'FN31' });
    expect(ownPosition(spots.slice(1), ME)).toEqual({ lat: 41, lon: -73, loc: 'FN31' });
    expect(ownPosition(spots, 'NOPE')).toBeNull();
  });
  it('uses the right bearing for each direction', () => {
    const p = polarPoints(spots, ME);
    expect(p.map((x) => x.bearing)).toEqual([50, 330, 50]);
    expect(p[1].heardMe).toBe(false);
  });
  it('picks distance rings that cover the farthest path', () => {
    expect(ringDistances(300)).toEqual([500]);
    expect(ringDistances(6000)).toEqual([1000, 2500, 5000, 10000]);
    expect(ringDistances(19000)).toEqual([5000, 10000, 15000, 20000]);
    expect(ringDistances(99999).at(-1)).toBe(20000);
  });
  it('maps bearing and distance to plot coordinates (north up, sqrt radius)', () => {
    const [x, y] = polarXY(0, 2500, 10000, 100, 100, 100);
    expect(x).toBeCloseTo(100);
    expect(y).toBeCloseTo(50); // sqrt(0.25) = 0.5
    const [ex, ey] = polarXY(90, 10000, 10000, 100, 100, 100);
    expect(ex).toBeCloseTo(200);
    expect(ey).toBeCloseTo(100);
  });
  it('bins bearings into sectors centred on the compass points', () => {
    const c = sectorCounts([{ bearing: 359 }, { bearing: 5 }, { bearing: 90 }, { bearing: 200 }], 8);
    expect(c[0]).toBe(2);
    expect(c[2]).toBe(1);
    expect(c[4]).toBe(1);
  });
  it('stores the callsign defensively', () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
    saveCall('K1ABC', store);
    expect(loadCall(store)).toBe('K1ABC');
    saveCall('', store);
    expect(loadCall(store)).toBe('');
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } };
    expect(loadCall(broken)).toBe('');
    expect(() => saveCall('K1ABC', broken)).not.toThrow();
  });
  it('draws range rings at the right angular radius', () => {
    const pts = circlePoints(41, -73, 1000, 16);
    const c = [41, -73];
    void c;
    for (let i = 0; i < 16; i++) expect(Math.hypot(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2])).toBeCloseTo(GLOBE_RADIUS * 1.002, 3);
    // 1000 km is about 9 degrees of arc: chord between opposite ring points ~ 2*R*sin(9deg)
    const d = Math.hypot(pts[0] - pts[24], pts[1] - pts[25], pts[2] - pts[26]);
    expect(d).toBeCloseTo(2 * GLOBE_RADIUS * 1.002 * Math.sin(1000 / 6371), 0);
  });
});

describe('exact station totals', () => {
  const row = { heardMe: 10, iHeard: 4, uniq: 9, uniqHeardMe: 7, uniqIHeard: 3, bestMe: { dist: 9000, other: 'VK2AA' }, bestI: { dist: 12000, other: 'ZL1BB' }, lastMe: { t: 100, other: 'G4X' }, lastI: { t: 200, other: 'DL1Y' } };
  const agg = { total: row, bands: [{ band: 14, ...row }, { band: 7, ...row, heardMe: 0, iHeard: 9 }] };
  it('combines both directions, and picks the longer best path and the later last-heard', () => {
    const v = viewFromAgg(agg, 'both');
    expect(v).toMatchObject({ spots: 14, unique: 9, exact: true, best: { dist: 12000, other: 'ZL1BB' }, last: { t: 200, other: 'DL1Y' } });
    expect(v.bands).toEqual([{ band: 7, count: 9 }, { band: 14, count: 14 }].sort((a, b) => b.count - a.count));
  });
  it('filters by direction', () => {
    expect(viewFromAgg(agg, 'heardMe')).toMatchObject({ spots: 10, unique: 7, best: { dist: 9000, other: 'VK2AA' }, last: { t: 100 } });
    const v = viewFromAgg(agg, 'iHeard');
    expect(v).toMatchObject({ spots: 4, unique: 3, best: { dist: 12000 } });
    expect(v.bands.map((b) => b.band)).toEqual([7, 14]);
  });
  it('reports no best path when nothing was heard', () => {
    const zero = { ...row, heardMe: 0, bestMe: { dist: 0, other: '' }, lastMe: { t: 0, other: '' } };
    expect(viewFromAgg({ total: zero, bands: [] }, 'heardMe')).toMatchObject({ best: null, last: null, spots: 0 });
  });
  it('falls back to a sample view that is not marked exact', () => {
    expect(viewFromSample([], 'K1ABC')).toMatchObject({ exact: false, spots: 0, best: null });
  });
});
