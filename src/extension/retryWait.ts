/**
 * How long to wait before something that failed is tried again by itself: short at first,
 * then longer and longer, up to a limit.
 */
export class RetryWait {
  private wait: number;

  /**
   * Both waits are in milliseconds.
   */
  constructor(
    private readonly first: number,
    private readonly max: number,
  ) {
    this.wait = first;
  }

  /**
   * The current wait in milliseconds.
   */
  get ms(): number {
    return this.wait;
  }

  /**
   * Doubles the wait, up to the longest one.
   */
  increase(): void {
    this.wait = Math.min(this.wait * 2, this.max);
  }

  /**
   * Makes the wait short again.
   */
  reset(): void {
    this.wait = this.first;
  }
}
