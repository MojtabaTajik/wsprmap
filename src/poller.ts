import { fetchSpots, fetchStats, WINDOWS, ApiError, type Spot, type TimeWindow, type WindowStats } from './api';

export interface GlobalData {
  kind: 'global';
  stats: WindowStats;
  spots: Spot[];
}

export type Loader<T> = (win: TimeWindow, signal: AbortSignal) => Promise<T>;

export const loadGlobal: Loader<GlobalData> = async (win, signal) => {
  const stats = await fetchStats(win, signal);
  return { kind: 'global', stats, spots: await fetchSpots(win, stats.bands, signal) };
};

const CYCLE_MS = 120000;
// Spots land a little after their 2-minute slot ends. The server cache expires its entries 15 s earlier
// (OFFSET_MS in server/cache.ts), so a browser clock that runs up to 15 s ahead still gets the new cycle.
const POLL_OFFSET_MS = 45000;
const RETRY_BASE_MS = 15000;
const RETRY_MAX_MS = 120000;

export interface PollerHooks<T> {
  /** A full (window) load started: show the blocking overlay. */
  loading(): void;
  success(data: T, mode: 'stagger' | 'new'): void;
  /** `blocking` is true when the current window has no data yet. */
  failure(err: unknown, blocking: boolean): void;
  /** Any state the live pill shows changed. */
  change(): void;
}

/**
 * Owns the fetch loop: one request in flight, polling aligned to WSPR cycles,
 * backoff on failure, and no timers while paused or while the tab is hidden.
 */
export class Poller<T = GlobalData> {
  win: TimeWindow = WINDOWS[0];
  live = true;
  hidden = false;
  busy = false;
  failures = 0;
  hasData = false;
  nextAt = 0;
  /** Bumps on every window switch so late results from older work can be dropped. */
  epoch = 0;
  private needsFull = true; // current window has not loaded yet
  private timer: ReturnType<typeof setTimeout> | undefined;
  private gen = 0;
  private ctrl: AbortController | null = null;

  constructor(
    private hooks: PollerHooks<T>,
    private loader: Loader<T> = loadGlobal as unknown as Loader<T>,
  ) {}

  /** Switch what is loaded (and for which window) and load it fresh. */
  configure(loader: Loader<T>, win: TimeWindow) {
    this.loader = loader;
    this.win = win;
    this.epoch++;
    this.needsFull = true;
    void this.refresh();
  }

  /** Begin loading, unless the tab is hidden (it then starts when shown). */
  start() {
    if (!this.hidden) void this.refresh();
  }

  setWindow(w: TimeWindow) {
    if (w === this.win) return;
    this.win = w;
    this.epoch++;
    this.needsFull = true;
    void this.refresh();
  }

  setLive(on: boolean) {
    this.live = on;
    if (on) this.resume();
    else clearTimeout(this.timer);
    this.hooks.change();
  }

  setHidden(on: boolean) {
    this.hidden = on;
    if (on) clearTimeout(this.timer);
    else this.resume();
  }

  /** Cancel everything: no request, no timer. Used when a view has nothing to load. */
  stop() {
    this.gen++;
    this.ctrl?.abort();
    clearTimeout(this.timer);
    this.busy = false;
    this.failures = 0;
    this.hooks.change();
  }

  retryNow() {
    void this.refresh();
  }

  /** Start whatever was stopped by pause or hiding, without disturbing a request in flight. */
  private resume() {
    if (!this.live || this.hidden || this.busy) return;
    if (this.needsFull || this.failures > 0 || Date.now() >= this.nextAt) void this.refresh();
    else this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.live || this.hidden) return;
    const period = CYCLE_MS * this.win.cycles;
    let at = Math.ceil((Date.now() - POLL_OFFSET_MS) / period) * period + POLL_OFFSET_MS;
    if (at - Date.now() < 60000) at += period;
    this.nextAt = at;
    this.timer = setTimeout(() => void this.refresh(), at - Date.now());
  }

  private async refresh() {
    clearTimeout(this.timer);
    this.ctrl?.abort();
    const mine = ++this.gen;
    const ctrl = (this.ctrl = new AbortController());
    const { signal } = ctrl;
    const full = this.needsFull;
    const win = this.win;
    this.busy = true;
    if (full) this.hooks.loading();
    this.hooks.change();
    try {
      const data = await this.loader(win, signal);
      if (mine !== this.gen) return;
      this.needsFull = false;
      this.failures = 0;
      this.hasData = true;
      this.hooks.success(data, full ? 'stagger' : 'new');
      this.schedule();
    } catch (err) {
      if (mine !== this.gen || signal.aborted) return;
      this.failures++;
      this.hooks.failure(err, full);
      if (this.live && !this.hidden) {
        const backoff = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1));
        const wait = Math.max(backoff, err instanceof ApiError ? (err.retryAfterMs ?? 0) : 0);
        this.nextAt = Date.now() + wait;
        this.timer = setTimeout(() => void this.refresh(), wait);
      } else {
        this.nextAt = 0;
      }
    } finally {
      if (mine === this.gen) {
        this.busy = false;
        this.hooks.change();
      }
    }
  }
}
