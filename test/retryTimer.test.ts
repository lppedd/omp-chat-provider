import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetryTimer } from "../src/extension/retryTimer.ts";

describe("the timer for the next attempt", () => {
  const attempt = vi.fn();
  let timer: RetryTimer;

  beforeEach(() => {
    vi.useFakeTimers();
    attempt.mockReset();
    timer = new RetryTimer(attempt);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits longer after each of its own attempts, up to 5 minutes", () => {
    const start = Date.now();
    const seconds: number[] = [];
    attempt.mockImplementation(() => {
      seconds.push((Date.now() - start) / 1000);
      timer.schedule();
    });
    timer.schedule();
    vi.advanceTimersByTime(1_000_000);
    expect(seconds).toEqual([10, 30, 70, 150, 310, 610, 910]);
  });

  it("plans only one attempt, and keeps the wait until that has begun", () => {
    timer.schedule();
    vi.advanceTimersByTime(9_000);
    expect(timer.schedule()).toBe(10_000);
    vi.advanceTimersByTime(10_000);
    expect(attempt).toHaveBeenCalledOnce();
    expect(timer.schedule()).toBe(20_000);
  });

  it("does nothing once it is cancelled, and waits 10 seconds again after a reset", () => {
    timer.schedule();
    vi.advanceTimersByTime(10_000);
    timer.schedule();
    timer.cancel();
    vi.advanceTimersByTime(60_000);
    expect(attempt).toHaveBeenCalledOnce();
    timer.reset();
    expect(timer.schedule()).toBe(10_000);
  });
});
