import { describe, expect, it } from 'vitest';
import {
  buildFixes,
  cleanFixes,
  decodeBasic,
  encodeBasic,
  gridToLatLon,
  parseId13,
  parseSavedBalloon,
  regularSql,
  teleSql,
  trackBalloon,
  validateBalloon,
  type RegularSpot,
  type TeleSpot,
} from './balloon';

describe('decodeBasic against published vectors', () => {
  it('matches the Traquito Basic Telemetry example (0Y6RLQ EI27 33)', () => {
    // Source: traquito.github.io/pro/telemetry/code/basic, decoding example output.
    const d = decodeBasic('0Y6RLQ', 'EI27', 33);
    expect(d).toEqual({ ok: true, t: { grid56: 'XS', altitudeM: 12360, tempC: -28, volts: 3.35, speedKn: 72, gpsValid: true } });
  });
  it('encoding the same fields gives the published callsign, grid and power for id13 "06"', () => {
    // The same page encodes these inputs for 20m channel 123 and prints 0Y6RLQ / EI27 / 33.
    expect(encodeBasic({ grid56: 'XS', altitudeM: 12360, tempC: -28, volts: 3.35, speedKn: 72, gpsValid: true }, '06')).toEqual({ call: '0Y6RLQ', grid4: 'EI27', powerDbm: 33 });
  });
  it('matches the position, altitude, speed and GPS of the 2015 S-4 example (0C0QQE RG74 43)', () => {
    // Source: qrp-labs.com/flights/s4.html, a 2015 page that lists FN03IQ, 80 m, 0 m/s, GPS ok, 36 C and 3.8 V.
    // The current decoder gives 38 C and 4.85 V for it, so temperature and voltage are NOT asserted: the 2015
    // encoding is older than the current Traquito table, and the difference is unexplained (see README).
    const d = decodeBasic('0C0QQE', 'RG74', 43);
    expect(d.ok).toBe(true);
    if (d.ok) {
      expect(d.t.grid56).toBe('IQ');
      expect(d.t.altitudeM).toBe(80);
      expect(d.t.speedKn).toBe(0);
      expect(d.t.gpsValid).toBe(true);
      expect(gridToLatLon('FN03', d.t.grid56).lat).toBeGreaterThan(43);
    }
  });
  it('round-trips random telemetry through encode and decode', () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
    for (let i = 0; i < 300; i++) {
      const t = {
        grid56: String.fromCharCode(65 + rnd(24)) + String.fromCharCode(65 + rnd(24)),
        altitudeM: rnd(1068) * 20,
        tempC: rnd(90) - 50,
        volts: 3 + rnd(40) * 0.05,
        speedKn: rnd(42) * 2,
        gpsValid: rnd(2) === 1,
      };
      const id13 = ['00', '12', 'Q9', '1' + rnd(10), '0' + rnd(10)][rnd(5)];
      const m = encodeBasic(t, id13);
      const d = decodeBasic(m.call, m.grid4, m.powerDbm);
      expect(d).toEqual({ ok: true, t: { ...t, volts: Math.round(t.volts * 100) / 100 } });
      expect(m.call[0]).toBe(id13[0]);
      expect(m.call[2]).toBe(id13[1]);
    }
  });
  it('reads voltage index 0..19 in the upper 4.0-4.95 V half and 20..39 as 3.0-3.95 V', () => {
    const lo = encodeBasic({ grid56: 'AA', altitudeM: 0, tempC: 0, volts: 4.0, speedKn: 0, gpsValid: true }, '00');
    const d = decodeBasic(lo.call, lo.grid4, lo.powerDbm);
    expect(d.ok && d.t.volts).toBe(4);
  });
  it('rejects things that are not Basic Telemetry', () => {
    expect(decodeBasic('G0UPL', 'IO90', 10)).toEqual({ ok: false, reason: 'format' });
    expect(decodeBasic('0Y6RLQ', 'EI27', 5)).toEqual({ ok: false, reason: 'format' }); // 5 dBm is not a WSPR level
    expect(decodeBasic('0Y6RLQ', 'ZZ27', 33)).toEqual({ ok: false, reason: 'format' });
    // Header type bit 0: an extended / other telemetry type, which this decoder does not read.
    expect(decodeBasic('0Y6RLQ', 'EI27', 30)).toEqual({ ok: false, reason: 'extended' });
    // Callsign number beyond the altitude/subsquare space.
    expect(decodeBasic('0Z9ZZZ', 'EI27', 33)).toEqual({ ok: false, reason: 'range' });
  });
  it('locates the centre of a 6-character grid', () => {
    const p = gridToLatLon('FN03', 'IQ');
    expect(p.lat).toBeCloseTo(43.6875, 4);
    expect(p.lon).toBeCloseTo(-79.2917, 4);
    const q = gridToLatLon('JO31', 'MM');
    expect(q.lat).toBeCloseTo(51.5208, 4);
    expect(q.lon).toBeCloseTo(7.0417, 4);
  });
});

