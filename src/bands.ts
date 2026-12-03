export interface BandInfo {
  id: number;
  label: string;
  color: string;
}

// Ordered low to high frequency. Colors are tuned for a dark background:
// warm for low bands, green/teal for the busy HF bands, cool for high bands.
export const BANDS: BandInfo[] = [
  { id: -1, label: 'LF', color: '#94a3b8' },
  { id: 0, label: 'MF', color: '#cbd5e1' },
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
const VHF_LABELS: Record<number, string> = { 70: '4m', 144: '2m', 432: '70cm', 1296: '23cm' };

/** Bands we draw. WSPR.live also holds a few malformed band ids that we ignore. */
export const KNOWN_BANDS = new Set([...BANDS.map((b) => b.id), ...Object.keys(VHF_LABELS).map(Number)]);

export function bandInfo(id: number): BandInfo {
  return byId.get(id) ?? { id, label: VHF_LABELS[id] ?? `${id}`, color: FALLBACK_COLOR };
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
