import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './style.css';
import { ApiError, fetchCallSpots, fetchSpots, fetchStats, planSampling, sanitizeCall, WINDOWS, type Spot, type TimeWindow, type WindowStats } from './api';
import { BANDS, bandInfo, KNOWN_BANDS } from './bands';
import { MAX_ARCS } from './config';
import { ago, countTo, escapeHtml, fmtCompact, fmtInt, snrText, utcClock, watts } from './format';
import { WsprGlobe, type Hover, type Station } from './globe';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const CYCLE_MS = 120000;
const POLL_OFFSET_MS = 30000; // spots land a little after their 2-minute slot ends

// ---- State ----
let win: TimeWindow = WINDOWS[0];
let live = true;
let stats: WindowStats | null = null;
let baseSpots: Spot[] = [];
let extraSpots = new Map<number, Spot>();
let spots: Spot[] = [];
let hidden = new Set<number>();
let selected: string | null = null;
let nextPollAt = 0;
let pollTimer = 0;
let failures = 0;
let gen = 0;
let ctrl: AbortController | null = null;
let seenFeed = new Set<number>();
let busy = false;
let hasData = false;

const globe = new WsprGlobe($('globe'), {
  onHover: showTooltip,
  onSelect: (call) => select(call, false),
});

// ---- Windows control ----
const winEl = $('windows');
winEl.innerHTML = '<span class="thumb"></span>' + WINDOWS.map((w) => `<button role="tab" data-win="${w.id}">${w.label}</button>`).join('');
function paintWindow() {
  const i = WINDOWS.indexOf(win);
  (winEl.querySelector('.thumb') as HTMLElement).style.transform = `translateX(${i * 100}%)`;
  winEl.querySelectorAll('button').forEach((b, k) => b.classList.toggle('on', k === i));
}
winEl.addEventListener('click', (e) => {
  const id = (e.target as HTMLElement).closest('button')?.dataset.win;
  const w = WINDOWS.find((x) => x.id === id);
  if (!w || w === win) return;
  win = w;
  extraSpots.clear();
  paintWindow();
  void refresh('window');
});
paintWindow();

