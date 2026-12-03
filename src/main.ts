import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './style.css';
import { ApiError, fetchCallSpots, fetchStationSpots, sanitizeCall, WINDOWS, type Spot, type TimeWindow, type WindowStats } from './api';
import { isPlausibleCall, STATION_WINDOWS } from './sql';
import { BANDS, bandInfo } from './bands';
import { MAX_ARCS } from './config';
import { ago, countTo, escapeHtml, fmtCompact, fmtInt, snrText, utcClock, watts } from './format';
import { WsprGlobe, type Hover, type Station } from './globe';
import { loadGlobal, Poller, type GlobalData } from './poller';
import { initPathExplorer } from './pathui';
import { initSpaceStrip } from './spacebar';
import { filterByDirection, loadCall, otherEnd, ownPosition, polarPoints, polarRadius, polarXY, ringDistances, saveCall, sectorCounts, summarize, type Direction } from './station';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---- State ----
let stats: WindowStats | null = null;
let baseSpots: Spot[] = [];
let extraSpots = new Map<number, Spot>();
let spots: Spot[] = [];
// Band filter: either a solo set (allow-list) or a set of hidden bands (deny-list).
let solo: Set<number> | null = null;
let hiddenBands = new Set<number>();
const bandShown = (b: number) => (solo ? solo.has(b) : !hiddenBands.has(b));
let selected: string | null = null;
let seenFeed = new Set<number>();
let lookupCtrl: AbortController | null = null;

const globe = new WsprGlobe($('globe'), {
  onHover: showTooltip,
  onSelect: (call) => select(call, false),
});

interface StationData {
  kind: 'station';
  call: string;
  spots: Spot[];
}
type Loaded = GlobalData | StationData;
type View = 'global' | 'station';

let view: View = 'global';
let myCall = '';
{
  const saved = sanitizeCall(loadCall());
  if (isPlausibleCall(saved)) myCall = saved;
}
let stationSpots: Spot[] = [];
let dir: Direction = 'both';
let stationWin: TimeWindow = STATION_WINDOWS[1];
const globalWin = WINDOWS[0];

const loadStation = (call: string) => async (w: TimeWindow, signal: AbortSignal): Promise<Loaded> => ({
  kind: 'station',
  call,
  spots: await fetchStationSpots(call, w, signal),
});

const poller = new Poller<Loaded>(
  {
    loading() {
      showOverlay('Tuning in', view === 'station' ? `Reading the last ${poller.win.label} of ${myCall} from WSPR.live` : `Reading the last ${poller.win.label} of spots from WSPR.live`);
      $('panelExplore').classList.add('loading');
      $('feed').classList.add('skeleton');
      $('feed').innerHTML = '<li></li>'.repeat(7);
    },
    success(data, mode) {
      if (data.kind === 'global' ? view !== 'global' : view !== 'station' || data.call !== myCall) return; // stale for the current view
      $('panelExplore').classList.remove('loading');
      $('feed').classList.remove('skeleton');
      $('toast').hidden = true;
      if (data.kind === 'global') {
        stats = data.stats;
        baseSpots = data.spots;
        applyData(mode);
      } else {
        stationSpots = data.spots;
        applyStation(mode, mode === 'stagger');
      }
      hideOverlay();
    },
    failure(err, blocking) {
      const msg = err instanceof ApiError ? err.message : 'Something went wrong loading spots';
      if (blocking) {
        showOverlay(msg, 'The public server can be busy. We will try again automatically.', true);
        $('feed').classList.remove('skeleton');
      } else showToast(`${msg}. Showing the last data.`);
    },
    change: paintLive,
  },
  loadGlobal as never,
);
const win = () => poller.win;

