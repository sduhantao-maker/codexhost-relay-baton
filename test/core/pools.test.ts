import { expect, test } from "vitest";
import { clearPoolAfterSuccess, clearPoolManually, getPool, isPoolAvailable, markPool, poolName } from "../../src/core/pools.js";
import type { PoolTable } from "../../src/core/pools.js";

const empty: PoolTable = { pools: {}, poolCounter: 0 };
const minute = 60_000;

test("pool names use the explicit override and otherwise the harness id", () => {
  expect(poolName({ harnessId: "agent", pool: "shared" })).toBe("shared");
  expect(poolName({ harnessId: "agent" })).toBe("agent");
});

test("pool marks assign global versions and back off 30, 60, 120, 300, then 300 minutes", () => {
  let state = markPool(empty, "other", {}, 1, 2);
  for (const [index, minutes] of [30, 60, 120, 300, 300].entries()) {
    const failedAt = 10 + index;
    const now = failedAt + 100;
    const previous = state;
    state = markPool(previous, "primary", {}, failedAt, now);
    expect(getPool(state.pools, "primary")).toEqual({
      version: index + 2,
      exhaustedAt: failedAt,
      retryAt: now + minutes * minute,
      tries: index + 1,
    });
    expect(state.poolCounter).toBe(index + 2);
    expect(getPool(state.pools, "other")).toBe(getPool(previous.pools, "other"));
  }
  expect(empty).toEqual({ pools: {}, poolCounter: 0 });
});

test("an explicit reset replaces the previous retry time and fallback never shortens it", () => {
  const first = markPool(empty, "shared", { resetsAt: 120 * minute }, 1, 2);
  const fallback = markPool(first, "shared", {}, 3, 4);
  expect(getPool(fallback.pools, "shared")?.retryAt).toBe(120 * minute);
  const explicit = markPool(fallback, "shared", { resetsAt: 100 * minute }, 5, 6);
  expect(getPool(explicit.pools, "shared")).toMatchObject({ retryAt: 100 * minute, tries: 3, version: 3 });
});

test("an older failure cannot replace any part of a newer mark", () => {
  const latest = markPool(empty, "shared", {}, 20, 21);
  expect(markPool(latest, "shared", { resetsAt: 0, noAutoRecovery: true }, 19, 22)).toBe(latest);
  expect(markPool(latest, "shared", {}, 20, 22).poolCounter).toBe(2);
});

test("elapsed retries are usable at the exact boundary and keep their attempt history", () => {
  const state = markPool(empty, "shared", { resetsAt: 20 }, 10, 10);
  const pool = getPool(state.pools, "shared");
  expect(isPoolAvailable(undefined, 0)).toBe(true);
  expect(isPoolAvailable(pool, 19)).toBe(false);
  expect(isPoolAvailable(pool, 20)).toBe(true);
  expect(isPoolAvailable(pool, 21)).toBe(true);
  expect(markPool(state, "shared", {}, 22, 22).pools.shared?.tries).toBe(2);
});

test("stable success clears only the matching version and a stale manual clear changes nothing", () => {
  const first = markPool(empty, "shared", {}, 1, 1);
  const second = markPool(first, "shared", {}, 2, 2);
  expect(clearPoolAfterSuccess(second, "shared", 1)).toBe(second);
  expect(clearPoolManually(second, "shared", 1)).toEqual({ status: "stale", state: second });
  expect(clearPoolManually(second, "missing", 0)).toEqual({ status: "stale", state: second });
  const cleared = clearPoolAfterSuccess(second, "shared", 2);
  expect(cleared).toEqual({ pools: {}, poolCounter: 3 });
  const markedAgain = markPool(cleared, "shared", {}, 3, 3);
  expect(getPool(markedAgain.pools, "shared")).toMatchObject({ tries: 1, version: 4 });
});

test("billing remains unavailable across later failures and clears only manually", () => {
  const billing = markPool(empty, "shared", { noAutoRecovery: true }, 1, 1);
  const later = markPool(billing, "shared", { resetsAt: 20 }, 2, 2);
  expect(isPoolAvailable(getPool(later.pools, "shared"), 21)).toBe(false);
  expect(clearPoolAfterSuccess(later, "shared", 2)).toBe(later);
  expect(clearPoolManually(later, "shared", 2)).toEqual({
    status: "cleared",
    state: { pools: {}, poolCounter: 3 },
  });
});

test("pool names colliding with object prototype keys are ordinary keys", () => {
  expect(getPool(empty.pools, "constructor")).toBeUndefined();
  const state = markPool(empty, "__proto__", {}, 0, 0);
  expect(getPool(state.pools, "__proto__")?.version).toBe(1);
  expect(clearPoolAfterSuccess(state, "__proto__", 1)).toEqual({ pools: {}, poolCounter: 2 });
});
