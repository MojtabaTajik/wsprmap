import { escapeHtml } from './format';
import { activityPoints, fetchSpace, kpBars, kpLevel, type SpaceData } from './space';

const W = 260;
const H = 56;
const LEG = 72;
const REFRESH_MS = 10 * 60000;

const utc = (ms: number) => new Date(ms).toISOString().slice(11, 16);

function chart(d: SpaceData, now: number): string {
  const t1 = now;
  const t0 = now - 24 * 3600000;
  let svg = '';
  if (d.activity && d.activity.counts.length > 1) {
    const pts = activityPoints(d.activity, t0, t1, W, 26).map(([x, y]) => [x, y + 2] as const);
    const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    svg += `<defs><linearGradient id="spf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5b8cff" stop-opacity=".3"/><stop offset="1" stop-color="#5b8cff" stop-opacity="0"/></linearGradient></defs>
      <path d="${line} L${pts[pts.length - 1][0].toFixed(1)},30 L${pts[0][0].toFixed(1)},30 Z" fill="url(#spf)"/>
      <path d="${line}" fill="none" stroke="#7da2ff" stroke-width="1.5" stroke-linejoin="round"><title>Spots per hour</title></path>`;
  }
  for (const b of kpBars(d.kp, t0, t1, W)) {
    const lvl = kpLevel(b.kp);
    svg += `<rect x="${(b.x + 0.5).toFixed(1)}" y="34" width="${Math.max(0, b.w - 1).toFixed(1)}" height="8" rx="2" fill="${lvl.color}" opacity=".85"><title>Kp ${b.kp.toFixed(1)} (${lvl.label}) from ${utc(b.at)} UTC</title></rect>`;
  }
  svg += `<path d="M0,${LEG - 4} h12" stroke="#7da2ff" stroke-width="2"/><text x="16" y="${LEG}" fill="#b3bbcd" font-size="12">spots/h</text><rect x="76" y="${LEG - 9}" width="10" height="8" rx="2" fill="#b3bbcd"/><text x="90" y="${LEG}" fill="#b3bbcd" font-size="12">Kp</text><text x="${W}" y="${LEG}" fill="#b3bbcd" font-size="12" text-anchor="end"><title>Same-day solar flux correlates poorly with actual band conditions. Treat this as background, not a prediction.</title>context, not a forecast</text>
  <text x="0" y="${H - 2}" fill="#98a1b7" font-size="12">−24h</text><text x="${W}" y="${H - 2}" fill="#98a1b7" font-size="12" text-anchor="end">now</text>`;
  return `<svg viewBox="0 0 ${W} ${LEG + 3}" width="${W}" height="${LEG + 3}" role="img" aria-label="Spots per hour and Kp over the last 24 hours">${svg}</svg>`;
}

export function render(d: SpaceData, now = Date.now()): string {
  const kp = d.kpNow ?? d.kp.at(-1)?.kp ?? null;
  const lvl = kp === null ? null : kpLevel(kp);
  const sfiAge = d.sfi ? Math.max(0, Math.round((now - d.sfi.at) / 3600000)) : 0;
  const sfi = d.sfi
    ? `<div class="sp-item" title="10.7 cm solar flux, observed ${sfiAge} h ago${d.sfi.mean90 ? `. 90-day mean ${Math.round(d.sfi.mean90)}.` : '.'}"><span class="label">SFI</span><b>${Math.round(d.sfi.flux)}</b><small>10.7 cm · ${utc(d.sfi.at)}z</small></div>`
    : `<div class="sp-item"><span class="label">SFI</span><b>–</b><small>n/a</small></div>`;
  const kpItem =
    kp !== null && lvl
      ? `<div class="sp-item" title="Planetary K index, latest 1-minute estimate"><span class="label">Kp</span><b style="color:${lvl.color}">${kp.toFixed(1)}</b><small style="color:${lvl.color}">${escapeHtml(lvl.label)}${d.kpAt ? ` · ${utc(d.kpAt)}z` : ''}</small></div>`
      : `<div class="sp-item"><span class="label">Kp</span><b>–</b><small>n/a</small></div>`;
  return `${sfi}${kpItem}<div class="sp-chart">${chart(d, now)}</div>
`;
}

export function initSpaceStrip(el: HTMLElement) {
  let ctrl: AbortController | null = null;
  const load = async () => {
    if (document.hidden) return;
    ctrl?.abort();
    ctrl = new AbortController();
    try {
      const d = await fetchSpace(ctrl.signal);
      if (!d.sfi && d.kpNow === null && !d.kp.length) throw new Error('no data');
      el.innerHTML = render(d);
      el.classList.remove('off');
    } catch {
      if (ctrl.signal.aborted) return;
      if (!el.dataset.loaded) el.classList.add('off');
      return;
    }
    el.dataset.loaded = '1';
  };
  void load();
  setInterval(load, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void load();
  });
}