// ---- Segmented controls ----
function buildSeg(el: HTMLElement, items: TimeWindow[], onPick: (w: TimeWindow) => void) {
  el.innerHTML = '<span class="thumb"></span>' + items.map((w) => `<button role="tab" data-win="${w.id}">${w.label}</button>`).join('');
  el.addEventListener('click', (e) => {
    const w = items.find((x) => x.id === (e.target as HTMLElement).closest('button')?.dataset.win);
    if (w) onPick(w);
  });
}
function paintSeg(el: HTMLElement, index: number) {
  (el.querySelector('.thumb') as HTMLElement).style.transform = `translateX(${index * 100}%)`;
  el.querySelectorAll('button').forEach((b, k) => b.classList.toggle('on', k === index));
}
const winEl = $('windows');
buildSeg(winEl, WINDOWS, (w) => {
  if (w === poller.win || view !== 'global') return;
  lookupCtrl?.abort();
  extraSpots.clear();
  poller.setWindow(w);
  paintSeg(winEl, WINDOWS.indexOf(w));
});
paintSeg(winEl, 0);
const stationWinEl = $('stationWindows');
buildSeg(stationWinEl, STATION_WINDOWS, (w) => {
  if (w === poller.win || view !== 'station') return;
  stationWin = w;
  poller.setWindow(w);
  paintSeg(stationWinEl, STATION_WINDOWS.indexOf(w));
});
paintSeg(stationWinEl, STATION_WINDOWS.indexOf(stationWin));
const modesEl = $('modes');
modesEl.addEventListener('click', (e) => {
  const v = (e.target as HTMLElement).closest('button')?.dataset.mode as View | undefined;
  if (v && v !== view) setView(v);
});

