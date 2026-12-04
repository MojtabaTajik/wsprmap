import { describe, expect, it } from 'vitest';
import { distanceKm } from './geo';
import {
  anchorLimitKm,
  anchorTelemetryOnly,
  buildFixes,
  cleanFixes,
  decodeBasic,
  encodeBasic,
  gridBlock,
  gridToLatLon,
  parseId13,
  parseSavedBalloon,
  regularSql,
  teleSql,
  trackBalloon,
  validateBalloon,
  balloonQuery,
  checkBalloon,
  isSettled,
  parseChannel,
  parseDate,
  chargeWeight,
  LONG_REGULAR_LIMIT,
  LONG_TELE_LIMIT,
  refreshMinutes,
  regularLimit,
  REGULAR_LIMIT,
  spanDays,
  TELE_LIMIT,
  teleLimit,
  type BalloonInput,
  type Fix,
  type BalloonParams,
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
  it('keeps position and altitude when the temperature index is 90 or 91, and flags the temperature', () => {
    // Real message from GOL11 (2026-12-02 09:20 UTC, heard by 0K6PAG RN29 27): temperature index 90 is above the
    // 39 C top of the scale. The grid, the altitude and the speed are valid, so the fix is kept.
    const d = decodeBasic('0K6PAG', 'RN29', 27);
    expect(d.ok).toBe(true);
    if (d.ok) {
      expect(d.t).toMatchObject({ grid56: 'OC', altitudeM: 13640, tempC: 40, tempCapped: true, gpsValid: true });
    }
    // Index 91 is the largest value the grid and power fields can carry (RR99 with the highest power).
    const top = decodeBasic('0K6PAG', 'RR99', 60);
    expect(top.ok && top.t.tempCapped).toBe(true);
    // 89 is the top of the scale and is not flagged.
    const m = encodeBasic({ grid56: 'AA', altitudeM: 0, tempC: 39, volts: 3.3, speedKn: 0, gpsValid: true }, '00');
    const ok = decodeBasic(m.call, m.grid4, m.powerDbm);
    expect(ok.ok && ok.t.tempC).toBe(39);
    expect(ok.ok && ok.t.tempCapped).toBeUndefined();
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

describe('matching with receiver calibration errors, other flights and single candidates', () => {
  const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
  const mine = encodeBasic({ grid56: 'KM', altitudeM: 11000, tempC: -40, volts: 3.9, speedKn: 20, gpsValid: true }, '12');
  const theirs = encodeBasic({ grid56: 'AA', altitudeM: 100, tempC: 10, volts: 3.3, speedKn: 0, gpsValid: true }, '06');
  const reg = (t: number, rx: string, freq: number): RegularSpot => ({ t, rx, freq, grid4: 'JN58' });
  const tel = (t: number, rx: string, freq: number, m = mine): TeleSpot => ({ t, rx, freq, call: m.call, grid4: m.grid4, power: m.powerDbm });

  it('pairs a receiver that is 169 Hz off, because both of its reports carry the same error', () => {
    const r = buildFixes([reg(T0, '9K2SWL', 14096893)], [tel(T0 + 120, '9K2SWL', 14096895)]);
    expect(r.fixes).toHaveLength(1);
    expect(r.fixes[0].reporters).toBe(1);
  });
  it('takes the slot from the message most receivers agree on, even when another flight is also heard', () => {
    const r = buildFixes([reg(T0, 'A', 14097060), reg(T0, 'B', 14097061)], [tel(T0 + 120, 'A', 14097062), tel(T0 + 120, 'B', 14097063), tel(T0 + 120, 'A', 14097066, theirs)]);
    expect(r.fixes[0].id13).toBe('12');
  });
  it('accepts the only in-lane message with the known id13 when no receiver heard both, and flags it', () => {
    const lane = { center: 14097060, offsets: new Map([['B', 0]]) };
    const regular = [reg(T0, 'A', 14097060)];
    const telemetry = [tel(T0 + 120, 'B', 14097064)];
    expect(buildFixes(regular, telemetry).fixes).toHaveLength(0); // no id13 known: no guess
    const r = buildFixes(regular, telemetry, { lane });
    expect(r.fixes).toHaveLength(1);
    expect(r.fixes[0]).toMatchObject({ single: true, reporters: 1, altitudeM: 11000 });
  });
  it('does not take the next lane\'s flight: same id13 and minute, 40 Hz away, heard by a receiver with no shared report', () => {
    // Lanes of one id13 and minute are 40 Hz apart. Channel 7 and channel 2 on 20m share id13 00 and minute 2.
    const other = { center: 14097060, offsets: new Map([['C', 0]]) };
    const regular = [reg(T0, 'A', 14097058)];
    const nextLane = [tel(T0 + 120, 'C', 14097030, { ...mine, call: '0' + mine.call.slice(1, 2) + '0' + mine.call.slice(3) })]; // 30 Hz below our lane centre
    expect(buildFixes(regular, nextLane, { lane: other }).fixes).toHaveLength(0);
    // A receiver with no measured offset is never trusted for a lone message, even exactly on the lane.
    const unknown = buildFixes(regular, [tel(T0 + 120, 'Z', 14097060)], { lane: other });
    expect(unknown.fixes).toHaveLength(0);
    // The same message inside +-20 Hz of the corrected lane centre is accepted.
    expect(buildFixes(regular, [tel(T0 + 120, 'C', 14097075)], { lane: other }).fixes).toHaveLength(1);
    expect(buildFixes(regular, [tel(T0 + 120, 'C', 14097085)], { lane: other }).fixes).toHaveLength(0);
  });
  it('does not guess when two different in-lane messages compete, or the message is out of lane', () => {
    const lane = { center: 14097060, offsets: new Map([['B', 0], ['C', 0]]) };
    const two = buildFixes([reg(T0, 'A', 14097060)], [tel(T0 + 120, 'B', 14097064), tel(T0 + 120, 'C', 14097062, { ...theirs, call: '1' + theirs.call.slice(1) })], { lane });
    expect(two.fixes).toHaveLength(0);
    const far = buildFixes([reg(T0, 'A', 14097060)], [tel(T0 + 120, 'B', 14097160)], { lane });
    expect(far.fixes).toHaveLength(0);
    // The receiver's own offset moves its lane: B reads everything 100 Hz high.
    const own = buildFixes([reg(T0, 'A', 14097060)], [tel(T0 + 120, 'B', 14097160)], { lane: { center: 14097060, offsets: new Map([['B', 100]]) } });
    expect(own.fixes).toHaveLength(1);
  });
});

describe('telemetry heard without its regular message', () => {
  const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
  const lane = { center: 14097060, offsets: new Map([['DL1AAA', 0], ['G4BBB', 0]]) };
  const at = (grid4: string, grid56: string, t: number): Fix => {
    const pos = gridToLatLon(grid4, grid56);
    return { t, ...pos, grid6: grid4 + grid56.toLowerCase(), grid56, id13: '12', reporters: 2, altitudeM: 11000, tempC: 0, volts: 3.3, speedKn: 10, gpsValid: true };
  };
  const msg = (grid56: string, t: number, rx = 'DL1AAA', freq = 14097062, id13 = '12') => {
    const m = encodeBasic({ grid56, altitudeM: 11000, tempC: 0, volts: 3.3, speedKn: 10, gpsValid: true }, id13);
    return { t, rx, freq, call: m.call, grid4: m.grid4, power: m.powerDbm } as TeleSpot;
  };

  it('takes the 4-character grid from the nearest fix within 10 minutes, across a grid border', () => {
    // The anchor is in the top row of JN58; 10 minutes later the balloon is in the bottom row of JN59, about 9 km north.
    const fixes = [at('JN58', 'AX', T0)];
    const out = anchorTelemetryOnly(fixes, [msg('AA', T0 + 600 + 120)], new Set([T0]), lane);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ t: T0 + 600, grid6: 'JN59aa', anchored: true, altitudeM: 11000 });
    expect(distanceKm(out[0].lat, out[0].lon, fixes[0].lat, fixes[0].lon)).toBeLessThan(15);
  });
  it('does not anchor beyond 10 minutes, farther than 45 km, on competing messages, or in a slot that has a regular message', () => {
    const fixes = [at('JN58', 'MM', T0)];
    expect(anchorTelemetryOnly(fixes, [msg('MM', T0 + 1200 + 120)], new Set([T0]), lane)).toHaveLength(0); // 20 minutes
    expect(anchorTelemetryOnly(fixes, [msg('AA', T0 + 600 + 120)], new Set([T0]), lane)).toHaveLength(0); // same grid: 80 km from the fix
    expect(anchorTelemetryOnly(fixes, [msg('MM', T0 + 600 + 120), msg('MN', T0 + 600 + 120, 'G4BBB')], new Set([T0]), lane)).toHaveLength(0);
    expect(anchorTelemetryOnly(fixes, [msg('MM', T0 + 600 + 120)], new Set([T0, T0 + 600]), lane)).toHaveLength(0);
    expect(anchorTelemetryOnly(fixes, [msg('MM', T0 + 600 + 120, 'DL1AAA', 14097160)], new Set([T0]), lane)).toHaveLength(0); // out of lane
    expect(anchorTelemetryOnly([], [msg('MM', T0 + 600 + 120)], new Set(), lane)).toHaveLength(0);
    // The next lane's flight (30 Hz below the centre) and a receiver without an offset are not anchored.
    expect(anchorTelemetryOnly(fixes, [msg('MM', T0 + 600 + 120, 'DL1AAA', 14097030)], new Set([T0]), lane)).toHaveLength(0);
    expect(anchorTelemetryOnly(fixes, [msg('MM', T0 + 600 + 120, 'NOPE')], new Set([T0]), lane)).toHaveLength(0);
  });
  it('keeps the anchor distance under half the grid width at the latitude', () => {
    expect(anchorLimitKm(0)).toBeCloseTo(44.5, 0);
    expect(anchorLimitKm(45)).toBeCloseTo(44.5, 0); // 111 km * cos(45) = 78.6 km half width, so the 45 km cap and the height decide
    expect(anchorLimitKm(70)).toBeLessThan(31); // grids are 76 km wide at 70 N: half is 38 km
    expect(anchorLimitKm(85)).toBeLessThan(8);
  });
  it('wraps at the date line and stays inside the poles', () => {
    expect(gridBlock('RR99')).toHaveLength(6); // north pole row has no neighbours above
    expect(gridBlock('RR99')).toContain('AR09');
    expect(gridBlock('AA00')).toContain('RA90');
  });
  it('adds anchored fixes to the track, and a track built that way passes the speed check', async () => {
    const m0 = msg('MM', T0 + 120);
    const m2 = msg('MM', T0 + 1200 + 120);
    const regs = [T0, T0 + 1200].map((t) => ({ t, rx: 'DL1AAA', freq: 14097062, grid4: 'JN58' }));
    const sqls: string[] = [];
    const res = await trackBalloon(
      { call: 'TZ6BDQ', band: 14, id13: '12', channel: null, days: 1, from: null, to: null },
      async (sql) => (sqls.push(sql), sql.startsWith('SELECT toUnixTimestamp(time), rx_sign, frequency, tx_loc') ? { data: regs.map((r) => [r.t, r.rx, r.freq, r.grid4]) } : { data: [m0, m2, msg('MM', T0 + 600 + 120)].map((x) => [x.t, x.rx, x.freq, x.call, x.grid4, x.power]) }),
    );
    expect(res.fixes.map((f) => [f.t, !!f.anchored])).toEqual([[T0, false], [T0 + 600, true], [T0 + 1200, false]]);
  });
});

describe('saved balloon', () => {
  it('restores valid entries and ignores bad ones', () => {
    expect(parseSavedBalloon('{"call":"kr4ogh","band":14,"id13":""}')).toEqual({ call: 'KR4OGH', band: 14, id13: null, channel: null }); // the shape saved before channels existed
    expect(parseSavedBalloon('{"call":"KR4OGH","band":14,"id13":"08"}')?.id13).toBe('08');
    expect(parseSavedBalloon('{"call":"KM4VXF","band":14,"id13":"","channel":7}')).toEqual({ call: 'KM4VXF', band: 14, id13: '00', channel: 7 });
    expect(parseSavedBalloon('{"call":"KM4VXF","band":14,"channel":7,"id13":"06"}')).toBeNull(); // channel 7 is id13 00
    expect(parseSavedBalloon('{"call":"KR4OGH","band":9999}')).toBeNull();
    expect(parseSavedBalloon('{"call":"KR4OGH","band":14,"id13":"ZZ"}')).toBeNull();
    expect(parseSavedBalloon('{"call":"KR4OGH","band":14,"channel":600}')?.channel).toBeNull(); // out of range is dropped, not trusted
    expect(parseSavedBalloon('not json')).toBeNull();
    expect(parseSavedBalloon(null)).toBeNull();
  });
});

describe('parameters', () => {
  const NOW = Date.parse('2026-12-04T10:00:00Z');
  const check = (o: Partial<BalloonInput> = {}) => checkBalloon({ call: 'KM4VXF', band: 14, ...o }, NOW);
  const err = (o: Partial<BalloonInput>) => {
    const r = check(o);
    return r.ok ? null : r.error;
  };

  it('parses ids, channels and dates strictly', () => {
    expect(parseChannel('7')).toBe(7);
    expect(parseChannel(' 599 ')).toBe(599);
    expect(parseChannel('')).toBeNull();
    for (const bad of ['600', '-1', '1.5', '0x10', '1e2', '7 ; DROP', 'abc', '0007']) expect(parseChannel(bad)).toBeUndefined();
    expect(parseDate('2025-11-08')).toBe('2025-11-08');
    expect(parseDate('2025-11-08T12:30')).toBe('2025-11-08'); // Traquito links may carry a time
    expect(parseDate('2025-11-08 12:30:15')).toBe('2025-11-08');
    expect(parseDate('')).toBeNull();
    for (const bad of ['2025-02-30', '2025-13-01', '25-11-08', '2025-11-8', "2025-11-08'; --", '2025/11/08', 'today']) expect(parseDate(bad)).toBeUndefined();
  });
  it('keeps the rolling period of the old API', () => {
    expect(check()).toEqual({ ok: true, p: { call: 'KM4VXF', band: 14, id13: null, channel: null, days: 1, from: null, to: null } });
    expect(check({ days: 7 }).ok).toBe(true);
    expect(err({ days: 30 })).toMatch(/1, 3 or 7/);
  });
  it('takes the id13 from the channel, and refuses a different one', () => {
    expect(check({ channel: '7' })).toMatchObject({ ok: true, p: { channel: 7, id13: '00' } });
    expect(check({ channel: '7', id13: '00' }).ok).toBe(true);
    expect(err({ channel: '7', id13: '06' })).toMatch(/uses channel id 00/);
    expect(err({ channel: '600' })).toMatch(/0 to 599/);
    expect(err({ id13: 'ZZ' })).toMatch(/two characters/);
  });
  it('checks the date range: order, future, data start, and the cap that depends on the channel', () => {
    expect(check({ channel: '7', from: '2025-11-08', to: '2025-11-22' })).toMatchObject({ ok: true, p: { days: null, from: '2025-11-08', to: '2025-11-22' } });
    expect(err({ from: '2025-11-22', to: '2025-11-08' })).toMatch(/after the To/);
    expect(err({ from: '2026-12-01', to: '2026-12-05' })).toMatch(/future/); // UTC today is 2026-12-04
    expect(check({ from: '2026-12-04', to: '2026-12-04' }).ok).toBe(true); // today is allowed
    expect(err({ from: '2007-12-31', to: '2008-01-02' })).toMatch(/before 2008-01-01/);
    expect(check({ from: '2008-01-01', to: '2008-01-03' }).ok).toBe(true);
    expect(check({ from: '2025-11-02', to: '2025-11-08' }).ok).toBe(true); // 7 days, no channel
    expect(err({ from: '2025-11-01', to: '2025-11-08' })).toMatch(/up to 7 days.*channel/); // 8 days, no channel
    expect(check({ channel: '7', from: '2025-11-01', to: '2025-11-30' }).ok).toBe(true); // 30 days
    expect(check({ channel: '7', from: '2024-12-01', to: '2025-11-30' }).ok).toBe(true); // 365 days
    expect(err({ channel: '7', from: '2024-11-30', to: '2025-11-30' })).toMatch(/up to 365 days/); // 366 days
    expect(err({ from: '2025-11-01', to: '2025-11-08' })).toMatch(/up to 365 days/); // no channel: the hint names the channel cap
    expect(err({ to: '2025-11-08' })).toMatch(/From date/);
    expect(err({ from: '2025-02-30' })).toMatch(/year-month-day/);
    // From alone runs to today (as in a Traquito link that has only dtGte).
    expect(check({ from: '2026-12-01' })).toMatchObject({ ok: true, p: { to: '2026-12-04' } });
  });
  it('knows when a range can no longer change', () => {
    const p = (to: string) => (check({ from: to, to }) as { p: BalloonParams }).p;
    expect(isSettled(p('2026-12-04'), NOW)).toBe(false);
    expect(isSettled(p('2026-12-02'), NOW)).toBe(false); // ended 34 h ago: late uploads still possible
    expect(isSettled(p('2026-12-01'), NOW)).toBe(true);
    expect(isSettled((check() as { p: BalloonParams }).p, NOW)).toBe(false); // rolling
  });
  it('scales limits, refresh time and query cost with the span', () => {
    const p = (from: string, to: string) => (check({ channel: '7', from, to }) as { p: BalloonParams }).p;
    const month = p('2025-11-01', '2025-11-30'); // 30 days
    const year = p('2024-12-01', '2025-11-30'); // 365 days
    expect([spanDays(month), spanDays(year), spanDays((check({ days: 3 }) as { p: BalloonParams }).p)]).toEqual([30, 365, 3]);
    expect([regularLimit(month), teleLimit(month), refreshMinutes(month), chargeWeight(month)]).toEqual([REGULAR_LIMIT, TELE_LIMIT, 5, 1]);
    expect([regularLimit(year), teleLimit(year), refreshMinutes(year), chargeWeight(year)]).toEqual([LONG_REGULAR_LIMIT, LONG_TELE_LIMIT, 30, 13]);
    expect(chargeWeight(p('2025-10-01', '2025-10-31'))).toBe(2); // 31 days
    expect(regularSql(year)).toContain(`LIMIT ${LONG_REGULAR_LIMIT}`);
    expect(teleSql(year, [2], '00', false)).toContain(`LIMIT ${LONG_TELE_LIMIT}`);
    expect(regularSql(month)).toContain(`LIMIT ${REGULAR_LIMIT}`);
  });
  it('serialises to the proxy query, one way or the other', () => {
    expect(balloonQuery((check({ channel: '7', from: '2025-11-08', to: '2025-11-22' }) as { p: BalloonParams }).p)).toEqual({ call: 'KM4VXF', band: '14', channel: '7', from: '2025-11-08', to: '2025-11-22' });
    expect(balloonQuery((check({ id13: '06', days: 3 }) as { p: BalloonParams }).p)).toEqual({ call: 'KM4VXF', band: '14', id13: '06', days: '3' });
  });
});

describe('queries', () => {
  const p = validateBalloon('tz6bdq', 14, '12', 3)!;
  const range = (checkBalloon({ call: 'km4vxf', band: 14, channel: '7', from: '2025-11-08', to: '2025-11-22' }) as { p: BalloonParams }).p;
  const isRegular = (sql: string) => sql.startsWith('SELECT toUnixTimestamp(time), rx_sign, frequency, tx_loc');
  it('validates parameters', () => {
    expect(p).toEqual({ call: 'TZ6BDQ', band: 14, id13: '12', channel: null, days: 3, from: null, to: null });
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
  it('builds bounded, sanitized SQL for a rolling period', () => {
    const a = regularSql(p);
    expect(a).toContain("tx_sign = 'TZ6BDQ'");
    expect(a).toContain('band = 14');
    expect(a).toContain('time > now() - INTERVAL 3 DAY');
    expect(a).not.toContain('toMinute');
    expect(a).toContain(`ORDER BY time DESC LIMIT ${REGULAR_LIMIT}`); // truncation must drop the OLDEST rows
    const b = teleSql(p, [4], '12', false);
    expect(b).toContain("match(tx_sign, '^1[0-9A-Z]2[A-Z]{3}$')");
    expect(b).toContain('toMinute(time) % 10 IN (6)');
    expect(b).not.toContain('frequency BETWEEN'); // a receiver with a large calibration error must not be cut by an absolute lane
    expect(b).not.toContain('rx_sign IN');
    expect(b).toContain(`ORDER BY time DESC LIMIT ${TELE_LIMIT}`);
    expect(teleSql({ ...p, id13: null }, [8, 0, 8], null, true)).toContain('% 10 IN (0, 2)'); // minutes 8 and 0 give telemetry minutes 0 and 2
  });
  it('asks for all candidate minutes in one telemetry query, limited to receivers that heard the callsign', () => {
    const t = teleSql({ ...p, id13: null }, [0, 4, 6], null, true);
    expect(t).toContain('toMinute(time) % 10 IN (2, 6, 8)');
    expect(t).toContain("match(tx_sign, '^[01Q][0-9A-Z][0-9][A-Z]{3}$')");
    expect(t).toContain("rx_sign IN (SELECT rx_sign FROM wspr.rx WHERE time > now() - INTERVAL 3 DAY AND band = 14 AND tx_sign = 'TZ6BDQ')");
  });
  it('uses calendar dates and the channel minute for a range', () => {
    expect(regularSql(range, 2)).toContain("time BETWEEN '2025-11-08 00:00:00' AND '2025-11-22 23:59:59'");
    expect(regularSql(range, 2)).toContain('toMinute(time) % 10 = 2');
    expect(teleSql(range, [2], '00', false)).toContain("match(tx_sign, '^0[0-9A-Z]0[A-Z]{3}$')");
  });
  it('reads telemetry up to 2 minutes past the last day, so 23:58 keeps its 00:00 telemetry', () => {
    expect(teleSql(range, [2], '00', false)).toContain("time BETWEEN '2025-11-08 00:00:00' AND toDateTime('2025-11-22 23:59:59') + 120");
    expect(regularSql(range, 2)).toContain("AND '2025-11-22 23:59:59'");
    expect(teleSql(p, [4], '12', false)).not.toContain('toDateTime');
  });
  it('does not count telemetry at the start of the first day as telemetry-only', async () => {
    const day = Date.parse('2025-11-08T00:00:00Z') / 1000;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '00');
    const res = await trackBalloon(range, async (sql) => (isRegular(sql) ? { data: [[day + 120, 'DL1AAA', 14097062, 'JN58'], [day + 720, 'DL1AAA', 14097062, 'JN58']] } : { data: [[day, 'DL1AAA', 14097062, m.call, m.grid4, m.powerDbm], [day + 840, 'DL1AAA', 14097062, m.call, m.grid4, m.powerDbm]] }));
    expect(res.telemetryOnlySlots).toBe(0); // the 00:00 message answers a regular message of the day before, which is outside the range
    expect(res.fixes).toHaveLength(1);
  });
  it('never lets unvalidated text reach the SQL', () => {
    expect(() => regularSql({ ...range, from: "2025-11-08' OR 1=1 --" })).toThrow();
    expect(() => teleSql(range, [2], "0'", false)).toThrow();
    expect(regularSql({ ...range, call: "KM4VXF'; DROP TABLE x; --" })).toContain("tx_sign = 'KM4VXFDROPTABLEX'");
  });
  it('runs end to end with a stub database', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const sqls: string[] = [];
    const res = await trackBalloon(p, async (sql) => {
      sqls.push(sql);
      if (isRegular(sql)) return { data: [[T0, 'DL1AAA', 14097062, 'JN58'], [T0 + 600, 'DL1AAA', 14097063, 'JN58']] };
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
    const full = Array.from({ length: REGULAR_LIMIT }, (_, i) => [T0 + 600 * (REGULAR_LIMIT - i), 'DL1AAA', 14097062, 'JN58']); // newest first
    const res = await trackBalloon(p, async (sql) => (isRegular(sql) ? { data: full } : { data: [[T0 + 600 * REGULAR_LIMIT + 120, 'DL1AAA', 14097062, m.call, m.grid4, m.powerDbm]] }));
    expect(res.truncated).toBe(true);
    expect(res.fixes).toHaveLength(1);
    expect(res.fixes[0].t).toBe(T0 + 600 * REGULAR_LIMIT); // the NEWEST slot is kept and matched
    const small = await trackBalloon(p, async (sql) => (isRegular(sql) ? { data: [[T0, 'DL1AAA', 14097062, 'JN58']] } : { data: [] }));
    expect(small.truncated).toBe(false);
  });
  it('chooses the start minute by distinct slot times, not spot count', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600);
    // Balloon at minute 4 for 6 cycles, heard by 1 receiver. A home station on the same call at minute 0 is
    // heard by 50 receivers in 2 cycles: more spots, fewer distinct slots, so minute 0 is not even a candidate.
    const balloon = Array.from({ length: 6 }, (_, i) => [T0 + 240 + 600 * i, 'DL1AAA', 14097062, 'JN58']);
    const home = Array.from({ length: 100 }, (_, i) => [T0 + 600 * (i % 2), `RX${i}`, 14097500, 'IO91']);
    const sqls: string[] = [];
    const res = await trackBalloon(p, async (sql) => (sqls.push(sql), isRegular(sql) ? { data: [...balloon, ...home] } : { data: [] }));
    expect(res.startMinute).toBe(4);
    expect(res.freqHz).toBe(14097062); // the home station's frequency does not enter the median
    expect(res.regularSlots).toBe(6);
    expect(sqls[1]).toContain('% 10 IN (6)');
  });
  it('queries telemetry for every candidate minute at once and keeps the minute with the most fixes', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600);
    const ma = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    // Two balloons on one callsign: minute 0 (3 cycles, 1 fix) and minute 6 (6 cycles, all with telemetry).
    const at0 = Array.from({ length: 3 }, (_, i) => [T0 + 600 * i, 'RX1', 14097030, 'JN58']);
    const at6 = Array.from({ length: 6 }, (_, i) => [T0 + 360 + 600 * i, 'RX1', 14097070, 'JN58']);
    const tele = [[T0 + 120, 'RX1', 14097030, ma.call, ma.grid4, ma.powerDbm], ...Array.from({ length: 6 }, (_, i) => [T0 + 480 + 600 * i, 'RX1', 14097070, ma.call, ma.grid4, ma.powerDbm])];
    const sqls: string[] = [];
    const res = await trackBalloon({ ...p, id13: null }, async (sql) => (sqls.push(sql), isRegular(sql) ? { data: [...at0, ...at6].reverse() } : { data: tele.reverse() }));
    expect(sqls).toHaveLength(2);
    expect(sqls[1]).toContain('% 10 IN (2, 8)');
    expect(res.startMinute).toBe(6);
    expect(res.fixes).toHaveLength(6);
    expect(res.otherMinutes).toEqual([{ minute: 0, fixes: 1 }]);
  });
  it('with a channel, reads only its minute and id13 and does not look at other minutes or frequencies', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 120; // minute 2 (channel 7 on 20m)
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '00');
    const sqls: string[] = [];
    const res = await trackBalloon(range, async (sql) => (sqls.push(sql), isRegular(sql) ? { data: [[T0, 'DL1AAA', 14097062, 'JN58']] } : { data: [[T0 + 120, 'DL1AAA', 14097064, m.call, m.grid4, m.powerDbm]] }));
    expect(sqls[0]).toContain('toMinute(time) % 10 = 2');
    expect(sqls[1]).toContain('% 10 IN (4)');
    expect(sqls[1]).toContain("'^0[0-9A-Z]0[A-Z]{3}$'");
    expect(sqls[1]).not.toContain('rx_sign IN');
    expect(res).toMatchObject({ startMinute: 2, channel: 7, from: '2025-11-08', to: '2025-11-22', freqHz: 14097060 });
    expect(res.fixes).toHaveLength(1);
  });
  it('without an id13 the dominant flight is chosen first, then the other flights cannot take slots', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const mine = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const other = encodeBasic({ grid56: 'AA', altitudeM: 100, tempC: 10, volts: 3.3, speedKn: 0, gpsValid: true }, '06');
    const regs = Array.from({ length: 4 }, (_, i) => ['RX' + 'A', 'RXB', 'RXC'].map((rx) => [T0 + 600 * i, rx, 14097062, 'JN58'])).flat();
    // Slot 0 (the first): three other-flight reports against one of ours, so a most-receivers vote picks the wrong flight.
    const tele: unknown[][] = [];
    for (let i = 0; i < 4; i++) {
      const t = T0 + 600 * i + 120;
      tele.push([t, 'RXA', 14097063, mine.call, mine.grid4, mine.powerDbm]);
      if (i === 0) for (const rx of ['RXA', 'RXB', 'RXC']) tele.push([t, rx, 14097063, other.call, other.grid4, other.powerDbm]);
    }
    const res = await trackBalloon({ ...p, id13: null }, async (sql) => (isRegular(sql) ? { data: regs } : { data: tele }));
    expect(res.fixes).toHaveLength(4);
    expect(res.fixes.every((f) => f.id13 === '12')).toBe(true);
    expect(res.fixes[0].altitudeM).toBe(9000); // the first slot went to our flight
  });
  it('counts telemetry only for the matched flight, not other balloons in the lane', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const mine = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const other = encodeBasic({ grid56: 'AA', altitudeM: 100, tempC: 10, volts: 3.3, speedKn: 0, gpsValid: true }, '06');
    const q = { ...p, id13: null };
    const res = await trackBalloon(q, async (sql) => {
      if (isRegular(sql)) return { data: [[T0, 'DL1AAA', 14097062, 'JN58']] };
      return { data: [[T0 + 120, 'DL1AAA', 14097062, mine.call, mine.grid4, mine.powerDbm], [T0 + 120, 'XX9ZZZ', 14097040, other.call, other.grid4, other.powerDbm], [T0 + 720, 'XX9ZZZ', 14097040, other.call, other.grid4, other.powerDbm]] };
    });
    expect(res.fixes).toHaveLength(1);
    expect(res.telemetryCalls).toEqual([mine.call]);
    expect(res.telemetryOnlySlots).toBe(0); // the other balloon's lone telemetry slot is not ours
  });
  it('keeps a receiver 169 Hz off the lane when its telemetry confirms it, and ignores a home station that is just off the lane', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const regs = [
      ...Array.from({ length: 5 }, (_, i) => [T0 + 600 * i, 'DL1AAA', 14097062, 'JN58']),
      ...Array.from({ length: 5 }, (_, i) => [T0 + 600 * i, '9K2SWL', 14096893, 'JN58']), // -169 Hz
      ...Array.from({ length: 3 }, (_, i) => [T0 + 600 * i + 6000, 'G4HOME', 14097180, 'IO91']), // some other transmitter, no telemetry
    ];
    const tele = Array.from({ length: 5 }, (_, i) => [T0 + 600 * i + 120, '9K2SWL', 14096895, m.call, m.grid4, m.powerDbm]); // only the far receiver heard telemetry
    const res = await trackBalloon({ ...p, id13: null }, async (sql) => (isRegular(sql) ? { data: regs } : { data: tele }));
    expect(res.fixes).toHaveLength(5);
    expect(res.regularSlots).toBe(5);
  });
  it('takes the frequency from one vote per slot, so a home station in the same minute does not win', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240; // minute 4
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    const balloon = Array.from({ length: 6 }, (_, i) => [T0 + 600 * i, 'DL1AAA', 14097062, 'JN58']);
    // Same call, same minute of the cycle, other cycles: 2 slots heard by 50 receivers at another frequency.
    const home = Array.from({ length: 100 }, (_, i) => [T0 + 600 * (7 + (i % 2)), `RX${i}`, 14097500, 'IO91']);
    const res = await trackBalloon(p, async (sql) => {
      if (isRegular(sql)) return { data: [...home, ...balloon].reverse() };
      return { data: [[T0 + 120, 'DL1AAA', 14097062, m.call, m.grid4, m.powerDbm]] };
    });
    expect(res.freqHz).toBe(14097062);
    expect(res.fixes).toHaveLength(1);
    expect(res.regularSlots).toBe(6); // the home station's slots are not ours
    expect(res.partialSlots).toBe(5);
  });
  it('when both queries are cut off, only the span both cover is counted', async () => {
    const T0 = 1_800_000_000 - (1_800_000_000 % 600) + 240;
    const m = encodeBasic({ grid56: 'KM', altitudeM: 9000, tempC: -30, volts: 3.8, speedKn: 10, gpsValid: true }, '12');
    // Regular: REGULAR_LIMIT slots, newest first. Telemetry: 3 receivers for each of only the newest TELE_LIMIT / 3 slots.
    const slots = TELE_LIMIT / 3;
    const reg = Array.from({ length: REGULAR_LIMIT }, (_, k) => [T0 + 600 * (REGULAR_LIMIT - 1 - k), 'DL1AAA', 14097062, 'JN58']);
    const tele: unknown[][] = [];
    for (let i = REGULAR_LIMIT - 1; i >= REGULAR_LIMIT - slots; i--) for (const rx of ['A', 'B', 'C']) tele.push([T0 + 600 * i + 120, rx === 'A' ? 'DL1AAA' : rx, 14097062, m.call, m.grid4, m.powerDbm]);
    expect(tele.length).toBe(TELE_LIMIT);
    const res = await trackBalloon(p, async (sql) => (isRegular(sql) ? { data: reg } : { data: tele }));
    expect(res.truncated).toBe(true);
    // Without clipping every regular slot would count, most of them "without telemetry". With it, only slots newer than the oldest telemetry slot.
    expect(res.regularSlots).toBe(slots - 1);
    expect(res.partialSlots).toBeLessThan(10);
    expect(res.telemetryOnlySlots).toBe(0);
  }, 30000);
});
