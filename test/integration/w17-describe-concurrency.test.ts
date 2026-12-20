import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarnessCatalog } from "../../src/backend/catalog.js";
import { Scheduler } from "../../src/backend/scheduler.js";
import { MAX_CONCURRENT_HARNESS_DESCRIBES, RPC_HANDLER_TIMEOUT_MS } from "../../src/core/limits.js";
import type { Clock, HarnessInspection } from "../../src/core/ports.js";
import type { BackendContext } from "../../src/host/types.js";

/** The host's cap on the `harness` calls (`ctx.harnesses.describe`) that one extension backend has pending (host 0.48, `HOST_CALL_LIMITS`). */
const HOST_LANE_LIMIT = 16;
/** What `codexhost harness list` showed on the user's host (2026-12-16). */
const AGENTS = 23;

const clock: Clock = {
  now: () => Date.now(),
  setTimeout(task, delay) {
    const timer = setTimeout(task, delay);
    return () => clearTimeout(timer);
  },
};
type Describe = BackendContext["harnesses"]["describe"];

const ids = Array.from({ length: AGENTS }, (_, index) => `agent-${String(index + 1).padStart(2, "0")}`);
const iconOf = (id: string) => `data:image/png;base64,${Buffer.from(`icon of ${id}`).toString("base64")}`;
const nameOf = (id: string) => `Agent ${id}`;

/**
 * The host's side of one extension backend's `describe` calls. A call answers after `delayMs`. When 16 are already pending it fails at
 * once, as the host does. A call that "hangs" is never answered and keeps its place among the pending ones, as a stalled host task does.
 */
function host({ delayMs = 25, hangs = [], fails = [] }: { delayMs?: number; hangs?: readonly string[]; fails?: readonly string[] } = {}) {
  const calls: string[] = [];
  const state = { pending: 0, peak: 0, rejected: 0 };
  const describeAgent: Describe = async (id) => {
    calls.push(id);
    if (state.pending >= HOST_LANE_LIMIT) {
      state.rejected++;
      throw new Error(`Too many pending backend harness requests (limit: ${HOST_LANE_LIMIT})`);
    }
    state.pending++;
    state.peak = Math.max(state.peak, state.pending);
    try {
      if (hangs.includes(id)) return await new Promise<never>(() => {});
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (fails.includes(id)) throw new Error("Could not read Harness metadata");
      return { id, name: nameOf(id), icon: iconOf(id) };
    } finally {
      state.pending--;
    }
  };
  return { describe: describeAgent, calls, state };
}

function catalogOf(listed: readonly string[], describeAgent: Describe, generation?: () => string | undefined) {
  vi.useFakeTimers();
  const inspectHarness = async (harnessId: string): Promise<HarnessInspection> => ({
    harnessId, inspection: { status: "ready", catalog: { models: [], thinkingOptions: [] } },
  });
  return createHarnessCatalog({
    clock, scheduler: new Scheduler(clock), api: { listHarnesses: async () => ({ harnesses: [...listed] }), inspectHarness },
    canRefresh: () => true, describe: describeAgent, ...(generation ? { generation } : {}),
  });
}

const names = (catalog: ReturnType<typeof catalogOf>) => catalog.snapshot().harnesses.map(({ name }) => name);
const described = (catalog: ReturnType<typeof catalogOf>) => catalog.snapshot().harnesses.filter(({ name }) => name.startsWith("Agent ")).length;

afterEach(() => { vi.useRealTimers(); });

