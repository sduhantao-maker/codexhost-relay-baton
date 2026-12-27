import { afterEach, expect, it } from "vitest";
import { RPC_HANDLER_TIMEOUT_MS } from "../../src/core/limits.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { createStore } from "../../src/node/store.js";
import { deferred, fixture, NOW, WORK } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

const target = { threadId: "origin" };

it.each(["completed", "failed", "interrupted"] as const)(
  "relays a turn marked %s through the ordinary pipeline with one atomic simulated claim and no quota marking",
  async (status) => {
    h = await fixture({ settings: { readHostLog: true } });
    const pools = { "claude-code": { version: 7, exhaustedAt: NOW - 1_000, retryAt: NOW + 100_000, tries: 2 } };
    await h.seed({ pools, poolCounter: 7 });
    h.host.add("origin", { harnessId: "claude-code", task: "Continue the synthetic simulation task." });
    h.host.status("origin", status, "Synthetic non-quota failure", "Synthetic simulation progress");
    h.host.logEntries.set("origin", { harnessId: "claude-code", threadId: "origin", turnId: "turn-origin", code: "authenticationRequired" });
    await h.launch();

    const { runId } = await h.ok(RPC.devSimulateFailure, target);
    expect(h.observedWrites).toHaveLength(1);
    const [committed] = h.observedWrites;
    expect(committed).toMatchObject({
      runs: [{ id: runId, state: "grace", batons: [{ outcome: "quota", failureRule: "simulated" }] }],
      handled: { "origin:turn-origin": h.clock.now() }, pools, poolCounter: 7,
    });
    expect(committed!.pools).toEqual(pools);
    expect(h.host.logReads).toEqual([]);
    await h.clock.advance(9_999);
    expect(h.host.requests).toEqual([]);
    expect(h.run("origin")?.state).toBe("grace");

    await h.clock.advance(10_001);
    expect([...new Set(h.observedWrites.map((snapshot) => snapshot.runs[0]?.state))]).toEqual([
      "grace", "packing", "queued", "starting", "confirming", "running",
    ]);
    const running = h.run("origin")!;
    expect(running).toMatchObject({ id: runId, state: "running", attempts: [{ outcome: "accepted" }] });
    expect(h.host.requests).toEqual([expect.objectContaining({
      harnessId: "pi", requestId: running.attempts[0]!.requestId, refs: ["codex://threads/origin"],
      task: expect.stringContaining("Continue the synthetic simulation task."),
    })]);
    h.host.status(running.batons.at(-1)!.threadId, "completed");
    await h.clock.advance(25_000);
    expect(h.run("origin")).toMatchObject({ state: "done", noteCode: "completed" });
    expect(h.latest.pools).toEqual(pools);
    expect(h.latest.poolCounter).toBe(7);
    expect(h.host.logReads).toEqual([]);
    await h.launch();
    expect(await h.rpc(RPC.devSimulateFailure, target)).toMatchObject({ error: { code: "INVALID" } });
    expect(h.host.requests).toHaveLength(1);
  },
);

it.each(["disabled", "child", "excluded thread", "excluded real folder", "running turn", "no turn", "handled", "missing thread", "unreadable thread"] as const)(
  "rejects simulation for %s without writing a claim, pool or run",
  async (condition) => {
    h = await fixture({ settings: {
      enabled: condition !== "disabled",
      relayChildren: condition !== "child",
      excludeThreads: condition === "excluded thread" ? ["origin"] : [],
      excludeFolders: condition === "excluded real folder" ? ["/synthetic/excluded"] : [],
    } });
    await h.seed(condition === "handled" ? { handled: { "origin:turn-origin": NOW } } : {});
    if (condition === "excluded real folder") h.aliases.set("/synthetic/alias", "/synthetic/excluded/child");
    if (condition !== "missing thread") {
      h.host.add("origin", condition === "excluded real folder" ? { cwd: "/synthetic/alias" } : {});
      if (condition !== "running turn") h.host.status("origin", "completed");
      if (condition === "no turn") h.host.threads.get("origin")!.view.turn = null;
      if (condition === "unreadable thread") h.host.quarantined.add("origin");
    }
    if (condition === "child") {
      h.host.add("parent");
      h.host.status("parent", "completed");
      h.host.children.set("parent", ["origin"]);
    }
    await h.launch();
    const before = structuredClone(h.latest);
    const code = condition === "missing thread" || condition === "unreadable thread" ? "NOT_FOUND" : "INVALID";
    expect(await h.rpc(RPC.devSimulateFailure, target)).toMatchObject({ error: { code } });
    expect(h.latest).toEqual(before);
    expect(h.observedWrites).toEqual([]);
    expect(h.host.requests).toEqual([]);
  },
);

