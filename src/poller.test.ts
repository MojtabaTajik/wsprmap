import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WINDOWS } from './api';
import { Poller } from './poller';

interface Call {
  url: string;
  signal: AbortSignal;
  respond(res: Response): void;
}

let calls: Call[] = [];
const nowSec = () => Math.floor(Date.now() / 1000);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/** Answer a call the way WSPR.live would, based on which query it carries. */
function ok(call: Call) {
  const sql = decodeURIComponent(call.url);
  if (sql.includes('WITH TOTALS')) call.respond(json({ data: [[14, 100, 10, 20, 5000, 'AA1AA', 'BB2BB']], totals: [0, 100, 10, 20, 5000, 'AA1AA', 'BB2BB'] }));
  else if (sql.includes('toStartOfInterval')) call.respond(json({ data: [[1, 10], [2, 10], [3, 10], [4, 10], [5, 10], [6, 10]] }));
  else call.respond(json({ data: [[Number(`${calls.length}${Math.floor(Math.random() * 1e6)}`), nowSec(), 14, 'AA1AA', 'IO91', 51, 0, 'BB2BB', 'FN31', 41, -73, -10, 37, 5000]] }));
}

const pending = () => calls.filter((c) => !c.signal.aborted && !(c as Call & { done?: boolean }).done);
async function answerAll(fn: (c: Call) => void = ok) {
  for (const c of pending()) {
    (c as Call & { done?: boolean }).done = true;
    fn(c);
  }
  await vi.advanceTimersByTimeAsync(0);
  // The spots query is issued after the stats queries resolve.
  for (const c of pending()) {
    (c as Call & { done?: boolean }).done = true;
    fn(c);
  }
  await vi.advanceTimersByTimeAsync(0);
}

function setup() {
  const hooks = { loading: vi.fn(), success: vi.fn(), failure: vi.fn(), change: vi.fn() };
  return { hooks, poller: new Poller(hooks) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T20:00:00Z'));
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: { signal: AbortSignal }) => {
      return new Promise<Response>((resolve, reject) => {
        const call: Call = { url, signal: init.signal, respond: resolve };
        init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        calls.push(call);
      });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Poller', () => {
  it('loads, then polls on the next WSPR cycle without re-animating everything', async () => {
    const { hooks, poller } = setup();
    poller.start();
    await answerAll();
    expect(hooks.success).toHaveBeenCalledTimes(1);
    expect(hooks.success.mock.calls[0][2]).toBe('stagger');
    expect(poller.nextAt).toBe(Date.parse('2026-12-03T20:02:30Z'));
    await vi.advanceTimersByTimeAsync(150_000);
    await answerAll();
    expect(hooks.success).toHaveBeenCalledTimes(2);
    expect(hooks.success.mock.calls[1][2]).toBe('new');
  });

  it('on 429: fails once, cancels the sibling query, does not retry inside query(), then recovers', async () => {
    const { hooks, poller } = setup();
    poller.start();
    expect(calls).toHaveLength(2); // stats + sparkline in parallel
    calls[0].respond(json({}, 429, { 'Retry-After': '40' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.failure.mock.calls[0][1]).toBe(true); // blocking: window has no data yet
    expect(calls[1].signal.aborted).toBe(true); // sibling cancelled
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(2); // no in-query retry
    expect(poller.failures).toBe(1);
    expect(poller.nextAt - Date.now()).toBeGreaterThanOrEqual(34_000); // Retry-After (40s) beats the 15s backoff
    await vi.advanceTimersByTimeAsync(40_000);
    expect(calls.length).toBe(4);
    await answerAll();
    expect(hooks.success).toHaveBeenCalledTimes(1);
    expect(poller.failures).toBe(0);
  });

  it('a failed poll followed by a successful retry does not re-stagger the arcs', async () => {
    const { hooks, poller } = setup();
    poller.start();
    await answerAll();
    await vi.advanceTimersByTimeAsync(150_000);
    calls.at(-2)!.respond(json({}, 429));
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.failure.mock.calls[0][1]).toBe(false); // data on screen: toast, not overlay
    await vi.advanceTimersByTimeAsync(15_000);
    await answerAll();
    expect(hooks.success).toHaveBeenCalledTimes(2);
    expect(hooks.success.mock.calls[1][2]).toBe('new');
  });

  it('a window switch during an in-flight request aborts it and only the new window is applied', async () => {
    const { hooks, poller } = setup();
    poller.start();
    const first = [...calls];
    poller.setWindow(WINDOWS[1]);
    expect(first.every((c) => c.signal.aborted)).toBe(true);
    expect(poller.epoch).toBe(1);
    await answerAll();
    expect(hooks.success).toHaveBeenCalledTimes(1);
    expect(hooks.loading).toHaveBeenCalledTimes(2);
    expect(decodeURIComponent(calls.at(-1)!.url)).toContain('INTERVAL 60 MINUTE');
  });

  it('a pending poll timer cannot fire into a window switch', async () => {
    const { hooks, poller } = setup();
    poller.start();
    await answerAll();
    await vi.advanceTimersByTimeAsync(100_000); // 50s before the next poll
    poller.setWindow(WINDOWS[2]);
    await vi.advanceTimersByTimeAsync(0);
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(60_000); // old poll time passes while the window load is in flight
    expect(calls.length).toBe(n); // no restart
    expect(calls.slice(n - 2).some((c) => c.signal.aborted)).toBe(false); // window request untouched
    await answerAll();
    expect(hooks.success.mock.calls.at(-1)![2]).toBe('stagger');
  });

  it('a hidden tab stops polling and resumes (once) when shown', async () => {
    const { poller } = setup();
    poller.start();
    await answerAll();
    poller.setHidden(true);
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls.length).toBe(n);
    poller.setHidden(false); // overdue: refresh now
    expect(calls.length).toBe(n + 2);
    poller.setHidden(false); // busy: must not restart the request
    expect(calls.slice(n).some((c) => c.signal.aborted)).toBe(false);
    expect(calls.length).toBe(n + 2);
  });

  it('showing the tab before the next poll is due only reschedules', async () => {
    const { poller } = setup();
    poller.start();
    await answerAll();
    const n = calls.length;
    poller.setHidden(true);
    await vi.advanceTimersByTimeAsync(10_000);
    poller.setHidden(false);
    expect(calls.length).toBe(n);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(calls.length).toBe(n + 2);
  });

  it('pausing stops a scheduled retry, and a failure while paused schedules none', async () => {
    const { hooks, poller } = setup();
    poller.start();
    calls[0].respond(json({}, 429));
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    poller.setLive(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toHaveLength(2);

    poller.setLive(true); // resume: refetches because the window never loaded
    expect(calls).toHaveLength(4);
    poller.setLive(false);
    calls[2].respond(json({}, 429));
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.failure).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toHaveLength(4);
    expect(poller.live).toBe(false);
  });
});