// ---- Live pill ----
const liveBtn = $('live');
liveBtn.addEventListener('click', () => {
  live = !live;
  if (live) schedule();
  else clearTimeout(pollTimer);
  paintLive();
});
function paintLive() {
  const t = $('liveText');
  liveBtn.classList.toggle('on', live && !busy && failures === 0);
  liveBtn.classList.toggle('busy', busy);
  liveBtn.classList.toggle('err', failures > 0 && !busy);
  if (busy) t.textContent = hasData ? 'Updating' : 'Connecting';
  else if (failures > 0) t.textContent = 'Retrying';
  else if (!live) t.textContent = 'Paused';
  else {
    const left = Math.max(0, Math.round((nextPollAt - Date.now()) / 1000));
    const latest = spots.length ? `${utcClock(Math.max(...spots.map((s) => s.t)))} UTC · ` : '';
    t.textContent = `Live · ${latest}next ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  }
}
setInterval(paintLive, 1000);

// ---- Fetch loop ----
function schedule() {
  clearTimeout(pollTimer);
  if (!live) return;
  const period = CYCLE_MS * win.cycles;
  let at = Math.ceil((Date.now() - POLL_OFFSET_MS) / period) * period + POLL_OFFSET_MS;
  if (at - Date.now() < 45000) at += period;
  nextPollAt = at;
  pollTimer = window.setTimeout(() => void refresh('poll'), at - Date.now());
}

async function refresh(kind: 'window' | 'poll' | 'retry') {
  ctrl?.abort();
  const mine = ++gen;
  ctrl = new AbortController();
  const { signal } = ctrl;
  busy = true;
  paintLive();
  if (kind === 'window' || !hasData) {
    showOverlay('Tuning in', `Reading the last ${win.label} of spots from WSPR.live`);
    $('panelExplore').classList.add('loading');
    if (kind === 'window') {
      $('feed').innerHTML = '';
      $('feed').classList.add('skeleton');
      $('feed').innerHTML = '<li></li>'.repeat(7);
    }
  }
  try {
    const s = await fetchStats(win, signal);
    if (mine !== gen) return;
    s.bands = s.bands.filter((b) => KNOWN_BANDS.has(b.band));
    const plan = planSampling(s.bands);
    const fetched = await fetchSpots(win, plan, signal);
    if (mine !== gen) return;
    stats = s;
    baseSpots = fetched;
    failures = 0;
    hasData = true;
    $('panelExplore').classList.remove('loading');
    $('feed').classList.remove('skeleton');
    $('toast').hidden = true;
    applyData(kind === 'poll' ? 'new' : 'stagger');
    hideOverlay();
    schedule();
  } catch (err) {
    if (mine !== gen || signal.aborted) return;
    failures++;
    const msg = err instanceof ApiError ? err.message : 'Something went wrong loading spots';
    if (!hasData || kind === 'window') {
      showOverlay(msg, 'The public server can be busy. We will try again automatically.', true);
      $('feed').classList.remove('skeleton');
    } else {
      showToast(`${msg}. Showing the last data.`);
    }
    const wait = Math.min(120000, 15000 * 2 ** (failures - 1));
    nextPollAt = Date.now() + wait;
    clearTimeout(pollTimer);
    pollTimer = window.setTimeout(() => void refresh('retry'), wait);
  } finally {
    if (mine === gen) {
      busy = false;
      paintLive();
    }
  }
}

function applyData(mode: 'stagger' | 'new') {
  const cutoff = Date.now() / 1000 - win.minutes * 60 - 120;
  const map = new Map<number, Spot>();
  for (const s of baseSpots) map.set(s.id, s);
  for (const s of extraSpots.values()) if (s.t >= cutoff) map.set(s.id, s);
  spots = [...map.values()].sort((a, b) => b.t - a.t).slice(0, MAX_ARCS);
  globe.setSpots(spots, mode);
  globe.setHiddenBands(hidden);
  if (selected && !globe.getStation(selected)) selected = null;
  globe.setSelected(selected);
  renderStats();
  renderChips();
  renderFeed();
  renderSelection();
}

// ---- Stats ----
function renderStats() {
  if (!stats) return;
  const t = stats.total;
  countTo($('statSpots'), t.count, fmtInt);
  countTo($('statTx'), t.tx, fmtCompact);
  countTo($('statRx'), t.rx, fmtCompact);
  $('statDx').innerHTML = `${fmtInt(t.maxDist)}<small>km</small>`;
  $('statDxCalls').textContent = t.maxTx ? `${t.maxTx} → ${t.maxRx}` : '';
  drawSpark(stats.series);
}

function drawSpark(series: number[]) {
  const svg = $('spark');
  if (series.length < 2) {
    svg.innerHTML = '';
    return;
  }
  const w = 280;
  const h = 44;
  const max = Math.max(...series, 1);
  const pts = series.map((v, i) => [(i / (series.length - 1)) * w, h - 4 - (v / max) * (h - 10)] as const);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1];
  svg.innerHTML = `<defs><linearGradient id="sf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5b8cff" stop-opacity=".35"/><stop offset="1" stop-color="#5b8cff" stop-opacity="0"/></linearGradient></defs>
    <path d="${line} L${w},${h} L0,${h} Z" fill="url(#sf)"/><path d="${line}" fill="none" stroke="#7da2ff" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
    <circle cx="${last[0]}" cy="${last[1]}" r="2.6" fill="#fff"/>`;
}

// ---- Band chips ----
const chipsEl = $('chips');
function renderChips() {
  const counts = new Map(stats?.bands.map((b) => [b.band, b.count]));
  const max = Math.max(1, ...counts.values());
  const known = [...BANDS.map((b) => b.id), 70, 144, 432, 1296];
  const ids = [...new Set([...known, ...counts.keys()])].filter((id) => (counts.get(id) ?? 0) > 0).sort((a, b) => known.indexOf(a) - known.indexOf(b) || a - b);
  chipsEl.innerHTML = ids
    .map((id) => {
      const b = bandInfo(id);
      const c = counts.get(id) ?? 0;
      return `<button class="chip${hidden.has(id) ? ' off' : ''}" data-band="${id}" style="--c:${b.color};--w:${Math.max(4, (c / max) * 100)}%" aria-pressed="${!hidden.has(id)}">
        <span class="top"><span class="dot"></span>${b.label}</span><span class="n">${fmtCompact(c)}</span><span class="bar"></span></button>`;
    })
    .join('');
}
chipsEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>('.chip');
  if (!btn) return;
  const id = Number(btn.dataset.band);
  if (e.shiftKey || e.altKey) {
    // Solo: hide every other band.
    hidden = new Set([...chipsEl.querySelectorAll<HTMLElement>('.chip')].map((c) => Number(c.dataset.band)).filter((b) => b !== id));
  } else if (hidden.has(id)) hidden.delete(id);
  else hidden.add(id);
  afterFilter();
});
$('bandsReset').addEventListener('click', () => {
  hidden = new Set();
  afterFilter();
});
function afterFilter() {
  globe.setHiddenBands(hidden);
  renderChips();
  renderFeed();
}

// ---- Feed ----
const feedEl = $('feed');
function feedSpots(): Spot[] {
  return spots.filter((s) => !hidden.has(s.band) && (!selected || s.tx === selected || s.rx === selected)).slice(0, 40);
}
function renderFeed() {
  const list = feedSpots();
  if (!list.length) {
    feedEl.innerHTML = `<li class="empty" style="display:block;cursor:default"><b>${hasData ? 'No spots to show' : 'Waiting for spots'}</b>${hasData ? 'Nothing matches the current band filter or station. Try showing all bands.' : 'Spots will appear here as soon as they arrive.'}</li>`;
    return;
  }
  const first = seenFeed.size === 0;
  feedEl.innerHTML = list
    .map((s) => {
      const b = bandInfo(s.band);
      const fresh = !first && !seenFeed.has(s.id);
      return `<li data-id="${s.id}" class="${fresh ? 'enter' : ''}" style="--c:${b.color}"><span class="dot"></span>
        <span class="calls">${escapeHtml(s.tx)}<i>→</i>${escapeHtml(s.rx)}</span><span class="ago">${ago(s.t)}</span>
        <span class="meta">${b.label} · ${snrText(s.snr)} · ${fmtInt(s.dist)} km</span></li>`;
    })
    .join('');
  list.forEach((s) => seenFeed.add(s.id));
  if (seenFeed.size > 2000) seenFeed = new Set(list.map((s) => s.id));
}
setInterval(() => {
  feedEl.querySelectorAll<HTMLElement>('li[data-id]').forEach((li) => {
    const s = spots.find((x) => x.id === Number(li.dataset.id));
    const el = li.querySelector('.ago');
    if (s && el) el.textContent = ago(s.t);
  });
}, 15000);
feedEl.addEventListener('mouseover', (e) => {
  const id = Number((e.target as HTMLElement).closest<HTMLElement>('li[data-id]')?.dataset.id);
  globe.setHoverArc(id ? globe.indexOfSpot(id) : null);
});
feedEl.addEventListener('mouseleave', () => globe.setHoverArc(null));
feedEl.addEventListener('click', (e) => {
  const id = Number((e.target as HTMLElement).closest<HTMLElement>('li[data-id]')?.dataset.id);
  const s = spots.find((x) => x.id === id);
  if (!s) return;
  select(selected === s.tx ? s.rx : s.tx, true);
});

// ---- Selection ----
function select(call: string | null, fly: boolean) {
  selected = call && globe.getStation(call) ? call : null;
  globe.setSelected(selected);
  renderSelection();
  renderFeed();
  if (selected && fly) {
    const st = globe.getStation(selected)!;
    globe.focus(st.lat, st.lon);
  }
}

const selEl = $('selection');
function renderSelection() {
  const st = selected ? globe.getStation(selected) : undefined;
  if (!st) {
    selEl.hidden = true;
    return;
  }
  const bands = [...st.bands.entries()].sort((a, b) => b[1] - a[1]);
  selEl.hidden = false;
  selEl.innerHTML = `<div class="row"><div><div class="call">${escapeHtml(st.call)}</div><div class="sub">${escapeHtml(st.loc)} · ${st.lat.toFixed(1)}°, ${st.lon.toFixed(1)}°</div></div>
    <button class="x" id="selClear" aria-label="Clear selection"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>
    <div class="stats"><div><b>${st.tx}</b><span>heard as TX</span></div><div><b>${st.rx}</b><span>heard as RX</span></div><div><b>${st.best ? fmtInt(st.best.dist) : '–'}</b><span>best km</span></div></div>
    <div class="dots">${bands.map(([b]) => `<span style="--c:${bandInfo(b).color}">${bandInfo(b).label}</span>`).join('')}</div>`;
  $('selClear').addEventListener('click', () => select(null, false));
}

// ---- Search ----
const searchEl = $<HTMLInputElement>('search');
const suggestEl = $('suggest');
let suggestIdx = 0;
let suggestions: Station[] = [];
function renderSuggest() {
  const q = sanitizeCall(searchEl.value);
  if (!q) {
    suggestEl.hidden = true;
    return;
  }
  suggestions = globe
    .getStations()
    .filter((s) => s.call.includes(q))
    .sort((a, b) => Number(b.call.startsWith(q)) - Number(a.call.startsWith(q)) || b.tx + b.rx - (a.tx + a.rx))
    .slice(0, 6);
  suggestIdx = Math.min(suggestIdx, Math.max(0, suggestions.length - 1));
  const rows = suggestions.map(
    (s, i) => `<li role="option" data-call="${escapeHtml(s.call)}" class="${i === suggestIdx ? 'on' : ''}">${escapeHtml(s.call)}<small>${escapeHtml(s.loc)} · ${s.tx + s.rx} spots</small></li>`,
  );
  if (!suggestions.some((s) => s.call === q)) rows.push(`<li class="remote" data-remote="${escapeHtml(q)}">Look up ${escapeHtml(q)} in the last ${win.label}<small>↵</small></li>`);
  suggestEl.innerHTML = rows.join('');
  suggestEl.hidden = false;
}
async function goToCall(call: string) {
  suggestEl.hidden = true;
  searchEl.blur();
  if (!globe.getStation(call)) {
    showToast(`Looking up ${call}…`);
    try {
      const found = await fetchCallSpots(call, win);
      if (!found.length) {
        showToast(`No spots for ${call} in the last ${win.label}`);
        return;
      }
      found.forEach((s) => extraSpots.set(s.id, s));
      applyData('new');
      $('toast').hidden = true;
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : 'Lookup failed');
      return;
    }
  }
  select(call, true);
}
searchEl.addEventListener('input', () => {
  suggestIdx = 0;
  renderSuggest();
});
searchEl.addEventListener('focus', renderSuggest);
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    suggestIdx = (suggestIdx + (e.key === 'ArrowDown' ? 1 : -1) + Math.max(1, suggestions.length)) % Math.max(1, suggestions.length);
    renderSuggest();
  } else if (e.key === 'Enter') {
    const q = sanitizeCall(searchEl.value);
    const pick = suggestions[suggestIdx]?.call.includes(q) && suggestions[suggestIdx];
    if (pick) void goToCall(pick.call);
    else if (q) void goToCall(q);
  } else if (e.key === 'Escape') {
    searchEl.value = '';
    suggestEl.hidden = true;
    searchEl.blur();
    select(null, false);
  }
});
suggestEl.addEventListener('mousedown', (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>('li');
  if (!li) return;
  e.preventDefault();
  const call = li.dataset.call ?? li.dataset.remote;
  if (call) {
    searchEl.value = call;
    void goToCall(call);
  }
});
searchEl.addEventListener('blur', () => setTimeout(() => (suggestEl.hidden = true), 120));
window.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== searchEl) {
    e.preventDefault();
    searchEl.focus();
    searchEl.select();
  }
});

// ---- Tooltip ----
const tip = $('tooltip');
function showTooltip(h: Hover, x: number, y: number) {
  if (!h) {
    tip.hidden = true;
    return;
  }
  if (h.kind === 'station') {
    const s = h.station;
    const bands = [...s.bands.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([b]) => bandInfo(b).label).join(' · ');
    tip.innerHTML = `<div class="t-call">${escapeHtml(s.call)}</div><div class="t-sub">${escapeHtml(s.loc)}</div>
      <dl><dt>Transmitted</dt><dd>${s.tx} spots</dd><dt>Received</dt><dd>${s.rx} spots</dd><dt>Bands</dt><dd>${bands}</dd>${s.best ? `<dt>Best path</dt><dd>${fmtInt(s.best.dist)} km</dd>` : ''}</dl>`;
  } else {
    const s = globe.getSpot(h.index);
    if (!s) return;
    const b = bandInfo(s.band);
    tip.innerHTML = `<div class="t-call">${escapeHtml(s.tx)}<i>→</i>${escapeHtml(s.rx)}<span class="pill" style="--c:${b.color}">${b.label}</span></div>
      <div class="t-sub">${escapeHtml(s.txLoc)} → ${escapeHtml(s.rxLoc)} · ${ago(s.t)} ago</div>
      <dl><dt>SNR</dt><dd>${snrText(s.snr)}</dd><dt>Distance</dt><dd>${fmtInt(s.dist)} km</dd><dt>TX power</dt><dd>${watts(s.power)} (${s.power} dBm)</dd></dl>`;
  }
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - r.width - 28);
  const top = Math.min(y, window.innerHeight - r.height - 28);
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, top)}px`;
}

// ---- Overlay / toast ----
function showOverlay(title: string, sub: string, error = false) {
  const o = $('overlay');
  o.classList.remove('hide');
  o.classList.toggle('error', error);
  $('overlayTitle').textContent = title;
  $('overlaySub').textContent = sub;
  $('retry').hidden = !error;
}
function hideOverlay() {
  $('overlay').classList.add('hide');
}
let toastTimer = 0;
function showToast(msg: string) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 7000);
}
$('retry').addEventListener('click', () => void refresh('window'));

// ---- Bottom controls & dock ----
let rotate = true;
$('btnRotate').addEventListener('click', (e) => {
  rotate = !rotate;
  globe.setAutoRotate(rotate);
  (e.currentTarget as HTMLElement).classList.toggle('on', rotate);
});
let night = true;
$('btnNight').addEventListener('click', (e) => {
  night = !night;
  globe.setNightShading(night);
  (e.currentTarget as HTMLElement).classList.toggle('on', night);
});
$('btnReset').addEventListener('click', () => globe.resetView());
$('dock').querySelector('.dock-tabs')!.addEventListener('click', (e) => {
  const tab = (e.target as HTMLElement).closest<HTMLElement>('button')?.dataset.tab;
  if (!tab) return;
  $('dock').dataset.tab = tab;
  $('dock').querySelectorAll('.dock-tabs button').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.tab === tab));
});
setTimeout(() => document.querySelector('.hint')?.classList.add('gone'), 14000);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && live && hasData && Date.now() > nextPollAt) void refresh('poll');
});

// Expose a read-only handle for headless checks.
(window as unknown as { __wspr: unknown }).__wspr = { get spots() { return spots; }, get stats() { return stats; }, globe };

void refresh('window');
