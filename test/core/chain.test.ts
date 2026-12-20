import { expect, test } from "vitest";
import { isStepSelectable, nextRetryAt, previewNextStep, selectChain, selectStep, stepOrder, prunePins } from "../../src/core/chain.js";
import { getPool, markPool, poolName } from "../../src/core/pools.js";
import type { Chain, PoolState, Step } from "../../src/core/model.js";
import type { PoolTable } from "../../src/core/pools.js";

const chain = (steps: Step[], id = "default"): Chain => ({ id, name: "", steps, whenExhausted: "wait" });
const step = (id: string, overrides: Partial<Step> = {}): Step => ({ id, enabled: true, harnessId: id, ...overrides });
const pool = (retryAt: number, overrides: Partial<PoolState> = {}): PoolState => ({
  retryAt, version: 1, exhaustedAt: 1, tries: 1, ...overrides,
});
/** W9: the origin's harness decides where the ring starts. The default is a harness that no step uses. */
const OFF_CHAIN = "harness-outside-the-chain";
const run = (steps: Step[], usedSteps: string[] = [], deadSteps: string[] = [], originHarnessId = OFF_CHAIN) => ({
  chain: chain(steps), origin: { harnessId: originHarnessId }, usedSteps, deadSteps,
});
const empty: PoolTable = { pools: {}, poolCounter: 0 };

test("D15 takes the thread, harness or default chain and snapshots its steps", () => {
  const defaultChain = chain([step("first")]);
  const harnessChain = chain([step("second")], "harness-chain");
  const threadChain = chain([step("third")], "thread-chain");
  const chains = [defaultChain, harnessChain, threadChain];
  const settings = {
    defaultChainId: "default",
    chainByThread: { specific: "thread-chain", stale: "deleted" },
    chainByHarness: { agent: "harness-chain", stale: "deleted" },
  };
  const selected = selectChain(chains, settings, { threadId: "specific", harnessId: "agent" });
  expect(selected).toEqual({ chain: threadChain, source: "thread" });
  expect(selected?.chain).not.toBe(threadChain);
  expect(selected?.chain.steps[0]).not.toBe(threadChain.steps[0]);
  expect(selectChain(chains, settings, { threadId: "ordinary", harnessId: "agent" }))
    .toEqual({ chain: harnessChain, source: "harness" });
  for (const origin of [
    { threadId: "stale", harnessId: "agent" },
    { threadId: "ordinary", harnessId: "stale" },
    { threadId: "toString", harnessId: "constructor" },
  ]) {
    expect(selectChain(chains, settings, origin)).toEqual({ chain: defaultChain, source: "default" });
  }
  expect(selectChain([], settings, { threadId: "ordinary", harnessId: "agent" })).toBeUndefined();
});

// W9 rewrite: these old tests assumed "start from step 1". They now say so explicitly: the origin is off the chain.
test("step selection skips disabled, used, dead and blocked steps in chain order when the origin is off the chain", () => {
  const [disabled, used, dead, blocked, eligible, later] = [
    step("disabled", { enabled: false }), step("used"), step("dead"), step("blocked", { pool: "shared" }),
    step("eligible"), step("later"),
  ];
  const relay = run([disabled, used, dead, blocked, eligible, later], [used.id], [dead.id]);
  const pools = { shared: pool(20), eligible: pool(10) };
  expect(selectStep(relay, pools, 10)).toBe(eligible);
  expect(isStepSelectable(relay, eligible, pools, 10)).toBe(true);
  expect(isStepSelectable(relay, blocked, pools, 10)).toBe(false);
});

