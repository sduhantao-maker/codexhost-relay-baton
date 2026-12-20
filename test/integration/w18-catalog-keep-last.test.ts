import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarnessCatalog } from "../../src/backend/catalog.js";
import { ReadPriority, Scheduler } from "../../src/backend/scheduler.js";
import { HARNESS_REFRESH_INTERVAL_MS } from "../../src/core/limits.js";
import type { Clock, HarnessInspection } from "../../src/core/ports.js";
import type { HarnessInfo } from "../../src/core/rpc.js";
import type { BackendContext } from "../../src/host/types.js";

type Answer = HarnessInspection["inspection"];
/** What one call to `inspectHarness` comes to. The first three are the host not answering (design §13, W18). */
type Outcome = Answer | "timeout" | "unreadable" | "otherAgent";

const clock: Clock = {
  now: () => Date.now(),
  setTimeout(task, delay) {
    const timer = setTimeout(task, delay);
    return () => clearTimeout(timer);
  },
};

const FIRST_ROUND_AT = 10_000;
const ready = (...models: string[]): Answer => ({
  status: "ready",
  catalog: {
    defaultModel: { id: models[0]! }, defaultThinkingOptionId: "high", thinkingOptions: [{ id: "high", label: "High" }],
    models: models.map((id) => ({ ref: { id }, label: `Model ${id}` })),
  },
});
const refusal = (status: "notInstalled" | "unavailable" | "error"): Answer => ({ status, error: { code: status } });

interface Options {
  /** For each agent, what its calls come to, one after the other. The last one is what every later call comes to. */
  plan?: Record<string, Outcome[]>;
  generation?: () => string | undefined;
  describe?: BackendContext["harnesses"]["describe"];
  log?: (entry: { taskName: string; count?: number }) => void;
}

function setup(listed: readonly string[], { plan: initial = {}, generation, describe, log }: Options = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(FIRST_ROUND_AT);
  const plan = new Map<string, Outcome[]>(Object.entries(initial));
  const calls: string[] = [];
  const optionsOfCalls: unknown[] = [];
  /** How many calls are on their way at once, and the most there ever were. */
  const flight = { now: 0, peak: 0 };
  const inspectHarness = vi.fn(async (id: string, options?: { cwd?: string; refresh?: boolean }): Promise<HarnessInspection> => {
    calls.push(id);
    optionsOfCalls.push(options);
    flight.now++;
    flight.peak = Math.max(flight.peak, flight.now);
    try {
      // The call is not over at once, so calls that were made together would be counted together.
      await Promise.resolve();
      const queue = plan.get(id) ?? [ready(`${id}-model`)];
      const outcome = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (outcome === "timeout") throw Object.assign(new Error("The host did not answer in time"), { code: "TIMEOUT" });
      if (outcome === "unreadable") throw Object.assign(new Error("The reply could not be read"), { code: "INVALID_RESPONSE" });
      if (outcome === "otherAgent") return { harnessId: `${id}-other`, inspection: ready("other-model") };
      return { harnessId: id, inspection: outcome };
    } finally {
      flight.now--;
    }
  });
  const scheduler = new Scheduler(clock);
  const read = vi.spyOn(scheduler, "read");
  const catalog = createHarnessCatalog({
    clock, scheduler, api: { listHarnesses: async () => ({ harnesses: [...listed] }), inspectHarness }, canRefresh: () => true,
    describe: describe ?? (async () => null), ...(generation ? { generation } : {}), ...(log ? { log } : {}),
  });
  /** Waits for the round in flight to end. The doubles answer at once, so nothing in a round waits for the clock. */
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const entry = (id: string): HarnessInfo => catalog.snapshot().harnesses.find((item) => item.id === id)!;
  return { catalog, plan, calls, optionsOfCalls, flight, inspectHarness, read, settle, entry };
}

afterEach(() => { vi.useRealTimers(); });