// ---- Live pill ----
const liveBtn = $('live');
liveBtn.addEventListener('click', () => poller.setLive(!poller.live));
function paintLive() {
  const { live, busy, failures, hasData } = poller;
  const t = $('liveText');
  liveBtn.classList.toggle('on', live && !busy && failures === 0);
  liveBtn.classList.toggle('busy', busy);
  liveBtn.classList.toggle('err', live && failures > 0 && !busy);
  if (busy) t.textContent = hasData ? 'Updating' : 'Connecting';
  else if (!live) t.textContent = 'Paused';
  else if (failures > 0) t.textContent = 'Retrying';
  else {
    const left = Math.max(0, Math.round((poller.nextAt - Date.now()) / 1000));
    const latest = spots.length ? `${utcClock(Math.max(...spots.map((s) => s.t)))} UTC · ` : '';
    t.textContent = `Live · ${latest}next ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  }
}
setInterval(paintLive, 1000);

function applyData(mode: 'stagger' | 'new') {
  const cutoff = Date.now() / 1000 - win().minutes * 60 - 120;
  const map = new Map<number, Spot>();
  for (const s of baseSpots) map.set(s.id, s);
  for (const s of extraSpots.values()) if (s.t >= cutoff) map.set(s.id, s);
  spots = [...map.values()].sort((a, b) => b.t - a.t).slice(0, MAX_ARCS);
  globe.setSpots(spots, mode);
  globe.setBandFilter(bandShown);
  if (selected && !globe.getStation(selected)) selected = null;
  globe.setSelected(selected);
  renderStats();
  renderChips();
  renderFeed();
  renderSelection();
}

// ---- My station ----
const viewExplore = $('viewExplore');
const viewStation = $('viewStation');
const callForm = $<HTMLFormElement>('callForm');
const callInput = $<HTMLInputElement>('callInput');

function setView(v: View) {
  view = v;
  lookupCtrl?.abort();
  extraSpots.clear();
  paintSeg(modesEl, v === 'global' ? 0 : 1);
  modesEl.querySelectorAll('button').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.mode === v));
  viewExplore.hidden = v !== 'global';
  viewStation.hidden = v !== 'station';
  globe.setRings(null, []);
  select(null, false);
  if (v === 'global') {
    globe.setBandFilter(bandShown);
    poller.configure(loadGlobal as never, globalWin);
    paintSeg(winEl, WINDOWS.indexOf(globalWin));
  } else {
    globe.setBandFilter(() => true);
    if (myCall) startStation();
    else showCallForm();
  }
}

function showCallForm(error = '') {
  poller.stop();
  stationSpots = [];
  spots = [];
  globe.setRings(null, []);
  globe.setSpots([], 'new');
  renderFeed();
  hideOverlay();
  callForm.hidden = false;
  $('stationView').hidden = true;
  callInput.value = myCall;
  const err = $('callError');
  err.hidden = !error;
  err.textContent = error;
  setTimeout(() => callInput.focus(), 50);
}

function startStation() {
  callForm.hidden = true;
  $('stationView').hidden = false;
  $('myCall').textContent = myCall;
  $('myLoc').textContent = '';
  $('stationStats').innerHTML = '';
  poller.configure(loadStation(myCall) as never, stationWin);
}

callForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const c = sanitizeCall(callInput.value);
  if (!isPlausibleCall(c)) {
    const err = $('callError');
    err.hidden = false;
    err.textContent = 'Enter a valid callsign: 3 to 12 letters and digits, with at least one of each.';
    return;
  }
  myCall = c;
  saveCall(c);
  startStation();
});
$('changeCall').addEventListener('click', () => showCallForm());
$('dirSeg').addEventListener('click', (e) => {
  const d = (e.target as HTMLElement).closest('button')?.dataset.dir as Direction | undefined;
  if (!d || d === dir) return;
  dir = d;
  applyStation('stagger', false);
});

function applyStation(mode: 'stagger' | 'new', refocus: boolean) {
  const call = myCall;
  const list = filterByDirection(stationSpots, call, dir).sort((a, b) => b.t - a.t).slice(0, MAX_ARCS);
  spots = list;
  globe.setSpots(list, mode);
  selected = globe.getStation(call) ? call : null;
  globe.setSelected(selected);
  const pos = ownPosition(stationSpots, call);
  const summary = summarize(list, call);
  const maxDist = summary.best?.dist ?? 0;
  const rings = ringDistances(maxDist);
  globe.setRings(pos, pos && maxDist ? rings : []);
  if (pos && refocus) globe.focus(pos.lat, pos.lon, 1.9);
  $('myLoc').textContent = pos ? `${pos.loc} · ${pos.lat.toFixed(1)}°, ${pos.lon.toFixed(1)}°` : 'No spots in this window';
  paintSeg($('dirSeg'), ['both', 'heardMe', 'iHeard'].indexOf(dir));
  paintSeg(stationWinEl, STATION_WINDOWS.indexOf(poller.win));
  renderStationStats(summary, call);
  renderPolar(list, call, rings);
  renderFeed();
  renderSelection();
}

function renderStationStats(s: ReturnType<typeof summarize>, call: string) {
  const dx = s.best;
  const last = s.lastHeard;
  $('stationStats').innerHTML = `
    <div><div class="label">Spots</div><div class="mini">${fmtInt(s.spots)}</div><div class="sub">${stationSpots.length >= 3000 ? 'latest 3,000' : ' '}</div></div>
    <div><div class="label">Stations</div><div class="mini">${fmtInt(s.unique)}</div><div class="sub"> </div></div>
    <div><div class="label">Best DX</div><div class="mini">${dx ? `${fmtInt(dx.dist)}<small>km</small>` : '–'}</div><div class="sub">${dx ? escapeHtml(otherEnd(dx, call)) : ' '}</div></div>
    <div><div class="label">Last heard</div><div class="mini">${last ? `${ago(last.t)}<small>ago</small>` : '–'}</div><div class="sub">${last ? escapeHtml(otherEnd(last, call)) : ' '}</div></div>`;
  $('stationBands').innerHTML = s.bands.map((b) => `<span style="--c:${bandInfo(b.band).color}">${bandInfo(b.band).label} ${fmtCompact(b.count)}</span>`).join('');
}

function renderPolar(list: Spot[], call: string, rings: number[]) {
  const svg = $('polar');
  const pts = polarPoints(list, call);
  if (!pts.length) {
    svg.innerHTML = '<text x="140" y="144" text-anchor="middle">No paths to plot yet</text>';
    $('polarNote').textContent = '';
    return;
  }
  const cx = 140;
  const cy = 140;
  const R = 112;
  const maxKm = rings[rings.length - 1] || 1000;
  const counts = sectorCounts(pts, 16);
  const peak = Math.max(...counts, 1);
  const w = 360 / 16;
  const wedges = counts
    .map((n, i) => {
      if (!n) return '';
      const [x1, y1] = polarXY(i * w - w / 2, maxKm, maxKm, R, cx, cy);
      const [x2, y2] = polarXY(i * w + w / 2, maxKm, maxKm, R, cx, cy);
      return `<path class="wedge" d="M${cx},${cy} L${x1.toFixed(1)},${y1.toFixed(1)} A${R},${R} 0 0 1 ${x2.toFixed(1)},${y2.toFixed(1)} Z" opacity="${(0.04 + 0.32 * (n / peak)).toFixed(3)}"/>`;
    })
    .join('');
  const ringEls = rings
    .map((km) => {
      const r = polarRadius(km, maxKm, R);
      return `<circle class="ring" cx="${cx}" cy="${cy}" r="${r.toFixed(1)}"/><text x="${cx + 3}" y="${(cy - r - 2).toFixed(1)}">${km >= 1000 ? `${km / 1000}k` : km} km</text>`;
    })
    .join('');
  const dots = pts
    .slice(0, 1500)
    .map((p) => {
      const [x, y] = polarXY(p.bearing, p.dist, maxKm, R, cx, cy);
      const c = bandInfo(p.band).color;
      const r = (1.6 + Math.min(1.6, Math.max(0, (p.snr + 28) / 20))).toFixed(1);
      return p.heardMe
        ? `<circle class="dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${c}" opacity=".85"/>`
        : `<circle class="dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="none" stroke="${c}" stroke-width="1.2" opacity=".9"/>`;
    })
    .join('');
  svg.innerHTML = `${wedges}<line class="axis" x1="${cx}" y1="${cy - R}" x2="${cx}" y2="${cy + R}"/><line class="axis" x1="${cx - R}" y1="${cy}" x2="${cx + R}" y2="${cy}"/>${ringEls}${dots}
    <text class="card" x="${cx}" y="${cy - R - 8}" text-anchor="middle">N</text><text class="card" x="${cx + R + 9}" y="${cy + 3}" text-anchor="middle">E</text>
    <text class="card" x="${cx}" y="${cy + R + 15}" text-anchor="middle">S</text><text class="card" x="${cx - R - 9}" y="${cy + 3}" text-anchor="middle">W</text>
    <circle cx="${cx}" cy="${cy}" r="2.6" fill="#fff"/>`;
  $('polarNote').textContent = dir === 'both' ? 'filled: heard me · ring: I heard' : dir === 'heardMe' ? 'who heard me' : 'who I heard';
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
      return `<button class="chip${bandShown(id) ? '' : ' off'}" data-band="${id}" style="--c:${b.color};--w:${Math.max(4, (c / max) * 100)}%" aria-pressed="${bandShown(id)}">
        <span class="top"><span class="dot"></span>${b.label}</span><span class="n">${fmtCompact(c)}</span><span class="bar"></span></button>`;
    })
    .join('');
}
chipsEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>('.chip');
  if (!btn) return;
  const id = Number(btn.dataset.band);
  if (e.shiftKey || e.altKey) {
    // Solo this band, or clear solo if it is already the only one.
    solo = solo && solo.size === 1 && solo.has(id) ? null : new Set([id]);
  } else if (solo) {
    if (solo.has(id)) solo.delete(id);
    else solo.add(id);
    if (!solo.size) solo = null;
  } else if (hiddenBands.has(id)) hiddenBands.delete(id);
  else hiddenBands.add(id);
  afterFilter();
});
$('bandsReset').addEventListener('click', () => {
  hiddenBands = new Set();
  solo = null;
  afterFilter();
});
function afterFilter() {
  globe.setBandFilter(bandShown);
  renderChips();
  renderFeed();
}