test("waiting takes the earliest recoverable blocked pool, even for a used step", () => {
  const relay = run([
    step("billing"), step("disabled", { enabled: false }), step("dead"),
    step("used"), step("ready"), step("slow"), step("unmarked"),
  ], ["used"], ["dead"]);
  const pools = {
    billing: pool(11, { noAutoRecovery: true }), disabled: pool(12), dead: pool(13),
    used: pool(20), ready: pool(10), slow: pool(30),
  };
  expect(nextRetryAt(relay, pools, 10)).toBe(20);
  expect(nextRetryAt(relay, pools, 20)).toBe(30);
  expect(nextRetryAt(relay, pools, 30)).toBeUndefined();
  expect(nextRetryAt({ ...relay, chain: { ...relay.chain, whenExhausted: "stop" } }, pools, 10)).toBeUndefined();
  expect(nextRetryAt(run([]), pools, 10)).toBeUndefined();
});

test("I3: a rejected dequeue selection cannot be chosen again under the same inputs", () => {
  const first = step("first", { pool: "shared" });
  const second = step("second");
  const relay = run([first, second]);
  const original = { shared: pool(20) };
  expect(selectStep(relay, original, 20)).toBe(first);
  for (const now of [19, 20, 21]) {
    for (const selectedPool of [pool(20), pool(21, { version: 2 }), pool(20, { version: 3, noAutoRecovery: true })]) {
      for (const alternativePool of [pool(19), pool(21), pool(20, { noAutoRecovery: true })]) {
        const current = { shared: selectedPool, second: alternativePool };
        const eligible = selectedPool.retryAt <= now && !selectedPool.noAutoRecovery;
        expect(isStepSelectable(relay, first, current, now)).toBe(eligible);
        if (eligible) continue;
        const next = selectStep(relay, current, now);
        if (next) {
          expect([next.id, getPool(current, poolName(next))?.version]).not.toEqual([first.id, original.shared.version]);
          expect(next).toBe(second);
        } else {
          expect(alternativePool.retryAt > now || alternativePool.noAutoRecovery).toBe(true);
        }
      }
    }
  }
});

test("I3: a one-step chain can select the same step in a new cycle at its pool reset", () => {
  const one = step("only");
  const relay = run([one], [one.id]);
  const state = markPool(empty, one.harnessId, { resetsAt: 20 }, 1, 1);
  expect(selectStep(relay, state.pools, 19)).toBeUndefined();
  expect(nextRetryAt(relay, state.pools, 19)).toBe(20);
  expect(selectStep(relay, state.pools, 20)).toBeUndefined();
  const newCycle = { ...relay, usedSteps: [] };
  expect(selectStep(newCycle, state.pools, 20)).toBe(one);
  expect(isStepSelectable(newCycle, one, state.pools, 20)).toBe(true);
  expect(getPool(state.pools, one.harnessId)?.version).toBe(1);
});

test("the next-step preview projects the origin pool mark without mutating the current table", () => {
  const first = step("same", { harnessId: "origin" });
  const next = step("next", { harnessId: "other", modelId: "model" });
  const disabled = step("disabled", { enabled: false });
  expect(previewNextStep(chain([first, next]), empty, "origin", 10))
    .toEqual({ kind: "step", harnessId: "other", modelId: "model" });
  const ready = previewNextStep(chain([step("fallback")]), empty, "origin", 10);
  expect(ready).toEqual({ kind: "step", harnessId: "fallback" });
  const table = markPool(empty, "other", { resetsAt: 20 }, 1, 1);
  expect(previewNextStep(chain([first, next]), table, "origin", 10)).toEqual({ kind: "wait", retryAt: 20 });
  expect(previewNextStep(chain([disabled]), table, "origin", 10)).toEqual({ kind: "none" });
  expect(previewNextStep(chain([step("independent", { harnessId: "origin", pool: "independent" })]), table, "origin", 10))
    .toEqual({ kind: "step", harnessId: "origin" });
  expect(table).toEqual({ pools: { other: pool(20) }, poolCounter: 1 });
});

// ---- W9 / §6.4: ring order after the origin (I21) ----

/** 1-based reference order written with filters, deliberately unlike the implementation's slicing: k+1..n, 1..k-1, k. */
function referenceOrder(count: number, k: number | undefined): number[] {
  const all = Array.from({ length: count }, (_, index) => index + 1);
  if (k === undefined) return all;
  return [...all.filter((n) => n > k), ...all.filter((n) => n < k), k];
}