it("allows only one concurrent claim for a turn and conflicts on another eligible turn while the run is active", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  await h.launch();

  const outcomes = await Promise.all([h.rpc(RPC.devSimulateFailure, target), h.rpc(RPC.devSimulateFailure, target)]);
  const runId = h.run("origin")?.id;
  expect(runId).toBeDefined();
  expect(outcomes).toEqual(expect.arrayContaining([
    { ok: { runId } },
    expect.objectContaining({ error: expect.objectContaining({ code: "INVALID" }) }),
  ]));
  expect(await h.rpc(RPC.devSimulateFailure, target)).toMatchObject({ error: { code: "INVALID" } });
  const next = h.host.threads.get("origin")!.view;
  next.turn = { status: "completed", turnId: "another-terminal-turn" };
  expect(await h.rpc(RPC.devSimulateFailure, target)).toMatchObject({ error: { code: "CONFLICT" } });
  expect(h.observedWrites).toHaveLength(1);
  expect(h.latest.handled).toEqual({ "origin:turn-origin": NOW });
  expect(h.latest.runs).toHaveLength(1);
  expect(h.host.requests).toEqual([]);
});

it("leaves a simulated turn unclaimed after a failed state write and permits a clean retry", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  await h.launch();
  const before = structuredClone(h.latest);
  h.hooks.beforeWrite = () => { throw new Error("Synthetic state write failure"); };
  expect(await h.rpc(RPC.devSimulateFailure, target)).toMatchObject({ error: { code: "PERSIST_FAILED" } });
  expect(h.latest).toEqual(before);
  expect(h.observedWrites).toEqual([]);
  expect(h.host.requests).toEqual([]);
  delete h.hooks.beforeWrite;
  const { runId } = await h.ok(RPC.devSimulateFailure, target);
  expect(h.observedWrites).toHaveLength(1);
  expect(h.latest).toMatchObject({ handled: { "origin:turn-origin": NOW }, runs: [{ id: runId, state: "grace" }] });
  expect(h.host.requests).toEqual([]);
});

it("stops a simulated run before dispatch if the origin advances to a different turn", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  await h.launch();
  const { runId } = await h.ok(RPC.devSimulateFailure, target);
  h.host.threads.get("origin")!.view.turn = { status: "completed", turnId: "another-terminal-turn" };
  h.host.onMessages = (id, range) => {
    if (id !== "origin") return h.host.messages(id);
    const turns = [
      { turnId: "turn-origin", turnNumber: 1, status: "completed" as const, messages: [{ id: "u1", role: "user" as const, text: "Turn 1" }] },
      { turnId: "another-terminal-turn", turnNumber: 2, status: "completed" as const, messages: [{ id: "u2", role: "user" as const, text: "Turn 2" }] },
    ];
    const filtered = range
      ? turns.filter((turn) => (range.from === undefined || turn.turnNumber >= range.from) && (range.to === undefined || turn.turnNumber <= range.to))
      : turns;
    return {
      ...h.host.result(id),
      totalTurns: 2,
      from: filtered.length ? filtered[0]!.turnNumber : null,
      to: filtered.length ? filtered.at(-1)!.turnNumber : null,
      turns: filtered,
    };
  };
  await h.clock.advance(25_000);
  expect(h.run("origin")).toMatchObject({ id: runId, state: "stopped", noteCode: "originContinued" });
  expect(h.latest.handled).toEqual({ "origin:turn-origin": NOW });
  expect(h.host.requests).toEqual([]);
});

it("resumes a simulated completed turn after a restart during grace", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  await h.launch();
  const { runId } = await h.ok(RPC.devSimulateFailure, target);
  await h.launch();
  await h.clock.advance(29_999);
  expect(h.host.requests).toEqual([]);
  await h.clock.advance(15_001);
  expect(h.run("origin")).toMatchObject({ id: runId, state: "running" });
  expect(h.host.requests).toHaveLength(1);
});

