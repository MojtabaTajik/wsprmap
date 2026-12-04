import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './style.css';
import { ApiError, fetchBalloon, fetchCallSpots, fetchStationAgg, fetchStationSpots, sanitizeCall, WINDOWS, type Spot, type TimeWindow, type WindowStats } from './api';
import { isPlausibleCall, STATION_LIMIT, STATION_WINDOWS, type StationAgg } from './sql';
import { BANDS, KNOWN_BANDS, bandInfo, bandStatus } from './bands';
import { MAX_ARCS } from './config';
import { ago, countTo, distParts, escapeHtml, fmtCompact, fmtDist, fmtInt, fmtSpeed, getUnit, ringLabel, setUnit, snrText, utcClock, utcZ, watts } from './format';
import { WsprGlobe, type Hover, type Station } from './globe';
import { loadGlobal, Poller, type GlobalData } from './poller';
import { BALLOON_DAYS, checkBalloon, isSettled, knToKmh, refreshMinutes, parseSavedBalloon, type BalloonParams, type BalloonResult } from './balloon';
import { DX_KM, feedOrder } from './feed';
import { decodeBalloonLink, decodeShare, encodeBalloonLink, encodeShare } from './share';
import { initPathExplorer } from './pathui';
import { initSpaceStrip } from './spacebar';
import { filterByDirection, loadCall, ownPosition, polarPoints, polarRadius, polarXY, ringDistances, saveCall, sectorCounts, summarize, viewFromAgg, viewFromSample, type Direction, type StationView } from './station';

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
let rotate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let selected: string | null = null;
let pinned: number | null = null;
let dxOnly = false;
let seenFeed = new Set<number>();
let lookupCtrl: AbortController | null = null;

const globe = new WsprGlobe($('globe'), {
  onHover: showTooltip,
  onSelect: (call) => {
    pinned = null;
    renderSpotCard();
    select(call, false);
  },
  onArc: (i) => pinSpot(globe.getSpot(i)?.id ?? null),
  onRotateStop: () => paintToggle($('btnRotate'), (rotate = false)),
});

interface StationData {
  kind: 'station';
  call: string;
  spots: Spot[];
  agg: StationAgg | null;
}
interface BalloonData {
  kind: 'balloon';
  key: string;
  result: BalloonResult;
}
type Loaded = GlobalData | StationData | BalloonData;
type View = 'global' | 'station' | 'balloon';
const VIEWS: View[] = ['global', 'station', 'balloon'];

let view: View = 'global';
let myCall = '';
{
  const saved = sanitizeCall(loadCall());
  if (isPlausibleCall(saved)) myCall = saved;
}
let stationSpots: Spot[] = [];
let stationAgg: StationAgg | null = null;
let dir: Direction = 'both';
let stationWin: TimeWindow = STATION_WINDOWS[1];
let globalWin = WINDOWS[0];
const shared = decodeShare(location.hash, WINDOWS.map((w) => w.id), KNOWN_BANDS);
if (shared.win) globalWin = WINDOWS.find((w) => w.id === shared.win) ?? globalWin;
if (shared.solo.length) solo = new Set(shared.solo);
let pendingCall = shared.call;
/** Keep the address bar in step with the Explore view so the page can be shared. */
function syncHash() {
  if (view === 'balloon' && balloon) {
    // The balloon request, in names a Traquito link also uses. A query string that opened the page is replaced by it.
    const p = balloonParams(balloon, balloonWin);
    if (p) history.replaceState(null, '', `${location.pathname}#${encodeBalloonLink(p)}`);
    return;
  }
  if (view !== 'global') {
    if (location.hash || location.search) history.replaceState(null, '', location.pathname);
    return;
  }
  const h = encodeShare({ win: poller.win.id, solo: solo ? [...solo] : [], call: selected }, WINDOWS[0].id);
  history.replaceState(null, '', h ? `#${h}` : location.pathname + location.search);
}

const loadStation = (call: string) => async (w: TimeWindow, signal: AbortSignal): Promise<Loaded> => {
  const [spots, agg] = await Promise.all([fetchStationSpots(call, w, signal), fetchStationAgg(call, w, signal)]);
  return { kind: 'station', call, spots, agg };
};

