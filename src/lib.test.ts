import { describe, expect, it } from 'vitest';
import { arcPoints, subsolarPoint, toCartesian } from './geo';
import { buildSpotsSql, niceMod, planSampling, sanitizeCall } from './api';

describe('geo', () => {
  it('puts lat/lon 0,0 on +z like three-globe', () => {
    const [x, y, z] = toCartesian(0, 0, 100);
    expect(x).toBeCloseTo(0);
    expect(y).toBeCloseTo(0);
    expect(z).toBeCloseTo(100);
  });
  it('arc starts and ends on the surface and peaks in the middle', () => {
    const p = arcPoints(52, 0, -33, 151, 40, 0.2);
    const r = (i: number) => Math.hypot(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
    expect(r(0)).toBeCloseTo(100.3, 0);
    expect(r(40)).toBeCloseTo(100.3, 0);
    expect(r(20)).toBeGreaterThan(115);
  });
  it('subsolar point follows the solstice and noon UTC', () => {
    const s = subsolarPoint(new Date('2026-12-21T12:00:00Z'));
    expect(s.lat).toBeCloseTo(-23.4, 0);
    expect(Math.abs(s.lon)).toBeLessThan(4);
    const t = subsolarPoint(new Date('2026-06-21T18:00:00Z'));
    expect(t.lat).toBeCloseTo(23.4, 0);
    expect(t.lon).toBeCloseTo(-90, -1);
  });
});

describe('sampling', () => {
  it('rounds modulus up to a coarse step', () => {
    expect(niceMod(0.4)).toBe(1);
    expect(niceMod(5)).toBe(6);
    expect(niceMod(5000)).toBe(5120);
  });
  it('keeps small bands whole and thins big ones', () => {
    const plan = planSampling([
      { band: 14, count: 2_000_000 },
      { band: 50, count: 20 },
      { band: 7, count: 0 },
    ]);
    expect(plan.map((p) => p.band)).toEqual([14, 50]);
    expect(plan[0].mod).toBeGreaterThan(100);
    expect(plan[1].mod).toBe(1);
  });
  it('builds a bounded query', () => {
    const sql = buildSpotsSql(15, [{ band: 14, mod: 8 }, { band: 50, mod: 1 }], 100);
    expect(sql).toContain('cityHash64(id) % 8 = 0');
    expect(sql).toContain('band = 50');
    expect(sql).toContain('distance > 0');
    expect(sql).toContain('LIMIT 100');
  });
  it('strips anything that is not a callsign character', () => {
    expect(sanitizeCall("w1aw' OR 1=1 --")).toBe('W1AWOR11');
    expect(sanitizeCall('dl/g4abc')).toBe('DL/G4ABC');
  });
});
