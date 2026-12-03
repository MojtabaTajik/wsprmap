export interface BandInfo {
  id: number;
  label: string;
  color: string;
}

// Ordered low to high frequency. Colors are tuned for a dark background:
// warm for low bands, green/teal for the busy HF bands, cool for high bands.
export const BANDS: BandInfo[] = [
  { id: -1, label: '2200m', color: '#94a3b8' },
  { id: 0, label: '630m', color: '#cbd5e1' },
  { id: 1, label: '160m', color: '#ff6b8b' },
  { id: 3, label: '80m', color: '#ff8f5a' },
  { id: 5, label: '60m', color: '#ffb454' },
  { id: 7, label: '40m', color: '#ffe066' },
  { id: 10, label: '30m', color: '#a8e063' },
  { id: 14, label: '20m', color: '#3ddc97' },
  { id: 18, label: '17m', color: '#2ee6d6' },
  { id: 21, label: '15m', color: '#38bdf8' },
  { id: 24, label: '12m', color: '#818cf8' },
  { id: 28, label: '10m', color: '#c084fc' },
  { id: 50, label: '6m', color: '#f472b6' },
];

const FALLBACK_COLOR = '#e2e8f0';
const byId = new Map(BANDS.map((b) => [b.id, b]));
// VHF and up get pale tints so they are not confused with the saturated HF colors or with each other
// (CIELAB distance of at least 27 from every HF band, checked in normal vision only).
const VHF: Record<number, { label: string; color: string }> = {
  70: { label: '4m', color: '#e8a5a5' },
  144: { label: '2m', color: '#e8dba5' },
  432: { label: '70cm', color: '#a5e8b9' },
  1296: { label: '23cm', color: '#d4a5e8' },
};

/** Bands we draw. WSPR.live also holds a few malformed band ids that we ignore. */
export const KNOWN_BANDS = new Set([...BANDS.map((b) => b.id), ...Object.keys(VHF).map(Number)]);

export function bandInfo(id: number): BandInfo {
  return byId.get(id) ?? { id, label: VHF[id]?.label ?? `${id}`, color: VHF[id]?.color ?? FALLBACK_COLOR };
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export type BandStatus = 'dx' | 'regional' | 'local';

/**
 * "Open" means long paths, not many spots. DX: at least 3 distinct transmitters were heard over 3,000 km.
 * Regional: the longest path is over 1,000 km. Otherwise local. Telemetry callsigns are already excluded.
 */
export function bandStatus(b: { dx: number; maxDist: number }): BandStatus {
  if (b.dx >= 3) return 'dx';
  return b.maxDist >= 1000 ? 'regional' : 'local';
}
