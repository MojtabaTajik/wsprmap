export const fmtInt = (n: number) => Math.round(n).toLocaleString('en-US');

export function fmtCompact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
  return fmtInt(n);
}

export function ago(unixSec: number, nowMs = Date.now()): string {
  const s = Math.max(0, Math.round(nowMs / 1000 - unixSec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
}

export function watts(dbm: number): string {
  const w = Math.pow(10, dbm / 10) / 1000;
  if (w >= 1) return `${w.toFixed(w >= 10 ? 0 : 1)} W`;
  return `${Math.round(w * 1000)} mW`;
}

export const snrText = (snr: number) => `${snr > 0 ? '+' : snr < 0 ? '−' : ''}${Math.abs(snr)} dB`;

/** Time of day as shown in WSJT-X and on WSPRnet: 20:22z. */
export const utcZ = (unixSec: number) => `${utcClock(unixSec)}z`;

export function utcClock(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Animate a number inside an element. */
export function countTo(el: HTMLElement, to: number, format: (n: number) => string = fmtInt) {
  const from = Number(el.dataset.v ?? 0);
  el.dataset.v = String(to);
  const t0 = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - t0) / 700);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = format(from + (to - from) * e);
    if (k < 1 && Number(el.dataset.v) === to) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---- Distance units (km or miles), remembered on this device ----
export type Unit = 'km' | 'mi';
const UNIT_KEY = 'skywave.unit';
export const KM_PER_MI = 1.609344;
let unit: Unit = 'km';
try {
  if (typeof localStorage !== 'undefined' && localStorage.getItem(UNIT_KEY) === 'mi') unit = 'mi';
} catch {
  /* storage unavailable */
}
export const getUnit = () => unit;
export function setUnit(u: Unit) {
  unit = u;
  try {
    localStorage.setItem(UNIT_KEY, u);
  } catch {
    /* not remembered */
  }
}
const conv = (km: number) => (unit === 'mi' ? km / KM_PER_MI : km);
/** "1,290 km" or "802 mi". */
export const fmtDist = (km: number) => `${fmtInt(conv(km))} ${unit}`;
/** Number and unit apart, for big numbers with a small unit. */
export const distParts = (km: number): [string, string] => [fmtInt(conv(km)), unit];
/** Speed from km/h: "122 km/h" or "76 mph". */
export const fmtSpeed = (kmh: number) => (unit === 'mi' ? `${fmtInt(kmh / KM_PER_MI)} mph` : `${fmtInt(kmh)} km/h`);
/** Short axis label such as "2.5k km" or "1.6k mi". */
export function ringLabel(km: number): string {
  const n = conv(km);
  return `${n >= 1000 ? `${+(n / 1000).toFixed(1)}k` : Math.round(n)} ${unit}`;
}