test("the ring starts after the origin's own step and puts that step last", () => {
  const ids = (steps: Step[], origin: string) => stepOrder(steps, origin).map(({ id }) => id);
  const four = ["a", "b", "c", "d"].map((id) => step(id));
  expect(ids(four, "a")).toEqual(["b", "c", "d", "a"]);
  expect(ids(four, "b")).toEqual(["c", "d", "a", "b"]);
  expect(ids(four, "c")).toEqual(["d", "a", "b", "c"]);
  expect(ids(four, "d")).toEqual(["a", "b", "c", "d"]);
  expect(ids(four, OFF_CHAIN)).toEqual(["a", "b", "c", "d"]);
  expect(ids([], "a")).toEqual([]);

  // Only the first enabled step on the origin's harness marks the start; a disabled one never does.
  const twice = [step("x1", { harnessId: "x" }), step("y"), step("x2", { harnessId: "x" }), step("z")];
  expect(ids(twice, "x")).toEqual(["y", "x2", "z", "x1"]);
  const disabledFirst = [step("x1", { harnessId: "x", enabled: false }), step("y"), step("x2", { harnessId: "x" }), step("z")];
  expect(ids(disabledFirst, "x")).toEqual(["z", "x1", "y", "x2"]);
  const onlyDisabled = [step("x1", { harnessId: "x", enabled: false }), step("y")];
  expect(ids(onlyDisabled, "x")).toEqual(["x1", "y"]);

  const original = four.map(({ id }) => id);
  stepOrder(four, "b");
  expect(four.map(({ id }) => id)).toEqual(original);
});

test("I21: the real selection and the page preview follow the ring for every chain length, origin position and pool state", () => {
  const now = 100;
  const DEFAULT_BACKOFF = 30 * 60_000;
  let cases = 0;
  for (let count = 1; count <= 6; count++) {
    const steps = Array.from({ length: count }, (_, index) => step(`step-${index + 1}`, { harnessId: `agent-${index + 1}` }));
    // origin 0 means the origin's harness is not on the chain.
    for (let origin = 0; origin <= count; origin++) {
      const originHarness = origin === 0 ? OFF_CHAIN : `agent-${origin}`;
      for (let mask = 0; mask < 2 ** count; mask++) {
        const pools: Record<string, PoolState> = {};
        steps.forEach((item, index) => { if (mask & (1 << index)) pools[item.harnessId] = pool(now + 1_000 + index); });
        const before: PoolTable = { pools, poolCounter: 0 };
        // The real failure marks the origin's own pool before any step is chosen (§12.2).
        const after = markPool(before, originHarness, {}, now, now);

        const available = (n: number) => n !== origin && !(mask & (1 << (n - 1)));
        const expected = referenceOrder(count, origin === 0 ? undefined : origin).find(available);
        const actual = selectStep(run(steps, [], [], originHarness), after.pools, now);
        expect(actual?.id, `count=${count} origin=${origin} mask=${mask}`).toBe(expected === undefined ? undefined : `step-${expected}`);

        const preview = previewNextStep(chain(steps), before, originHarness, now);
        if (expected !== undefined) {
          expect(preview, `preview count=${count} origin=${origin} mask=${mask}`).toEqual({ kind: "step", harnessId: `agent-${expected}` });
        } else {
          // Everything is blocked: wait for the earliest recovery. Marking the origin's pool is its first failure
          // (30 minutes), or its second when the pool already had a record (60 minutes, §12.2).
          const originRecovery = mask & (1 << (origin - 1)) ? now + 2 * DEFAULT_BACKOFF : now + DEFAULT_BACKOFF;
          const recoveries = steps.map((_, index) => index + 1 === origin ? originRecovery : now + 1_000 + index);
          expect(preview, `preview count=${count} origin=${origin} mask=${mask}`).toEqual({ kind: "wait", retryAt: Math.min(...recoveries) });
        }
        cases++;
      }
    }
  }
  // sum over n=1..6 of (n+1) * 2^n
  expect(cases).toBe(2 * 2 + 3 * 4 + 4 * 8 + 5 * 16 + 6 * 32 + 7 * 64);
});

