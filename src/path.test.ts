import { describe, expect, it } from 'vitest';
import { boxFromLocator, buildGrid, cellColor, cellInk, locatorPrefix } from './path';
import { boxesOverlap, boxParam, parseBox, parsePath, pathSql, type PathRow } from './sql';
import { fromCartesian, toCartesian } from './geo';

describe('locators', () => {
  it('derives field and square prefixes from a point', () => {
    expect(locatorPrefix(51.5, 6.9, 2)).toBe('JO');
    expect(locatorPrefix(51.5, 6.9, 4)).toBe('JO31');
    expect(locatorPrefix(41, -73, 4)).toBe('FN31');
    expect(locatorPrefix(-33.9, 151.2, 2)).toBe('QF');
  });
  it('turns prefixes into boxes that contain the originating point', () => {
    expect(boxFromLocator('jo')?.box).toEqual({ latMin: 50, latMax: 60, lonMin: 0, lonMax: 20 });
    expect(boxFromLocator('JO31')?.box).toEqual({ latMin: 51, latMax: 52, lonMin: 6, lonMax: 8 });
    expect(boxFromLocator('ZZ')).toBeNull();
    expect(boxFromLocator('JO3')).toBeNull();
    expect(boxFromLocator("JO' OR 1")).toBeNull();
  });
  it('round-trips globe coordinates', () => {
    const [x, y, z] = toCartesian(48.2, -122.7, 100);
    const p = fromCartesian(x, y, z);
    expect(p.lat).toBeCloseTo(48.2, 4);
    expect(p.lon).toBeCloseTo(-122.7, 4);
    const q = fromCartesian(...toCartesian(-30, 179, 100));
    expect(q.lon).toBeCloseTo(179, 4);
  });
});

describe('path query', () => {
  const eu = { latMin: 36, latMax: 62, lonMin: -10, lonMax: 30 };
  const oc = { latMin: -48, latMax: -10, lonMin: 110, lonMax: -170 }; // wraps the antimeridian
  it('is one aggregate over both directions, filtered by boxes, never raw rows', () => {
    const sql = pathSql(eu, oc);
    expect(sql).toContain('GROUP BY band, h, d');
    expect(sql).toContain('toHour(time)');
    expect(sql).toContain('INTERVAL 30 DAY');
    expect(sql).toContain('distance > 0');
    expect(sql).not.toContain('LIMIT');
    expect(sql).toContain('(rx_lon >= 110 OR rx_lon <= -170)');
    expect(sql).toContain('tx_lat BETWEEN 36 AND 62');
  });
  it('validates and rounds box parameters', () => {
    expect(parseBox('36,62,-10,30')).toEqual(eu);
    expect(parseBox('35.6,62.4,-10.2,30.4')).toEqual({ latMin: 36, latMax: 62, lonMin: -10, lonMax: 30 });
    expect(boxParam(eu)).toBe('36,62,-10,30');
    for (const bad of [null, '', '1,2,3', '62,36,0,10', '0,95,0,10', '0,10,0,200', '0,10,5,5', "0,10,0,1;DROP", 'a,b,c,d', '0,10,0,10,5']) expect(parseBox(bad)).toBeNull();
  });
  it('parses rows and drops unknown bands', () => {
    const rows = parsePath({ data: [[14, 7, 0, 12, -18.5, 4], [2301, 7, 0, 5, -10, 1], [14, 30, 0, 1, -1, 1], [14, 8, 1, 0, -5, 0]] });
    expect(rows).toEqual([{ band: 14, hour: 7, dir: 0, n: 12, med: -18.5, tx: 4 }]);
    expect(parsePath({ data: [[14, 7, 0, 12, -18.5]] })[0].tx).toBe(0);
  });
});