describe("W17 part 3: the catalog describes its agents a few at a time (design §13)", () => {
  it("gives every one of 23 agents the name and icon the host describes, though the host fails the 17th call at once", async () => {
    const hostSide = host();
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(names(catalog)).toEqual(ids.map(nameOf));
    expect(Object.keys(catalog.icons().icons)).toEqual(ids);
    expect(catalog.icons().icons[ids[22]!]).toEqual({ icon: iconOf(ids[22]!) });
    // Not one call was turned away.
    expect(hostSide.state.rejected).toBe(0);
    expect(hostSide.calls).toHaveLength(AGENTS);
    catalog.stop();
  });

  it("never has more than four calls pending, and sends them in the order of the catalog", async () => {
    expect(MAX_CONCURRENT_HARNESS_DESCRIBES).toBe(4);
    const hostSide = host();
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hostSide.state.peak).toBeGreaterThan(1);
    expect(hostSide.state.peak).toBeLessThanOrEqual(MAX_CONCURRENT_HARNESS_DESCRIBES);
    expect(hostSide.calls).toEqual(ids);
    catalog.stop();
  });

  it("sends the next call as soon as one answers, and does not wait for a batch of four", async () => {
    const hostSide = host({ delayMs: 100 });
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(hostSide.calls).toEqual(ids.slice(0, MAX_CONCURRENT_HARNESS_DESCRIBES));
    await vi.advanceTimersByTimeAsync(60);
    // The first four answered at 100 ms, and each answer let the next one go.
    expect(hostSide.calls).toEqual(ids.slice(0, 2 * MAX_CONCURRENT_HARNESS_DESCRIBES));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(names(catalog)).toEqual(ids.map(nameOf));
    catalog.stop();
  });

  it("is not held up by calls that never answer: each is given up on after the call's own time limit, and the rest go on", async () => {
    // Three of the four places are taken by calls that stall. The agents after them still get their turn through the fourth.
    const hostSide = host({ hangs: ids.slice(0, 3) });
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(described(catalog)).toBe(AGENTS - 3);
    expect(names(catalog).slice(0, 3)).toEqual(ids.slice(0, 3));
    await vi.advanceTimersByTimeAsync(RPC_HANDLER_TIMEOUT_MS + 100);
    expect(hostSide.calls).toHaveLength(AGENTS);
    expect(described(catalog)).toBe(AGENTS - 3);
    catalog.stop();
  });

  it("goes on after all four places were taken by calls that never answer, once they are given up on", async () => {
    const hostSide = host({ hangs: ids.slice(0, MAX_CONCURRENT_HARNESS_DESCRIBES) });
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(RPC_HANDLER_TIMEOUT_MS - 100);
    expect(hostSide.calls).toEqual(ids.slice(0, MAX_CONCURRENT_HARNESS_DESCRIBES));
    expect(described(catalog)).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(described(catalog)).toBe(AGENTS - MAX_CONCURRENT_HARNESS_DESCRIBES);
    // The host still counts the four stalled calls among its pending ones, and the rest stayed under its cap.
    expect(hostSide.state.rejected).toBe(0);
    expect(hostSide.state.peak).toBeLessThanOrEqual(2 * MAX_CONCURRENT_HARNESS_DESCRIBES);
    catalog.stop();
  });

  it("gives the other agents their names and icons when a call fails", async () => {
    const failing = [ids[0]!, ids[7]!, ids[22]!];
    const hostSide = host({ fails: failing });
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(names(catalog)).toEqual(ids.map((id) => failing.includes(id) ? id : nameOf(id)));
    expect(Object.keys(catalog.icons().icons)).toEqual(ids.filter((id) => !failing.includes(id)));
    // A failed call is not sent again, and does not hold anything up.
    expect(hostSide.calls).toEqual(ids);
    catalog.stop();
  });

  it("sends no new call after stop", async () => {
    const hostSide = host({ delayMs: 100 });
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(hostSide.calls).toEqual(ids.slice(0, MAX_CONCURRENT_HARNESS_DESCRIBES));
    catalog.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hostSide.calls).toEqual(ids.slice(0, MAX_CONCURRENT_HARNESS_DESCRIBES));
    // The four that were already on their way are not used after stop either.
    expect(described(catalog)).toBe(0);
    expect(Object.keys(catalog.icons().icons)).toEqual([]);
  });

  it("still keeps to four after a stop and a start, whatever the calls that were on their way at the stop do later", async () => {
    const hostSide = host({ delayMs: 100 });
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(20);
    catalog.stop();
    // The four calls that were on their way answer now. They gave no place back, because the stop had taken them all.
    await vi.advanceTimersByTimeAsync(200);
    expect(hostSide.state.pending).toBe(0);

    catalog.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hostSide.state.peak).toBeLessThanOrEqual(MAX_CONCURRENT_HARNESS_DESCRIBES);
    expect(hostSide.state.rejected).toBe(0);
    expect(names(catalog)).toEqual(ids.map(nameOf));
    catalog.stop();
  });

  it("does not send the calls that were still waiting when the host restarted, and describes again for the new generation", async () => {
    let generation = "first";
    const hostSide = host({ delayMs: 100 });
    const catalog = catalogOf(ids, hostSide.describe, () => generation);
    catalog.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(hostSide.calls).toEqual(ids.slice(0, MAX_CONCURRENT_HARNESS_DESCRIBES));

    generation = "second";
    await vi.advanceTimersByTimeAsync(1_000);
    // The four that were on their way answered, for a host that is gone. The others were never sent.
    expect(hostSide.calls).toEqual(ids.slice(0, MAX_CONCURRENT_HARNESS_DESCRIBES));
    expect(described(catalog)).toBe(0);

    catalog.refresh(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hostSide.calls).toHaveLength(MAX_CONCURRENT_HARNESS_DESCRIBES + AGENTS);
    expect(hostSide.state.peak).toBeLessThanOrEqual(MAX_CONCURRENT_HARNESS_DESCRIBES);
    expect(names(catalog)).toEqual(ids.map(nameOf));
    catalog.stop();
  });

  it("keeps to four calls pending when the catalog is refreshed again before the last ones answered", async () => {
    const hostSide = host({ delayMs: 200 });
    const catalog = catalogOf(ids, hostSide.describe);
    catalog.start();
    await vi.advanceTimersByTimeAsync(50);
    catalog.refresh(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hostSide.state.peak).toBeLessThanOrEqual(MAX_CONCURRENT_HARNESS_DESCRIBES);
    expect(hostSide.state.rejected).toBe(0);
    expect(names(catalog)).toEqual(ids.map(nameOf));
    catalog.stop();
  });
});
