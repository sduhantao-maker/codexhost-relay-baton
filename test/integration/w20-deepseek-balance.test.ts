import { readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validThreadId } from "../../src/core/host-id.js";
import {
  BALANCE_READ_INTERVAL_MS,
  MAX_CHAIN_ID_LENGTH,
  MAX_CHAIN_NAME_CODE_UNITS,
  MAX_GROUP_LABEL_CODE_UNITS,
  MAX_PERSISTED_CWD_BYTES,
  MAX_PERSISTED_ID_CHARS,
  MAX_PERSISTED_NOTE_CHARS,
  MAX_PERSISTED_RULE_OR_CODE_CHARS,
  MAX_PERSISTED_TITLE_CODE_UNITS,
} from "../../src/core/limits.js";
import type { Chain, PersistedState, PoolState, Settings } from "../../src/core/model.js";
import type { HarnessBalance } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { createStore } from "../../src/node/store.js";
import { eventually, fixture, NOW, QUOTA, terminalRun } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil } from "./g2-fixture.js";

// W20 (design D25): a failed DeepSeek turn is judged by the balance read just after it, and the balance is read every ten minutes.
const ID = "deepseek-harness";
const SPENT: HarnessBalance = { amount: 0, currency: "CNY" };
const FUNDED: HarnessBalance = { amount: 12.34, currency: "CNY" };
const MINUTE = 60_000;

const chain: Chain = {
  id: "default", name: "Balance chain", whenExhausted: "wait",
  steps: [
    { id: "step-deepseek", harnessId: ID, enabled: true },
    { id: "step-codex", harnessId: "codex", enabled: true },
    { id: "step-claude", harnessId: "claude-code", enabled: true },
  ],
};
/** Codex first, so that a relay out of Codex goes to DeepSeek next (§6.4). */
const codexFirst: Chain = {
  id: "default", name: "Codex first", whenExhausted: "wait",
  steps: [
    { id: "step-codex", harnessId: "codex", enabled: true },
    { id: "step-deepseek", harnessId: ID, enabled: true },
    { id: "step-claude", harnessId: "claude-code", enabled: true },
  ],
};

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const timeout = () => { throw Object.assign(new Error("Synthetic timeout"), { code: "TIMEOUT" }); };

async function backendLog(f: Fixture): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(f.dataDir, "backend.log"), "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface Setup {
  settings?: Partial<Settings>;
  chain?: Chain;
  /** What the host says the balance is when the backend starts. Absent: the host does not list DeepSeek. */
  balance?: HarnessBalance;
  seed?: Partial<PersistedState>;
}

/** A fixture with the DeepSeek agent listed by the host (unless `balance` is absent), not yet launched. */
async function deepseekHost(options: Setup = {}): Promise<Fixture> {
  const f = h = await fixture({ settings: { readHostLog: true, ...options.settings } });
  await f.seed({ chains: [options.chain ?? chain], ...options.seed });
  if (options.balance !== undefined) {
    f.host.harnessIds = ["codex", "claude-code", "pi", ID];
    f.host.balances.set(ID, options.balance);
  }
  return f;
}

/** The turn of a DeepSeek conversation fails the way the adapter reports every failure, and the host logs the same code for it. */
function failDeepseek(f: Fixture, threadId: string, logCode = "nativeFailure") {
  const failed = f.host.status(threadId, "failed", "DeepSeek Harness failed during execution", "DeepSeek progress");
  f.host.logEntries.set(threadId, { harnessId: ID, threadId, turnId: failed.view.turn!.turnId, code: logCode });
}

async function launchWithDeepseekOrigin(f: Fixture, threadId = "ds-origin") {
  f.host.add(threadId, { harnessId: ID, task: "Continue the DeepSeek task." });
  await f.launch();
  await f.clock.advance(2_000);
}

const failureReads = (f: Fixture, since: number) => f.host.balanceReads.slice(since).map(({ harnessId, refresh }) => ({ harnessId, refresh }));

