import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceWatch, withBalance } from "../../src/backend/balance.js";
import { ReadPriority, Scheduler } from "../../src/backend/scheduler.js";
import { BALANCE_FALLBACK_MAX_AGE_MS, BALANCE_READ_INTERVAL_MS } from "../../src/core/limits.js";
import type { PoolState } from "../../src/core/model.js";
import type { Clock, HarnessBalance } from "../../src/core/ports.js";
import type { HarnessInfo } from "../../src/core/rpc.js";

// W20 (design D25, §9.2, §12.2): the backend reads DeepSeek's balance every 10 minutes and when one of its turns fails.
const START = 1_000_000;
const MINUTE = 60_000;
const ID = "deepseek-harness";

const clock: Clock = {
  now: () => Date.now(),
  setTimeout(task, delay) {
    const timer = setTimeout(task, delay);
    return () => clearTimeout(timer);
  },
};

/** What one call to the host's balance route comes to. `flip` is an answer of "used up" that comes as the host restarts. */
type Outcome = HarnessBalance | "none" | "timeout" | "unreadable" | "unknownAgent" | "unsupported" | "flip";
const spent: HarnessBalance = { amount: 0, currency: "CNY" };
const funded: HarnessBalance = { amount: 12.34, currency: "CNY" };
const marked = (extra: Partial<PoolState> = {}): PoolState => ({ version: 1, exhaustedAt: START, retryAt: START, tries: 1, noAutoRecovery: true, ...extra });

interface Options {
  plan?: Outcome[];
  generation?: { value: string | undefined };
  canRead?: { value: boolean };
  pools?: Record<string, PoolState>;
  markFails?: boolean;
}

function setup({ plan: initial = [funded], generation = { value: "generation-1" }, canRead = { value: true }, pools = {}, markFails = false }: Options = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const plan = [...initial];
  const calls: { harnessId: string; refresh: boolean | undefined }[] = [];
  const log: Record<string, unknown>[] = [];
  const marks: { name: string; failedAt: number }[] = [];
  const clears: string[] = [];
  const answer = (outcome: Outcome): HarnessBalance | undefined => {
    if (outcome === "timeout") throw Object.assign(new Error("The host did not answer in time"), { code: "TIMEOUT" });
    if (outcome === "unreadable") throw Object.assign(new Error("The reply could not be read"), { code: "INVALID_RESPONSE" });
    if (outcome === "unknownAgent") throw Object.assign(new Error("No such agent"), { code: "HARNESS_NOT_FOUND", status: 400 });
    if (outcome === "unsupported") throw Object.assign(new Error("Not supported"), { code: "UNSUPPORTED", status: 400 });
    if (outcome === "flip") {
      generation.value = "generation-2";
      return { ...spent };
    }
    return outcome === "none" ? undefined : { ...outcome };
  };
  const readHarnessBalance = vi.fn(async (harnessId: string, options?: { refresh?: boolean }) => {
    calls.push({ harnessId, refresh: options?.refresh });
    await Promise.resolve();
    return answer(plan.length > 1 ? plan.shift()! : plan[0]!);
  });
  const scheduler = new Scheduler(clock);
  const read = vi.spyOn(scheduler, "read");
  const watch = new BalanceWatch({
    clock, api: { readHarnessBalance }, scheduler,
    generation: () => generation.value, canRead: () => canRead.value,
    pool: (name) => pools[name],
    markPool: async (name, failedAt) => {
      if (markFails) throw Object.assign(new Error("The state could not be saved"), { code: "PERSIST_FAILED" });
      marks.push({ name, failedAt });
      pools[name] = marked({ exhaustedAt: failedAt });
      return true;
    },
    clearPool: async (name) => {
      clears.push(name);
      delete pools[name];
      return true;
    },
    log: (entry) => log.push({ ...entry }),
  });
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { watch, plan, calls, log, marks, clears, pools, read, settle, advance, generation, canRead };
}