const poller = new Poller<Loaded>(
  {
    loading() {
      showOverlay('Tuning in', view === 'station' ? `Reading the last ${poller.win.label} of ${myCall} from WSPR.live` : view === 'balloon' && balloon ? `Reading ${balloon.call} from WSPR.live` : `Reading the last ${poller.win.label} of spots from WSPR.live`);
      $('panelExplore').classList.add('loading');
      chipsEl.classList.add('stale');
      $('feed').classList.add('skeleton');
      $('feed').innerHTML = '<li></li>'.repeat(7);
    },
    success(data, mode) {
      if (data.kind !== view || (data.kind === 'station' && data.call !== myCall) || (data.kind === 'balloon' && data.key !== balloonKey())) return; // stale for the current view
      $('panelExplore').classList.remove('loading');
      chipsEl.classList.remove('stale');
      $('feed').classList.remove('skeleton');
      $('toast').hidden = true;
      if (data.kind === 'global') {
        stats = data.stats;
        baseSpots = data.spots;
        applyData(mode);
        if (pendingCall) {
          const c = pendingCall;
          pendingCall = null;
          void goToCall(c);
        }
      } else if (data.kind === 'station') {
        stationSpots = data.spots;
        stationAgg = data.agg;
        applyStation(mode, mode === 'stagger');
      } else {
        applyBalloon(data.result, mode);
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
poller.win = globalWin;
const win = () => poller.win;

// ---- Segmented controls ----
function buildSeg(el: HTMLElement, items: TimeWindow[], onPick: (w: TimeWindow) => void) {
  el.innerHTML = '<span class="thumb"></span>' + items.map((w) => `<button data-win="${w.id}">${w.label}</button>`).join('');
  el.addEventListener('click', (e) => {
    const w = items.find((x) => x.id === (e.target as HTMLElement).closest('button')?.dataset.win);
    if (w) onPick(w);
  });
}
function paintSeg(el: HTMLElement, index: number) {
  (el.querySelector('.thumb') as HTMLElement).style.transform = `translateX(${index * 100}%)`;
  el.querySelectorAll('button').forEach((b, k) => {
    b.classList.toggle('on', k === index);
    b.setAttribute('aria-pressed', String(k === index));
  });
}
const winEl = $('windows');
buildSeg(winEl, WINDOWS, (w) => {
  if (w === poller.win || view !== 'global') return;
  lookupCtrl?.abort();
  extraSpots.clear();
  globalWin = w; // remembered across view changes and written to the share hash
  poller.setWindow(w);
  paintSeg(winEl, WINDOWS.indexOf(w));
  syncHash();
});
paintSeg(winEl, WINDOWS.indexOf(globalWin));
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
  else if (!live) t.textContent = 'Paused · click to resume';
  else if (failures > 0) t.textContent = 'Retrying';
  else if (view === 'balloon' && poller.win.id === 'range' && poller.win.cycles >= 720) t.textContent = 'Settled range · refreshes daily';
  else {
    const left = Math.max(0, Math.round((poller.nextAt - Date.now()) / 1000));
    const latest = view === 'global' && spots.length ? `last cycle ${utcZ(Math.max(...spots.map((s) => s.t)))} · ` : '';
    t.textContent = `Live · ${latest}next in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  }
}
const clockEl = $('utcClock');
const paintClock = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  clockEl.textContent = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}z`;
};
paintClock();
setInterval(() => {
  paintLive();
  paintClock();
}, 1000);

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
  searchEl.value = '';
  closeSuggest();
  lookupCtrl?.abort();
  extraSpots.clear();
  paintSeg(modesEl, VIEWS.indexOf(v));
  if (dockEl) paintDockTabs();
    viewExplore.hidden = v !== 'global';
  viewStation.hidden = v !== 'station';
  $('viewBalloon').hidden = v !== 'balloon';
  $('feedTitle').textContent = v === 'balloon' ? 'Decoded positions' : 'Latest spots';
  $('feedBadge').textContent = v === 'balloon' ? 'decoded' : 'sampled';
  globe.setRings(null, []);
  globe.setTrack(null);
  select(null, false);
  if (v === 'global') {
    globe.setBandFilter(bandShown);
    poller.configure(loadGlobal as never, globalWin);
    paintSeg(winEl, WINDOWS.indexOf(globalWin));
  } else if (v === 'station') {
    globe.setBandFilter(() => true);
    if (myCall) startStation();
    else showCallForm();
  } else {
    globe.setBandFilter(() => true);
    spots = [];
    globe.setSpots([], 'new');
    if (balloon) startBalloon();
    else showBalloonForm();
  }
  syncHash();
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
  const sampleBest = summarize(list, call).best;
  const maxDist = sampleBest?.dist ?? 0;
  const rings = ringDistances(maxDist);
  globe.setRings(pos, pos && maxDist ? rings : []);
  if (pos && refocus) globe.focus(pos.lat, pos.lon, 1.9);
  $('myLoc').textContent = pos ? pos.loc : 'No spots in this window';
  paintSeg($('dirSeg'), ['both', 'heardMe', 'iHeard'].indexOf(dir));
  paintSeg(stationWinEl, STATION_WINDOWS.indexOf(poller.win));
  renderStationStats(list, call);
  renderPolar(list, call, rings);
  renderFeed();
  renderSelection();
}

function renderStationStats(list: Spot[], call: string) {
  const v: StationView = stationAgg ? viewFromAgg(stationAgg, dir) : viewFromSample(list, call);
  const capped = stationSpots.length >= STATION_LIMIT;
  const oldest = stationSpots.length ? Math.min(...stationSpots.map((x) => x.t)) : 0;
  $('stationStats').innerHTML = `
    <div><div class="label">Spots</div><div class="mini">${fmtInt(v.spots)}</div><div class="sub">${v.exact ? 'all in window' : capped ? 'latest only' : ' '}</div></div>
    <div><div class="label">Stations</div><div class="mini">${fmtInt(v.unique)}</div><div class="sub">${dir === 'heardMe' ? 'heard you' : dir === 'iHeard' ? 'you heard' : 'both ways'}</div></div>
    <div><div class="label">Best DX</div><div class="mini">${v.best ? `${distParts(v.best.dist)[0]}<small>${getUnit()}</small>` : '–'}</div><div class="sub">${v.best ? escapeHtml(v.best.other) : ' '}</div></div>
    <div><div class="label">Last heard</div><div class="mini">${v.last ? utcZ(v.last.t) : '–'}</div><div class="sub">${v.last ? `${ago(v.last.t)} ago · ${escapeHtml(v.last.other)}` : ' '}</div></div>`;
  $('stationBands').innerHTML = v.bands.map((b) => `<span style="--c:${bandInfo(b.band).color}">${bandInfo(b.band).label} ${fmtCompact(b.count)}</span>`).join('');
  const shown = list.length;
  $('stationNote').innerHTML = !stationSpots.length
    ? ''
    : !v.exact
      ? `Totals come from the latest ${fmtInt(stationSpots.length)} spots only${capped ? ` (back to ${utcZ(oldest)}), so they undercount a busy window` : ''}.`
      : capped
        ? `Totals are exact. The globe, feed and coverage plot show the latest ${fmtInt(shown)} spots, back to ${utcZ(oldest)}.`
        : 'Totals are exact for this window.';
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
      return `<circle class="ring" cx="${cx}" cy="${cy}" r="${r.toFixed(1)}"/><text x="${(cx + r * 0.7071 + 3).toFixed(1)}" y="${(cy - r * 0.7071 - 2).toFixed(1)}">${ringLabel(km)}</text>`;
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
  $('polarScale').textContent = 'Distance rings use a square-root scale, so nearby paths stay readable. North is up.';
  $('polarNote').textContent = dir === 'both' ? 'filled: heard me · ring: I heard' : dir === 'heardMe' ? 'who heard me' : 'who I heard';
}

// ---- Pico balloon ----
const BALLOON_WINDOWS: TimeWindow[] = BALLOON_DAYS.map((d) => ({ id: `${d}d`, label: `${d}d`, minutes: d * 1440, bucket: 0, cycles: 5 }));
/** Poll timing for a date range: while it touches now, every 5 cycles (more for long ranges, see `refreshMinutes`); once a day when it is over (nothing new can arrive). */
const RANGE_WINDOW = (bp: BalloonParams | null): TimeWindow => ({ id: 'range', label: 'range', minutes: 0, bucket: 0, cycles: bp && isSettled(bp) ? 720 : bp ? Math.max(5, Math.round(refreshMinutes(bp) / 2)) : 5 });
const BALLOON_KEY = 'wsprmap.balloon';
/** What the form holds. Dates are null for a rolling period; they are never saved on the device. */
interface BalloonSel {
  call: string;
  band: number;
  id13: string | null;
  channel: number | null;
  from: string | null;
  to: string | null;
}
let balloon: BalloonSel | null = null;
try {
  const saved = parseSavedBalloon(localStorage.getItem(BALLOON_KEY));
  if (saved) balloon = { ...saved, from: null, to: null };
} catch {
  /* storage unavailable */
}
let balloonWin = BALLOON_WINDOWS[0];
let lastBalloon: BalloonResult | null = null;
const balloonKey = () => (balloon ? `${balloon.call}:${balloon.band}:${balloon.id13 ?? ''}:${balloon.channel ?? ''}:${balloon.from ?? ''}:${balloon.to ?? ''}` : '');
const balloonDaysEl = $('balDays');
const balBand = $<HTMLSelectElement>('balBand');
balBand.innerHTML = BANDS.filter((b) => b.id >= 1)
  .map((b) => `<option value="${b.id}"${b.id === 14 ? ' selected' : ''}>${b.label}</option>`)
  .join('');
const todayUtc = () => new Date().toISOString().slice(0, 10);

/** Parameters for the query: the saved selection plus, for a rolling period, the chosen number of days. Null if it no longer checks out (a date went into the future, say). */
function balloonParams(b: BalloonSel, w: TimeWindow): BalloonParams | null {
  const r = checkBalloon({ call: b.call, band: b.band, id13: b.id13, channel: b.channel === null ? '' : String(b.channel), from: b.from, to: b.to, days: w.minutes / 1440 });
  return r.ok ? r.p : null;
}

const loadBalloonData = (b: BalloonSel) => async (w: TimeWindow, signal: AbortSignal): Promise<Loaded> => {
  const p = balloonParams(b, w);
  if (!p) throw new ApiError('That date range is not valid any more. Change it and try again.');
  return { kind: 'balloon', key: balloonKey(), result: await fetchBalloon(p, signal) };
};

buildSeg(balloonDaysEl, BALLOON_WINDOWS, (w) => {
  if (w === poller.win || view !== 'balloon' || balloon?.from) return;
  balloonWin = w;
  poller.setWindow(w);
  paintSeg(balloonDaysEl, BALLOON_WINDOWS.indexOf(w));
  syncHash(); // the period is part of the shared link
});
paintSeg(balloonDaysEl, 0);

const balField = {
  call: $<HTMLInputElement>('balCall'),
  channel: $<HTMLInputElement>('balChannel'),
  id: $<HTMLInputElement>('balId'),
  from: $<HTMLInputElement>('balFrom'),
  to: $<HTMLInputElement>('balTo'),
};
const paintBalHint = () => {
  $('balHint').hidden = balField.channel.value.trim() !== '';
};
balField.channel.addEventListener('input', paintBalHint);

function showBalloonForm(error = '') {
  poller.stop();
  hideOverlay();
  lastBalloon = null;
  globe.setTrack(null);
  $('balloonForm').hidden = false;
  $('balloonView').hidden = true;
  balField.call.value = balloon?.call ?? '';
  balField.channel.value = balloon?.channel === null || !balloon ? '' : String(balloon.channel);
  balField.id.value = balloon && balloon.channel === null ? (balloon.id13 ?? '') : '';
  balField.from.value = balloon?.from ?? '';
  balField.to.value = balloon?.to ?? '';
  balField.from.max = balField.to.max = todayUtc();
  if (balloon) balBand.value = String(balloon.band);
  paintBalHint();
  const err = $('balError');
  err.hidden = !error;
  err.textContent = error;
  renderFeed();
  setTimeout(() => balField.call.focus(), 50);
}

function startBalloon() {
  if (!balloon) return;
  $('balloonForm').hidden = true;
  $('balloonView').hidden = false;
  $('balName').textContent = balloon.call;
  const ranged = balloon.from !== null;
  balloonDaysEl.hidden = ranged;
  const ch = balloon.channel !== null ? ` · channel ${balloon.channel}` : balloon.id13 ? ` · channel id ${balloon.id13}` : '';
  $('balSub').textContent = `${bandInfo(balloon.band).label}${ch}${ranged ? ` · ${balloon.from} to ${balloon.to} UTC` : ''}`;
  $('balStats').innerHTML = '';
  $('balNote').textContent = '';
  const bp = ranged ? balloonParams(balloon, balloonWin) : null;
  const win = ranged ? RANGE_WINDOW(bp) : balloonWin;
  if (!ranged) paintSeg(balloonDaysEl, BALLOON_WINDOWS.indexOf(balloonWin));
  syncHash();
  poller.configure(loadBalloonData(balloon) as never, win);
}

function rememberBalloon() {
  if (!balloon) return;
  try {
    localStorage.setItem(BALLOON_KEY, JSON.stringify({ call: balloon.call, band: balloon.band, id13: balloon.id13, channel: balloon.channel }));
  } catch {
    /* not remembered */
  }
}

$('balloonForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const r = checkBalloon({ call: balField.call.value, band: Number(balBand.value), id13: balField.id.value, channel: balField.channel.value, from: balField.from.value, to: balField.to.value, days: balloonWin.minutes / 1440 });
  if (!r.ok) {
    const err = $('balError');
    err.hidden = false;
    err.textContent = r.error;
    return;
  }
  const p = r.p;
  balloon = { call: p.call, band: p.band, id13: p.id13, channel: p.channel, from: p.from, to: p.to };
  rememberBalloon();
  startBalloon();
});
$('balChange').addEventListener('click', () => showBalloonForm());

function applyBalloon(r: BalloonResult, mode: 'stagger' | 'new') {
  lastBalloon = r;
  spots = [];
  globe.setSpots([], 'new');
  const pts = r.fixes.map((f) => ({ lat: f.lat, lon: f.lon, alt: f.altitudeM, t: f.t }));
  globe.setTrack(pts);
  const last = r.fixes[r.fixes.length - 1];
  if (last && mode === 'stagger') globe.focus(last.lat, last.lon, 2.1);
  const freq = r.freqHz ? ` · ${(r.freqHz / 1e6).toFixed(4)} MHz` : '';
  const id = last ? ` · channel id ${escapeHtml(last.id13)}` : '';
  const chan = r.channel !== null ? ` · channel ${r.channel}` : '';
  const range = r.from ? ` · ${escapeHtml(r.from)} to ${escapeHtml(r.to ?? '')} UTC` : '';
  $('balSub').innerHTML = `${escapeHtml(bandInfo(r.band).label)}${chan}${r.startMinute !== null ? ` · starts at :${String(r.startMinute).padStart(2, '0')}` : ''}${freq}${id}${range}`;
  const period = r.from ? `from ${escapeHtml(r.from)} to ${escapeHtml(r.to ?? '')} (UTC)` : `in the last ${r.days} day${r.days && r.days > 1 ? 's' : ''}`;
  const trunc = r.truncated ? ` <b>Too much data:</b> a query hit its row limit, so only the newest part of the ${r.from ? 'range' : 'period'} was read. Choose a ${r.from ? 'shorter range' : 'shorter period'}.` : '';
  // Without a channel, the callsign may fly several balloons on this band, one per start minute.
  const others = r.otherMinutes?.length ? ` This callsign also sent on other start minutes (${r.otherMinutes.map((m) => `:${String(m.minute).padStart(2, '0')} gave ${fmtInt(m.fixes)} fixes`).join(', ')}). Enter the channel number to pick one flight.` : '';
  if (!last) {
    $('balStats').innerHTML = '';
    $('altChart').innerHTML = '';
    $('altNote').textContent = '';
    $('balNote').innerHTML = r.regularSlots
      ? `<b>No telemetry matched.</b> ${escapeHtml(r.call)} was heard in ${fmtInt(r.regularSlots)} slots, but no decodable telemetry message followed.${r.channel === null ? ' Try the channel number, a longer period, or check the band.' : ' Check that the channel and band are the ones the tracker uses.'}${trunc}`
      : `<b>Nothing heard.</b> No transmissions from ${escapeHtml(r.call)} on ${escapeHtml(bandInfo(r.band).label)}${r.channel !== null ? ` at the start minute of channel ${r.channel}` : ''} ${period}. Check the callsign, band${r.channel !== null ? ', channel' : ''} and dates.`;
    renderFeed();
    return;
  }
  const kmh = knToKmh(last.speedKn);
  $('balStats').innerHTML = `
    <div><div class="label">Altitude</div><div class="mini">${fmtInt(last.altitudeM)}<small>m</small></div><div class="sub">${fmtInt(last.altitudeM * 3.28084)} ft</div></div>
    <div><div class="label">Speed</div><div class="mini">${getUnit() === 'mi' ? fmtInt(kmh / 1.609344) : fmtInt(kmh)}<small>${getUnit() === 'mi' ? 'mph' : 'km/h'}</small></div><div class="sub">${last.speedKn} kn${last.speedKn >= 82 ? ' (max of scale)' : ''}</div></div>
    <div><div class="label">Last fix</div><div class="mini">${ago(last.t)}<small>ago</small></div><div class="sub">${new Date(last.t * 1000).toISOString().slice(0, 10)} ${utcClock(last.t)} UTC</div></div>
    <div><div class="label">Position</div><div class="mini mono" style="font-size:15px">${escapeHtml(last.grid6)}</div><div class="sub" title="${last.lat.toFixed(3)}°, ${last.lon.toFixed(3)}° (centre of the grid square)">grid centre</div></div>
    <div><div class="label">Temperature</div><div class="mini">${last.tempCapped ? '≥ ' : ''}${last.tempC}<small>°C</small></div><div class="sub">${last.tempCapped ? 'above the scale' : 'on board'}</div></div>
    <div><div class="label">Battery</div><div class="mini">${last.volts.toFixed(2)}<small>V</small></div><div class="sub">${last.gpsValid ? 'GPS lock' : 'no GPS lock'}</div></div>`;
  drawAltitude(r);
  const low = r.fixes.length < 3 ? '<b>Low confidence.</b> Only a few fixes matched, and a callsign that is not a balloon can match another flight by chance. ' : '';
  const anchored = r.fixes.filter((f) => f.anchored).length;
  const anchoredNote = anchored ? ` ${fmtInt(anchored)} had no regular message heard; their grid comes from the neighbouring fix.` : '';
  const hint = r.channel === null && r.fixes.length ? ' A channel number makes tracking faster and more reliable.' : '';
  $('balNote').innerHTML = `${low}${fmtInt(r.fixes.length)} fixes from ${fmtInt(r.regularSlots)} transmit slots (${fmtInt(r.partialSlots)} without telemetry).${anchoredNote} Height on the globe is exaggerated. <span title="Slots where a telemetry message was decoded, or was heard without its regular message">Telemetry frames: ${fmtInt(r.fixes.length + r.telemetryOnlySlots)}.</span>${others}${hint}${trunc}`;
  renderFeed();
}

function drawAltitude(r: BalloonResult) {
  const svg = $('altChart');
  const f = r.fixes;
  if (f.length < 2) {
    svg.innerHTML = '';
    $('altNote').textContent = f.length ? `${fmtInt(f[0].altitudeM)} m` : '';
    return;
  }
  const lo = Math.min(...f.map((x) => x.altitudeM));
  const hi = Math.max(...f.map((x) => x.altitudeM));
  const span = Math.max(1, hi - lo);
  const t0 = f[0].t;
  const dt = Math.max(1, f[f.length - 1].t - t0);
  const pts = f.map((x) => [((x.t - t0) / dt) * 280, 58 - ((x.altitudeM - lo) / span) * 50] as const);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  svg.innerHTML = `<defs><linearGradient id="altf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe066" stop-opacity=".28"/><stop offset="1" stop-color="#ffe066" stop-opacity="0"/></linearGradient></defs>
    <path d="${line} L280,64 L0,64 Z" fill="url(#altf)"/><path d="${line}" fill="none" stroke="#ffe066" stroke-width="1.4" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
  $('altNote').textContent = `${fmtInt(lo)} to ${fmtInt(hi)} m`;
}

function renderBalloonFeed() {
  const r = lastBalloon;
  if (!r || !r.fixes.length) {
    feedEl.innerHTML = `<li class="empty" style="display:block;cursor:default"><b>${balloon ? 'No fixes yet' : 'No balloon selected'}</b>${balloon ? 'Decoded positions appear here.' : 'Enter a callsign to see its decoded positions.'}</li>`;
    return;
  }
  feedEl.innerHTML = r.fixes
    .slice(-40)
    .reverse()
    .map((f) => {
      const k = Math.min(1, f.altitudeM / 14000);
      const c = `color-mix(in srgb, #ffe066 ${Math.round(k * 100)}%, #38bdf8)`;
      return `<li class="fix" data-fix="${f.t}" style="--c:${c}"><span class="dot"></span><span class="calls">${escapeHtml(f.grid6)}</span><span class="ago">${balloon?.from ? `${new Date(f.t * 1000).toISOString().slice(5, 10)} ` : ''}${utcZ(f.t)}</span>
        <span class="meta">${fmtInt(f.altitudeM)} m · ${fmtSpeed(knToKmh(f.speedKn))} · ${f.reporters} rx${f.anchored ? ' · telemetry only' : f.single ? ' · lane match' : ''}</span></li>`;
    })
    .join('');
}

// ---- Stats ----
function renderStats() {
  if (!stats) return;
  const t = stats.total;
  countTo($('statSpots'), t.count, fmtInt);
  countTo($('statTx'), t.tx, fmtCompact);
  countTo($('statRx'), t.rx, fmtCompact);
  $('statDx').innerHTML = `${distParts(t.maxDist)[0]}<small>${getUnit()}</small>`;
  $('statDxCalls').innerHTML = t.maxTx ? `<button class="calllink" data-call="${escapeHtml(t.maxTx)}">${escapeHtml(t.maxTx)}</button> → <button class="calllink" data-call="${escapeHtml(t.maxRx)}">${escapeHtml(t.maxRx)}</button>` : '';
  const drawn = baseSpots.length;
  $('sampleNote').textContent = drawn && drawn < t.count ? `Showing ${fmtInt(drawn)} of ${fmtInt(t.count)} spots (even sample per band)` : '';
}

$('statDxCalls').addEventListener('click', (e) => {
  const call = (e.target as HTMLElement).closest<HTMLElement>('.calllink')?.dataset.call;
  if (call) void goToCall(call);
});

// ---- Band table ----
const chipsEl = $('chips');
const STATUS_LABEL = { dx: 'DX', regional: 'Regional', local: 'Local' } as const;
function renderChips() {
  const byBand = new Map(stats?.bands.map((b) => [b.band, b]));
  const known = [...BANDS.map((b) => b.id), 70, 144, 432, 1296];
  const ids = [...new Set([...known, ...byBand.keys()])].filter((id) => (byBand.get(id)?.count ?? 0) > 0).sort((a, b) => known.indexOf(a) - known.indexOf(b) || a - b);
  const rows = ids
    .map((id) => {
      const b = bandInfo(id);
      const st = byBand.get(id)!;
      const status = bandStatus(st);
      const only = solo?.size === 1 && solo.has(id);
      return `<div class="brow${bandShown(id) ? '' : ' off'}" data-band="${id}" style="--c:${b.color}">
        <button class="bmain" aria-pressed="${bandShown(id)}" title="${escapeHtml(b.label)}: ${fmtInt(st.count)} spots, ${fmtInt(st.tx)} transmitters, ${st.dx} transmitters over ${escapeHtml(fmtDist(3000))}"><span class="bcols"><span class="bl"><span class="dot"></span>${b.label}</span><span class="bn r">${fmtCompact(st.count)}</span><span class="bk r">${st.maxDist ? distParts(st.maxDist)[0] : '–'}</span><span class="bs s-${status}">${STATUS_LABEL[status]}</span></span></button>
        <button class="bonly${only ? ' on' : ''}" aria-pressed="${only}" aria-label="Show only ${escapeHtml(b.label)}">only</button></div>`;
    })
    .join('');
  chipsEl.innerHTML = `<div class="bhead"><span class="bcols"><span>Band</span><span class="r">Spots</span><span class="r">Max ${getUnit()}</span><span>Paths</span></span></div>${rows}`;
}
function bandOf(e: Event): number | null {
  const row = (e.target as HTMLElement).closest<HTMLElement>('.brow');
  return row ? Number(row.dataset.band) : null;
}
chipsEl.addEventListener('click', (e) => {
  const id = bandOf(e);
  if (id === null) return;
  if ((e.target as HTMLElement).closest('.bonly') || e.shiftKey || e.altKey) {
    // Solo this band, or clear solo if it is already the only one.
    solo = solo && solo.size === 1 && solo.has(id) ? null : new Set([id]);
    hiddenBands.delete(id);
  } else if (solo) {
    if (solo.has(id)) solo.delete(id);
    else solo.add(id);
    if (!solo.size) solo = null;
  } else if (hiddenBands.has(id)) hiddenBands.delete(id);
  else hiddenBands.add(id);
  afterFilter();
});
chipsEl.addEventListener('dblclick', (e) => {
  const id = bandOf(e);
  if (id === null || (e.target as HTMLElement).closest('.bonly')) return;
  solo = new Set([id]);
  hiddenBands.delete(id);
  afterFilter();
});
// Pointing at a band row previews it alone (a non-color way to tell neighbouring band colors apart).
chipsEl.addEventListener('mouseover', (e) => {
  const id = bandOf(e);
  if (id !== null && view === 'global') globe.setBandFilter((b) => b === id);
});
chipsEl.addEventListener('mouseleave', () => view === 'global' && globe.setBandFilter(bandShown));
$('bandsReset').addEventListener('click', () => {
  hiddenBands = new Set();
  solo = null;
  afterFilter();
});
function afterFilter() {
  syncHash();
  globe.setBandFilter(bandShown);
  renderChips();
  renderFeed();
}

// ---- Feed ----
const feedEl = $('feed');
function feedSpots(): Spot[] {
  return spots
    .filter((s) => bandShown(s.band) && (!selected || s.tx === selected || s.rx === selected) && (!dxOnly || s.dist >= DX_KM))
    .sort(feedOrder)
    .slice(0, 40);
}
function renderFeed() {
  if (view === 'balloon') return renderBalloonFeed();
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
  let cycle = -1;
  feedEl.innerHTML = list
    .map((s) => {
      const head = view === 'global' && s.t !== cycle ? `<li class="cyc" aria-hidden="true">${utcZ(s.t)} cycle</li>` : '';
      cycle = s.t;
      const b = bandInfo(s.band);
      const fresh = !first && !seenFeed.has(s.id);
      return `${head}<li data-id="${s.id}" tabindex="0" class="${fresh ? 'enter' : ''}" style="--c:${b.color}"><span class="dot"></span>
        <span class="calls"><button class="cs" data-call="${escapeHtml(s.tx)}" title="Show ${escapeHtml(s.tx)}">${escapeHtml(s.tx)}</button><i>→</i><button class="cs" data-call="${escapeHtml(s.rx)}" title="Show ${escapeHtml(s.rx)}">${escapeHtml(s.rx)}</button></span><span class="ago">${utcZ(s.t)}</span>
        <span class="meta">${b.label} · ${snrText(s.snr)} · ${fmtDist(s.dist)}</span></li>`;
    })
    .join('');
  list.forEach((s) => seenFeed.add(s.id));
  if (seenFeed.size > 2000) seenFeed = new Set(list.map((s) => s.id));
}
feedEl.addEventListener('mouseover', (e) => {
  const id = Number((e.target as HTMLElement).closest<HTMLElement>('li[data-id]')?.dataset.id);
  globe.setHoverArc(id ? globe.indexOfSpot(id) : null);
});
feedEl.addEventListener('mouseleave', () => globe.setHoverArc(null));
feedEl.addEventListener('click', (e) => {
  const fix = Number((e.target as HTMLElement).closest<HTMLElement>('li[data-fix]')?.dataset.fix);
  if (fix) {
    const f = lastBalloon?.fixes.find((x) => x.t === fix);
    if (f) globe.focus(f.lat, f.lon, 1.7);
    return;
  }
  const cs = (e.target as HTMLElement).closest<HTMLElement>('.cs');
  if (cs?.dataset.call) {
    select(cs.dataset.call, true);
    return;
  }
  const id = Number((e.target as HTMLElement).closest<HTMLElement>('li[data-id]')?.dataset.id);
  if (id) pinSpot(id);
});
feedEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || (e.target as HTMLElement).closest('.cs')) return;
  const id = Number((e.target as HTMLElement).closest<HTMLElement>('li[data-id]')?.dataset.id);
  if (id) pinSpot(id);
});

