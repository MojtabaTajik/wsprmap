// Pico balloon channel map: band + channel number (0 to 599) -> id13, start minute and frequency lane.
//
// The scheme is Traquito's (traquito.github.io). This module is an independent implementation written from the
// layout those pages describe (/channelmap/help, /pro/telemetry/channels and the example on
// /pro/telemetry/code/channelmap), not a copy of any Traquito source file:
//   - 600 channels per band. Channel = 200 * id1 block + 20 * id3 column + row, with id1 in 0, 1, Q and id3 in 0..9.
//   - The 20 rows are 4 frequency lanes x 5 start minutes. The lanes are 40 Hz segments 1, 2, 4 and 5 of the five
//     segments between dial + 1400 Hz and dial + 1600 Hz (the middle segment is left empty).
//   - The five start minutes (0, 2, 4, 6, 8) are rotated per band, so neighbouring bands do not share a schedule.
// The tests pin the published example (20m, channel 123 -> id13 06, minute 4, 14097020 Hz) and three flights whose
// channel was confirmed against live WSPR data. Traquito's site source is "all rights reserved", so none of it is used.

/** Bands of the channel map in Traquito's order, with the WSPR.live band id and the dial frequency (Hz). The order sets the minute rotation. */
export const CHANNEL_BANDS: readonly { id: number; label: string; dialHz: number }[] = [
  { id: -1, label: '2190m', dialHz: 136000 },
  { id: 0, label: '630m', dialHz: 474200 },
  { id: 1, label: '160m', dialHz: 1836600 },
  { id: 3, label: '80m', dialHz: 3568600 },
  { id: 5, label: '60m', dialHz: 5287200 },
  { id: 7, label: '40m', dialHz: 7038600 },
  { id: 10, label: '30m', dialHz: 10138700 },
  { id: 14, label: '20m', dialHz: 14095600 },
  { id: 18, label: '17m', dialHz: 18104600 },
  { id: 21, label: '15m', dialHz: 21094600 },
  { id: 24, label: '12m', dialHz: 24924600 },
  { id: 28, label: '10m', dialHz: 28124600 },
  { id: 50, label: '6m', dialHz: 50293000 },
  { id: 70, label: '4m', dialHz: 70091000 },
  { id: 144, label: '2m', dialHz: 144489000 },
  { id: 432, label: '70cm', dialHz: 432300000 },
  { id: 1296, label: '23cm', dialHz: 1296500000 },
];

const ID1 = ['0', '1', 'Q'];
/** Start minutes of the band at the top of the list, and how far each group of five bands rotates them. */
const MINUTES = [8, 0, 2, 4, 6];
const ROTATION = [4, 2, 0, 3, 1];
/** Lanes are these 40 Hz segments (0-based) of the 200 Hz WSPR window. */
const LANE_SEGMENTS = [0, 1, 3, 4];
const SEGMENT_HZ = 40;
/** The WSPR audio window sits 1400 to 1600 Hz above the dial frequency. */
const WINDOW_LOW_HZ = 1400;

export interface ChannelDetails {
  band: number;
  channel: number;
  /** Characters 1 and 3 of the telemetry callsign, for example "06" or "Q9". */
  id13: string;
  /** Minute of the 10-minute cycle in which the regular message starts. Telemetry follows 2 minutes later. */
  startMinute: number;
  /** Lane 1 to 4, as Traquito labels it. */
  lane: number;
  freqLowHz: number;
  freqHighHz: number;
  /** Centre of the lane as WSPR.live reports frequency (dial + audio offset). */
  freqHz: number;
}

/** WSPR.live band id for a channel-map band label such as "20m". Also accepts this site's "2200m". Null if unknown. */
export function bandFromLabel(label: string): number | null {
  const t = label.trim().toLowerCase();
  if (t === '2200m') return -1;
  return CHANNEL_BANDS.find((b) => b.label === t)?.id ?? null;
}

/** Channel details, or null when the band has no channel map or the channel is not an integer from 0 to 599. */
export function channelDetails(band: number, channel: number): ChannelDetails | null {
  const bi = CHANNEL_BANDS.findIndex((b) => b.id === band);
  if (bi < 0 || !Number.isInteger(channel) || channel < 0 || channel > 599) return null;
  const block = Math.floor(channel / 200);
  const inBlock = channel % 200;
  const col = Math.floor(inBlock / 20);
  const row = inBlock % 20;
  const lane = Math.floor(row / 5);
  const slot = row % 5;
  // Rotating the list to the right by r moves each entry r places on: entry i comes from index i - r.
  const rot = ROTATION[bi % 5];
  const startMinute = MINUTES[(slot - rot + 5) % 5];
  const low = CHANNEL_BANDS[bi].dialHz + WINDOW_LOW_HZ + LANE_SEGMENTS[lane] * SEGMENT_HZ;
  return {
    band,
    channel,
    id13: ID1[block] + col,
    startMinute,
    lane: lane + 1,
    freqLowHz: low,
    freqHighHz: low + SEGMENT_HZ,
    freqHz: low + SEGMENT_HZ / 2,
  };
}