afterEach(() => { vi.useRealTimers(); });

describe("W20: BalanceWatch reads DeepSeek's balance in the background (§9.2, D25)", () => {
  it("reads at once and then every ten minutes, afresh, at the lowest read level", async () => {
    const t = setup();
    t.watch.start();
    await t.settle();
    expect(t.calls).toEqual([{ harnessId: ID, refresh: true }]);
    await t.advance(BALANCE_READ_INTERVAL_MS - 1);
    expect(t.calls).toHaveLength(1);
    await t.advance(1);
    expect(t.calls).toHaveLength(2);
    await t.advance(2 * BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toHaveLength(4);
    expect(BALANCE_READ_INTERVAL_MS).toBe(10 * MINUTE);
    // §9.2: it waits behind the monitor's reads like the catalog refresh does (level 7).
    expect(t.read.mock.calls.map(([priority]) => priority)).toEqual(Array(4).fill(ReadPriority.Harnesses));
    t.watch.stop();
  });

  it("keeps the last reading with the time it was read, and shows it until the host generation changes", async () => {
    const t = setup({ plan: [funded, "timeout"] });
    expect(t.watch.reading()).toBeUndefined();
    t.watch.start();
    await t.settle();
    expect(t.watch.reading()).toEqual({ amount: 12.34, currency: "CNY", at: START });
    await t.advance(BALANCE_READ_INTERVAL_MS);
    // A read that fails does not take the earlier reading away, and its time says how old it is.
    expect(t.watch.reading()).toEqual({ amount: 12.34, currency: "CNY", at: START });
    t.generation.value = "generation-2";
    expect(t.watch.reading()).toBeUndefined();
    t.generation.value = "generation-1";
    // The old generation's reading is not brought back by the generation coming round again: it started afresh.
    expect(t.watch.reading()).toBeUndefined();
    t.watch.stop();
  });

  it("marks the pool when the balance is used up, once, and says so once", async () => {
    const t = setup({ plan: [spent] });
    t.watch.start();
    await t.settle();
    expect(t.marks).toEqual([{ name: ID, failedAt: START }]);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceExhausted" }]);
    await t.advance(3 * BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toHaveLength(4);
    expect(t.marks).toHaveLength(1);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceExhausted" }]);
    t.watch.stop();
  });

  it("treats a balance of exactly 0 as used up and anything above it as not", async () => {
    const t = setup({ plan: [{ amount: 0.01, currency: "CNY" }, { amount: 0, currency: "CNY" }] });
    t.watch.start();
    await t.settle();
    expect(t.marks).toEqual([]);
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.marks).toHaveLength(1);
    t.watch.stop();
  });

  it("clears the pool when the balance is above 0 again and the pool holds a mark that does not recover by itself", async () => {
    const t = setup({ plan: [spent, funded] });
    t.watch.start();
    await t.settle();
    expect(t.pools[ID]?.noAutoRecovery).toBe(true);
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.clears).toEqual([ID]);
    expect(t.pools[ID]).toBeUndefined();
    expect(t.log).toEqual([{ taskName: "deepseekBalanceExhausted" }, { taskName: "deepseekBalanceRecovered" }]);
    await t.advance(2 * BALANCE_READ_INTERVAL_MS);
    expect(t.clears).toHaveLength(1);
    expect(t.log).toHaveLength(2);
    t.watch.stop();
  });

  it("does not clear a mark that is waiting for its own retry time, or the pool of another agent", async () => {
    const waiting: PoolState = { version: 3, exhaustedAt: START, retryAt: START + 3 * 60 * MINUTE, tries: 2 };
    const t = setup({ plan: [funded], pools: { [ID]: waiting, "claude-code": marked({ version: 4 }) } });
    t.watch.start();
    await t.settle();
    await t.advance(2 * BALANCE_READ_INTERVAL_MS);
    expect(t.clears).toEqual([]);
    expect(t.marks).toEqual([]);
    expect(t.pools[ID]).toEqual(waiting);
    expect(t.pools["claude-code"]).toEqual(marked({ version: 4 }));
    expect(t.log).toEqual([]);
    t.watch.stop();
  });

  it("upgrades a mark that was waiting for its retry time when the balance is used up", async () => {
    const waiting: PoolState = { version: 3, exhaustedAt: START - MINUTE, retryAt: START + 3 * 60 * MINUTE, tries: 2 };
    const t = setup({ plan: [spent], pools: { [ID]: waiting } });
    t.watch.start();
    await t.settle();
    expect(t.marks).toEqual([{ name: ID, failedAt: START }]);
    expect(t.pools[ID]?.noAutoRecovery).toBe(true);
    t.watch.stop();
  });

  it("clears a mark left by an earlier backend run when the first reading is above 0, and says it recovered", async () => {
    const t = setup({ plan: [funded], pools: { [ID]: marked() } });
    t.watch.start();
    await t.settle();
    expect(t.clears).toEqual([ID]);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceRecovered" }]);
    t.watch.stop();
  });

  it("does not touch the pool, and says nothing again, when the balance is used up and the pool already says so", async () => {
    const t = setup({ plan: [spent], pools: { [ID]: marked() } });
    t.watch.start();
    await t.settle();
    // The first reading after a start is news, a mark that is already there is not a write.
    expect(t.marks).toEqual([]);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceExhausted" }]);
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.log).toHaveLength(1);
    t.watch.stop();
  });

  it("marks the pool again, and says so, when someone cleared it while the balance is still used up", async () => {
    const t = setup({ plan: [spent] });
    t.watch.start();
    await t.settle();
    delete t.pools[ID];
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.marks).toHaveLength(2);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceExhausted" }, { taskName: "deepseekBalanceExhausted" }]);
    t.watch.stop();
  });

  it("says once that the balance cannot be read, however many reads in a row fail, and nothing when it can be read again", async () => {
    const t = setup({ plan: ["timeout", "none", "unreadable", "unsupported", funded] });
    t.watch.start();
    await t.settle();
    await t.advance(4 * BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toHaveLength(5);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceUnreadable" }]);
    expect(t.watch.reading()).toMatchObject({ amount: 12.34 });
    // A fresh run of failures is said again.
    t.plan.splice(0, t.plan.length, "timeout");
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceUnreadable" }, { taskName: "deepseekBalanceUnreadable" }]);
    t.watch.stop();
  });

  it("says nothing about a host that does not have the agent at all", async () => {
    const t = setup({ plan: ["unknownAgent"] });
    t.watch.start();
    await t.settle();
    await t.advance(2 * BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toHaveLength(3);
    expect(t.log).toEqual([]);
    expect(t.marks).toEqual([]);
    expect(t.watch.reading()).toBeUndefined();
    t.watch.stop();
  });

  it("logs the name of what happened and nothing else: no amount, currency or agent", async () => {
    const t = setup({ plan: [funded, spent, "timeout", { amount: 1234.5, currency: "USD" }] });
    t.watch.start();
    await t.settle();
    await t.advance(3 * BALANCE_READ_INTERVAL_MS);
    expect(t.log.length).toBeGreaterThan(0);
    for (const entry of t.log) expect(Object.keys(entry)).toEqual(["taskName"]);
    expect(JSON.stringify(t.log)).not.toMatch(/26|1234|CNY|USD|deepseek-harness/u);
    t.watch.stop();
  });

  it("starts afresh when the host generation changes: no reading from the old one, and the next read is of the new one", async () => {
    const t = setup({ plan: [spent, "timeout"] });
    t.watch.start();
    await t.settle();
    expect(t.log).toEqual([{ taskName: "deepseekBalanceExhausted" }]);
    t.generation.value = "generation-2";
    expect(t.watch.reading()).toBeUndefined();
    t.watch.refresh();
    await t.settle();
    // The read of the new generation failed: it is told as a failure, not as the old generation's last word.
    expect(t.log.at(-1)).toEqual({ taskName: "deepseekBalanceUnreadable" });
    expect(t.watch.reading()).toBeUndefined();
    t.watch.stop();
  });

  it("drops an answer that arrives after the host generation changed, and a read that was meant for a generation that has gone", async () => {
    const answered = setup({ plan: ["flip"] });
    answered.watch.start();
    await answered.settle();
    expect(answered.calls).toHaveLength(1);
    expect(answered.marks).toEqual([]);
    expect(answered.log).toEqual([]);
    expect(answered.watch.reading()).toBeUndefined();
    answered.watch.stop();

    // The read waited its turn in the scheduler, and the host restarted before it was due: nothing is asked of the new host for it.
    const waiting = setup({ plan: [spent] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    waiting.read.mockImplementation(async (_priority, task) => { await held; return task() as never; });
    waiting.watch.start();
    await waiting.settle();
    waiting.generation.value = "generation-2";
    release();
    await waiting.settle();
    expect(waiting.calls).toEqual([]);
    expect(waiting.marks).toEqual([]);
    expect(waiting.log).toEqual([]);
    waiting.watch.stop();
  });

  it("does not read while the backend cannot, or while there is no connected host", async () => {
    const t = setup();
    t.canRead.value = false;
    t.watch.start();
    await t.settle();
    expect(t.calls).toEqual([]);
    t.canRead.value = true;
    t.generation.value = undefined;
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toEqual([]);
    t.generation.value = "generation-1";
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toHaveLength(1);
    t.watch.stop();
  });

  it("does not start a second read while one is on its way, and stops for good on stop", async () => {
    const t = setup();
    t.watch.start();
    t.watch.refresh();
    t.watch.refresh();
    await t.settle();
    expect(t.calls).toHaveLength(1);
    t.watch.stop();
    t.watch.refresh();
    await t.advance(3 * BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toHaveLength(1);
  });

  it("a failure to save the mark is logged as a task failure and does not stop the reading from being kept", async () => {
    const t = setup({ plan: [spent], markFails: true });
    t.watch.start();
    await t.settle();
    expect(t.log).toEqual([
      { taskName: "deepseekBalanceExhausted" },
      { taskName: "deepseekBalance", errorClass: "Error", errorCode: "PERSIST_FAILED" },
    ]);
    expect(t.watch.reading()).toEqual({ amount: 0, currency: "CNY", at: START });
    // The next reading tries again.
    await t.advance(BALANCE_READ_INTERVAL_MS);
    expect(t.calls).toHaveLength(2);
    t.watch.stop();
  });
});

describe("W20: spentNow, the read made when a DeepSeek turn fails (§7, §9.2, D25)", () => {
  it("reads afresh at the highest read level, because a relay waits for the answer", async () => {
    const t = setup({ plan: [spent] });
    expect(await t.watch.spentNow()).toBe(true);
    expect(t.calls).toEqual([{ harnessId: ID, refresh: true }]);
    expect(t.read.mock.calls.map(([priority]) => priority)).toEqual([ReadPriority.Relay]);
  });

  it("marks the pool at once, like the background read, and keeps the reading for the page", async () => {
    const t = setup({ plan: [spent] });
    expect(await t.watch.spentNow()).toBe(true);
    expect(t.marks).toEqual([{ name: ID, failedAt: START }]);
    expect(t.log).toEqual([{ taskName: "deepseekBalanceExhausted" }]);
    expect(t.watch.reading()).toEqual({ amount: 0, currency: "CNY", at: START });
  });

  it("is false for a balance above 0, and clears a mark that was left behind", async () => {
    const t = setup({ plan: [funded], pools: { [ID]: marked() } });
    expect(await t.watch.spentNow()).toBe(false);
    expect(t.clears).toEqual([ID]);
  });

  it("uses a reading of 'used up' taken in the last ten minutes when the read fails, and nothing older", async () => {
    const t = setup({ plan: [spent, "timeout"] });
    t.watch.start();
    await t.settle();
    expect(t.watch.reading()).toEqual({ amount: 0, currency: "CNY", at: START });
    // Ten minutes on, to the millisecond: the background read of that moment fails as well.
    await vi.advanceTimersByTimeAsync(BALANCE_FALLBACK_MAX_AGE_MS);
    expect(await t.watch.spentNow()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await t.watch.spentNow()).toBe(false);
    expect(BALANCE_FALLBACK_MAX_AGE_MS).toBe(10 * MINUTE);
    t.watch.stop();
  });

  it("does not use an earlier reading above 0 when the read fails, or when there is none", async () => {
    const t = setup({ plan: [funded, "timeout"] });
    t.watch.start();
    await t.settle();
    expect(await t.watch.spentNow()).toBe(false);
    t.watch.stop();
    const none = setup({ plan: ["unknownAgent"] });
    expect(await none.watch.spentNow()).toBe(false);
    const empty = setup({ plan: ["none"] });
    expect(await empty.watch.spentNow()).toBe(false);
  });

  it("does not use a reading from another host generation", async () => {
    const t = setup({ plan: [spent, "timeout"] });
    t.watch.start();
    await t.settle();
    t.generation.value = "generation-2";
    expect(await t.watch.spentNow()).toBe(false);
    t.watch.stop();
  });

  it("says nothing, and no, once the watch has been stopped", async () => {
    const t = setup({ plan: [spent] });
    t.watch.start();
    await t.settle();
    t.watch.stop();
    t.calls.length = 0;
    expect(await t.watch.spentNow()).toBe(false);
    expect(t.calls).toEqual([]);
  });

  it("does not read at all, and says no, while the backend cannot read", async () => {
    const t = setup({ plan: [spent] });
    t.canRead.value = false;
    expect(await t.watch.spentNow()).toBe(false);
    expect(t.calls).toEqual([]);
  });

  it("says no when the host restarts while the read is on its way, or before the read is due", async () => {
    const answered = setup({ plan: ["flip"] });
    expect(await answered.watch.spentNow()).toBe(false);
    expect(answered.calls).toHaveLength(1);
    expect(answered.marks).toEqual([]);

    const waiting = setup({ plan: [spent] });
    waiting.read.mockImplementation(async (_priority, task) => {
      waiting.generation.value = "generation-2";
      return task() as never;
    });
    expect(await waiting.watch.spentNow()).toBe(false);
    expect(waiting.calls).toEqual([]);
    expect(waiting.marks).toEqual([]);
  });

  it("does not let a failed save of the mark turn a used-up balance into 'not used up'", async () => {
    const t = setup({ plan: [spent], markFails: true });
    expect(await t.watch.spentNow()).toBe(true);
  });
});

describe("W20: withBalance puts the last reading on DeepSeek's catalog entry (§13)", () => {
  const entry = (id: string): HarnessInfo => ({
    id, name: id, available: true, models: [], permissionNote: "fullAccess", quotaDetectable: false,
  });
  const snapshot = { harnesses: [entry("codex"), entry(ID), entry("pi")], harnessesAt: 5 };
  const reading = { amount: 12.34, currency: "CNY", at: START };

  it("adds the reading to the DeepSeek entry only, without changing what it is given", () => {
    const frozen = structuredClone(snapshot);
    const shown = withBalance(snapshot, reading);
    expect(shown.harnesses.map((item) => item.balance)).toEqual([undefined, reading, undefined]);
    expect(shown.harnessesAt).toBe(5);
    expect(snapshot).toEqual(frozen);
  });

  it("gives the snapshot back as it is when there is no reading or the host lists no DeepSeek", () => {
    expect(withBalance(snapshot, undefined)).toBe(snapshot);
    const without = { harnesses: [entry("codex")], harnessesAt: 5 };
    expect(withBalance(without, reading)).toBe(without);
  });
});
