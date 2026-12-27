import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarnessCatalog } from "../../src/backend/catalog.js";
import { registerRpc, rpcError, summarizeRun } from "../../src/backend/rpc.js";
import type { RpcRuntime } from "../../src/backend/rpc.js";
import { Scheduler } from "../../src/backend/scheduler.js";
import { HARNESS_REFRESH_INTERVAL_MS, MAX_RPC_RETURN_BYTES, RPC_HANDLER_TIMEOUT_MS } from "../../src/core/limits.js";
import type { Chain, PersistedState, RelayRun, Settings } from "../../src/core/model.js";
import type { Clock, HarnessInspection } from "../../src/core/ports.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { Health, RpcParams, RpcMethod, RpcReturns } from "../../src/core/rpc.js";
import { createEmptyThreadLinks } from "../../src/web/thread-links.js";

const clock: Clock = {
  now: () => Date.now(),
  setTimeout(task, delay) {
    const timer = setTimeout(task, delay);
    return () => clearTimeout(timer);
  },
};

const defaultChain: Chain = { id: "default", name: "", steps: [], whenExhausted: "wait" };
const chain: Chain = {
  id: "backup", name: "Backup", whenExhausted: "stop",
  steps: [{ id: "backup-step", harnessId: "codex", modelId: "standard", enabled: true }],
};
const baseSettings: Settings = {
  enabled: false, defaultChainId: "default", chainByThread: {}, chainByHarness: {},
  excludeThreads: [], excludeFolders: [], graceMs: 90_000, maxHops: 6,
  maxConcurrentStarts: 1, keepAwake: "watching", readHostLog: true, relayChildren: true, groupMembers: "relay",
  askBeforeRelay: false, glass: true, accent: "ink", threadLinksRevision: "",
};

function runtimeFixture() {
  let health: Health = "ok";
  let settingsRevision = 1;
  let settings = structuredClone(baseSettings);
  let state: PersistedState = {
    version: 1, revision: 5, chains: [defaultChain, chain], runs: [], pools: {
      pi: { version: 2, exhaustedAt: 1, tries: 1, retryAt: 100 },
    }, poolCounter: 2, handled: {}, incidents: [],
  };
  let transactions = Promise.resolve();
  const handlers = new Map<string, (params: unknown) => unknown>();
  const runtime: RpcRuntime = {
    clock,
    getState: () => state,
    getSettings: () => settings,
    getSettingsRevision: () => settingsRevision,
    getHealth: () => ({ health, heartbeatAt: 10, lastScanAt: 11, monitoring: settings.enabled }),
    getWatching: () => ({
      count: 1, lastScanAt: 11, lastSweepAt: 12, atCapacity: true, reconciling: false, hostLog: "ok", lagMs: [],
      threads: [{ threadId: "origin", harnessId: "pi", title: "Synthetic title", cwd: "/workspace", excluded: false, topLevel: true, running: true }],
    }),
    getHarnesses: () => ({ harnessesAt: 0, harnesses: [] }),
    getHarnessIcons: () => ({ version: "000000000000", icons: {} }),
    chainDeleted: vi.fn(),
    getThreadLinks: vi.fn(createEmptyThreadLinks),
    transact(task) {
      const queued = transactions.then(task);
      transactions = queued.then(() => undefined, () => undefined);
      return queued;
    },
    async writeState(next) {
      state = { ...next, revision: next.revision + 1 };
      return state;
    },
    async writeSettings(next) {
      settings = next;
      settingsRevision++;
    },
    async updateRun(id) {
      const run = state.runs.find((candidate) => candidate.id === id);
      return run ? { ok: summarizeRun(run) } : rpcError("NOT_FOUND", "en");
    },
    answerRun: vi.fn(async (id: string) => {
      const run = state.runs.find((candidate) => candidate.id === id);
      return run ? { ok: summarizeRun(run, state.pools, clock.now()) } : rpcError("NOT_FOUND", "en");
    }),
    poolsChanged: vi.fn(),
    refreshHarnesses: vi.fn(),
    dryRunStart: vi.fn(() => ({ ok: { jobId: "synthetic-job" } })),
    dryRunGet: vi.fn(() => ({ ok: { status: "expired" as const } })),
    simulateFailure: vi.fn(async () => ({ ok: { runId: "synthetic-run" } })),
    language: () => "en",
    reportLanguage: vi.fn(async () => {}),
  };
  registerRpc({ handle(method, handler) { handlers.set(method, handler); } }, runtime);
  return {
    invoke<M extends RpcMethod>(method: M, params?: RpcParams[M]): Promise<RpcReturns[M]> {
      return Promise.resolve(handlers.get(method)!(params)) as Promise<RpcReturns[M]>;
    },
    setHealth(next: Health) { health = next; },
    get commands() { return [...handlers.keys()]; },
    get state() { return state; },
    runtime,
  };
}