describe("W20: a DeepSeek origin that failed with a used-up balance is relayed (§7, D25)", () => {
  it("reads the balance afresh at the failure, judges it as quota, marks the pool at once and relays to the next step", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await launchWithDeepseekOrigin(f);
    // The balance ran out after the last background read; nothing else has read it since.
    f.host.balances.set(ID, SPENT);
    const reads = f.host.balanceReads.length;
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("ds-origin")?.state).toBe("grace"));

    expect(failureReads(f, reads)).toEqual([{ harnessId: ID, refresh: true }]);
    const run = f.run("ds-origin")!;
    expect(run.batons[0]).toMatchObject({ harnessId: ID, outcome: "quota", failureRule: "deepseek-balance" });
    expect(f.latest.incidents).toEqual([]);
    // One failure, one mark: the check marked the pool and the run's own mark added nothing (§12.2).
    expect(f.latest.pools[ID]).toMatchObject({ noAutoRecovery: true, tries: 1 });
    expect(f.latest.handled[`ds-origin:${f.host.threads.get("ds-origin")!.view.turn!.turnId}`]).toBeDefined();

    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("ds-origin")?.state).toBe("running"));
    // The ring starts after the origin's own step, and DeepSeek's pool is marked anyway.
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["codex"]);
    expect(f.host.requests[0]!.task).toContain("Continue the DeepSeek task.");
  });

  it("records an incident as it always did when the balance is above 0", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await launchWithDeepseekOrigin(f);
    const reads = f.host.balanceReads.length;
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.latest.incidents).toHaveLength(1));

    expect(failureReads(f, reads)).toEqual([{ harnessId: ID, refresh: true }]);
    expect(f.latest.incidents[0]).toMatchObject({ threadId: "ds-origin", harnessId: ID, kind: "other", rule: "external-log-other" });
    expect(f.run("ds-origin")).toBeUndefined();
    expect(f.latest.pools[ID]).toBeUndefined();
  });

  it("records an incident as it always did when the balance cannot be read, and the earlier reading was above 0", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await launchWithDeepseekOrigin(f);
    f.host.onBalance = timeout;
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.latest.incidents).toHaveLength(1));
    expect(f.latest.incidents[0]).toMatchObject({ kind: "other", rule: "external-log-other" });
    expect(f.run("ds-origin")).toBeUndefined();
    expect(f.latest.pools[ID]).toBeUndefined();
  });

  it("records an incident as it always did when the host answers with no balance at all", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await launchWithDeepseekOrigin(f);
    f.host.balances.delete(ID);
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.latest.incidents).toHaveLength(1));
    expect(f.latest.incidents[0]).toMatchObject({ kind: "other", rule: "external-log-other" });
    expect(f.run("ds-origin")).toBeUndefined();
  });

  it("falls back on a reading of 'used up' from the last ten minutes when the read at the failure fails", async () => {
    const f = await deepseekHost({ balance: SPENT });
    await launchWithDeepseekOrigin(f);
    expect(f.latest.pools[ID]).toMatchObject({ noAutoRecovery: true });
    f.host.onBalance = timeout;
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("ds-origin")?.state).toBe("grace"));
    expect(f.run("ds-origin")!.batons[0]).toMatchObject({ outcome: "quota", failureRule: "deepseek-balance" });
    expect(f.latest.incidents).toEqual([]);
  });

  it("does not fall back on a reading of 'used up' older than ten minutes", async () => {
    const f = await deepseekHost({ balance: SPENT });
    await launchWithDeepseekOrigin(f);
    f.host.onBalance = timeout;
    // Every background read since the first one has failed, so the last reading is eleven minutes old.
    await f.clock.advance(11 * MINUTE);
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.latest.incidents).toHaveLength(1));
    expect(f.latest.incidents[0]).toMatchObject({ kind: "other", rule: "external-log-other" });
    expect(f.run("ds-origin")).toBeUndefined();
  });

  it("marks the pool at the failure even when no relay can be made for it", async () => {
    const full = Array.from({ length: 20 }, (_, index) => ({ ...terminalRun(`held-${index}`, index), hold: true }));
    const f = await deepseekHost({ balance: FUNDED, seed: { runs: full } });
    await launchWithDeepseekOrigin(f);
    f.host.balances.set(ID, SPENT);
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.latest.incidents).toHaveLength(1));
    expect(f.latest.incidents[0]).toMatchObject({ kind: "notRelayed", rule: "runCapacity" });
    expect(f.latest.pools[ID]).toMatchObject({ noAutoRecovery: true, tries: 1 });
  });

  it("does not read the balance for another agent's failure, or when no DeepSeek turn failed", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    f.host.add("codex-origin", { harnessId: "codex", task: "Codex task." });
    f.host.add("ds-fine", { harnessId: ID, task: "A DeepSeek task that goes well." });
    await f.launch();
    await f.clock.advance(2_000);
    const reads = f.host.balanceReads.length;
    f.host.status("codex-origin", "failed", QUOTA);
    f.host.complete("ds-fine", "All done.");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("grace"));
    expect(failureReads(f, reads)).toEqual([]);
    expect(f.run("codex-origin")!.batons[0]).toMatchObject({ failureRule: "codex-usage" });
  });

  it("does not read the balance for a DeepSeek conversation that is not watched for relay (the switch is off)", async () => {
    const f = await deepseekHost({ balance: FUNDED, settings: { enabled: false } });
    await launchWithDeepseekOrigin(f);
    const reads = f.host.balanceReads.length;
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    expect(failureReads(f, reads)).toEqual([]);
    expect(f.run("ds-origin")).toBeUndefined();
  });
});