it("rejects simulated failures while loading or frozen and leaves the host untouched", async () => {
  h = await fixture();
  await h.seed();
  const release = deferred<void>();
  h.hooks.beforeRead = () => release.promise;
  const backend = h.start();
  expect(await h.rpc(RPC.devSimulateFailure, target)).toMatchObject({ error: { code: "LOADING" } });
  release.resolve();
  await backend.ready;
  backend.freeze();
  expect(await h.rpc(RPC.devSimulateFailure, target)).toMatchObject({ error: { code: "FROZEN" } });
  expect(h.observedWrites).toEqual([]);
  expect(h.host.resultReads).toEqual([]);
  expect(h.host.requests).toEqual([]);
});

it.each(["threadRead", "workspaceResolve"] as const)(
  "returns INVALID without creating a run if the master switch is disabled during %s",
  async (pauseAt) => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.status("origin", "completed");
    await h.launch();
    const { settingsRevision } = await h.ok(RPC.stateGet);

    const entered = deferred<void>();
    const resume = deferred<void>();
    if (pauseAt === "threadRead") {
      const readResult = h.host.result.bind(h.host);
      h.host.onResult = async (id) => {
        if (id !== "origin") return readResult(id);
        entered.resolve();
        await resume.promise;
        return readResult(id);
      };
    } else {
      const resolve = h.workspace.resolve.bind(h.workspace);
      const listChildren = h.host.listChildren.bind(h.host);
      let childChecks = 0;
      h.host.listChildren = async (threadId) => {
        childChecks++;
        return listChildren(threadId);
      };
      h.workspace.resolve = async (cwd) => {
        const result = await resolve(cwd);
        if (cwd === WORK) {
          entered.resolve();
          await resume.promise;
        }
        return result;
      };
      // Parents are already known after launch; pause during workspace resolution, then disable the switch.
      const pending = h.rpc(RPC.devSimulateFailure, target);
      await entered.promise;
      await h.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: settingsRevision });
      resume.resolve();
      expect(await pending).toMatchObject({ error: { code: "INVALID" } });
      expect(childChecks).toBe(0);
      expect(h.latest.runs).toEqual([]);
      expect(h.latest.handled).toEqual({});
      expect(h.observedWrites).toEqual([]);
      expect(h.host.requests).toEqual([]);
      return;
    }

    const pending = h.rpc(RPC.devSimulateFailure, target);
    await entered.promise;
    await h.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: settingsRevision });
    resume.resolve();
    expect(await pending).toMatchObject({ error: { code: "INVALID" } });
    expect(h.latest.runs).toEqual([]);
    expect(h.latest.handled).toEqual({});
    expect(h.observedWrites).toEqual([]);
    expect(h.host.requests).toEqual([]);
  },
);

it("uses known parent status without rescanning and finishes well within the 3-second RPC limit", async () => {
  h = await fixture({ settings: { relayChildren: false } });
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  h.host.add("parent");
  h.host.status("parent", "completed");
  h.host.add("child");
  h.host.status("child", "completed");
  h.host.children.set("parent", ["child"]);
  await h.launch();

  // Freeze subsequent catalog/children scans to prove simulation relies on known relations.
  const never = deferred<never>();
  let catalogCalls = 0;
  let childCalls = 0;
  h.host.listThreads = async () => { catalogCalls++; return never.promise; };
  h.host.listChildren = async () => { childCalls++; return never.promise; };

  const startedAt = h.clock.now();
  expect(await h.rpc(RPC.devSimulateFailure, { threadId: "child" })).toMatchObject({ error: { code: "INVALID" } });
  expect(h.observedWrites).toEqual([]);
  const { runId } = await h.ok(RPC.devSimulateFailure, target);
  expect(h.clock.now() - startedAt).toBeLessThan(RPC_HANDLER_TIMEOUT_MS);
  expect(catalogCalls).toBe(0);
  expect(childCalls).toBe(0);
  expect(h.run("origin")).toMatchObject({ id: runId, state: "grace" });
  expect(h.latest.handled).toEqual({ "origin:turn-origin": h.clock.now() });
});