// ---- Pinned spot card ----
const spotCardEl = $('spotCard');
function pinSpot(id: number | null) {
  pinned = id;
  tip.hidden = true;
  renderSpotCard();
  globe.setHoverArc(id !== null ? globe.indexOfSpot(id) : null);
}
function renderSpotCard() {
  const s = pinned !== null ? spots.find((x) => x.id === pinned) : undefined;
  if (!s) {
    spotCardEl.hidden = true;
    return;
  }
  const b = bandInfo(s.band);
  spotCardEl.hidden = false;
  spotCardEl.innerHTML = `<div class="row"><div><div class="call">${escapeHtml(s.tx)} → ${escapeHtml(s.rx)}</div><div class="sub">${utcZ(s.t)} · ${ago(s.t)} ago<span class="pill" style="--c:${b.color}">${escapeHtml(b.label)}</span></div></div>
    <button class="x" id="spotClear" aria-label="Close spot card"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>
    <dl><dt>Grids</dt><dd>${escapeHtml(s.txLoc)} → ${escapeHtml(s.rxLoc)}</dd><dt>SNR</dt><dd>${snrText(s.snr)}</dd><dt>Distance</dt><dd>${fmtDist(s.dist)}</dd><dt>Bearing</dt><dd>${Math.round(s.az)}° (TX to RX)</dd><dt>TX power</dt><dd>${watts(s.power)} (${s.power} dBm)</dd></dl>
    <div class="btnrow"><button data-st="${escapeHtml(s.tx)}">Show ${escapeHtml(s.tx)}</button><button data-st="${escapeHtml(s.rx)}">Show ${escapeHtml(s.rx)}</button></div>`;
  $('spotClear').addEventListener('click', () => pinSpot(null));
  spotCardEl.querySelectorAll<HTMLElement>('button[data-st]').forEach((btn) => btn.addEventListener('click', () => select(btn.dataset.st!, true)));
}