describe("W20: a DeepSeek baton that failed with a used-up balance hands the task on (§6.2, D25)", () => {
  /** A Codex origin out of quota; DeepSeek takes over (it is next in the ring), and is running. */
  async function deepseekHasTheBaton(f: Fixture) {
    f.host.add("codex-origin", { harnessId: "codex", task: "Run the long job." });
    await f.launch();
    await f.clock.advance(2_000);
    f.host.status("codex-origin", "failed", QUOTA);
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("grace"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("running"));
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual([ID]);
    return f.run("codex-origin")!.batons.at(-1)!;
  }

  it("judges the baton's failure by the balance, marks the pool and starts the next step instead of asking the user", async () => {
    const f = await deepseekHost({ balance: FUNDED, chain: codexFirst });
    const baton = await deepseekHasTheBaton(f);
    f.host.balances.set(ID, SPENT);
    const reads = f.host.balanceReads.length;
    failDeepseek(f, baton.threadId);
    await advanceUntil(f, () => f.host.requests.length === 2);

    expect(failureReads(f, reads)).toEqual([{ harnessId: ID, refresh: true }]);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual([ID, "claude-code"]);
    const run = f.run("codex-origin")!;
    expect(run.state).toBe("running");
    expect(run.batons[1]).toMatchObject({ threadId: baton.threadId, harnessId: ID, outcome: "quota", failureRule: "deepseek-balance" });
    expect(f.latest.pools[ID]).toMatchObject({ noAutoRecovery: true, tries: 1 });
  });

  it("still stops for the user when the balance is above 0, as it did", async () => {
    const f = await deepseekHost({ balance: FUNDED, chain: codexFirst });
    const baton = await deepseekHasTheBaton(f);
    failDeepseek(f, baton.threadId);
    await advanceUntil(f, () => f.run("codex-origin")?.state === "needsUser");
    expect(f.run("codex-origin")).toMatchObject({ state: "needsUser", noteCode: "batonFailed" });
    expect(f.run("codex-origin")!.batons[1]).toMatchObject({ outcome: "failed", failureRule: "external-log-other" });
    expect(f.host.requests).toHaveLength(1);
    expect(f.latest.pools[ID]).toBeUndefined();
  });

  it("still stops for the user when the balance cannot be read and no reading of 'used up' is at hand", async () => {
    const f = await deepseekHost({ balance: FUNDED, chain: codexFirst });
    const baton = await deepseekHasTheBaton(f);
    f.host.onBalance = timeout;
    failDeepseek(f, baton.threadId);
    await advanceUntil(f, () => f.run("codex-origin")?.state === "needsUser");
    expect(f.run("codex-origin")).toMatchObject({ state: "needsUser", noteCode: "batonFailed" });
  });
});

