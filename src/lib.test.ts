import { resolveApiMode } from './apimode';
import { describe, expect, it } from 'vitest';
import { arcPoints, subsolarPoint, toCartesian } from './geo';
import { ago, distParts, fmtDist, fmtSpeed, getUnit, ringLabel, setUnit, utcZ } from './format';
import { bandInfo, bandStatus } from './bands';
import { feedOrder } from './feed';
import { decodeBalloonLink, decodeShare, encodeBalloonLink, encodeShare } from './share';
import { checkBalloon, type BalloonParams } from './balloon';
import type { Spot } from './sql';
import { KNOWN_BANDS } from './bands';
import { bandsSql, buildSpotsSql, callSpotsSql, isPlausibleCall, niceMod, parseStationAgg, parseStats, planSampling, sanitizeCall, stationAggSql, WINDOWS } from './sql';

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
  it('keeps antipodal arcs above the surface instead of through the globe', () => {
    const [x, y, z] = toCartesian(48.5, 11, 1);
    const lat2 = -48.5;
    const lon2 = 11 - 180;
    const p = arcPoints(48.5, 11, lat2, lon2, 40, 0.2);
    expect([x, y, z].length).toBe(3);
    for (let i = 0; i <= 40; i++) {
      const r = Math.hypot(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
      expect(r).toBeGreaterThan(100); // never dips under the surface
      expect(Number.isFinite(r)).toBe(true);
    }
    const mid = Math.hypot(p[60], p[61], p[62]);
    expect(mid).toBeGreaterThan(115);
    // Endpoints land on A and B.
    const [bx, by, bz] = toCartesian(lat2, lon2, 100.3);
    expect(p[120]).toBeCloseTo(bx, 0);
    expect(p[121]).toBeCloseTo(by, 0);
    expect(p[122]).toBeCloseTo(bz, 0);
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
  it('rounds modulus up to a power of two so samples nest', () => {
    expect(niceMod(0.4)).toBe(1);
    expect(niceMod(5)).toBe(8);
    expect(niceMod(5000)).toBe(8192);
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
  it('sanitizes the callsign at the SQL sink', () => {
    const sql = callSpotsSql("k1abc' OR 1=1 --", 60);
    expect(sql).toContain("tx_sign = 'K1ABCOR11'");
    expect(sql).not.toContain("'1=1");
    expect(sql).not.toContain('--');
  });
  it('recognises plausible callsigns', () => {
    expect(isPlausibleCall('K1ABC')).toBe(true);
    expect(isPlausibleCall('DL/G4ABC')).toBe(true);
    expect(isPlausibleCall('ABC')).toBe(false);
    expect(isPlausibleCall('12345')).toBe(false);
    expect(isPlausibleCall('A1')).toBe(false);
  });
  it('strips anything that is not a callsign character', () => {
    expect(sanitizeCall("w1aw' OR 1=1 --")).toBe('W1AWOR11');
    expect(sanitizeCall('dl/g4abc')).toBe('DL/G4ABC');
  });
});

describe('units and exact aggregates', () => {
  it('labels time with min and h, never m', () => {
    expect(ago(1000, 1000_000 + 125_000)).toBe('2 min');
    expect(ago(0, 3725_000)).toBe('1 h 02');
    expect(ago(0, 30_000)).toBe('30s');
    expect(utcZ(Date.UTC(2026, 11, 3, 20, 22) / 1000)).toBe('20:22z');
    expect(WINDOWS.map((w) => w.label)).toEqual(['15 min', '1 h', '6 h', '24 h']);
  });
  it('keeps balloon telemetry out of the longest path but not out of the count', () => {
    const sql = bandsSql(WINDOWS[0]);
    expect(sql).toContain("maxIf(distance, NOT match(tx_sign, '^[01Q]'))");
    expect(sql).toContain("argMaxIf(tx_sign, distance, NOT match(tx_sign, '^[01Q]'))");
    expect(sql).toContain('count() AS c');
  });
  it('limits stats and station aggregates to known bands, so WITH TOTALS equals the sum of the rows listed', () => {
    for (const sql of [bandsSql(WINDOWS[0]), stationAggSql('K1ABC', 360)]) {
      const m = /band IN \(([\d,-]+)\)/.exec(sql);
      expect(m).not.toBeNull();
      const ids = m![1].split(',').map(Number);
      expect(ids).toContain(14);
      expect([...KNOWN_BANDS].every((b) => ids.includes(b))).toBe(true);
      expect(ids).toHaveLength(KNOWN_BANDS.size); // nothing outside the drawn bands (malformed ids) reaches the total
      expect(sql.indexOf('band IN')).toBeLessThan(sql.indexOf('WITH TOTALS'));
    }
  });
  it('parses the dx column and tolerates its absence', () => {
    const r = parseStats({ data: [[14, 10, 5, 6, 9000, 'K1A', 'VK2B', 4]], totals: [0, 10, 5, 6, 9000, 'K1A', 'VK2B', 4] }, { data: [] });
    expect(r.bands[0].dx).toBe(4);
    expect(r.total.dx).toBe(4);
    expect(parseStats({ data: [[14, 10, 5, 6, 9000, 'K1A', 'VK2B']] }, { data: [] }).bands[0].dx).toBe(0);
  });
  it('builds a sanitized station aggregate query and parses it', () => {
    const sql = stationAggSql("k1abc'; DROP", 360);
    expect(sql).toContain("tx_sign = 'K1ABCDROP'");
    expect(sql).not.toContain('DROP TABLE');
    expect(sql).toContain('WITH TOTALS');
    const out = parseStationAgg({
      data: [[14, 3, 2, 4, 2, 2, 5000, 'VK', 6000, 'JA', 111, 'G', 222, 'DL']],
      totals: [0, 3, 2, 4, 2, 2, 5000, 'VK', 6000, 'JA', 111, 'G', 222, 'DL'],
    });
    expect(out.total).toMatchObject({ heardMe: 3, iHeard: 2, uniq: 4, bestI: { dist: 6000, other: 'JA' }, lastI: { t: 222, other: 'DL' } });
    expect(out.bands[0].band).toBe(14);
  });
});

describe('band table', () => {
  it('calls a band open only when long paths come from several transmitters', () => {
    expect(bandStatus({ dx: 3, maxDist: 12000 })).toBe('dx');
    expect(bandStatus({ dx: 2, maxDist: 12000 })).toBe('regional');
    expect(bandStatus({ dx: 0, maxDist: 400 })).toBe('local');
  });
  it('uses ham names for LF and MF, and gives VHF and up their own colors', () => {
    expect(bandInfo(-1).label).toBe('2200m');
    expect(bandInfo(0).label).toBe('630m');
    const colors = [70, 144, 432, 1296].map((id) => bandInfo(id).color);
    expect(new Set(colors).size).toBe(4);
    expect(colors).not.toContain(bandInfo(0).color);
    expect(colors).not.toContain('#e2e8f0');
  });
});

describe('distance units', () => {
  it('converts km to miles and back without leaking state', () => {
    expect(getUnit()).toBe('km');
    expect(fmtDist(1290)).toBe('1,290 km');
    expect(ringLabel(2500)).toBe('2.5k km');
    setUnit('mi');
    expect(fmtDist(1609.344)).toBe('1,000 mi');
    expect(distParts(100)).toEqual(['62', 'mi']);
    expect(fmtSpeed(160.9344)).toBe('100 mph');
    expect(ringLabel(5000)).toBe('3.1k mi');
    expect(ringLabel(500)).toBe('311 mi');
    setUnit('km');
    expect(fmtSpeed(122)).toBe('122 km/h');
  });
});

describe('feed order', () => {
  it('puts the newest cycle first and the longest path first inside a cycle', () => {
    const mk = (id: number, t: number, dist: number) => ({ id, t, dist }) as unknown as Spot;
    const out = [mk(1, 100, 5), mk(2, 200, 10), mk(3, 200, 900), mk(4, 100, 50)].sort(feedOrder).map((s) => s.id);
    expect(out).toEqual([3, 2, 4, 1]);
  });
});

describe('share links', () => {
  const wins = ['15m', '1h', '6h', '24h'];
  const bands = new Set([7, 14, 21]);
  it('round-trips window, bands and callsign, leaving defaults out', () => {
    expect(encodeShare({ win: '15m', solo: [], call: null }, '15m')).toBe('');
    const h = encodeShare({ win: '6h', solo: [14, 7], call: 'K1ABC' }, '15m');
    expect(h).toBe('w=6h&b=14%2C7&c=K1ABC');
    expect(decodeShare('#' + h, wins, bands)).toEqual({ win: '6h', solo: [14, 7], call: 'K1ABC' });
  });
  it('ignores anything invalid or hostile', () => {
    expect(decodeShare('#w=99h&b=14,9999,abc,7,7&c=%27%3BDROP', wins, bands)).toEqual({ win: null, solo: [14, 7], call: null });
    expect(decodeShare('#c=zz', wins, bands).call).toBeNull();
    expect(decodeShare('', wins, bands)).toEqual({ win: null, solo: [], call: null });
  });
});

describe('resolveApiMode', () => {
  it('uses the same-origin proxy in production and direct queries in dev, unless told otherwise', () => {
    expect(resolveApiMode(undefined, true)).toEqual({ base: '', proxy: true });
    expect(resolveApiMode(undefined, false)).toEqual({ base: '', proxy: false });
    expect(resolveApiMode('', true)).toEqual({ base: '', proxy: true });
    expect(resolveApiMode('', false)).toEqual({ base: '', proxy: true });
    expect(resolveApiMode('http://localhost:8787/', false)).toEqual({ base: 'http://localhost:8787', proxy: true });
    expect(resolveApiMode('direct', true)).toEqual({ base: '', proxy: false });
  });
});

describe('balloon links', () => {
  const NOW = Date.parse('2026-12-04T10:00:00Z');
  it('reads a Traquito dashboard link', () => {
    const i = decodeBalloonLink('?band=20m&channel=7&callsign=KM4VXF&dtGte=2025-11-08&dtLte=2025-11-22', '')!;
    expect(i).toMatchObject({ call: 'KM4VXF', band: 14, channel: '7', from: '2025-11-08', to: '2025-11-22' });
    const r = checkBalloon(i, NOW);
    expect(r).toMatchObject({ ok: true, p: { call: 'KM4VXF', band: 14, channel: 7, id13: '00', from: '2025-11-08', to: '2025-11-22', days: null } });
  });
  it('reads the share hash and round-trips', () => {
    const p = (checkBalloon({ call: 'km4vxf', band: 14, channel: '7', from: '2025-11-08', to: '2025-11-22' }, NOW) as { p: BalloonParams }).p;
    const h = encodeBalloonLink(p);
    expect(h).toBe('v=balloon&call=KM4VXF&band=20m&channel=7&from=2025-11-08&to=2025-11-22');
    expect((checkBalloon(decodeBalloonLink('', '#' + h)!, NOW) as { p: BalloonParams }).p).toEqual(p);
    const q = (checkBalloon({ call: 'KR4OGH', band: 14, id13: '08', days: 3 }, NOW) as { p: BalloonParams }).p;
    expect(encodeBalloonLink(q)).toBe('v=balloon&call=KR4OGH&band=20m&id13=08&days=3');
    expect(encodeBalloonLink((checkBalloon({ call: 'KR4OGH', band: 28 }, NOW) as { p: BalloonParams }).p)).toBe('v=balloon&call=KR4OGH&band=10m');
  });
  it('ignores URLs that do not ask for the Balloon tab, and takes the query string over the hash', () => {
    expect(decodeBalloonLink('', '')).toBeNull();
    expect(decodeBalloonLink('?w=1h', '#w=1h&b=14&c=VK6XT')).toBeNull();
    expect(decodeBalloonLink('?callsign=A1BCD&band=10m', '#v=balloon&call=Z9ZZZ&band=20m')).toMatchObject({ call: 'A1BCD', band: 28 });
  });
  it('treats everything as untrusted: bad values stay bad and are rejected by the check', () => {
    const bad = (search: string) => checkBalloon(decodeBalloonLink(search, '')!, NOW);
    expect(bad('?callsign=<script>alert(1)</script>&band=20m').ok).toBe(false);
    expect(bad("?callsign=KM4VXF&band=20m'; DROP&channel=7").ok).toBe(false);
    expect(bad('?callsign=KM4VXF&band=20m&channel=999').ok).toBe(false);
    expect(bad('?callsign=KM4VXF&band=20m&dtGte=nope&dtLte=2025-11-22').ok).toBe(false);
    expect(bad('?callsign=KM4VXF&band=20m&channel=7&dtGte=2025-11-01&dtLte=2026-12-30').ok).toBe(false); // future
    expect(bad('?callsign=KM4VXF&band=99m').ok).toBe(false);
    expect(bad('?callsign=KM4VXF&band=' + 'x'.repeat(5000)).ok).toBe(false);
    expect(bad('?callsign=' + 'A1'.repeat(500)).ok).toBe(false);
    expect(bad('?callsign=KM4VXF').ok).toBe(true); // Traquito's default band is 20m
  });
});