describe("W18: the catalog keeps what the host last said when the host does not answer (design §13, D23)", () => {
  it("keeps the models and the available state of an agent the host stops answering for, and says when they were read", async () => {
    const t = setup(["codex", "deepseek-harness"], { plan: { "deepseek-harness": [ready("flash", "pro"), "timeout"] } });
    t.catalog.start();
    await t.settle();
    expect(t.entry("deepseek-harness")).toMatchObject({
      available: true, defaultModelId: "flash", defaultThinkingOptionId: "high",
      models: [{ id: "flash", thinking: ["high"] }, { id: "pro", thinking: ["high"] }],
    });
    expect(t.entry("deepseek-harness").keptFrom).toBeUndefined();

    vi.setSystemTime(FIRST_ROUND_AT + HARNESS_REFRESH_INTERVAL_MS);
    t.catalog.refresh();
    await t.settle();
    // The host answered for Codex this time, and said nothing for DeepSeek.
    expect(t.entry("deepseek-harness")).toMatchObject({
      available: true, defaultModelId: "flash", defaultThinkingOptionId: "high", keptFrom: FIRST_ROUND_AT,
      models: [{ id: "flash", label: "Model flash", thinking: ["high"] }, { id: "pro", label: "Model pro", thinking: ["high"] }],
    });
    expect(t.entry("deepseek-harness").unavailableReason).toBeUndefined();
    expect(t.entry("codex").keptFrom).toBeUndefined();
    expect(t.catalog.snapshot().harnessesAt).toBe(FIRST_ROUND_AT + HARNESS_REFRESH_INTERVAL_MS);
    t.catalog.stop();
  });

  it.each(["unavailable", "notInstalled", "error"] as const)(
    "shows an agent as unavailable when the host says %s, and does not keep the earlier answer",
    async (status) => {
      const t = setup(["deepseek-harness"], { plan: { "deepseek-harness": [ready("flash")] } });
      t.catalog.start();
      await t.settle();
      expect(t.entry("deepseek-harness").available).toBe(true);

      t.plan.set("deepseek-harness", [refusal(status)]);
      t.catalog.refresh();
      await t.settle();
      const shown = t.entry("deepseek-harness");
      expect(shown).toMatchObject({ available: false, unavailableReason: status, models: [] });
      expect(shown.keptFrom).toBeUndefined();
      expect(shown.defaultModelId).toBeUndefined();
      // An answer is not asked for again in the round: one call in each of the two rounds.
      expect(t.calls).toEqual(["deepseek-harness", "deepseek-harness"]);
      t.catalog.stop();
    },
  );

  it("keeps an answer that said unavailable, as it was said, when the host does not answer later", async () => {
    const t = setup(["deepseek-harness"], { plan: { "deepseek-harness": [refusal("notInstalled")] } });
    t.catalog.start();
    await t.settle();
    t.plan.set("deepseek-harness", ["timeout"]);
    vi.setSystemTime(FIRST_ROUND_AT + 60_000);
    t.catalog.refresh();
    await t.settle();
    expect(t.entry("deepseek-harness")).toMatchObject({
      available: false, unavailableReason: "notInstalled", models: [], keptFrom: FIRST_ROUND_AT,
    });
    t.catalog.stop();
  });

  it("asks once more in the same round, and an answer to that is a fresh read, not a kept one", async () => {
    const t = setup(["deepseek-harness"], { plan: { "deepseek-harness": ["timeout", ready("flash")] } });
    t.catalog.start();
    await t.settle();
    expect(t.entry("deepseek-harness")).toMatchObject({ available: true, models: [{ id: "flash" }] });
    expect(t.entry("deepseek-harness").keptFrom).toBeUndefined();
    expect(t.entry("deepseek-harness").unavailableReason).toBeUndefined();
    expect(t.calls).toEqual(["deepseek-harness", "deepseek-harness"]);
    t.catalog.stop();
  });

  it("calls an agent unreachable, with no models and nothing kept, when it has never answered, second try included", async () => {
    const t = setup(["deepseek-harness"], { plan: { "deepseek-harness": ["timeout"] } });
    t.catalog.start();
    await t.settle();
    const shown = t.entry("deepseek-harness");
    expect(shown).toMatchObject({ available: false, unavailableReason: "unreachable", models: [] });
    expect(shown.keptFrom).toBeUndefined();
    expect(t.calls).toEqual(["deepseek-harness", "deepseek-harness"]);
    t.catalog.stop();
  });

  it("does not keep what an earlier host generation said", async () => {
    let generation = "first";
    const t = setup(["deepseek-harness"], { plan: { "deepseek-harness": [ready("flash")] }, generation: () => generation });
    t.catalog.start();
    await t.settle();
    expect(t.entry("deepseek-harness").available).toBe(true);

    generation = "second";
    t.plan.set("deepseek-harness", ["timeout"]);
    t.catalog.refresh();
    await t.settle();
    const shown = t.entry("deepseek-harness");
    expect(shown).toMatchObject({ available: false, unavailableReason: "unreachable", models: [] });
    expect(shown.keptFrom).toBeUndefined();

    // What the new generation says is kept in its turn, and the old generation's answer is gone for good.
    t.plan.set("deepseek-harness", [ready("pro"), "timeout"]);
    vi.setSystemTime(FIRST_ROUND_AT + 1_000);
    t.catalog.refresh();
    await t.settle();
    vi.setSystemTime(FIRST_ROUND_AT + 2_000);
    t.catalog.refresh();
    await t.settle();
    expect(t.entry("deepseek-harness")).toMatchObject({ available: true, models: [{ id: "pro" }], keptFrom: FIRST_ROUND_AT + 1_000 });
    t.catalog.stop();
  });

  it("asks the agents that did not answer once more, in order, after all the others, and never a third time", async () => {
    const ids = ["a", "b", "c", "d"];
    const t = setup(ids, { plan: { b: ["timeout", ready("m")], d: ["timeout"] } });
    t.catalog.start();
    await t.settle();
    expect(t.calls).toEqual(["a", "b", "c", "d", "b", "d"]);
    // The second tries are no more at once than the first ones: the monitor's reads are not held up by more than the one slot.
    expect(t.flight.peak).toBe(1);
    // The agents stay in the order of the list, whichever way they were read.
    expect(t.catalog.snapshot().harnesses.map(({ id }) => id)).toEqual(ids);
    expect(t.entry("b")).toMatchObject({ available: true, models: [{ id: "m" }] });
    expect(t.entry("d")).toMatchObject({ available: false, unavailableReason: "unreachable" });

    // The next round: b answers at once, d does not, and the retry is again one call.
    t.calls.length = 0;
    t.catalog.refresh();
    await t.settle();
    expect(t.calls).toEqual(["a", "b", "c", "d", "d"]);
    t.catalog.stop();
  });

  it("does not ask again for an agent that answered, whatever it answered", async () => {
    const t = setup(["a", "b", "c"], { plan: { a: [refusal("error")], b: [refusal("unavailable")], c: [ready("m")] } });
    t.catalog.start();
    await t.settle();
    expect(t.calls).toEqual(["a", "b", "c"]);
    t.catalog.stop();
  });

  it("counts a reply for another agent and a reply that cannot be read as no answer", async () => {
    const t = setup(["a", "b", "c"], { plan: { a: ["otherAgent", "otherAgent"], b: ["unreadable", "unreadable"], c: ["otherAgent", ready("m")] } });
    t.catalog.start();
    await t.settle();
    expect(t.calls).toEqual(["a", "b", "c", "a", "b", "c"]);
    expect(t.entry("a")).toMatchObject({ available: false, unavailableReason: "unreachable", models: [] });
    expect(t.entry("b")).toMatchObject({ available: false, unavailableReason: "unreachable", models: [] });
    expect(t.entry("c")).toMatchObject({ available: true, models: [{ id: "m" }] });
    expect(t.entry("c").keptFrom).toBeUndefined();

    // With an answer from before, they are kept.
    t.plan.set("a", [ready("a1")]);
    t.catalog.refresh();
    await t.settle();
    t.plan.set("a", ["otherAgent"]);
    t.plan.set("b", ["unreadable"]);
    t.catalog.refresh();
    await t.settle();
    expect(t.entry("a")).toMatchObject({ available: true, models: [{ id: "a1" }] });
    expect(t.entry("a").keptFrom).toBeDefined();
    expect(t.entry("b")).toMatchObject({ unavailableReason: "unreachable" });
    expect(t.entry("b").keptFrom).toBeUndefined();
    t.catalog.stop();
  });

  it("follows the same rules for a forced refresh, and asks the host to read afresh both times", async () => {
    const t = setup(["a", "b"], { plan: { b: [ready("m"), "timeout"] } });
    t.catalog.start();
    await t.settle();
    expect(t.optionsOfCalls).toEqual([undefined, undefined]);

    t.calls.length = 0;
    t.optionsOfCalls.length = 0;
    t.catalog.refresh(true);
    await t.settle();
    expect(t.calls).toEqual(["a", "b", "b"]);
    expect(t.optionsOfCalls).toEqual([{ refresh: true }, { refresh: true }, { refresh: true }]);
    expect(t.entry("b")).toMatchObject({ available: true, models: [{ id: "m" }], keptFrom: FIRST_ROUND_AT });
    t.catalog.stop();
  });

  it("keeps the time of the answer through rounds without one, and starts over when the host answers again", async () => {
    const t = setup(["deepseek-harness"], { plan: { "deepseek-harness": [ready("flash")] } });
    t.catalog.start();
    await t.settle();
    t.plan.set("deepseek-harness", ["timeout"]);
    for (const round of [1, 2, 3]) {
      vi.setSystemTime(FIRST_ROUND_AT + round * HARNESS_REFRESH_INTERVAL_MS);
      t.catalog.refresh();
      await t.settle();
      expect(t.entry("deepseek-harness")).toMatchObject({ available: true, models: [{ id: "flash" }], keptFrom: FIRST_ROUND_AT });
    }
    t.plan.set("deepseek-harness", [ready("pro")]);
    vi.setSystemTime(FIRST_ROUND_AT + 4 * HARNESS_REFRESH_INTERVAL_MS);
    t.catalog.refresh();
    await t.settle();
    expect(t.entry("deepseek-harness")).toMatchObject({ available: true, models: [{ id: "pro" }] });
    expect(t.entry("deepseek-harness").keptFrom).toBeUndefined();
    t.catalog.stop();
  });

  it("gives a kept agent the name the host described, as it gives any other", async () => {
    let described = true;
    const t = setup(["deepseek-harness"], {
      plan: { "deepseek-harness": [ready("flash"), "timeout"] },
      describe: async (id) => {
        if (!described) throw new Error("The host could not describe it");
        return { id, name: "Host DeepSeek" };
      },
    });
    t.catalog.start();
    await t.settle();
    expect(t.entry("deepseek-harness").name).toBe("Host DeepSeek");

    // The round puts the name into the agent's entry before the host is asked about it again.
    described = false;
    t.catalog.refresh();
    await t.settle();
    expect(t.entry("deepseek-harness")).toMatchObject({ name: "Host DeepSeek", available: true });
    expect(t.entry("deepseek-harness").keptFrom).toBeDefined();
    t.catalog.stop();
  });

  it("logs how many agents were kept and how many were not read, and no agent", async () => {
    const log = vi.fn();
    const t = setup(["codex", "deepseek-harness", "workbuddy"], {
      plan: { "deepseek-harness": [ready("flash"), "timeout"], workbuddy: ["timeout"] }, log,
    });
    t.catalog.start();
    await t.settle();
    expect(log.mock.calls).toEqual([[{ taskName: "harnessesUnread", count: 1 }]]);

    log.mockClear();
    t.catalog.refresh();
    await t.settle();
    expect(log.mock.calls).toEqual([[{ taskName: "harnessesKept", count: 1 }], [{ taskName: "harnessesUnread", count: 1 }]]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/deepseek|workbuddy|codex/u);

    // Nothing to say, no line.
    log.mockClear();
    t.plan.set("deepseek-harness", [ready("flash")]);
    t.plan.set("workbuddy", [ready("buddy")]);
    t.catalog.refresh();
    await t.settle();
    expect(log).not.toHaveBeenCalled();
    t.catalog.stop();
  });

  it("asks through the scheduler at the harness priority, with the call it made the first time and no more time for it", async () => {
    const t = setup(["a", "b"], { plan: { b: ["timeout", ready("m")] } });
    t.catalog.start();
    await t.settle();
    expect(t.calls).toEqual(["a", "b", "b"]);
    // One read for the list and one for each call, the second try of `b` included. None of them is of another priority.
    expect(t.read.mock.calls.map(([priority]) => priority)).toEqual(Array(4).fill(ReadPriority.Harnesses));
    // `inspectHarness` has no option for a time limit, and the second call carries nothing that the first did not.
    expect(t.optionsOfCalls).toEqual([undefined, undefined, undefined]);
    t.catalog.stop();
  });
});