it("waits up to 2 seconds when parents are unknown and handles both top-level and child results in time", async () => {
  h = await fixture({ settings: { enabled: false } });
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  h.host.add("parent");
  h.host.status("parent", "completed");
  h.host.add("child");
  h.host.status("child", "completed");
  h.host.children.set("parent", ["child"]);
  await h.launch();

  const listChildren = h.host.listChildren.bind(h.host);
  h.host.listChildren = async (threadId) => {
    await new Promise<void>((resolve) => { h.clock.setTimeout(resolve, 400); });
    return listChildren(threadId);
  };

  const { settingsRevision } = await h.ok(RPC.stateGet);
  await h.ok(RPC.settingsUpdate, { patch: { enabled: true }, expectSettingsRevision: settingsRevision });

  const startedAt = h.clock.now();
  let finishedAt = 0;
  const childCall = h.rpc(RPC.devSimulateFailure, { threadId: "child" });
  const originCall = h.rpc(RPC.devSimulateFailure, target).then((result) => {
    finishedAt = h.clock.now();
    return result;
  });
  await h.clock.advance(1_900);
  expect(await childCall).toHaveProperty("ok.runId");
  expect(h.run("child")).toMatchObject({ parentThreadId: "parent" });
  const originResult = await originCall;
  expect(originResult).toHaveProperty("ok.runId");
  expect(finishedAt - startedAt).toBeGreaterThan(0);
  expect(finishedAt - startedAt).toBeLessThanOrEqual(2_000);
  const runId = (originResult as { ok: { runId: string } }).ok.runId;
  expect(h.run("origin")).toMatchObject({ id: runId, state: "grace" });
  expect(h.latest.handled).toEqual({ "origin:turn-origin": finishedAt, "child:turn-child": expect.any(Number) });
});

it("returns INVALID after 2 seconds when parents stay unknown, leaves no side effects after background completion, and succeeds on retry", async () => {
  h = await fixture({ settings: { enabled: false } });
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  await h.launch();

  const diskStore = createStore(h.dataDir);
  const beforeDisk = await diskStore.readState();
  const releaseChildren = deferred<void>();
  const listChildren = h.host.listChildren.bind(h.host);
  let childLookups = 0;
  h.host.listChildren = async (threadId) => {
    childLookups++;
    await releaseChildren.promise;
    return listChildren(threadId);
  };

  const { settingsRevision } = await h.ok(RPC.stateGet);
  await h.ok(RPC.settingsUpdate, { patch: { enabled: true }, expectSettingsRevision: settingsRevision });

  let settled = false;
  const first = h.rpc(RPC.devSimulateFailure, target).then((result) => {
    settled = true;
    return result;
  });
  await h.clock.advance(1_999);
  expect(settled).toBe(false);
  expect(childLookups).toBeGreaterThan(0);

  await h.clock.advance(1);
  expect(settled).toBe(true);
  expect(await first).toMatchObject({ error: { code: "INVALID" } });

  // Finish the background parent check well after the RPC already returned.
  await h.clock.advance(5_000);
  releaseChildren.resolve();
  await h.clock.advance(1_000);

  const afterDisk = await diskStore.readState();
  expect(afterDisk.runs).toEqual([]);
  expect(afterDisk.handled).toEqual({});
  expect(afterDisk.revision).toBe(beforeDisk.revision);
  expect(h.observedWrites).toEqual([]);
  expect(h.host.requests).toEqual([]);

  // Retrying after the background check finished uses known relations immediately without rescanning.
  const lookupsBeforeRetry = childLookups;
  const { runId } = await h.ok(RPC.devSimulateFailure, target);
  expect(childLookups).toBe(lookupsBeforeRetry);
  expect(h.run("origin")).toMatchObject({ id: runId, state: "grace" });
  expect(h.observedWrites).toHaveLength(1);
  const persistedAfterRetry = await diskStore.readState();
  expect(persistedAfterRetry.runs).toHaveLength(1);
  expect(persistedAfterRetry.handled).toHaveProperty("origin:turn-origin");
});

