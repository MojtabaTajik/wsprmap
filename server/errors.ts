/** The server is protecting itself or WSPR.live. Mapped to 503 with Retry-After. */
export class Overloaded extends Error {
  constructor(
    message: string,
    readonly retryAfterSec = 30,
  ) {
    super(message);
  }
}
