import { afterEach, expect, test, vi } from "vitest";
import { watchGaps } from "../../src/backend/gap.js";
import { GAP_CHECK_INTERVAL_MS, GAP_THRESHOLD_MS } from "../../src/core/limits.js";
import type { Clock } from "../../src/core/ports.js";

afterEach(() => vi.useRealTimers());

function clockFixture() {
  vi.useFakeTimers();
  let now = 1_000_000;
  const clock: Clock = {
    now: () => now,
    setTimeout: (task, delay) => {
      const timeout = setTimeout(task, delay);
      return () => clearTimeout(timeout);
    },
  };
  return {
    clock,
    sample: (delta: number) => {
      now += delta;
      vi.advanceTimersByTime(GAP_CHECK_INTERVAL_MS);
    },
  };
}

test("samples every five seconds and emits only adjacent jumps greater than sixty seconds in either direction", () => {
  const { clock, sample } = clockFixture();
  const onGap = vi.fn();
  const stop = watchGaps(clock, onGap);

  sample(GAP_THRESHOLD_MS);
  sample(-GAP_THRESHOLD_MS);
  expect(onGap).not.toHaveBeenCalled();
  sample(GAP_THRESHOLD_MS + 1);
  expect(onGap).toHaveBeenNthCalledWith(1, { from: 1_000_000, to: 1_060_001 });
  sample(GAP_CHECK_INTERVAL_MS);
  sample(-GAP_THRESHOLD_MS - 1);
  expect(onGap).toHaveBeenNthCalledWith(2, { from: 1_065_001, to: 1_005_000 });
  expect(onGap).toHaveBeenCalledTimes(2);
  stop();
});

test("can stop sampling from the gap callback", () => {
  const { clock, sample } = clockFixture();
  const onGap = vi.fn(() => stop());
  const stop = watchGaps(clock, onGap);

  sample(GAP_THRESHOLD_MS + 1);
  sample(GAP_THRESHOLD_MS + 1);
  expect(onGap).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