describe("W20: the balance is read every ten minutes and looked after in the pool (§9.2, §12.2, D25)", () => {
  it("marks the pool when the balance is used up, so that a relay skips DeepSeek's step without ever trying it", async () => {
    const f = await deepseekHost({ balance: SPENT, chain: codexFirst });
    f.host.add("codex-origin", { harnessId: "codex", task: "Run the long job." });
    await f.launch();
    await eventually(() => expect(f.latest.pools[ID]).toMatchObject({ noAutoRecovery: true, tries: 1, exhaustedAt: NOW }));
    await f.clock.advance(2_000);
    f.host.status("codex-origin", "failed", QUOTA);
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("grace"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("running"));
    // DeepSeek is next after Codex in this chain, and was passed over.
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["claude-code"]);
  });

  it("clears the pool when the balance is above 0 again, within ten minutes, and the step is chosen again", async () => {
    const f = await deepseekHost({ balance: SPENT, chain: codexFirst });
    await f.launch();
    await eventually(() => expect(f.latest.pools[ID]?.noAutoRecovery).toBe(true));
    f.host.balances.set(ID, FUNDED);
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    await eventually(() => expect(f.latest.pools[ID]).toBeUndefined());
    expect(Object.keys(f.latest.pools)).toEqual([]);

    f.host.add("codex-origin", { harnessId: "codex", task: "Run the long job." });
    await f.clock.advance(2_000);
    f.host.status("codex-origin", "failed", QUOTA);
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("grace"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("running"));
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual([ID]);
  });

  it("wakes a relay that was waiting for DeepSeek's balance when the pool is cleared", async () => {
    // Every step is out: Claude Code's pool is marked for hours, DeepSeek's by its balance, and Codex is the origin.
    const claudeBusy: PoolState = { version: 1, exhaustedAt: NOW, retryAt: NOW + 5 * 60 * MINUTE, tries: 1 };
    const f = await deepseekHost({ balance: SPENT, chain: codexFirst, seed: { pools: { "claude-code": claudeBusy }, poolCounter: 1 } });
    f.host.add("codex-origin", { harnessId: "codex", task: "Run the long job." });
    await f.launch();
    await f.clock.advance(2_000);
    f.host.status("codex-origin", "failed", QUOTA);
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("grace"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("codex-origin")?.state).toBe("waitingReset"));
    expect(f.host.requests).toEqual([]);

    f.host.balances.set(ID, FUNDED);
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    await advanceUntil(f, () => f.host.requests.length === 1);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual([ID]);
  });

  it("leaves a mark that is only waiting for its retry time, and every other agent's pool, alone", async () => {
    const waiting: PoolState = { version: 2, exhaustedAt: NOW - MINUTE, retryAt: NOW + 3 * 60 * MINUTE, tries: 2 };
    const billing: PoolState = { version: 3, exhaustedAt: NOW - MINUTE, retryAt: NOW - MINUTE, tries: 1, noAutoRecovery: true };
    const f = await deepseekHost({ balance: FUNDED, seed: { pools: { [ID]: waiting, "claude-code": billing }, poolCounter: 3 } });
    await f.launch();
    await f.clock.advance(3 * BALANCE_READ_INTERVAL_MS);
    expect(f.latest.pools).toEqual({ [ID]: waiting, "claude-code": billing });
    expect(f.latest.poolCounter).toBe(3);
  });

  it("reads afresh every ten minutes, with the switch on or off", async () => {
    for (const enabled of [true, false]) {
      const f = await deepseekHost({ balance: FUNDED, settings: { enabled } });
      await f.launch();
      expect(f.host.balanceReads.map(({ refresh }) => refresh)).toEqual([true]);
      await f.clock.advance(BALANCE_READ_INTERVAL_MS);
      await f.clock.advance(BALANCE_READ_INTERVAL_MS);
      expect(f.host.balanceReads.map(({ harnessId, refresh }) => [harnessId, refresh])).toEqual(Array(3).fill([ID, true]));
      expect(f.host.balanceReads.map(({ at }) => at - NOW)).toEqual([0, BALANCE_READ_INTERVAL_MS, 2 * BALANCE_READ_INTERVAL_MS]);
      await f.cleanup();
      h = undefined;
    }
  });

  it("marks the pool with the switch off too", async () => {
    const f = await deepseekHost({ balance: SPENT, settings: { enabled: false } });
    await f.launch();
    await eventually(() => expect(f.latest.pools[ID]).toMatchObject({ noAutoRecovery: true }));
  });

  it("does not read while the host cannot be reached, and reads again as soon as it can", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await f.launch();
    expect(f.host.balanceReads).toHaveLength(1);
    f.host.health = "hostUnreachable";
    await f.clock.advance(3 * BALANCE_READ_INTERVAL_MS);
    expect(f.host.balanceReads).toHaveLength(1);
    f.host.health = "ok";
    await f.clock.advance(31_000);
    await eventually(() => expect(f.host.balanceReads.length).toBeGreaterThan(1));
  });

  it("asks a host that does not have DeepSeek, and says nothing of the refusal", async () => {
    const f = await deepseekHost();
    await f.launch();
    expect(f.host.balanceReads.map(({ harnessId }) => harnessId)).toEqual([ID]);
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    expect(f.host.balanceReads).toHaveLength(2);
    expect(f.latest.pools).toEqual({});
    expect((await backendLog(f)).filter(({ taskName }) => String(taskName).startsWith("deepseekBalance"))).toEqual([]);
    expect((await f.ok(RPC.stateGet)).harnesses.every((item) => item.balance === undefined)).toBe(true);
  });

  it("starts afresh when the host restarts: the old reading goes at once and the new host is read", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await f.launch();
    expect((await f.ok(RPC.stateGet)).harnesses.find((item) => item.id === ID)?.balance).toEqual({ ...FUNDED, at: NOW });

    f.host.generation = "second-generation";
    f.host.balances.set(ID, { amount: 3, currency: "USD" });
    await f.clock.advance(31_000);
    await eventually(async () => {
      const balance = (await f.ok(RPC.stateGet)).harnesses.find((item) => item.id === ID)?.balance;
      expect(balance).toMatchObject({ amount: 3, currency: "USD" });
      expect(balance!.at).toBeGreaterThan(NOW);
    });

    f.host.generation = "third-generation";
    f.host.onBalance = timeout;
    await f.clock.advance(31_000);
    // Nothing is carried over from the generation that has gone, and the read of the new one failed.
    await eventually(async () => expect((await f.ok(RPC.stateGet)).harnesses.find((item) => item.id === ID)?.balance).toBeUndefined());
  });

  it("reports what changed in the log, once each, and never an amount", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await f.launch();
    const names = async () => (await backendLog(f)).map(({ taskName }) => taskName).filter((name) => String(name).startsWith("deepseekBalance"));
    expect(await names()).toEqual([]);

    f.host.balances.set(ID, SPENT);
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    f.host.onBalance = timeout;
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    delete f.host.onBalance;
    f.host.balances.set(ID, { amount: 1234.56, currency: "CNY" });
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    await eventually(async () => expect(await names()).toEqual([
      "deepseekBalanceExhausted", "deepseekBalanceUnreadable", "deepseekBalanceRecovered",
    ]));
    const raw = await readFile(path.join(f.dataDir, "backend.log"), "utf8");
    for (const secret of ["12.34", "1234", "CNY", "amount", "balance\""]) expect(raw).not.toContain(secret);
  });
});

