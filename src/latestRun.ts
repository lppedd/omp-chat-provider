/**
 * Runs a task that must not run twice at the same time and can become outdated, such as
 * reading the models from a gateway whose address may change in between.
 */
export class LatestRun {
  private running: Promise<void> | undefined;

  /**
   * Belongs to the run in progress, or to the next one.
   */
  private current = new AbortController();

  get isRunning(): boolean {
    return this.running !== undefined;
  }

  /**
   * Starts the task, or joins the run in progress. If that is abandoned and another one
   * starts, this waits for the new one.
   *
   * Once the signal of a task is aborted, nobody wants its result any more, so it must
   * not change anything.
   */
  async run(task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    this.running ??= this.start(task, this.current.signal);

    while (this.running !== undefined) {
      await this.running;
    }
  }

  /**
   * Aborts the run in progress, if any. The next `run` starts anew.
   */
  abandon(): void {
    this.current.abort();
    this.current = new AbortController();
    this.running = undefined;
  }

  private async start(task: (signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<void> {
    try {
      await task(signal);
    } finally {
      // An abandoned run must not end the one that has replaced it.
      if (!signal.aborted) {
        this.running = undefined;
      }
    }
  }
}