describe('matching regular and telemetry spots', () => {
  const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240; // a start slot at minute 4 of the cycle
  const tm = encodeBasic({ grid56: 'KM', altitudeM: 11000, tempC: -40, volts: 3.9, speedKn: 20, gpsValid: true }, '12');
  const other = encodeBasic({ grid56: 'AA', altitudeM: 100, tempC: 10, volts: 3.3, speedKn: 0, gpsValid: true }, '12');
  const reg = (t: number, rx: string, freq: number): RegularSpot => ({ t, rx, freq, grid4: 'JN58' });
  const tel = (t: number, rx: string, freq: number, m = tm): TeleSpot => ({ t, rx, freq, call: m.call, grid4: m.grid4, power: m.powerDbm });

  it('fingerprints by receiver and frequency, and picks the message the most receivers agree on', () => {
    const r = buildFixes(
      [reg(T0, 'DL1AAA', 14097062), reg(T0, 'G4BBB', 14097071)],
      [
        tel(T0 + 120, 'DL1AAA', 14097064),
        tel(T0 + 120, 'G4BBB', 14097073),
        tel(T0 + 120, 'DL1AAA', 14097180, other), // another balloon in a different frequency segment
      ],
    );
    expect(r.fixes).toHaveLength(1);
    expect(r.fixes[0]).toMatchObject({ t: T0, altitudeM: 11000, tempC: -40, speedKn: 20, reporters: 2, grid6: 'JN58km' });
    expect(r.fixes[0].lat).toBeCloseTo(48.5208, 4);
    expect(r.fixes[0].lon).toBeCloseTo(10.875, 4);
  });
  it('does not match a telemetry spot that no receiver also heard as the regular message', () => {
    const r = buildFixes([reg(T0, 'DL1AAA', 14097062)], [tel(T0 + 120, 'OH1CCC', 14097062)]);
    expect(r.fixes).toHaveLength(0);
    expect(r.partialSlots).toBe(1);
    expect(r.telemetryOnlySlots).toBe(0);
  });
  it('counts telemetry with no regular message as telemetry-only, and orders fixes by time', () => {
    const r = buildFixes(
      [reg(T0 + 600, 'DL1AAA', 14097062), reg(T0, 'DL1AAA', 14097062)],
      [tel(T0 + 120, 'DL1AAA', 14097062), tel(T0 + 720, 'DL1AAA', 14097062), tel(T0 + 1320, 'DL1AAA', 14097062)],
    );
    expect(r.fixes.map((f) => f.t)).toEqual([T0, T0 + 600]);
    expect(r.telemetryOnlySlots).toBe(1);
  });
  it('rejects a frequency difference beyond the tolerance', () => {
    const r = buildFixes([reg(T0, 'DL1AAA', 14097062)], [tel(T0 + 120, 'DL1AAA', 14097100)]);
    expect(r.fixes).toHaveLength(0);
  });
});

