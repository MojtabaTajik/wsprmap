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
    // The difference is explained. The page's 36 C contradicts its own formula: index 88 of the temperature
    // scale is 38 C. Its voltage came from the old 3.00 + 0.05 * index mapping (3.85 V, shown as 3.8 V),
    // while the current U4B/Traquito mapping reads the same index as 4.85 V.
    const d = decodeBasic('0C0QQE', 'RG74', 43);
    expect(d.ok).toBe(true);
    if (d.ok) {
      expect(d.t.grid56).toBe('IQ');
      expect(d.t.altitudeM).toBe(80);
      expect(d.t.speedKn).toBe(0);
      expect(d.t.gpsValid).toBe(true);
      expect(d.t.tempC).toBe(38);
      expect(d.t.volts).toBe(4.85);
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
  it('matches hand-computed voltage indexes from the spec formula ((V-3)/0.05+20)%40', () => {
    // Indexes worked out by hand, not by the code under test: 3.35 V -> 7+20 = 27, 4.85 V -> 37+20 = 57 % 40 = 17.
    // Both are published decodes (Traquito example, S-4). The wrapped half 4.00-4.95 V is index 0-19.
    const idx = (v: number) => (Math.round((v - 3) / 0.05) + 20) % 40;
    expect(idx(3.35)).toBe(27);
    expect(idx(4.85)).toBe(17);
    const traquito = decodeBasic('0Y6RLQ', 'EI27', 33);
    const s4 = decodeBasic('0C0QQE', 'RG74', 43);
    expect(traquito.ok && idx(traquito.t.volts)).toBe(27);
    expect(s4.ok && idx(s4.t.volts)).toBe(17);
    // Boundaries of both halves: [volts, hand-computed index]
    for (const [v, i] of [[3.0, 20], [3.95, 39], [4.0, 0], [4.95, 19]] as const) {
      expect(idx(v)).toBe(i);
      const m = encodeBasic({ grid56: 'AA', altitudeM: 0, tempC: 0, volts: v, speedKn: 0, gpsValid: true }, '00');
      const d = decodeBasic(m.call, m.grid4, m.powerDbm);
      expect(d.ok && d.t.volts).toBe(v);
    }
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

describe('cleanFixes with a bad first fix', () => {
  const fix = (t: number, lat: number, lon: number, id13 = '12') => ({ t, lat, lon, id13, grid6: '', grid56: 'AA', altitudeM: 1, tempC: 1, volts: 3.3, speedKn: 1, gpsValid: true, reporters: 1 });
  it('keeps the good track when the first fix is wrong', () => {
    const good = Array.from({ length: 40 }, (_, i) => fix(600 * (i + 1), 10 + i * 0.01, 10));
    const out = cleanFixes([fix(0, 60, 100), ...good]);
    expect(out).toHaveLength(40);
    expect(out[0].t).toBe(600);
  });
  it('drops an outlier in the middle and keeps a track that restarts after a long gap', () => {
    const run = [fix(0, 10, 10), fix(600, 10.01, 10), fix(1200, 50, 80), fix(1800, 10.02, 10)];
    expect(cleanFixes(run).map((f) => f.t)).toEqual([0, 600, 1800]);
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
    expect(a).toContain('ORDER BY time DESC LIMIT 20000'); // truncation must drop the OLDEST rows
    const b = teleSql(p, 4, 14097020, 14097100);
    expect(b).toContain("match(tx_sign, '^1[0-9A-Z]2[A-Z]{3}$')");
    expect(b).toContain('toMinute(time) % 10 = 6');
    expect(b).toContain('frequency BETWEEN 14097020 AND 14097100');
    expect(b).toContain('ORDER BY time DESC LIMIT 30000');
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
  it('reverses newest-first rows, and flags a result cut off at the row limit', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const full = Array.from({ length: 20000 }, (_, i) => [T0 + 600 * (20000 - i), 'DL1AAA', 14097062, 'JN58']); // newest first
    const res = await trackBalloon(p, async (sql) => (sql.includes("tx_sign = 'TZ6BDQ'") ? { data: full } : { data: [[T0 + 600 * 20000 + 120, 'DL1AAA', 14097062, m.call, m.grid4, m.powerDbm]] }));
    expect(res.truncated).toBe(true);
    expect(res.fixes).toHaveLength(1);
    expect(res.fixes[0].t).toBe(T0 + 600 * 20000); // the NEWEST slot is kept and matched
    const small = await trackBalloon(p, async (sql) => (sql.includes("tx_sign = 'TZ6BDQ'") ? { data: [[T0, 'DL1AAA', 14097062, 'JN58']] } : { data: [] }));
    expect(small.truncated).toBe(false);
  });
  it('chooses the start minute by distinct slot times, not spot count', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600);
    // Balloon at minute 4 for 6 cycles, heard by 1 receiver. A home station on the same call at minute 0 is
    // heard by 50 receivers in 2 cycles: more spots, fewer distinct slots.
    const balloon = Array.from({ length: 6 }, (_, i) => [T0 + 240 + 600 * i, 'DL1AAA', 14097062, 'JN58']);
    const home = Array.from({ length: 100 }, (_, i) => [T0 + 600 * (i % 2), `RX${i}`, 14097500, 'IO91']);
    const res = await trackBalloon(p, async (sql) => (sql.includes("tx_sign = 'TZ6BDQ'") ? { data: [...balloon, ...home] } : { data: [] }));
    expect(res.startMinute).toBe(4);
    expect(res.freqHz).toBe(14097062); // the home station's frequency does not enter the median
    expect(res.regularSlots).toBe(6);
  });
  it('counts telemetry only for the matched flight, not other balloons in the lane', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const mine = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const other = encodeBasic({ grid56: 'AA', altitudeM: 100, tempC: 10, volts: 3.3, speedKn: 0, gpsValid: true }, '06');
    const q = { ...p, id13: null };
    const res = await trackBalloon(q, async (sql) => {
      if (sql.includes("tx_sign = 'TZ6BDQ'")) return { data: [[T0, 'DL1AAA', 14097062, 'JN58']] };
      return { data: [[T0 + 120, 'DL1AAA', 14097062, mine.call, mine.grid4, mine.powerDbm], [T0 + 120, 'XX9ZZZ', 14097040, other.call, other.grid4, other.powerDbm], [T0 + 720, 'XX9ZZZ', 14097040, other.call, other.grid4, other.powerDbm]] };
    });
    expect(res.fixes).toHaveLength(1);
    expect(res.telemetryCalls).toEqual([mine.call]);
    expect(res.telemetryOnlySlots).toBe(0); // the other balloon's lone telemetry slot is not ours
  });
  it('takes the frequency from one vote per slot, so a home station in the same minute does not win', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240; // minute 4
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const balloon = Array.from({ length: 6 }, (_, i) => [T0 + 600 * i, 'DL1AAA', 14097062, 'JN58']);
    // Same call, same minute of the cycle, other cycles: 2 slots heard by 50 receivers at another frequency.
    const home = Array.from({ length: 100 }, (_, i) => [T0 + 600 * (7 + (i % 2)), `RX${i}`, 14097500, 'IO91']);
    const sqls: string[] = [];
    const res = await trackBalloon(p, async (sql) => {
      sqls.push(sql);
      if (sql.includes("tx_sign = 'TZ6BDQ'")) return { data: [...home, ...balloon].reverse() };
      return { data: [[T0 + 120, 'DL1AAA', 14097062, m.call, m.grid4, m.powerDbm]] };
    });
    expect(res.freqHz).toBe(14097062);
    expect(sqls[1]).toContain('BETWEEN 14097022 AND 14097102');
    expect(res.fixes).toHaveLength(1);
    expect(res.regularSlots).toBe(6); // the home station's slots are not ours
    expect(res.partialSlots).toBe(5);
  });
  it('when both queries are cut off, only the span both cover is counted', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    // Regular: 20000 slots, newest first. Telemetry: 3 receivers for each of only the newest 10000 slots (30000 rows).
    const reg = Array.from({ length: 20000 }, (_, k) => [T0 + 600 * (19999 - k), 'DL1AAA', 14097062, 'JN58']);
    const tele: unknown[][] = [];
    for (let i = 19999; i >= 10000; i--) for (const rx of ['A', 'B', 'C']) tele.push([T0 + 600 * i + 120, rx === 'A' ? 'DL1AAA' : rx, 14097062, m.call, m.grid4, m.powerDbm]);
    const res = await trackBalloon(p, async (sql) => (sql.includes("tx_sign = 'TZ6BDQ'") ? { data: reg } : { data: tele }));
    expect(res.truncated).toBe(true);
    // Without clipping: 20000 regular slots, about 10000 "without telemetry". With it: only slots newer than the oldest telemetry slot.
    expect(res.regularSlots).toBe(9999);
    expect(res.partialSlots).toBeLessThan(10);
    expect(res.telemetryOnlySlots).toBe(0);
  }, 30000);
});