test("I21: used and rejected steps are skipped inside the ring, and a step used in this cycle is not picked again", () => {
  const steps = ["a", "b", "c", "d"].map((id) => step(id));
  const originHarness = "b";
  const walk = (usedSteps: string[], deadSteps: string[] = []) =>
    selectStep(run(steps, usedSteps, deadSteps, originHarness), {}, 0)?.id;
  expect(walk([])).toBe("c");
  expect(walk(["c"])).toBe("d");
  expect(walk(["c", "d"])).toBe("a");
  expect(walk(["c", "d", "a"])).toBe("b");
  expect(walk(["c", "d", "a", "b"])).toBeUndefined();
  expect(walk([], ["c"])).toBe("d");
  expect(walk(["d"], ["c"])).toBe("a");
  // The origin's own step is only reachable once its pool is available again.
  const blockedOrigin = { b: pool(1_000) };
  expect(selectStep(run(steps, ["c", "d", "a"], [], originHarness), blockedOrigin, 0)).toBeUndefined();
  expect(selectStep(run(steps, ["c", "d", "a"], [], originHarness), blockedOrigin, 1_000)?.id).toBe("b");
});

test("I21: Claude Code → Codex → Antigravity → DeepSeek, an Antigravity origin hands to DeepSeek first (user report 2026-12-05)", () => {
  const steps = [step("claude", { harnessId: "claude-code" }), step("codex"), step("agy", { harnessId: "antigravity" }), step("deepseek", { harnessId: "deepseek-harness" })];
  const table = markPool(empty, "antigravity", {}, 0, 0);
  const first = selectStep(run(steps, [], [], "antigravity"), table.pools, 0);
  expect(first?.harnessId).toBe("deepseek-harness");
  expect(previewNextStep(chain(steps), empty, "antigravity", 0)).toEqual({ kind: "step", harnessId: "deepseek-harness" });
  // The next hops go Claude Code, Codex, and only then back to Antigravity.
  expect(selectStep(run(steps, ["deepseek"], [], "antigravity"), table.pools, 0)?.id).toBe("claude");
  expect(selectStep(run(steps, ["deepseek", "claude"], [], "antigravity"), table.pools, 0)?.id).toBe("codex");
  expect(selectStep(run(steps, ["deepseek", "claude", "codex"], [], "antigravity"), table.pools, 0)).toBeUndefined();
  // The same chain with a Claude Code origin keeps the old reading: next is Codex.
  expect(previewNextStep(chain(steps), empty, "claude-code", 0)).toEqual({ kind: "step", harnessId: "codex" });
});

test("D22 drops every pin when there is one chain: those that name it choose what no pin chooses, and the others name a chain that is gone", () => {
  const settings = {
    chainByThread: { a: "default", b: "default", c: "deleted" },
    chainByHarness: { codex: "default", pi: "deleted" },
  };
  const pruned = prunePins(settings, [chain([step("first")])]);
  expect(pruned).toEqual({ chainByThread: {}, chainByHarness: {}, removed: 5 });
  // Dropping them changes no choice: the same chain is selected, now as the default.
  for (const origin of [{ threadId: "a", harnessId: "x" }, { threadId: "z", harnessId: "codex" }, { threadId: "c", harnessId: "pi" }]) {
    expect(selectChain([chain([step("first")])], { defaultChainId: "default", ...pruned! }, origin)?.chain.id)
      .toBe(selectChain([chain([step("first")])], { defaultChainId: "default", ...settings }, origin)?.chain.id);
  }
  expect(selectChain([chain([step("first")])], { defaultChainId: "default", ...pruned! }, { threadId: "a", harnessId: "codex" })?.source).toBe("default");
  // The settings it was given are not changed.
  expect(settings.chainByThread).toEqual({ a: "default", b: "default", c: "deleted" });
  expect(settings.chainByHarness).toEqual({ codex: "default", pi: "deleted" });
  // The only chain is not necessarily the one called "default".
  expect(prunePins({ chainByThread: { a: "default", b: "other" }, chainByHarness: { codex: "other" } }, [chain([], "other")]))
    .toEqual({ chainByThread: {}, chainByHarness: {}, removed: 3 });
});