// ---- Selection ----
function select(call: string | null, fly: boolean) {
  queueMicrotask(syncHash);
  tip.hidden = true;
  if (call) pinned = null;
  renderSpotCard();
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
  const chip = $('filterChip');
  chip.hidden = !st || (view === 'station' && st.call === myCall);
  if (st) chip.innerHTML = `Showing <b>${escapeHtml(st.call)}</b> only <span aria-hidden="true">✕</span>`;
  if (!st || (view === 'station' && st.call === myCall)) {
    selEl.hidden = true;
    return;
  }
  const bands = [...st.bands.entries()].sort((a, b) => b[1] - a[1]);
  selEl.hidden = false;
  selEl.innerHTML = `<div class="row"><div><div class="call">${escapeHtml(st.call)}</div><div class="sub" title="${st.lat.toFixed(2)}°, ${st.lon.toFixed(2)}°">${escapeHtml(st.loc)}</div></div>
    <button class="x" id="selClear" aria-label="Clear selection"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>
    <div class="stats"><div><b>${st.tx}</b><span>sent (in sample)</span></div><div><b>${st.rx}</b><span>heard (in sample)</span></div><div><b>${st.best ? distParts(st.best.dist)[0] : '–'}</b><span>best ${getUnit()}</span></div></div>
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
    closeSuggest();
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
        ? `<li role="option" id="sg${i}" aria-selected="${i === suggestIdx}" data-i="${i}" class="${i === suggestIdx ? 'on' : ''}">${escapeHtml(s.call)}<small>${escapeHtml(s.station.loc)} · ${s.station.tx + s.station.rx} spots</small></li>`
        : `<li role="option" id="sg${i}" aria-selected="${i === suggestIdx}" data-i="${i}" class="remote${i === suggestIdx ? ' on' : ''}">Look up ${escapeHtml(s.call)} in the last ${escapeHtml(win().label)}<small>↵</small></li>`,
    )
    .join('');
  suggestEl.hidden = false;
  searchEl.setAttribute('aria-expanded', 'true');
  searchEl.setAttribute('aria-activedescendant', `sg${suggestIdx}`);
}
function closeSuggest() {
  suggestEl.hidden = true;
  searchEl.setAttribute('aria-expanded', 'false');
  searchEl.removeAttribute('aria-activedescendant');
}
async function goToCall(call: string) {
  closeSuggest();
  searchEl.blur();
  if (view === 'balloon') {
    showToast('Callsign search works in the Explore and Station views');
    return;
  }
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
        searchEl.value = '';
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
    closeSuggest();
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
searchEl.addEventListener('blur', () => setTimeout(closeSuggest, 120));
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
      <dl><dt>Sent (sample)</dt><dd>${s.tx} spots</dd><dt>Heard (sample)</dt><dd>${s.rx} spots</dd><dt>Bands</dt><dd>${bands}</dd>${s.best ? `<dt>Best path</dt><dd>${fmtDist(s.best.dist)}</dd>` : ''}</dl>`;
  } else {
    const s = globe.getSpot(h.index);
    if (!s) return;
    const b = bandInfo(s.band);
    tip.innerHTML = `<div class="t-call">${escapeHtml(s.tx)}<i>→</i>${escapeHtml(s.rx)}<span class="pill" style="--c:${b.color}">${b.label}</span></div>
      <div class="t-sub">${escapeHtml(s.txLoc)} → ${escapeHtml(s.rxLoc)} · ${ago(s.t)} ago</div>
      <dl><dt>SNR</dt><dd>${snrText(s.snr)}</dd><dt>Distance</dt><dd>${fmtDist(s.dist)}</dd><dt>Bearing</dt><dd>${Math.round(s.az)}°</dd><dt>TX power</dt><dd>${watts(s.power)} (${s.power} dBm)</dd></dl>`;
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
const dxBtn = $('dxOnly');
const paintDxTitle = () => dxBtn.setAttribute('title', `Only paths over ${fmtDist(DX_KM)}`);
paintDxTitle();
dxBtn.addEventListener('click', () => {
  dxOnly = !dxOnly;
  dxBtn.setAttribute('aria-pressed', String(dxOnly));
  dxBtn.classList.toggle('on', dxOnly);
  renderFeed();
});
$('filterChip').addEventListener('click', () => select(null, false));
$('retry').addEventListener('click', () => poller.retryNow());

// ---- Bottom controls & dock ----
function paintToggle(el: HTMLElement, on: boolean) {
  el.classList.toggle('on', on);
  el.setAttribute('aria-pressed', String(on));
}
paintToggle($('btnRotate'), rotate);
$('btnRotate').addEventListener('click', () => {
  rotate = !rotate;
  globe.setAutoRotate(rotate);
  paintToggle($('btnRotate'), rotate);
});
let night = true;
paintToggle($('btnNight'), night);
$('btnNight').addEventListener('click', () => {
  night = !night;
  globe.setNightShading(night);
  paintToggle($('btnNight'), night);
});
const helpModal = $('helpModal');
function openHelp() {
  helpModal.hidden = false;
  $('helpClose').focus();
}
function closeHelp() {
  helpModal.hidden = true;
  try {
    localStorage.setItem('wsprmap.seenHelp', '1');
  } catch {
    /* shown again next time */
  }
}
$('btnHelp').addEventListener('click', openHelp);
$('helpClose').addEventListener('click', closeHelp);
$('helpOk').addEventListener('click', closeHelp);
helpModal.addEventListener('click', (e) => e.target === helpModal && closeHelp());
window.addEventListener('keydown', (e) => e.key === 'Escape' && !helpModal.hidden && closeHelp());
try {
  if (!localStorage.getItem('wsprmap.seenHelp')) setTimeout(openHelp, 1500);
} catch {
  /* no storage: skip the first-visit card */
}

const unitBtn = $('btnUnits');
function paintUnit() {
  unitBtn.textContent = getUnit();
  unitBtn.setAttribute('aria-label', getUnit() === 'km' ? 'Distances in kilometres. Switch to miles.' : 'Distances in miles. Switch to kilometres.');
}
unitBtn.addEventListener('click', () => {
  setUnit(getUnit() === 'km' ? 'mi' : 'km');
  paintUnit();
  paintDxTitle();
  if (view === 'global') {
    renderStats();
    renderChips();
  } else if (view === 'station') applyStation('new', false);
  else if (lastBalloon) applyBalloon(lastBalloon, 'new');
  renderFeed();
  renderSelection();
  renderSpotCard();
});
paintUnit();
$('btnReset').addEventListener('click', () => globe.resetView());
const dockEl = $('dock');
const mobile = window.matchMedia('(max-width: 900px)');
function paintDockTabs() {
  const active = dockEl.dataset.tab === 'feed' ? 'feed' : view;
  dockEl.querySelectorAll<HTMLElement>('.dock-tabs button').forEach((b) => {
    b.classList.toggle('on', b.dataset.tab === active);
    b.setAttribute('aria-pressed', String(b.dataset.tab === active));
  });
}
function fitGlobe() {
  globe.setBottomInset(mobile.matches ? dockEl.offsetHeight : 0);
}
dockEl.querySelector('.dock-tabs')!.addEventListener('click', (e) => {
  const tab = (e.target as HTMLElement).closest<HTMLElement>('button')?.dataset.tab;
  if (!tab) return;
  dockEl.classList.remove('collapsed');
  if (tab === 'feed') dockEl.dataset.tab = 'feed';
  else {
    dockEl.dataset.tab = 'explore';
    if (tab !== view) setView(tab as View);
  }
  paintDockTabs();
  fitGlobe();
});
$('dockHandle').addEventListener('click', () => {
  const c = dockEl.classList.toggle('collapsed');
  $('dockHandle').setAttribute('aria-expanded', String(!c));
  fitGlobe();
});
window.addEventListener('resize', fitGlobe);
mobile.addEventListener('change', fitGlobe);
paintDockTabs();
fitGlobe();
const hideHint = () => document.querySelector('.hint')?.classList.add('gone');
$('globe').addEventListener('pointerdown', hideHint, { once: true });
window.addEventListener('keydown', hideHint, { once: true });

document.addEventListener('visibilitychange', () => poller.setHidden(document.hidden));

// Expose a read-only handle for headless checks.
(window as unknown as { __wspr: unknown }).__wspr = { get spots() { return spots; }, get stats() { return stats; }, globe };

initSpaceStrip($('space'));
initPathExplorer(globe);
poller.hidden = document.hidden;
// A link such as ?band=20m&channel=7&callsign=KM4VXF&dtGte=2025-11-08&dtLte=2025-11-22, or a shared #v=balloon hash, opens the Balloon tab.
const link = decodeBalloonLink(location.search, location.hash);
if (link) {
  const r = checkBalloon(link);
  if (r.ok) {
    balloon = { call: r.p.call, band: r.p.band, id13: r.p.id13, channel: r.p.channel, from: r.p.from, to: r.p.to };
    if (r.p.days !== null) balloonWin = BALLOON_WINDOWS.find((w) => w.minutes === r.p.days! * 1440) ?? balloonWin; // a link with days=3 opens on 3 days
    setView('balloon');
  } else {
    // Show the form, filled in with what was valid, and say what is wrong.
    balloon = null;
    setView('balloon');
    const call = sanitizeCall(link.call);
    balloon = { call: isPlausibleCall(call) ? call : '', band: Number.isFinite(link.band) && link.band >= 1 ? link.band : 14, id13: null, channel: null, from: null, to: null };
    showBalloonForm(r.error);
  }
} else poller.start();
