import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundTask } from "../src/backgroundTask.ts";

describe("a background task", () => {
  /**
   * What each run got, and how to end it.
   */
  let runs: Array<{ signal: AbortSignal; scheduled: boolean; end: () => void }>;
  let task: BackgroundTask;

  beforeEach(() => {
    vi.useFakeTimers();
    runs = [];
    task = new BackgroundTask(
      async (signal, scheduled) =>
        new Promise((resolve) => runs.push({ signal: signal, scheduled: scheduled, end: resolve })),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const state = () => [task.isScheduled, task.isRunning];

  it("is scheduled, running or neither, and tells the work who started it", async () => {
    expect(state()).toEqual([false, false]);
    task.schedule(1_000);
    expect(state()).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state()).toEqual([false, true]);
    runs[0]!.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(state()).toEqual([false, false]);
    void task.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs.map(({ scheduled }) => scheduled)).toEqual([true, false]);
  });

  it("has only one scheduled run, which a new one replaces", async () => {
    task.schedule(1_000);
    task.schedule(2_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toHaveLength(0);
    void task.run();
    expect(state()).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toHaveLength(1);
  });

  it("drops a scheduled run if the work is still running when the time comes", async () => {
    void task.run();
    task.schedule(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state()).toEqual([false, true]);
    expect(runs).toHaveLength(1);
  });

  it("joins a run in progress, and waits for the one that replaces it", async () => {
    const ended = vi.fn();
    void task.run().then(ended);
    void task.run().then(ended);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(1);
    void task.restart();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs.map(({ signal }) => signal.aborted)).toEqual([true, false]);
    runs[0]!.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).not.toHaveBeenCalled();
    expect(task.isRunning).toBe(true);
    runs[1]!.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toHaveBeenCalledTimes(2);
  });

  it("keeps the next attempt if someone joins the work that has just scheduled it", async () => {
    const attempts = vi.fn();
    const failing: BackgroundTask = new BackgroundTask(async () => {
      attempts();
      failing.schedule(1_000);
      void failing.run();
    });
    await failing.run();
    expect(failing.isScheduled).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toHaveBeenCalledTimes(2);
    failing.stop();
  });

  it("stops what is scheduled or running, and can be started again", async () => {
    task.schedule(1_000);
    task.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toHaveLength(0);
    void task.run();
    task.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(0);
    void task.run();
    await vi.advanceTimersByTimeAsync(0);
    task.stop();
    expect(state()).toEqual([false, false]);
    expect(runs[0]!.signal.aborted).toBe(true);
    void task.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(2);
  });

  it("can be stopped by its own work before that has waited for anything", async () => {
    const stopping: BackgroundTask = new BackgroundTask(async () => stopping.stop());
    await stopping.run();
    expect(stopping.isRunning).toBe(false);
  });
});