it.each(["threadRead", "workspaceResolve", "transactQueue"] as const)(
  "leaves no run or claim on disk when %s finishes after the 3-second RPC timeout",
  async (slowAt) => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.status("origin", "completed");
    await h.launch();

    const diskStore = createStore(h.dataDir);
    const beforeDisk = await diskStore.readState();
    const resume = deferred<void>();
    let blockingWrite: Promise<unknown> | undefined;
    if (slowAt === "threadRead") {
      const readResult = h.host.result.bind(h.host);
      h.host.onResult = async (id) => {
        if (id === "origin") await resume.promise;
        return readResult(id);
      };
    } else if (slowAt === "workspaceResolve") {
      const resolve = h.workspace.resolve.bind(h.workspace);
      h.workspace.resolve = async (cwd) => {
        const result = await resolve(cwd);
        if (cwd === WORK) await resume.promise;
        return result;
      };
    } else {
      const enteredWrite = deferred<void>();
      h.hooks.beforeWrite = async () => {
        enteredWrite.resolve();
        await resume.promise;
      };
      // Occupy the state transaction queue with an earlier chain save.
      blockingWrite = h.rpc(RPC.chainsSave, {
        chain: { ...beforeDisk.chains[0]!, name: "Holding queue" },
        expectRevision: beforeDisk.revision,
      });
      await enteredWrite.promise;
    }

    const pending = h.rpc(RPC.devSimulateFailure, target);
    await h.clock.advance(RPC_HANDLER_TIMEOUT_MS);
    expect(await pending).toMatchObject({ error: { code: "TIMEOUT" } });

    // Complete the slow operation after the RPC already returned TIMEOUT.
    delete h.hooks.beforeWrite;
    resume.resolve();
    await blockingWrite;
    await h.clock.advance(5_000);

    const afterDisk = await diskStore.readState();
    expect(afterDisk.runs).toEqual([]);
    expect(afterDisk.handled).toEqual({});
    if (slowAt !== "transactQueue") {
      expect(afterDisk.revision).toBe(beforeDisk.revision);
      expect(h.observedWrites).toEqual([]);
    }
    expect(h.host.requests).toEqual([]);
  },
);

it.each(["withAttrs", "withoutAttrs"] as const)(
  "returns GROUP_TURN without claiming or creating a run when the latest turn came from a group chat (%s)",
  async (variant) => {
    h = await fixture();
    await h.seed();
    h.host.add("origin", {
      task: variant === "withAttrs"
        ? '  \n<codexhost_group room="设计评审" you="@前端">\n<messages><msg seq="1" from="@后端" sender_type="agent">hi</msg></messages>\n</codexhost_group>'
        : '<codexhost_group>\n<messages><msg seq="1" from="@后端" sender_type="agent">hi</msg></messages>\n</codexhost_group>',
    });
    h.host.status("origin", "completed");
    await h.launch();
    const before = structuredClone(h.latest);

    const result = await h.rpc(RPC.devSimulateFailure, target);
    expect(result).toMatchObject({ error: { code: "GROUP_TURN" } });
    expect(h.latest).toEqual(before);
    expect(h.latest.handled).toEqual({});
    expect(h.latest.runs).toEqual([]);
    expect(h.latest.incidents).toEqual([]);
    expect(h.observedWrites).toEqual([]);
    expect(h.host.requests).toEqual([]);
  },
);

it.each(["emptyMessages", "agentOnly"] as const)(
  "simulates normally when the latest turn exists but has no text user message (%s)",
  async (shape) => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.status("origin", "completed");
    h.host.onMessages = (id) => {
      const view = h.host.messages(id);
      if (id !== "origin") return view;
      return {
        ...view,
        turns: [{
          ...view.turns[0]!,
          messages: shape === "emptyMessages"
            ? []
            : [{ id: "agent-only", role: "agent", phase: "final", text: "Done." }],
        }],
      };
    };
    await h.launch();

    const { runId } = await h.ok(RPC.devSimulateFailure, target);
    expect(h.run("origin")).toMatchObject({ id: runId, state: "grace" });
    expect(h.latest.handled).toHaveProperty("origin:turn-origin");
    expect(h.observedWrites).toHaveLength(1);
  },
);

