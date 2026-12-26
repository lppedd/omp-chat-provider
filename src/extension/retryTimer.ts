/**
 * How long to wait after the first failure: 10 seconds.
 */
const FIRST_WAIT_MS = 10_000;

/**
 * The longest wait between two attempts: 5 minutes.
 */
const MAX_WAIT_MS = 5 * 60_000;

/**
 * Decides when something that failed is tried again by itself: after 10 seconds at first,
 * then at growing intervals of up to 5 minutes.
 *
 * Only its own attempts make the next wait longer. Others, such as those after a failed
 * chat, can come many at a time and say nothing about how long the other side has been away.
 */
export class RetryTimer {
  private timer: NodeJS.Timeout | undefined;
  private wait = FIRST_WAIT_MS;

  /**
   * `attempt` is called when a wait is over. If it fails, it must call `schedule` again.
   */
  constructor(private readonly attempt: () => void) {}

  /**
   * Plans the next attempt, in place of one that is already planned. Returns how long it
   * waits, in milliseconds.
   */
  schedule(): number {
    this.cancel();
    this.timer = setTimeout(() => {
      this.wait = Math.min(this.wait * 2, MAX_WAIT_MS);
      this.attempt();
    }, this.wait);
    this.timer.unref?.();
    return this.wait;
  }

  /**
   * Drops the planned attempt, if any. The wait stays as long as it was.
   */
  cancel(): void {
    clearTimeout(this.timer);
  }

  /**
   * Makes the next wait short again. An attempt that is already planned stays as it is.
   */
  reset(): void {
    this.wait = FIRST_WAIT_MS;
  }
}