function run(id: string, hold = false): RelayRun {
  return {
    id, origin: { threadId: id, title: "synthetic", harnessId: "pi", failedTurnId: "turn" },
    cwd: "/workspace", cwdReal: "/workspace", cwdId: { dev: 1, ino: 1 },
    chain, maxHops: 6, batons: [], attempts: [{
      n: 1, stepId: "backup-step", harnessId: "codex", outcome: "unclear", sentAt: 50,
      pool: "codex", poolVersionSeen: 0, packageHash: "hash", requestId: "request", hostGeneration: "generation",
    }],
    cycle: 1, usedSteps: [], deadSteps: [], sendRevoked: false, hold,
    state: "needsUser", stateSince: 70, noteCode: "startUnclear", createdAt: 1, updatedAt: hold ? 1 : 70,
  };
}

afterEach(() => vi.useRealTimers());

describe("W6 RPC", () => {
  it("registers all calls and gates them by health", async () => {
    const { invoke, setHealth, commands, runtime } = runtimeFixture();
    expect(commands.sort()).toEqual(Object.values(RPC_METHODS).sort());
    setHealth("loading");
    expect(await invoke("state.get")).toMatchObject({ ok: {
      health: "loading", chains: [], harnesses: [], watching: { threads: [] }, incidents: [], runs: [], pools: {},
    } });
    expect(await invoke("health.get")).toMatchObject({ ok: { monitoring: false } });
    expect(await invoke("threadLinks.get")).toMatchObject({ error: { code: "LOADING" } });
    expect(await invoke("dryRun.start", { threadId: "origin" })).toMatchObject({ error: { code: "LOADING" } });
    expect(await invoke("dev.simulateFailure", { threadId: "origin" })).toMatchObject({ error: { code: "LOADING" } });
    // W28: a report that comes while the backend is starting is refused, and the interface reports again later.
    expect(await invoke("ui.language", { language: "zh" })).toMatchObject({ error: { code: "LOADING" } });
    expect(runtime.reportLanguage).not.toHaveBeenCalled();

    for (const health of ["faulted", "stateUnreadable"] as const) {
      setHealth(health);
      expect(await invoke("threadLinks.get")).toHaveProperty("ok");
      expect(await invoke("dryRun.get", { jobId: "synthetic-job" })).toEqual({ ok: { status: "expired" } });
      expect(await invoke("ui.language", { language: "zh" })).toEqual({ ok: {} });
      expect(await invoke("harnesses.refresh")).toMatchObject({ error: { code: "FROZEN" } });
      expect(await invoke("dev.simulateFailure", { threadId: "origin" })).toMatchObject({ error: { code: "FROZEN" } });
      expect(await invoke("settings.update", { patch: { glass: false }, expectSettingsRevision: 1 }))
        .toMatchObject({ error: { code: "FROZEN" } });
    }
    expect(runtime.refreshHarnesses).not.toHaveBeenCalled();
    expect(runtime.dryRunStart).not.toHaveBeenCalled();
    expect(runtime.simulateFailure).not.toHaveBeenCalled();
  });

  it("validates simulated failure parameters and applies the 3-second RPC deadline", async () => {
    vi.useFakeTimers();
    const { invoke, runtime } = runtimeFixture();
    const params = { threadId: "origin" };
    expect(await invoke("dev.simulateFailure", { threadId: "" })).toMatchObject({ error: { code: "INVALID" } });
    expect(runtime.simulateFailure).not.toHaveBeenCalled();
    expect(await invoke("dev.simulateFailure", params)).toEqual({ ok: { runId: "synthetic-run" } });
    expect(runtime.simulateFailure).toHaveBeenCalledExactlyOnceWith("origin", expect.any(AbortSignal));

    let finish!: (value: RpcReturns["dev.simulateFailure"]) => void;
    let observedSignal: AbortSignal | undefined;
    const result = new Promise<RpcReturns["dev.simulateFailure"]>((resolve) => { finish = resolve; });
    runtime.simulateFailure = (_threadId, signal) => {
      observedSignal = signal;
      return result;
    };
    const pending = invoke("dev.simulateFailure", params);
    expect(observedSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(RPC_HANDLER_TIMEOUT_MS);
    expect(await pending).toMatchObject({ error: { code: "TIMEOUT" } });
    expect(observedSignal?.aborted).toBe(true);
    finish({ ok: { runId: "late-run" } });
  });

  // W9 rewrite: this test used to accept `deadline: null` as "clear the deadline". The setting is retired (I23),
  // so any patch that carries a deadline, null included, is INVALID and changes nothing.
  it("commits only a current settings write, refuses the retired deadline, and reserves link revision", async () => {
    const { invoke } = runtimeFixture();
    // `deadline` is no longer in the patch type, so these patches are built without the type checker.
    expect(await invoke("settings.update", { patch: JSON.parse('{"enabled":true,"deadline":null}'), expectSettingsRevision: 1 }))
      .toMatchObject({ error: { code: "INVALID" } });
    expect(await invoke("settings.update", { patch: JSON.parse('{"deadline":"12:30"}'), expectSettingsRevision: 1 }))
      .toMatchObject({ error: { code: "INVALID" } });
    expect(await invoke("state.get")).toMatchObject({ ok: { settingsRevision: 1, settings: { enabled: false } } });
    const [accepted, stale] = await Promise.all([
      invoke("settings.update", { patch: { enabled: true }, expectSettingsRevision: 1 }),
      invoke("threads.exclude", { threadId: "origin", excluded: true, expectSettingsRevision: 1 }),
    ]);
    expect(accepted).toMatchObject({ ok: { settingsRevision: 2, settings: { enabled: true, excludeThreads: [] } } });
    expect(accepted).not.toHaveProperty("ok.settings.deadline");
    expect(stale).toMatchObject({ error: { code: "STALE" } });
    expect(await invoke("settings.update", { patch: { relayChildren: JSON.parse('"false"') }, expectSettingsRevision: 2 }))
      .toMatchObject({ error: { code: "INVALID" } });
    const patch = JSON.parse('{"threadLinksRevision":"fake"}');
    expect(await invoke("settings.update", { patch, expectSettingsRevision: 2 })).toMatchObject({ error: { code: "INVALID" } });
    expect(await invoke("health.get")).toMatchObject({ ok: { monitoring: true } });
    expect(await invoke("threads.setChain", { threadId: "origin", chainId: "backup", expectSettingsRevision: 2 })).toHaveProperty("ok");
    expect(await invoke("state.get")).toMatchObject({ ok: { watching: {
      atCapacity: true, threads: [{ chainId: "backup", chainSource: "thread", next: { kind: "step", harnessId: "codex", modelId: "standard" } }],
    } } });
    expect(await invoke("threads.setChain", { threadId: "origin", chainId: null, expectSettingsRevision: 3 })).toHaveProperty("ok");
  });

  it("validates chains, protects the default, and checks pool versions", async () => {
    const { invoke, runtime } = runtimeFixture();
    expect(await invoke("chains.delete", { id: "default", expectRevision: 5 })).toMatchObject({ error: { code: "CONFLICT" } });
    expect(await invoke("chains.save", { chain: { ...chain, steps: [chain.steps[0]!, chain.steps[0]!] }, expectRevision: 5 }))
      .toMatchObject({ error: { code: "INVALID" } });
    expect(await invoke("chains.save", { chain: { ...chain, name: "x".repeat(81) }, expectRevision: 5 }))
      .toMatchObject({ error: { code: "TOO_LARGE" } });
    expect(await invoke("chains.save", { chain: { ...chain, name: "Replacement" }, expectRevision: 5 }))
      .toMatchObject({ ok: { revision: 6, chains: [defaultChain, { id: "backup", name: "Replacement" }] } });
    expect(await invoke("chains.delete", { id: "backup", expectRevision: 5 })).toMatchObject({ error: { code: "STALE" } });
    expect(await invoke("chains.delete", { id: "backup", expectRevision: 6 })).toMatchObject({ ok: { revision: 7, chains: [defaultChain] } });
    expect(await invoke("settings.update", { patch: { enabled: true }, expectSettingsRevision: 1 })).toMatchObject({ error: { code: "INVALID" } });
    expect(await invoke("pools.clear", { pool: "pi", expectVersion: 1 })).toMatchObject({ error: { code: "STALE" } });
    expect(await invoke("pools.clear", { pool: "pi", expectVersion: 2 })).toEqual({ ok: { pools: {} } });
    expect(runtime.poolsChanged).toHaveBeenCalledOnce();
  });

  it("times out internally and allows only one eventual commit", async () => {
    vi.useFakeTimers();
    const { invoke, runtime } = runtimeFixture();
    const save = runtime.writeSettings;
    let unblock!: () => void;
    const hold = new Promise<void>((resolve) => { unblock = resolve; });
    runtime.writeSettings = vi.fn(async (settings) => { await hold; await save(settings); });
    const first = invoke("settings.update", { patch: { glass: false }, expectSettingsRevision: 1 });
    await vi.advanceTimersByTimeAsync(RPC_HANDLER_TIMEOUT_MS);
    expect(await first).toMatchObject({ error: { code: "TIMEOUT" } });
    expect(await invoke("state.get")).toMatchObject({ ok: { settingsRevision: 1, settings: { glass: true } } });
    const retry = invoke("settings.update", { patch: { accent: "blue" }, expectSettingsRevision: 1 });
    unblock();
    expect(await retry).toMatchObject({ error: { code: "STALE" } });
    expect(await invoke("state.get")).toMatchObject({ ok: { settingsRevision: 2, settings: { glass: false, accent: "ink" } } });
    expect(runtime.writeSettings).toHaveBeenCalledOnce();
  });

  it("truncates optional rows to the byte budget and retains the oldest held run", async () => {
    const { invoke, runtime, state } = runtimeFixture();
    state.runs = [run("held", true), ...Array.from({ length: 300 }, (_, index) => run(`history-${index}`))];
    const watching = runtime.getWatching();
    runtime.getWatching = () => ({
      ...watching, count: 200,
      threads: Array.from({ length: 200 }, (_, index) => ({
        threadId: `thread-${index}`, title: '"'.repeat(200), harnessId: "pi", cwd: '/' + '"'.repeat(4_095),
        excluded: false, topLevel: true, running: true,
      })),
    });
    const result = await invoke("state.get");
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MAX_RPC_RETURN_BYTES);
    expect(result).toMatchObject({ ok: { runs: [expect.objectContaining({
      id: "held", hold: true, chainId: "backup", attempts: [expect.objectContaining({ sentAt: 50 })], noteCode: "startUnclear",
    }), ...Array.from({ length: 50 }, () => expect.objectContaining({ hold: false }))] } });
    expect(await invoke("runs.release", { runId: "held" })).toHaveProperty("ok.id", "held");
  });
  it("keeps release controls when full protected histories alone exceed the reply limit", async () => {
    const { invoke, state } = runtimeFixture();
    const longId = "😀".repeat(128);
    state.runs = Array.from({ length: 20 }, (_, index) => {
      const held = run(`held-${index}`, true);
      held.attempts = Array.from({ length: 40 }, (_, attempt) => ({
        ...held.attempts[0]!, n: attempt + 1, threadId: longId, harnessId: longId, modelId: longId,
      }));
      return held;
    });
    const result = await invoke("state.get");
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MAX_RPC_RETURN_BYTES);
    expect("ok" in result && result.ok.runs.map(({ id }) => id)).toEqual(state.runs.map(({ id }) => id));
    expect(state.runs.every(({ attempts }) => attempts.length === 40)).toBe(true);
  });

  it("validates runs.answer parameters, gates health, and returns asking options in state.get (W13)", async () => {
    const { invoke, setHealth, runtime, state } = runtimeFixture();
    const askingRun: RelayRun = {
      ...run("ask-1"),
      state: "asking",
      askReminderAt: 600_000,
    };
    state.runs = [askingRun];
    setHealth("loading");
    expect(await invoke("runs.answer", { runId: "ask-1", choice: { kind: "plan" } })).toMatchObject({ error: { code: "LOADING" } });
    setHealth("faulted");
    expect(await invoke("runs.answer", { runId: "ask-1", choice: { kind: "plan" } })).toMatchObject({ error: { code: "FROZEN" } });
    setHealth("ok");
    expect(await invoke("state.get")).toMatchObject({
      ok: {
        runs: [expect.objectContaining({
          id: "ask-1",
          state: "asking",
          asking: {
            plannedStepId: "backup-step",
            askReminderAt: 600_000,
            options: [expect.objectContaining({ stepId: "backup-step", harnessId: "codex", available: true })],
          },
        })],
      },
    });
    for (const bad of [
      null,
      {},
      { runId: "ask-1" },
      { runId: "ask-1", choice: { kind: "unknown" } },
      { runId: "ask-1", choice: { kind: "plan", stepId: "backup-step" } },
      { runId: "ask-1", choice: { kind: "step" } },
      { runId: "ask-1", choice: { kind: "step", stepId: "" } },
      { runId: "ask-1", choice: { kind: "decline", extra: true } },
    ]) {
      expect(await invoke("runs.answer", bad as never)).toMatchObject({ error: { code: "INVALID" } });
    }
    expect(await invoke("runs.answer", { runId: "ask-1", choice: { kind: "plan" } })).toMatchObject({ ok: { id: "ask-1" } });
    expect(runtime.answerRun).toHaveBeenCalledWith("ask-1", { kind: "plan" });
    expect(await invoke("runs.answer", { runId: "ask-1", choice: { kind: "step", stepId: "backup-step" } })).toMatchObject({ ok: { id: "ask-1" } });
    expect(runtime.answerRun).toHaveBeenCalledWith("ask-1", { kind: "step", stepId: "backup-step" });
    expect(await invoke("runs.answer", { runId: "missing", choice: { kind: "decline" } })).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

});

it("refreshes the ordinary model catalog at priority seven and on request", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const ref = { id: "ordinary" };
  const inspection: HarnessInspection = {
    harnessId: "codex", inspection: { status: "ready", catalog: {
      defaultModel: ref, defaultThinkingOptionId: "low",
      thinkingOptions: [{ id: "low", label: "Low" }],
      models: [
        { ref, label: "Ordinary", fastModel: { ...ref, serviceTier: "ultrafast" } },
        { ref: { id: "fast-only", serviceTier: "ultrafast" }, label: "Fast" },
      ],
    } },
  };
  const listHarnesses = vi.fn(async () => ({ harnesses: ["codex"] }));
  const inspectHarness = vi.fn(async (): Promise<HarnessInspection> => inspection);
  const scheduler = new Scheduler(clock);
  const schedule = vi.spyOn(scheduler, "read");
  const catalog = createHarnessCatalog({
    clock, scheduler, api: { listHarnesses, inspectHarness }, canRefresh: () => true,
    describe: async (id) => ({ id, name: "Host Codex" }),
  });
  catalog.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(catalog.snapshot()).toMatchObject({ harnessesAt: 10_000, harnesses: [{
    id: "codex", name: "Host Codex", available: true, quotaDetectable: true, permissionNote: "fullAccess",
    defaultModelId: "ordinary", defaultThinkingOptionId: "low", models: [{ id: "ordinary", thinking: ["low"] }],
  }] });
  expect(schedule.mock.calls.every(([priority]) => priority === 7)).toBe(true);
  await vi.advanceTimersByTimeAsync(HARNESS_REFRESH_INTERVAL_MS);
  expect(listHarnesses).toHaveBeenCalledTimes(2);
  catalog.refresh(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(inspectHarness).toHaveBeenLastCalledWith("codex", { refresh: true });
  catalog.stop();
  await vi.advanceTimersByTimeAsync(HARNESS_REFRESH_INTERVAL_MS);
  expect(listHarnesses).toHaveBeenCalledTimes(3);
});

it("does not publish an inspection that finished after the host generation changed", async () => {
  vi.useFakeTimers();
  let generation = "first";
  let finish!: (inspection: HarnessInspection) => void;
  const pending = new Promise<HarnessInspection>((resolve) => { finish = resolve; });
  const listHarnesses = vi.fn(async () => ({ harnesses: generation === "first" ? ["codex"] : [] }));
  const inspectHarness = vi.fn(() => pending);
  const catalog = createHarnessCatalog({
    clock, scheduler: new Scheduler(clock), api: { listHarnesses, inspectHarness }, canRefresh: () => true,
    generation: () => generation, describe: async () => null,
  });
  catalog.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(inspectHarness).toHaveBeenCalledOnce();

  generation = "second";
  catalog.refresh();
  finish({ harnessId: "codex", inspection: { status: "ready", catalog: { models: [], thinkingOptions: [] } } });
  await vi.advanceTimersByTimeAsync(0);
  expect(listHarnesses).toHaveBeenCalledTimes(2);
  expect(catalog.snapshot().harnesses).toEqual([]);
  catalog.stop();
});

it("marks Antigravity as quotaDetectable in the harness catalog", async () => {
  vi.useFakeTimers();
  const listHarnesses = vi.fn(async () => ({ harnesses: ["antigravity", "deepseek-harness"] }));
  const inspectHarness = vi.fn(async (harnessId: string): Promise<HarnessInspection> => ({
    harnessId,
    inspection: { status: "ready", catalog: { models: [], thinkingOptions: [] } },
  }));
  const catalog = createHarnessCatalog({
    clock, scheduler: new Scheduler(clock), api: { listHarnesses, inspectHarness }, canRefresh: () => true,
    describe: async () => null,
  });
  catalog.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(catalog.snapshot().harnesses).toEqual([
    expect.objectContaining({ id: "antigravity", name: "Antigravity", available: true, permissionNote: "fullAccess", quotaDetectable: true }),
    expect.objectContaining({ id: "deepseek-harness", name: "DeepSeek Harness", available: true, permissionNote: "fullAccess", quotaDetectable: false }),
  ]);
  catalog.stop();
});
