import { describe, expect, it } from 'vitest';
import { bandFromLabel, CHANNEL_BANDS, channelDetails } from './channel';
import { KNOWN_BANDS } from './bands';

describe('channelDetails', () => {
  it('matches the example published on traquito.github.io/pro/telemetry/code/channelmap (20m, channel 123)', () => {
    expect(channelDetails(14, 123)).toMatchObject({ id13: '06', startMinute: 4, freqHz: 14097020, lane: 1 });
  });
  it('matches three flights whose channel was confirmed on live WSPR data', () => {
    // GOL11 / SQ9GOL (10m, channel 138), KJ6MEL-6 (20m, 316) and KJ6MEL-107 (30m, 77): a decoder run with the
    // start minute and id13 below produces the same positions as SondeHub.
    expect(channelDetails(28, 138)).toMatchObject({ id13: '06', startMinute: 0, lane: 4, freqLowHz: 28126160, freqHighHz: 28126200 });
    expect(channelDetails(14, 316)).toMatchObject({ id13: '15', startMinute: 0, lane: 4 });
    expect(channelDetails(10, 77)).toMatchObject({ id13: '03', startMinute: 8, lane: 4 });
  });
  it('covers the first and last channel and the three id1 blocks', () => {
    expect(channelDetails(14, 0)).toMatchObject({ id13: '00', startMinute: 8, lane: 1, freqLowHz: 14097000, freqHighHz: 14097040 });
    expect(channelDetails(14, 199)?.id13).toBe('09');
    expect(channelDetails(14, 200)?.id13).toBe('10');
    expect(channelDetails(14, 400)?.id13).toBe('Q0');
    expect(channelDetails(14, 599)).toMatchObject({ id13: 'Q9', startMinute: 6, lane: 4 });
  });
  it('is one-to-one: every (id13, minute, lane) of a band is used by exactly one channel', () => {
    for (const b of CHANNEL_BANDS) {
      const seen = new Set<string>();
      for (let c = 0; c < 600; c++) {
        const d = channelDetails(b.id, c)!;
        expect([0, 2, 4, 6, 8]).toContain(d.startMinute);
        expect(d.freqLowHz).toBeGreaterThanOrEqual(b.dialHz + 1400);
        expect(d.freqHighHz).toBeLessThanOrEqual(b.dialHz + 1600);
        seen.add(`${d.id13}|${d.startMinute}|${d.lane}`);
      }
      expect(seen.size).toBe(600);
    }
  });
  it('rotates the start minutes between neighbouring bands', () => {
    const minutes = (band: number) => Array.from({ length: 5 }, (_, i) => channelDetails(band, i)!.startMinute);
    expect(minutes(14)).toEqual([8, 0, 2, 4, 6]);
    expect(minutes(18)).toEqual([2, 4, 6, 8, 0]); // 17m is rotated by 3
    expect(minutes(14)).not.toEqual(minutes(10));
  });
  it('rejects channels outside 0 to 599, non-integers and bands without a channel map', () => {
    expect(channelDetails(14, -1)).toBeNull();
    expect(channelDetails(14, 600)).toBeNull();
    expect(channelDetails(14, 1.5)).toBeNull();
    expect(channelDetails(14, NaN)).toBeNull();
    expect(channelDetails(2, 5)).toBeNull();
  });
  it('lists the same bands, in the same order, as the bands the app knows', () => {
    // The minute rotation depends on the position in this list, so a reordering must be a deliberate change.
    expect(CHANNEL_BANDS.map((b) => b.id)).toEqual([-1, 0, 1, 3, 5, 7, 10, 14, 18, 21, 24, 28, 50, 70, 144, 432, 1296]);
    for (const b of CHANNEL_BANDS) expect(KNOWN_BANDS.has(b.id)).toBe(true);
    expect(CHANNEL_BANDS).toHaveLength(KNOWN_BANDS.size);
  });
  it('maps channel-map band labels to band ids', () => {
    expect(bandFromLabel('20m')).toBe(14);
    expect(bandFromLabel(' 10M ')).toBe(28);
    expect(bandFromLabel('70cm')).toBe(432);
    expect(bandFromLabel('2190m')).toBe(-1);
    expect(bandFromLabel('2200m')).toBe(-1);
    expect(bandFromLabel('13m')).toBeNull();
    expect(bandFromLabel("20m'; DROP")).toBeNull();
  });
});
