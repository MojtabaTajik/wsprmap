const ENDPOINT = 'https://db1.wspr.live/';

export class ApiError extends Error {
  constructor(
    message: string,
    public status?: number,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

export interface JsonCompact {
  data: unknown[][];
  totals?: unknown[];
}

export interface QueryOptions {
  /** Backoff before each retry of a 5xx or network error. 429 is never retried here. */
  retries?: number[];
  timeoutMs?: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const id = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });

/** Run a query against WSPR.live. Retries server errors and timeouts; rate limits are left to the caller's backoff. */
export async function query(sql: string, signal?: AbortSignal, opts: QueryOptions = {}): Promise<JsonCompact> {
  const delays = opts.retries ?? [1500, 4000];
  const timeoutMs = opts.timeoutMs ?? 30000;
  const url = `${ENDPOINT}?query=${encodeURIComponent(`${sql} FORMAT JSONCompact`)}`;
  for (let attempt = 0; ; attempt++) {
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (res.ok) return (await res.json()) as JsonCompact;
      if (res.status === 429) {
        const secs = Number(res.headers.get('Retry-After'));
        throw new ApiError('WSPR.live is rate limiting requests', 429, Number.isFinite(secs) && secs > 0 ? Math.min(secs, 600) * 1000 : undefined);
      }
      if (res.status < 500 || attempt >= delays.length) throw new ApiError(`WSPR.live returned HTTP ${res.status}`, res.status);
    } catch (err) {
      if (signal?.aborted || err instanceof ApiError) throw err;
      if (attempt >= delays.length) {
        const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
        throw new ApiError(timedOut ? 'WSPR.live took too long to answer' : 'Could not reach WSPR.live');
      }
    }
    await sleep(delays[attempt], signal);
  }
}