test("D22 drops the pins that name a chain that is gone, however many chains there are, and keeps those that name a chain that is there", () => {
  const settings = {
    chainByThread: { t1: "default", t2: "other", t3: "gone", t4: "gone-too" },
    chainByHarness: { codex: "gone", pi: "other", claude: "default" },
  };
  expect(prunePins(settings, [chain([]), chain([], "other")])).toEqual({
    chainByThread: { t1: "default", t2: "other" }, chainByHarness: { pi: "other", claude: "default" }, removed: 3,
  });
  // The same with three chains: a pin to the third is kept, and the dangling ones go.
  expect(prunePins({ ...settings, chainByThread: { ...settings.chainByThread, t5: "third" } }, [chain([]), chain([], "other"), chain([], "third")]))
    .toEqual({ chainByThread: { t1: "default", t2: "other", t5: "third" }, chainByHarness: { pi: "other", claude: "default" }, removed: 3 });
  // The settings it was given are not changed.
  expect(Object.keys(settings.chainByThread)).toEqual(["t1", "t2", "t3", "t4"]);
});

test("D22 leaves every pin alone when it knows no chain, because then it cannot tell which pins are gone", () => {
  const settings = { chainByThread: { a: "default", b: "other" }, chainByHarness: { codex: "other", pi: "gone" } };
  // An empty list is what an unread state looks like: a pin that names a chain must not be taken for one that is gone.
  expect(prunePins(settings, [])).toBeUndefined();
  expect(prunePins({ chainByThread: {}, chainByHarness: {} }, [])).toBeUndefined();
});

test("D22 returns nothing when there is nothing to drop", () => {
  // Two chains, and every pin names one of them.
  expect(prunePins({ chainByThread: { a: "default", b: "other" }, chainByHarness: { codex: "other" } }, [chain([]), chain([], "other")])).toBeUndefined();
  expect(prunePins({ chainByThread: { a: "default" }, chainByHarness: {} }, [chain([]), chain([], "other"), chain([], "third")])).toBeUndefined();
  // No pins at all, with one chain or several.
  expect(prunePins({ chainByThread: {}, chainByHarness: {} }, [chain([])])).toBeUndefined();
  expect(prunePins({ chainByThread: {}, chainByHarness: {} }, [chain([]), chain([], "other")])).toBeUndefined();
});

test("D22 lets an agent's pin through once the dead pin of one of its conversations is gone (the case that shows why dangling pins go)", () => {
  // Conversation T was pinned to chain X, and X was deleted. Later T's agent was pinned to chain B.
  const chains = [chain([step("a")]), chain([step("b")], "b")];
  const settings = { defaultChainId: "default", chainByThread: { t: "x" }, chainByHarness: { agent: "b" } };
  const origin = { threadId: "t", harnessId: "agent" };
  // The dead pin comes first in the order, finds no chain, and the agent's pin is never looked at: T falls back to the default chain.
  expect(selectChain(chains, settings, origin)).toMatchObject({ chain: { id: "default" }, source: "default" });
  const pruned = prunePins(settings, chains)!;
  expect(pruned).toEqual({ chainByThread: {}, chainByHarness: { agent: "b" }, removed: 1 });
  expect(selectChain(chains, { ...settings, ...pruned }, origin)).toMatchObject({ chain: { id: "b" }, source: "harness" });
  // A conversation of the same agent that was never pinned used chain B all along.
  expect(selectChain(chains, settings, { threadId: "other", harnessId: "agent" })).toMatchObject({ chain: { id: "b" } });
});