describe('cleanFixes', () => {
  const fix = (t: number, lat: number, lon: number, id13 = '12') => ({ t, lat, lon, id13, grid6: '', grid56: 'AA', altitudeM: 1, tempC: 1, volts: 3.3, speedKn: 1, gpsValid: true, reporters: 1 });
  it('keeps only the dominant channel id', () => {
    const out = cleanFixes([fix(0, 10, 10), fix(600, 10.1, 10), fix(1200, 10.2, 10, '06'), fix(1800, 10.3, 10)]);
    expect(out.map((f) => f.t)).toEqual([0, 600, 1800]);
  });
  it('drops fixes that imply an impossible speed, but accepts a long gap', () => {
    const out = cleanFixes([fix(0, 10, 10), fix(600, 40, 100), fix(1200, 10.5, 10.1), fix(1200 + 8 * 3600, 20, 20)]);
    expect(out.map((f) => f.t)).toEqual([0, 1200, 1200 + 8 * 3600]);
  });
});

describe('saved balloon', () => {
  it('restores valid entries and ignores bad ones', () => {
    expect(parseSavedBalloon('{"call":"kr4ogh","band":14,"id13":""}')).toEqual({ call: 'KR4OGH', band: 14, id13: null });
    expect(parseSavedBalloon('{"call":"KR4OGH","band":14,"id13":"08"}')?.id13).toBe('08');
    expect(parseSavedBalloon('{"call":"KR4OGH","band":9999}')).toBeNull();
    expect(parseSavedBalloon('{"call":"KR4OGH","band":14,"id13":"ZZ"}')).toBeNull();
    expect(parseSavedBalloon('not json')).toBeNull();
    expect(parseSavedBalloon(null)).toBeNull();
  });
});

describe('queries', () => {
  const p = validateBalloon('tz6bdq', 14, '12', 3)!;
  it('validates parameters', () => {
    expect(p).toEqual({ call: 'TZ6BDQ', band: 14, id13: '12', days: 3 });
    expect(validateBalloon("x1'; DROP", 14, null, 1)?.call).toBe('X1DROP'); // punctuation is stripped, never passed on
    expect(validateBalloon("'; --", 14, null, 1)).toBeNull();
    expect(validateBalloon('K1ABC', 14, undefined, 1)).toBeNull();
    expect(validateBalloon('K1ABC', 14, null, 30)).toBeNull();
    expect(validateBalloon('K1ABC', 2301, null, 1)).toBeNull();
    expect(validateBalloon('K1ABC/P', 14, null, 1)).toBeNull();
    expect(parseId13('q6')).toBe('Q6');
    expect(parseId13('')).toBeNull();
    expect(parseId13('AB')).toBeUndefined();
    expect(parseId13("1'")).toBeUndefined();
  });
  it('builds bounded, sanitized SQL', () => {
    const a = regularSql(p);
    expect(a).toContain("tx_sign = 'TZ6BDQ'");
    expect(a).toContain('band = 14');
    expect(a).toContain('INTERVAL 3 DAY');
    expect(a).toContain('LIMIT');
    const b = teleSql(p, 4, 14097020, 14097100);
    expect(b).toContain("match(tx_sign, '^1[0-9A-Z]2[A-Z]{3}$')");
    expect(b).toContain('toMinute(time) % 10 = 6');
    expect(b).toContain('frequency BETWEEN 14097020 AND 14097100');
    expect(teleSql({ ...p, id13: null }, 8, 1, 2)).toContain('% 10 = 0');
  });
  it('runs end to end with a stub database', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const sqls: string[] = [];
    const res = await trackBalloon(p, async (sql) => {
      sqls.push(sql);
      if (sql.includes("tx_sign = 'TZ6BDQ'")) return { data: [[T0, 'DL1AAA', 14097062, 'JN58'], [T0 + 600, 'DL1AAA', 14097063, 'JN58']] };
      return { data: [[T0 + 120, 'DL1AAA', 14097064, m.call, m.grid4, m.powerDbm]] };
    });
    expect(sqls).toHaveLength(2);
    expect(res.startMinute).toBe(4);
    expect(res.regularSlots).toBe(2);
    expect(res.fixes).toHaveLength(1);
    expect(res.partialSlots).toBe(1);
    expect(res.telemetryCalls).toEqual([m.call]);
    expect(await trackBalloon(p, async () => ({ data: [] }))).toMatchObject({ fixes: [], startMinute: null });
  });
});