// ---- Feed ----
const feedEl = $('feed');
function feedSpots(): Spot[] {
  return spots.filter((s) => bandShown(s.band) && (!selected || s.tx === selected || s.rx === selected)).slice(0, 40);
}
function renderFeed() {
  const list = feedSpots();
  if (!list.length) {
    const hint =
      view === 'station'
        ? myCall
          ? 'No spots in this direction and window. Try Both, or a longer window.'
          : 'Enter your callsign to see your own spots.'
        : poller.hasData
          ? 'Nothing matches the current band filter or station. Try showing all bands.'
          : 'Spots will appear here as soon as they arrive.';
    feedEl.innerHTML = `<li class="empty" style="display:block;cursor:default"><b>${poller.hasData || view === 'station' ? 'No spots to show' : 'Waiting for spots'}</b>${hint}</li>`;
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
  if (!st || (view === 'station' && st.call === myCall)) {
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
interface Suggestion {
  call: string;
  station?: Station; // absent for the "look up on the server" row
}
let suggestions: Suggestion[] = [];
function renderSuggest() {
  const q = sanitizeCall(searchEl.value);
  if (!q) {
    suggestEl.hidden = true;
    suggestions = [];
    return;
  }
  suggestions = globe
    .getStations()
    .filter((s) => s.call.includes(q))
    .sort((a, b) => Number(b.call === q) - Number(a.call === q) || Number(b.call.startsWith(q)) - Number(a.call.startsWith(q)) || b.tx + b.rx - (a.tx + a.rx))
    .slice(0, 6)
    .map((station) => ({ call: station.call, station }));
  if (!suggestions.some((s) => s.call === q)) suggestions.push({ call: q });
  suggestIdx = Math.min(suggestIdx, suggestions.length - 1);
  suggestEl.innerHTML = suggestions
    .map((s, i) =>
      s.station
        ? `<li role="option" data-i="${i}" class="${i === suggestIdx ? 'on' : ''}">${escapeHtml(s.call)}<small>${escapeHtml(s.station.loc)} · ${s.station.tx + s.station.rx} spots</small></li>`
        : `<li role="option" data-i="${i}" class="remote${i === suggestIdx ? ' on' : ''}">Look up ${escapeHtml(s.call)} in the last ${escapeHtml(win().label)}<small>↵</small></li>`,
    )
    .join('');
  suggestEl.hidden = false;
}
async function goToCall(call: string) {
  suggestEl.hidden = true;
  searchEl.blur();
  if (view === 'station' && !globe.getStation(call)) {
    showToast(`${call} is not among your spots for this window`);
    return;
  }
  if (!globe.getStation(call)) {
    lookupCtrl?.abort();
    const ctrl = (lookupCtrl = new AbortController());
    const epoch = poller.epoch;
    const w = win();
    showToast(`Looking up ${call}…`);
    try {
      const found = await fetchCallSpots(call, w, ctrl.signal);
      if (ctrl.signal.aborted || epoch !== poller.epoch) return; // window changed while waiting
      if (!found.length) {
        showToast(`No spots for ${call} in the last ${w.label}`);
        return;
      }
      found.forEach((s) => extraSpots.set(s.id, s));
      applyData('new');
      if (!globe.getStation(call)) {
        showToast(`${call} has spots, but they are beyond the ${MAX_ARCS.toLocaleString('en-US')} arc limit for this window`);
        return;
      }
      $('toast').hidden = true;
    } catch (err) {
      if (ctrl.signal.aborted) return;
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
    const n = Math.max(1, suggestions.length);
    suggestIdx = (suggestIdx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    renderSuggest();
  } else if (e.key === 'Enter') {
    const q = sanitizeCall(searchEl.value);
    // An exact match always wins; otherwise take the highlighted row (which may be the look-up row).
    const pick = suggestions.find((s) => s.station && s.call === q) ?? suggestions[suggestIdx];
    const call = pick?.call ?? q;
    if (call) void goToCall(call);
  } else if (e.key === 'Escape') {
    searchEl.value = '';
    suggestEl.hidden = true;
    searchEl.blur();
    select(null, false);
  }
});
suggestEl.addEventListener('mousedown', (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>('li');
  const pick = li ? suggestions[Number(li.dataset.i)] : undefined;
  if (!pick) return;
  e.preventDefault();
  searchEl.value = pick.call;
  void goToCall(pick.call);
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
$('retry').addEventListener('click', () => poller.retryNow());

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

document.addEventListener('visibilitychange', () => poller.setHidden(document.hidden));

// Expose a read-only handle for headless checks.
(window as unknown as { __wspr: unknown }).__wspr = { get spots() { return spots; }, get stats() { return stats; }, globe };

initSpaceStrip($('space'));
initPathExplorer(globe);
poller.hidden = document.hidden;
poller.start();