describe("W20: the page's catalog carries the last reading on DeepSeek's entry (§13)", () => {
  it("shows amount, currency and the time it was read, on DeepSeek only, and nothing else of the host's reply", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await f.launch();
    const snapshot = await f.ok(RPC.stateGet);
    expect(snapshot.harnesses.map(({ id, balance }) => [id, balance])).toEqual([
      ["codex", undefined], ["claude-code", undefined], ["pi", undefined], [ID, { amount: 12.34, currency: "CNY", at: NOW }],
    ]);
    expect(Object.keys(snapshot.harnesses.find((item) => item.id === ID)!.balance!).sort()).toEqual(["amount", "at", "currency"]);
    // The entry is still what the catalog made it: the reading is on top of it.
    expect(snapshot.harnesses.find((item) => item.id === ID)).toMatchObject({ id: ID, available: true, quotaDetectable: false });
  });

  it("shows a balance that is used up as it is, and none while it cannot be read", async () => {
    const f = await deepseekHost({ balance: SPENT });
    await f.launch();
    expect((await f.ok(RPC.stateGet)).harnesses.find((item) => item.id === ID)?.balance).toEqual({ ...SPENT, at: NOW });

    const g = await deepseekHost({ balance: FUNDED });
    g.host.onBalance = timeout;
    await g.launch();
    expect((await g.ok(RPC.stateGet)).harnesses.find((item) => item.id === ID)?.balance).toBeUndefined();
  });

  it("keeps the reading out of state.json", async () => {
    const f = await deepseekHost({ balance: SPENT });
    await f.launch();
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    await eventually(() => expect(f.latest.pools[ID]).toBeDefined());
    const saved = await readFile(path.join(f.dataDir, "state.json"), "utf8");
    for (const word of ["\"amount\"", "\"currency\"", "\"balance\"", "CNY"]) expect(saved).not.toContain(word);
  });
});