it.each(["messagesThrow", "turnMissing"] as const)(
  "returns INVALID with turn-unreadable explanation when dev.simulateFailure cannot read the latest turn (%s)",
  async (mode) => {
    const previousLang = process.env.LANG;
    const previousLcAll = process.env.LC_ALL;
    const previousLcMessages = process.env.LC_MESSAGES;
    process.env.LC_ALL = "zh_CN.UTF-8";
    try {
      // W28: a language the fixture fixes comes before the environment, so leave it to the environment.
      h = await fixture({ followUi: true });
      await h.seed();
      h.host.add("origin");
      h.host.status("origin", "completed");
      h.host.onMessages = (id) => {
        if (id !== "origin") return h.host.messages(id);
        if (mode === "messagesThrow") throw new Error("Synthetic message read failure");
        const view = h.host.messages(id);
        return { ...view, turns: [] };
      };
      await h.launch();
      const before = structuredClone(h.latest);

      const result = await h.rpc(RPC.devSimulateFailure, target);
      expect(result).toEqual({
        error: { code: "INVALID", message: "读不到这一轮的内容，稍后再试。" },
      });
      expect(h.latest).toEqual(before);
      expect(h.observedWrites).toEqual([]);
      expect(h.host.requests).toEqual([]);
    } finally {
      if (previousLang === undefined) delete process.env.LANG; else process.env.LANG = previousLang;
      if (previousLcAll === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = previousLcAll;
      if (previousLcMessages === undefined) delete process.env.LC_MESSAGES; else process.env.LC_MESSAGES = previousLcMessages;
    }
  },
);

it("leaves no run or claim on disk when readThreadMessages finishes after the 3-second RPC timeout", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "completed");
  await h.launch();

  const diskStore = createStore(h.dataDir);
  const beforeDisk = await diskStore.readState();
  const resume = deferred<void>();
  h.host.onMessages = async (id) => {
    if (id === "origin") await resume.promise;
    return h.host.messages(id);
  };

  const pending = h.rpc(RPC.devSimulateFailure, target);
  await h.clock.advance(RPC_HANDLER_TIMEOUT_MS);
  expect(await pending).toMatchObject({ error: { code: "TIMEOUT" } });

  resume.resolve();
  await h.clock.advance(5_000);
  const afterDisk = await diskStore.readState();
  expect(afterDisk.runs).toEqual([]);
  expect(afterDisk.handled).toEqual({});
  expect(afterDisk.revision).toBe(beforeDisk.revision);
  expect(h.observedWrites).toEqual([]);
  expect(h.host.requests).toEqual([]);
});

// W22 part A (D27, §15): a simulated failure is told as one in the notification that asks the user, and in the reminders after it.
it("says in the asking notification that the failure was simulated, not that a usage limit was reached", async () => {
  h = await fixture({ settings: { askBeforeRelay: true } });
  h.host.add("origin", { harnessId: "claude-code", task: "Continue the synthetic simulation task." });
  h.host.status("origin", "completed", "Synthetic reply");
  await h.launch();

  const { runId } = await h.ok(RPC.devSimulateFailure, target);
  expect(h.run("origin")).toMatchObject({ id: runId, state: "asking", batons: [{ failureRule: "simulated" }] });
  expect(h.notices).toEqual([expect.objectContaining({ kind: "asking", harnessName: "claude-code", cause: "simulated" })]);

  await h.clock.advance(10 * 60_000);
  expect(h.notices).toHaveLength(2);
  expect(h.notices[1]).toMatchObject({ kind: "asking", cause: "simulated" });
});

// W22, the review (D27, §15): with "ask me before relaying" off, the notice that the relay goes ahead says that the failure was simulated.
it("says in the grace notification that the failure was simulated, not that a usage limit was reached", async () => {
  h = await fixture({ settings: { askBeforeRelay: false } });
  h.host.add("origin", { harnessId: "claude-code", task: "Continue the synthetic simulation task." });
  h.host.status("origin", "completed", "Synthetic reply");
  await h.launch();

  const { runId } = await h.ok(RPC.devSimulateFailure, target);
  expect(h.run("origin")).toMatchObject({ id: runId, state: "grace", batons: [{ failureRule: "simulated" }] });
  expect(h.notices).toEqual([expect.objectContaining({ kind: "grace", harnessName: "claude-code", cause: "simulated" })]);
  // A simulation marks no pool, so there is no model to name.
  expect(h.notices[0]).not.toHaveProperty("modelLimit");
});
