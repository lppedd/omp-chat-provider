/**
 * Work that is done in the background again and again, such as reading the models. It is
 * either scheduled for later, running or neither. Only one run counts at a time, but one
 * that was stopped may still need a moment to end.
 *
 * This class only knows how to start and stop the work. When to do that is up to its owner.
 */
export class BackgroundTask {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  /**
   * Belongs to the work in progress.
   */
  private controller = new AbortController();

  /**
   * `work` must not throw, because nobody would see the error of a scheduled run.
   * Once its signal is aborted, nobody wants its result any more, so it must not change
   * anything, and not call `schedule` either. `scheduled` tells whether it was started by
   * `schedule`, and not because someone asked for it now.
   */
  constructor(private readonly work: (signal: AbortSignal, scheduled: boolean) => Promise<void>) {}

  get isScheduled(): boolean {
    return this.timer !== undefined;
  }

  get isRunning(): boolean {
    return this.running !== undefined;
  }

  /**
   * Does the work now, or joins it if it is already running. If that is stopped and
   * started again, this waits for the new run.
   *
   * Only a new run takes the place of a scheduled one. Work that fails may schedule the
   * next attempt just before it ends, and whoever joins it then must not drop that.
   */
  async run(): Promise<void> {
    if (!this.isRunning) {
      this.start(false);
    }

    while (this.running !== undefined) {
      await this.running;
    }
  }

  /**
   * Does the work now, in place of a run that is scheduled or in progress.
   */
  async restart(): Promise<void> {
    this.stop();
    await this.run();
  }

  /**
   * Does the work after `wait` milliseconds, unless it is started or stopped before.
   * This replaces a run that is already scheduled. If the work is still running when the
   * time comes, nothing happens.
   */
  schedule(wait: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;

      if (!this.isRunning) {
        this.start(true);
      }
    }, wait);
    this.timer.unref?.();
  }

  /**
   * Drops the run that is scheduled and the one in progress, if any. The task can be
   * started again afterwards.
   */
  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller.abort();
    this.running = undefined;
  }

  /**
   * Starts the work, in place of a scheduled run. Nothing may be running.
   */
  private start(scheduled: boolean): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller = new AbortController();
    this.running = this.execute(this.controller.signal, scheduled);
  }

  private async execute(signal: AbortSignal, scheduled: boolean): Promise<void> {
    // Waits for one microtask, so that `start` sets `running` before the work begins.
    // Otherwise, if the work caused a `stop` right away, `start` would then set `running`
    // to work that was already stopped, and the loop in `run` would never end and block
    // everything else.
    await Promise.resolve();

    if (signal.aborted) {
      return;
    }

    try {
      await this.work(signal, scheduled);
    } finally {
      // Work that was stopped must not end the run that has replaced it.
      if (!signal.aborted) {
        this.running = undefined;
      }
    }
  }
}
