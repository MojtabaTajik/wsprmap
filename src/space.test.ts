import { describe, expect, it } from 'vitest';
import { activityPoints, kpBars, kpLevel, parseKp3h, parseKpNow, parseKpNowAt, parseSfi, xFor } from './space';
import { parseActivity } from './sql';

describe('kp scale and time', () => {
  it('uses grey, amber, red and never a band color', () => {
    expect(kpLevel(1).color).toBe('#b3bbcd');
    expect(kpLevel(4).color).toBe('#f5c04d');
    expect(kpLevel(8).color).toBe('#ff5470');
  });
  it('reads the time of the latest 1-minute estimate', () => {
    expect(parseKpNowAt([{ time_tag: '2026-12-03T20:41:00', estimated_kp: 0.3 }])).toBe(Date.UTC(2026, 11, 3, 20, 41));
    expect(parseKpNowAt([])).toBeNull();
  });
});

describe('space weather parsing (shapes copied from the live NOAA files)', () => {
  it('takes the newest SFI reading and the 90-day mean when present', () => {
    const json = [
      { time_tag: '2026-12-03T17:00:00', frequency: 2800, flux: 1.27e2, reporting_schedule: 'Morning', ninety_day_mean: null },
      { time_tag: '2026-12-02T22:00:00', frequency: 2800, flux: 1.14e2, reporting_schedule: 'Afternoon', ninety_day_mean: null },
      { time_tag: '2026-11-25T20:00:00', frequency: 2800, flux: 1.1e2, reporting_schedule: 'Noon', ninety_day_mean: 1.15e2 },
    ];
    expect(parseSfi(json)).toEqual({ flux: 127, at: Date.parse('2026-12-03T17:00:00Z'), mean90: null });
    expect(parseSfi([json[2]])?.mean90).toBe(115);
    expect(parseSfi(null)).toBeNull();
    expect(parseSfi([{ time_tag: 'x', flux: 'n/a' }])).toBeNull();
  });
  it('parses 3-hour Kp and the latest 1-minute estimate', () => {
    const kp = parseKp3h([
      { time_tag: '2026-12-03T15:00:00', Kp: 1.33, a_running: 5, station_count: 8 },
      { time_tag: '2026-12-03T12:00:00', Kp: 2.0, a_running: 7, station_count: 8 },
      { time_tag: 'bad', Kp: 3 },
    ]);
    expect(kp.map((p) => p.kp)).toEqual([2, 1.33]);
    expect(parseKpNow([{ estimated_kp: 1 }, { time_tag: '2026-12-03T20:16:00', kp_index: 0, estimated_kp: 0.33, kp: '0P' }])).toBe(0.33);
    expect(parseKpNow([])).toBeNull();
  });
  it('colors Kp by NOAA storm level', () => {
    expect(kpLevel(1.3).label).toBe('Quiet');
    expect(kpLevel(3.67).label).toBe('Unsettled');
    expect(kpLevel(4.33).label).toBe('Active');
    expect(kpLevel(5).label).toBe('G1 storm');
    expect(kpLevel(6.67).label).toBe('G2 storm');
    expect(kpLevel(9).label).toBe('G4+ storm');
  });
});

describe('shared time axis', () => {
  const H = 3600000;
  const t1 = Date.parse('2026-12-03T21:00:00Z');
  const t0 = t1 - 24 * H;
  it('maps times to x and clamps outside the window', () => {
    expect(xFor(t0, t0, t1, 240)).toBe(0);
    expect(xFor(t1, t0, t1, 240)).toBe(240);
    expect(xFor(t0 - H, t0, t1, 240)).toBe(0);
    expect(xFor(t0 + 12 * H, t0, t1, 240)).toBe(120);
  });
  it('clips Kp bars to the window and drops those outside', () => {
    const bars = kpBars(
      [
        { at: t0 - 6 * H, kp: 1 }, // fully before the window
        { at: t0 - H, kp: 2 }, // straddles the start
        { at: t1 - 3 * H, kp: 3 },
        { at: t1 + H, kp: 4 }, // in the future
      ],
      t0,
      t1,
      240,
    );
    expect(bars.map((b) => b.kp)).toEqual([2, 3]);
    expect(bars[0].x).toBe(0);
    expect(bars[0].w).toBeCloseTo(20); // 2 of the 3 hours are inside: 2/24 * 240
    expect(bars[1].x + bars[1].w).toBeCloseTo(240);
  });
  it('places hourly spot counts at bucket centres, scaled to the peak', () => {
    const a = { start: [(t0 + H) / 1000, (t0 + 2 * H) / 1000], counts: [50, 100] };
    const pts = activityPoints(a, t0, t1, 240, 20);
    expect(pts[0][0]).toBeCloseTo(((1.5 * H) / (24 * H)) * 240);
    expect(pts[0][1]).toBeCloseTo(10);
    expect(pts[1][1]).toBe(0);
  });
  it('trims the partial first and last hour of the activity series', () => {
    const a = parseActivity({ data: [[1, 10], [2, 200], [3, 210], [4, 220], [5, 30]] });
    expect(a.counts).toEqual([200, 210, 220]);
    expect(parseActivity({ data: [[1, 5], [2, 6]] }).counts).toEqual([5, 6]);
  });
});
