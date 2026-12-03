/** The server is protecting itself or WSPR.live. Mapped to 503 with Retry-After. */
export class Overloaded extends Error {
  constructor(
    message: string,
    readonly retryAfterSec = 30,
  ) {
    super(message);
  }
}

/** One client used up its own allowance of uncached queries. Mapped to 429, so others are not told the server is busy. */
export class RateLimited extends Overloaded {}
