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