/** Exact copy of test.8 (9ad68fa) strict `state.json` schema validator from `src/node/store.ts` (the file is the same as in test.7). */
function matchesTest8StateSchema(value: unknown): boolean {
  type Check = (v: unknown) => boolean;
  const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const codeUnits = (max: number): Check => (v) => typeof v === "string" && v.length <= max;
  const characters = (max: number): Check => (v) => typeof v === "string" && (
    v.length <= max || (v.length <= 2 * max && [...v].length <= max)
  );
  const isTitle = codeUnits(MAX_PERSISTED_TITLE_CODE_UNITS);
  const isCwd: Check = (v) => typeof v === "string" && Buffer.byteLength(v) <= MAX_PERSISTED_CWD_BYTES;
  const isId = characters(MAX_PERSISTED_ID_CHARS);
  const isRuleOrCode = characters(MAX_PERSISTED_RULE_OR_CODE_CHARS);
  const isBoolean: Check = (v) => typeof v === "boolean";
  const isNumber: Check = (v) => typeof v === "number" && Number.isFinite(v);
  const isCount: Check = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const isVersionOne: Check = (v) => v === 1;
  const oneOf = (...values: string[]): Check => (v) => typeof v === "string" && values.includes(v);
  const arrayOf = (check: Check): Check => (v) => Array.isArray(v) && v.every(check);
  const recordOf = (checkKey: (key: string) => boolean, checkValue: Check): Check => (v) =>
    isRecord(v) && Object.entries(v).every(([key, member]) => checkKey(key) && checkValue(member));
  const isHandledKey = (key: string): boolean => {
    if (key.length > 4 * MAX_PERSISTED_ID_CHARS + 1) return false;
    const chars = [...key];
    const separator = chars.indexOf(":", Math.max(1, chars.length - MAX_PERSISTED_ID_CHARS - 1));
    return separator !== -1 && separator <= MAX_PERSISTED_ID_CHARS && separator < chars.length - 1;
  };
  const objectWith = (required: Record<string, Check>, optional: Record<string, Check> = {}): Check => (v) =>
    isRecord(v)
    && Object.entries(required).every(([key, check]) => Object.hasOwn(v, key) && check(v[key]))
    && Object.entries(v).every(([key, member]) =>
      Object.hasOwn(required, key) || (Object.hasOwn(optional, key) && optional[key]!(member)));
  const isStep = objectWith(
    { id: isId, harnessId: isId, enabled: isBoolean },
    { modelId: isId, thinkingOptionId: isId, pool: isId },
  );
  const isChain = objectWith({
    id: characters(MAX_CHAIN_ID_LENGTH), name: codeUnits(MAX_CHAIN_NAME_CODE_UNITS),
    steps: arrayOf(isStep), whenExhausted: oneOf("wait", "stop"),
  });
  const isAttempt = objectWith(
    {
      n: isCount, stepId: isId, harnessId: isId, pool: isId, poolVersionSeen: isCount,
      packageHash: isId, requestId: isId, hostGeneration: isId,
      outcome: oneOf("pending", "notSent", "accepted", "rejected", "unclear", "emptySession"),
    },
    {
      modelId: isId, thinkingOptionId: isId, sentAt: isNumber, threadId: isId, errorCode: isRuleOrCode,
      effectiveModelId: isId, confirmationRead: oneOf("empty", "missingTurnId"),
    },
  );
  const isBaton = objectWith(
    {
      threadId: isId, attemptN: (v) => v === null || isCount(v), harnessId: isId,
      pool: isId, watchedTurnId: isId, startedAt: isNumber,
    },
    {
      modelId: isId, endedAt: isNumber, failureRule: isRuleOrCode,
      outcome: oneOf("quota", "completed", "interrupted", "failed", "lost"),
    },
  );
  const isPositiveCount: Check = (v) => isCount(v) && (v as number) >= 1;
  const isGroupLabel = codeUnits(MAX_GROUP_LABEL_CODE_UNITS);
  const isRunGroup = objectWith(
    { roomId: isId, memberId: isId, roomTitle: isGroupLabel, displayName: isGroupLabel },
    { redeliverFrom: isPositiveCount, seatedThreadId: validThreadId, seatedAt: isNumber },
  );
  const isRun = objectWith(
    {
      id: isId, origin: objectWith({ threadId: isId, title: isTitle, harnessId: isId, failedTurnId: isId }),
      cwd: isCwd, cwdReal: isCwd, cwdId: objectWith({ dev: isNumber, ino: isNumber }),
      chain: isChain, maxHops: isCount, batons: arrayOf(isBaton), attempts: arrayOf(isAttempt), cycle: isCount,
      usedSteps: arrayOf(isId), deadSteps: arrayOf(isId), sendRevoked: isBoolean, hold: isBoolean,
      state: oneOf("grace", "asking", "packing", "queued", "starting", "confirming", "running", "waitingReset", "done", "stopped", "needsUser"),
      stateSince: isNumber, createdAt: isNumber, updatedAt: isNumber,
    },
    {
      selected: objectWith({ stepId: isId, packageHash: isId }),
      chosenStepId: isId,
      graceUntil: isNumber, askReminderAt: isNumber, retryAt: isNumber, deadlineAt: isNumber,
      note: characters(MAX_PERSISTED_NOTE_CHARS), noteCode: isRuleOrCode,
      originActiveAt: isNumber, parentThreadId: validThreadId, group: isRunGroup,
    },
  );
  const isPool = objectWith(
    { version: isCount, exhaustedAt: isNumber, retryAt: isNumber, tries: isCount },
    { noAutoRecovery: isBoolean },
  );
  const isIncidentGroup = objectWith({}, {
    room: codeUnits(MAX_GROUP_LABEL_CODE_UNITS),
    member: codeUnits(MAX_GROUP_LABEL_CODE_UNITS),
  });
  const isIncident = objectWith(
    {
      id: isId, threadId: isId, title: isTitle, harnessId: isId, turnId: isId, at: isNumber,
      kind: oneOf("other", "unknown", "notRelayed"), rule: isRuleOrCode,
    },
    { group: isIncidentGroup, handedOffTo: isId },
  );
  const isState = objectWith({
    version: isVersionOne, revision: isCount, chains: arrayOf(isChain), runs: arrayOf(isRun),
    pools: recordOf(isId, isPool), poolCounter: isCount, handled: recordOf(isHandledKey, isNumber),
    incidents: arrayOf(isIncident),
  });
  return isState(value);
}

