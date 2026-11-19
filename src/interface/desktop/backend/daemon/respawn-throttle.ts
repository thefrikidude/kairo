/**
 * Limits how often a crashing daemon is started again, so a daemon that dies at once is not
 * launched in a loop. Starts are counted in a sliding window; a repaired machine recovers on its
 * own when old starts age out.
 */
export class RespawnThrottle {
  private starts: number[] = [];

  constructor(
    private readonly maxStarts = 5,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a start and allows it, or says how long to wait. */
  admit(): { allowed: true } | { allowed: false; retryAfterMs: number } {
    const now = this.now();
    this.starts = this.starts.filter((at) => now - at < this.windowMs);
    if (this.starts.length >= this.maxStarts)
      return { allowed: false, retryAfterMs: this.windowMs - (now - this.starts[0]!) };
    this.starts.push(now);
    return { allowed: true };
  }
}
