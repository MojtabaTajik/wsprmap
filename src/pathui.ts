import { ApiError, fetchPath } from './api';
import { bandInfo } from './bands';
import { escapeHtml, fmtCompact, fmtInt } from './format';
import type { WsprGlobe } from './globe';
import { boxFromLocator, buildGrid, cellColor, cellInk, locatorPrefix, pathDays, PRESETS, type Metric, type PathDir, type Region } from './path';
import { boxesOverlap, type PathRow } from './sql';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const COLS = 24;
const LABEL_W = 56;
const CELL_W = 33;
const ROW_H = 21;

export function initPathExplorer(globe: WsprGlobe) {
  const modal = $('pathModal');
  const heat = $('heat');
  const inputs = { a: $<HTMLInputElement>('regA'), b: $<HTMLInputElement>('regB') };
  const names = { a: $('nameA'), b: $('nameB') };
  let regions: { a: Region; b: Region } = { a: PRESETS[0].a, b: PRESETS[0].b };
  let rows: PathRow[] | null = null;
  let metric: Metric = 'count';
  let dir: PathDir = 'ab';
  let ctrl: AbortController | null = null;
  let picking: 'a' | 'b' | null = null;
  let loadedKey = '';

  const key = () => `${JSON.stringify(regions.a.box)}${JSON.stringify(regions.b.box)}`;

  function paintSeg(el: HTMLElement, attr: string, value: string) {
    const btns = [...el.querySelectorAll<HTMLElement>('button')];
    const i = btns.findIndex((b) => b.dataset[attr] === value);
    (el.querySelector('.thumb') as HTMLElement).style.transform = `translateX(${i * 100}%)`;
    btns.forEach((b, k) => {
      b.classList.toggle('on', k === i);
      b.setAttribute('aria-pressed', String(k === i));
    });
  }

  function paintRegions() {
    for (const k of ['a', 'b'] as const) {
      const r = regions[k];
      inputs[k].value = /^[A-R]{2}(\d\d)?$/.test(r.label) ? r.label : '';
      names[k].textContent = /^[A-R]{2}(\d\d)?$/.test(r.label) ? `${r.box.latMax - r.box.latMin}° × ${r.box.lonMax - r.box.lonMin}° box` : r.label;
      names[k].classList.remove('bad');
    }
    $('pathPresets').innerHTML = PRESETS.map((p, i) => {
      const on = p.a === regions.a && p.b === regions.b;
      return `<button class="preset${on ? ' on' : ''}" data-preset="${i}">${escapeHtml(p.label)}</button>`;
    }).join('');
    paintSeg($('pathDirSeg'), 'pdir', dir);
    paintSeg($('metricSeg'), 'metric', metric);
    $('pathDirSeg').querySelectorAll('button')[0].textContent = `${short(regions.a)} → ${short(regions.b)}`;
    $('pathDirSeg').querySelectorAll('button')[1].textContent = `${short(regions.b)} → ${short(regions.a)}`;
  }
  const short = (r: Region) => r.short ?? r.label;

  function render() {
    if (!rows) return;
    const g = buildGrid(rows, dir, metric);
    if (!g.rows.length) {
      heat.innerHTML = `<div class="empty"><b>No spots between these regions</b>Nothing was heard in the ${dir === 'both' ? 'either direction' : 'chosen direction'} over the last ${pathDays} days. Try the other direction or larger regions.</div>`;
      $('heatFoot').textContent = '';
      return;
    }
    const h = g.rows.length * ROW_H + 42;
    const nowH = new Date().getUTCHours();
    let svg = `<svg viewBox="0 0 ${LABEL_W + COLS * CELL_W} ${h}" role="img" aria-label="Heatmap of ${metric === 'count' ? 'spot count' : 'median SNR'} by band and UTC hour. Select a cell for details.">`;
    g.rows.forEach((row, ri) => {
      const y = ri * ROW_H;
      const b = bandInfo(row.band);
      svg += `<text x="${LABEL_W - 10}" y="${y + 15}" text-anchor="end" class="band">${escapeHtml(b.label)}</text>`;
      row.cells.forEach((c, hr) => {
        const x = LABEL_W + hr * CELL_W;
        if (!c) {
          svg += `<rect x="${x + 1}" y="${y + 1}" width="${CELL_W - 2}" height="${ROW_H - 2}" rx="4" class="empty-cell"/>`;
          return;
        }
        const tip = `${b.label} · ${String(hr).padStart(2, '0')}:00 UTC · ${fmtInt(c.n)} spot${c.n === 1 ? '' : 's'} from ${fmtInt(c.tx)} transmitter${c.tx === 1 ? '' : 's'} · median ${c.med.toFixed(0).replace('-', '−')} dB`;
        const label = metric === 'count' ? fmtCompact(c.n) : c.med.toFixed(0).replace('-', '−');
        svg += `<g class="cell" data-tip="${escapeHtml(tip)}" tabindex="0"><rect x="${x + 1}" y="${y + 1}" width="${CELL_W - 2}" height="${ROW_H - 2}" rx="4" fill="${cellColor(c.intensity)}"><title>${escapeHtml(tip)}</title></rect><text x="${x + CELL_W / 2}" y="${y + 15}" text-anchor="middle" class="cv" fill="${cellInk(c.intensity)}">${escapeHtml(label)}</text></g>`;
      });
    });
    const ay = g.rows.length * ROW_H + 14;
    for (let hr = 0; hr < COLS; hr += 3) svg += `<text x="${LABEL_W + hr * CELL_W + CELL_W / 2}" y="${ay}" text-anchor="middle" class="tick">${String(hr).padStart(2, '0')}</text>`;
    const nx = LABEL_W + nowH * CELL_W + CELL_W / 2;
    svg += `<rect x="${LABEL_W + nowH * CELL_W}" y="0" width="${CELL_W}" height="${g.rows.length * ROW_H}" rx="5" class="now"/><path d="M${nx - 4},${ay + 4} l4,-5 l4,5 Z" class="nowmark"/><text x="${nx}" y="${ay + 18}" text-anchor="middle" class="nowtxt">now</text><text x="${LABEL_W + COLS * CELL_W}" y="${ay}" text-anchor="end" class="tick">UTC</text></svg>`;
    heat.innerHTML = svg;
    $('heatPin').textContent = '';
    $('heatFoot').textContent =
      metric === 'count'
        ? `${fmtInt(g.total)} spots in ${pathDays} days. Brightness is log-scaled to the busiest cell. The outlined column is the current UTC hour. Blank means no spot was reported: either the path was closed or nobody was transmitting. Select a cell to see how many transmitters were heard.`
        : `Median SNR in dB per band and hour. Brighter is stronger. The outlined column is the current UTC hour. Cells with fewer than 3 spots are left blank, which can mean a closed path or too few transmitters${dir === 'both' ? '; with both directions the two medians are averaged, weighted by spot count' : ''}.`;
  }

  heat.addEventListener('click', (e) => {
    const tip = (e.target as HTMLElement).closest<SVGGElement>('.cell')?.dataset.tip;
    if (tip) $('heatPin').textContent = tip;
  });
  heat.addEventListener('keydown', (e) => {
    const cell = (e.target as HTMLElement).closest<SVGGElement>('.cell');
    if (cell && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      $('heatPin').textContent = cell.dataset.tip ?? '';
    }
  });

  async function load() {
    if (boxesOverlap(regions.a.box, regions.b.box)) {
      ctrl?.abort();
      rows = null;
      heat.innerHTML = '<div class="empty"><b>Regions A and B overlap.</b>Direction would be ambiguous. Move or resize one of them.</div>';
      $('heatFoot').textContent = '';
      return;
    }
    const k = key();
    ctrl?.abort();
    ctrl = new AbortController();
    const mine = ctrl;
    heat.innerHTML = '<div class="heat-skeleton"></div>';
    $('heatFoot').textContent = `Aggregating ${pathDays} days of spots. This can take a few seconds the first time.`;
    try {
      const r = await fetchPath(regions.a.box, regions.b.box, mine.signal);
      if (mine.signal.aborted) return;
      rows = r;
      loadedKey = k;
      render();
    } catch (err) {
      if (mine.signal.aborted) return;
      rows = null;
      const msg = err instanceof ApiError ? err.message : 'Something went wrong';
      heat.innerHTML = `<div class="empty"><b>${escapeHtml(msg)}</b>The server may be busy or rate limiting. <button class="link" id="pathRetry">Try again</button></div>`;
      $('heatFoot').textContent = '';
      $('pathRetry')?.addEventListener('click', () => void load());
    }
  }

  function setRegions(a: Region, b: Region) {
    regions = { a, b };
    paintRegions();
    void load();
  }

  function open() {
    modal.hidden = false;
    modal.classList.remove('picking');
    paintRegions();
    if (loadedKey !== key() || !rows) void load();
  }
  function close() {
    ctrl?.abort();
    stopPicking();
    modal.hidden = true;
  }

  function stopPicking() {
    picking = null;
    globe.setSurfacePicker(null);
    $('pickBar').hidden = true;
    modal.classList.remove('picking');
  }
  function startPicking(which: 'a' | 'b') {
    picking = which;
    modal.classList.add('picking');
    $('pickText').textContent = `Click the globe to set region ${which.toUpperCase()} (its 20° × 10° grid field)`;
    $('pickBar').hidden = false;
    globe.setSurfacePicker((lat, lon) => {
      const r = boxFromLocator(locatorPrefix(lat, lon, 2));
      stopPicking();
      if (r) setRegions(which === 'a' ? r : regions.a, which === 'b' ? r : regions.b);
    });
  }

  function typed(which: 'a' | 'b') {
    const r = boxFromLocator(inputs[which].value);
    if (!r) {
      names[which].textContent = 'Use a grid field or square, like JO or JO31';
      names[which].classList.add('bad');
      return;
    }
    if (r.label === regions[which].label) return;
    setRegions(which === 'a' ? r : regions.a, which === 'b' ? r : regions.b);
  }

  $('btnPaths').addEventListener('click', open);
  $('pathClose').addEventListener('click', close);
  modal.addEventListener('mousedown', (e) => {
    if (e.target === modal && !picking) close();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (picking) stopPicking();
    else if (!modal.hidden) close();
  });
  $('pickCancel').addEventListener('click', stopPicking);
  $('pathSwap').addEventListener('click', () => setRegions(regions.b, regions.a));
  $('pathPresets').addEventListener('click', (e) => {
    const i = Number((e.target as HTMLElement).closest<HTMLElement>('[data-preset]')?.dataset.preset);
    if (Number.isInteger(i) && PRESETS[i]) setRegions(PRESETS[i].a, PRESETS[i].b);
  });
  modal.querySelectorAll<HTMLElement>('[data-pick]').forEach((b) => b.addEventListener('click', () => startPicking(b.dataset.pick as 'a' | 'b')));
  for (const k of ['a', 'b'] as const) {
    inputs[k].addEventListener('keydown', (e) => {
      if (e.key === 'Enter') typed(k);
    });
    inputs[k].addEventListener('change', () => typed(k));
  }
  $('metricSeg').addEventListener('click', (e) => {
    const m = (e.target as HTMLElement).closest<HTMLElement>('button')?.dataset.metric as Metric | undefined;
    if (!m) return;
    metric = m;
    paintSeg($('metricSeg'), 'metric', m);
    render();
  });
  $('pathDirSeg').addEventListener('click', (e) => {
    const d = (e.target as HTMLElement).closest<HTMLElement>('button')?.dataset.pdir as PathDir | undefined;
    if (!d) return;
    dir = d;
    paintSeg($('pathDirSeg'), 'pdir', d);
    render();
  });
}