describe("W20: what the relay writes to disk stays readable by test.8 (9ad68fa), the version before this one (§16)", () => {
  it("writes a state.json that test.8's strict validation and its store accept, with the new rule only as a name", async () => {
    const f = await deepseekHost({ balance: FUNDED });
    await launchWithDeepseekOrigin(f);
    f.host.balances.set(ID, SPENT);
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("ds-origin")?.state).toBe("grace"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("ds-origin")?.state).toBe("running"));
    // The relay goes on to a second step and the baton fails again, so that both the origin's and a baton's rule are on disk.
    const baton = f.run("ds-origin")!.batons.at(-1)!;
    f.host.status(baton.threadId, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2);

    const saved = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8")) as PersistedState;
    expect(matchesTest8StateSchema(saved)).toBe(true);
    expect(saved.runs[0]!.batons.slice(0, 2).map(({ failureRule }) => failureRule)).toEqual(["deepseek-balance", "codex-usage"]);
    expect(saved.pools[ID]).toMatchObject({ noAutoRecovery: true });
    expect(Object.keys(saved.pools[ID]!).sort()).toEqual(["exhaustedAt", "noAutoRecovery", "retryAt", "tries", "version"]);
    expect(Object.keys(saved).sort()).toEqual(["chains", "handled", "incidents", "poolCounter", "pools", "revision", "runs", "version"]);
    // The store of this version reads it as the store of the last one would, and nothing else is in the folder but links.json (W26) and the log.
    expect((await createStore(f.dataDir).readState()).runs).toHaveLength(1);
    let files: string[] = [];
    await eventually(() => {
      files = readdirSync(f.dataDir);
      expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);
    });
    expect(files.filter((name) => name !== "state.json" && name !== "links.json")).toEqual(
      files.filter((name) => name.startsWith("backend.log")),
    );
  });

  it("never puts the new rule in an incident, because it only ever gives quota", async () => {
    // A used-up balance gives no incident at all; the same turn with the balance above 0 gives the old one.
    const f = await deepseekHost({ balance: FUNDED });
    await launchWithDeepseekOrigin(f);
    failDeepseek(f, "ds-origin");
    await f.clock.advance(20_000);
    await eventually(() => expect(f.latest.incidents).toHaveLength(1));
    expect(f.latest.incidents.map(({ rule }) => rule)).not.toContain("deepseek-balance");
    expect(matchesTest8StateSchema(JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8")))).toBe(true);
  });

  it("writes nothing of the balance to the log or to disk: no amount, no currency, no token", async () => {
    const f = await deepseekHost({ balance: { amount: 4321.09, currency: "EUR" } });
    await launchWithDeepseekOrigin(f);
    f.host.balances.set(ID, SPENT);
    failDeepseek(f, "ds-origin");
    await advanceUntil(f, () => f.run("ds-origin")?.state === "running");
    await f.clock.advance(BALANCE_READ_INTERVAL_MS);
    const files = (await readdir(f.dataDir)).filter((name) => name === "state.json" || name.startsWith("backend.log"));
    for (const name of files) {
      const text = await readFile(path.join(f.dataDir, name), "utf8");
      for (const secret of ["4321", "EUR", "amount\"", "currency\"", "balanceExhausted"]) expect(text).not.toContain(secret);
    }
  });
});