describe('heatmap grid', () => {
  const rows: PathRow[] = [
    { band: 14, hour: 7, dir: 0, n: 100, med: -20, tx: 5 },
    { band: 14, hour: 7, dir: 1, n: 300, med: -10, tx: 7 },
    { band: 14, hour: 8, dir: 0, n: 2, med: -5, tx: 1 },
    { band: 7, hour: 22, dir: 1, n: 10, med: -25, tx: 2 },
  ];
  it('picks a direction or sums both', () => {
    const ab = buildGrid(rows, 'ab', 'count');
    expect(ab.total).toBe(102);
    expect(ab.rows.map((r) => r.band)).toEqual([14]);
    expect(buildGrid(rows, 'ba', 'count').rows.map((r) => r.band)).toEqual([7, 14]);
    const both = buildGrid(rows, 'both', 'count');
    expect(both.total).toBe(412);
    expect(both.rows[1].cells[7]?.n).toBe(400);
  });
  it('count-weights the median SNR across directions and ignores thin cells', () => {
    const g = buildGrid(rows, 'both', 'snr');
    const cell = g.rows.find((r) => r.band === 14)!.cells[7]!;
    expect(cell.med).toBeCloseTo((-20 * 100 + -10 * 300) / 400);
    expect(g.rows.find((r) => r.band === 14)!.cells[8]).toBeNull(); // 2 spots < 3
  });
  it('scales count intensity logarithmically to the busiest cell', () => {
    const g = buildGrid(rows, 'both', 'count');
    const busy = g.rows[1].cells[7]!;
    expect(busy.intensity).toBe(1);
    expect(g.rows[1].cells[8]!.intensity).toBeLessThan(0.5);
  });
  it('sums transmitters over the directions shown', () => {
    expect(buildGrid(rows, 'ab', 'count').rows[0].cells[7]?.tx).toBe(5);
    expect(buildGrid(rows, 'both', 'count').rows[1].cells[7]?.tx).toBe(12);
  });
  it('uses one hue whose lightness rises with the value, independent of band', () => {
    const lightness = (c: string) => Number(/(\d+)%\)$/.exec(c)![1]);
    const hues = [0, 0.3, 0.7, 1].map(cellColor);
    expect(new Set(hues.map((c) => c.split(' ')[0])).size).toBe(1);
    const l = hues.map(lightness);
    expect([...l].sort((a, b) => a - b)).toEqual(l);
    expect(cellInk(0)).toBe('#e9edf7');
    expect(cellInk(1)).toBe('#05070d');
  });
});

describe('boxesOverlap', () => {
  const box = (latMin: number, latMax: number, lonMin: number, lonMax: number) => ({ latMin, latMax, lonMin, lonMax });
  const loc = (t: string) => boxFromLocator(t)!.box;
  it('detects shared area and accepts separate regions', () => {
    expect(boxesOverlap(box(40, 60, -10, 30), box(50, 70, 20, 50))).toBe(true);
    expect(boxesOverlap(box(40, 60, -10, 30), box(45, 55, 0, 10))).toBe(true); // one inside the other
    expect(boxesOverlap(box(40, 60, -10, 30), box(30, 50, -100, -60))).toBe(false);
    expect(boxesOverlap(box(40, 60, -10, 30), box(10, 39, -10, 30))).toBe(false);
  });
  it('lets regions touch along an edge or at a corner', () => {
    expect(boxesOverlap(box(40, 60, -10, 30), box(40, 60, 30, 50))).toBe(false); // side by side
    expect(boxesOverlap(box(40, 60, -10, 30), box(60, 70, -10, 30))).toBe(false); // stacked
    expect(boxesOverlap(box(40, 60, -10, 30), box(60, 70, 30, 50))).toBe(false); // corner
  });
  it('accepts adjacent locator squares picked on the globe', () => {
    const jn = loc('JN');
    const jo = loc('JO');
    expect(boxesOverlap(jn, jo)).toBe(false);
    expect(boxesOverlap(jn, jn)).toBe(true);
    expect(boxesOverlap(loc('FN31'), loc('FN32'))).toBe(false);
    expect(boxesOverlap(loc('FN31'), loc('FN41'))).toBe(false);
    expect(boxesOverlap(loc('FN31'), loc('FN42'))).toBe(false); // corner
    expect(boxesOverlap(loc('FN31'), loc('FN31'))).toBe(true);
  });
  it('treats the antimeridian consistently', () => {
    expect(boxesOverlap(loc('AA'), loc('RA'))).toBe(false); // either side of +-180
    expect(boxesOverlap(loc('RA'), loc('AA'))).toBe(false);
    expect(boxesOverlap(box(-50, -10, 150, -170), box(-40, -20, 170, 180))).toBe(true);
    expect(boxesOverlap(box(-50, -10, 150, -170), box(-40, -20, -160, -100))).toBe(false);
    expect(boxesOverlap(box(-50, -10, 150, -170), box(-40, -20, -175, -165))).toBe(true);
  });
});
