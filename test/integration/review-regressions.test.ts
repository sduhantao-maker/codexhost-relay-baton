import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_SETTINGS_BYTES } from "../../src/core/limits.js";
import type { Chain, RelayRun } from "../../src/core/model.js";
import type { DelegateStartResult, HostApi, ThreadListPage } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, NOW, QUOTA, terminalRun, WORK } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function failOrigin(f: Fixture, id: string, cwd = WORK) {
  f.host.add(id, { cwd });
  f.host.status(id, "failed");
  await f.active.reportFailure(f.host.failure(id));
}

/**
 * W9 (§6.4): the ring starts after the origin's own step, so a Codex origin cannot hand to a chain's Codex step first.
 * The tests below were written for "start from step 1". A Claude Code origin is on none of their chains, which keeps
 * that reading. Its quota text is one of the adapter's own phrases, so no host log is needed to classify it.
 */
const CLAUDE_QUOTA = "Claude Code usage limit reached";
function addOffChainOrigin(f: Fixture, id: string) {
  f.host.add(id, { harnessId: "claude-code" });
  f.host.status(id, "failed", CLAUDE_QUOTA);
}

describe("W6 Round 4 review regressions", () => {
  it("B01 rechecks a dequeue workspace after a gap before sending", async () => {
    const f = h = await fixture();
    const held = { ...terminalRun("held", 0), state: "needsUser" as const, hold: true };
    await f.seed({ runs: [held] });
    await f.launch();
    await failOrigin(f, "origin");
    await f.clock.advance(14_000);
    expect(f.run("origin")?.state).toBe("queued");

    const oldWorkspaceRead = deferred<void>();
    const resume = deferred<void>();
    const resolve = f.workspace.resolve.bind(f.workspace);
    f.workspace.resolve = async (cwd) => {
      const result = await resolve(cwd);
      oldWorkspaceRead.resolve();
      await resume.promise;
      return result;
    };
    await f.ok(RPC.runsRelease, { runId: held.id });
    await oldWorkspaceRead.promise;
    f.clock.jump(61_000);
    f.aliases.set(WORK, "/synthetic/replacement");
    await f.clock.advance();
    const { watching } = await f.ok(RPC.stateGet);
    expect(watching.lastGap).toBeDefined();
    expect(watching.reconciling).toBe(false);
    expect(f.host.requests).toHaveLength(0);

    resume.resolve();
    await f.clock.advance(25_000);
    expect(f.host.requests).toHaveLength(0);
    expect(f.run("origin")).toMatchObject({ state: "needsUser", noteCode: "workspaceChanged" });
  });

  it("B01 discards a pre-gap dequeue review via reconcileGeneration even before workspace timeout expires", async () => {
    const f = h = await fixture();
    const held = { ...terminalRun("held", 0), state: "needsUser" as const, hold: true };
    await f.seed({ runs: [held] });
    await f.launch();
    await failOrigin(f, "origin");
    await f.clock.advance(14_000);
    expect(f.run("origin")?.state).toBe("queued");

    const entered = deferred<void>();
    const resume = deferred<void>();
    const resolve = f.workspace.resolve.bind(f.workspace);
    let intercepted = false;
    f.workspace.resolve = async (cwd) => {
      const result = await resolve(cwd);
      if (!intercepted && cwd === WORK) {
        intercepted = true;
        entered.resolve();
        await resume.promise;
      }
      return result;
    };
    await f.ok(RPC.runsRelease, { runId: held.id });
    await entered.promise;

    // A backward clock-step gap ends at current clock time so the 5s workspace timeout has not fired.
    f.aliases.set(WORK, "/synthetic/replaced-on-rollback");
    f.active.noteGap({ from: f.clock.now() + 61_000, to: f.clock.now() });
    await f.clock.advance(1_000);
    expect((await f.ok(RPC.stateGet)).watching.reconciling).toBe(false);

    // The pre-gap workspace check resumes with the stale valid folder, but reconcileGeneration discards it.
    resume.resolve();
    await f.clock.advance(25_000);
    expect(f.host.requests).toHaveLength(0);
    expect(f.run("origin")).toMatchObject({ state: "needsUser", noteCode: "workspaceChanged" });
  });

  it.each(["running", "confirming"] as const)(
    "§6.7 reconciles a %s run after a gap via its successor without waiting for an unreadable origin",
    async (phase) => {
      const f = h = await fixture();
      await f.seed();
      if (phase === "confirming") {
        f.host.onStart = (request) => {
          const accepted = f.host.accept(request);
          if (accepted.outcome === "accepted") f.host.threads.get(accepted.threadId)!.hasFirstTurn = false;
          return accepted;
        };
      }
      await f.launch();
      await failOrigin(f, "origin");
      await f.clock.advance(18_000);
      expect(f.run("origin")?.state).toBe(phase);

      f.host.quarantined.add("origin");
      const originReadsBefore = f.host.resultReads.filter((id) => id === "origin").length;
      f.clock.jump(61_000);
      await f.clock.advance(25_000);
      expect((await f.ok(RPC.stateGet)).watching.reconciling).toBe(false);
      expect(f.host.resultReads.filter((id) => id === "origin").length).toBe(originReadsBefore);

      if (phase === "confirming") {
        const successor = f.run("origin")!.attempts.at(-1)!.threadId!;
        f.host.threads.get(successor)!.hasFirstTurn = true;
        await f.clock.advance(10_000);
        expect(f.run("origin")?.state).toBe("running");
      } else {
        const baton = f.run("origin")!.batons.at(-1)!.threadId;
        f.host.status(baton, "completed");
        await f.clock.advance(25_000);
        expect(f.run("origin")?.state).toBe("done");
      }
    },
  );

  it("B02 does not claim an ordinary failure whose report straddles a host generation change", async () => {
    const f = h = await fixture();
    await f.seed();
    f.host.add("old-generation-thread");
    await f.launch();
    expect(f.host.resultReads).toContain("old-generation-thread");

    const originalResolve = f.workspace.resolve.bind(f.workspace);
    const resolvePath = deferred<Awaited<ReturnType<typeof originalResolve>>>();
    let resolving = false;
    f.workspace.resolve = (cwd) => {
      if (!resolving) {
        resolving = true;
        return resolvePath.promise;
      }
      return originalResolve(cwd);
    };
    f.host.status("old-generation-thread", "failed");
    await f.clock.advance(20_000);
    expect(resolving).toBe(true);
    expect(f.latest.handled).toEqual({});

    f.host.generation = "restarted-fake-host";
    await f.clock.advance(40_000);
    expect(f.latest.handled).toEqual({});
    resolvePath.resolve(await originalResolve(f.host.result("old-generation-thread").cwd!));
    await f.clock.advance(45_000);
    const state = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8"));
    expect({ sends: f.host.requests.length, handled: Object.keys(state.handled).length }).toEqual({
      sends: 0, handled: 0,
    });
  });

  it("B02 discards an in-flight ordinary report whose generation changes after parent recheck", async () => {
    const f = h = await fixture({ settings: { excludeThreads: ["excluded-old-gen"] } });
    await f.seed();
    f.host.add("excluded-old-gen");
    f.host.add("probe-thread");
    await f.launch();
    f.host.status("excluded-old-gen", "failed");
    const staleObservation = f.host.failure("excluded-old-gen");

    const originalResolve = f.workspace.resolve.bind(f.workspace);
    const entered = deferred<void>();
    const resume = deferred<Awaited<ReturnType<typeof originalResolve>>>();
    f.workspace.resolve = (cwd) => {
      entered.resolve();
      return resume.promise.then((value) => value ?? originalResolve(cwd));
    };
    // Excluded ordinary report skips recheckParents; only the orchestrator generation check blocks claiming it.
    const reporting = f.active.reportFailure(staleObservation);
    await entered.promise;

    f.host.generation = "next-generation";
    const job = await f.ok(RPC.dryRunStart, { threadId: "probe-thread" });
    await f.clock.advance(1_000);
    expect(await f.ok(RPC.dryRunGet, job)).toMatchObject({ status: "done" });

    resume.resolve(await originalResolve(WORK));
    await reporting;
    await f.clock.advance(25_000);
    expect(f.latest.handled).toEqual({});
    expect(f.latest.runs).toEqual([]);
    expect(f.host.requests).toEqual([]);
  });

  it("B03 can durably release an existing hold after a settings call times out", async () => {
    const f = h = await fixture();
    const held = { ...terminalRun("held", 0), state: "needsUser" as const, hold: true, noteCode: "startUnclear" as const };
    await f.seed({ runs: [held] });
    await f.launch();
    const writer = deferred<void>();
    let entered = false;
    f.hooks.beforeSettingsWrite = () => { entered = true; return writer.promise; };
    try {
      const { settingsRevision } = await f.ok(RPC.stateGet);
      const update = f.rpc(RPC.settingsUpdate, { patch: { glass: false }, expectSettingsRevision: settingsRevision });
      await eventually(() => expect(entered).toBe(true));
      await f.clock.advance(3_000);
      expect(await update).toMatchObject({ error: { code: "TIMEOUT" } });
      const release = f.rpc(RPC.runsRelease, { runId: held.id });
      await f.clock.advance(3_000);
      expect(await release).toMatchObject({ ok: { hold: false } });
      const bytes = await readFile(path.join(f.dataDir, "state.json"), "utf8");
      expect(JSON.parse(bytes).runs[0].hold).toBe(false);
    } finally {
      writer.resolve();
      await f.clock.advance();
    }
  });

  it("B03 allows a later settings update after a timed-out write and ignores the stale completion", async () => {
    const f = h = await fixture();
    await f.seed();
    await f.launch();
    const hung = deferred<void>();
    let calls = 0;
    f.hooks.beforeSettingsWrite = () => {
      if (++calls === 1) return hung.promise;
    };
    const { settingsRevision } = await f.ok(RPC.stateGet);
    const first = f.rpc(RPC.settingsUpdate, { patch: { glass: false }, expectSettingsRevision: settingsRevision });
    await eventually(() => expect(calls).toBe(1));
    await f.clock.advance(3_000);
    expect(await first).toMatchObject({ error: { code: "TIMEOUT" } });

    const second = await f.ok(RPC.settingsUpdate, { patch: { accent: "blue" }, expectSettingsRevision: settingsRevision });
    expect(second.settings).toMatchObject({ glass: true, accent: "blue" });
    expect(second.settingsRevision).toBeGreaterThan(settingsRevision);

    hung.resolve();
    await f.clock.advance();
    const after = await f.ok(RPC.stateGet);
    expect(after.settings).toMatchObject({ glass: true, accent: "blue" });
    expect(after.settingsRevision).toBe(second.settingsRevision);
  });

  it("B04 does not make another workspace wait for an abandoned dequeue review", async () => {
    const f = h = await fixture();
    const held = { ...terminalRun("held", 0), state: "needsUser" as const, hold: true };
    const heldOther = {
      ...terminalRun("held-other", 1),
      cwd: "/synthetic/other", cwdReal: "/synthetic/other", cwdId: { dev: 1, ino: 2 },
      state: "needsUser" as const, hold: true,
    };
    await f.seed({ runs: [held, heldOther] });
    await f.launch();
    await failOrigin(f, "origin");
    await failOrigin(f, "other-origin", "/synthetic/other");
    await f.clock.advance(14_000);
    expect(f.run("origin")?.state).toBe("queued");
    expect(f.run("other-origin")?.state).toBe("queued");

    const entered = deferred<void>();
    const resume = deferred<void>();
    const resolve = f.workspace.resolve.bind(f.workspace);
    f.workspace.resolve = (cwd) => {
      if (cwd !== WORK) return resolve(cwd);
      entered.resolve();
      return resume.promise.then(() => resolve(cwd));
    };
    await f.ok(RPC.runsRelease, { runId: held.id });
    await entered.promise;
    try {
      await f.ok(RPC.runsRelease, { runId: heldOther.id });
      await f.ok(RPC.runsCancel, { runId: f.run("origin")!.id });
      expect(f.run("origin")?.state).toBe("stopped");
      // Advance less than the 5s workspace timeout to prove cancellation immediately freed the dequeue slot.
      await f.clock.advance(1_000);
      expect(f.host.requests.map(({ cwd }) => cwd)).toEqual(["/synthetic/other"]);
    } finally {
      resume.resolve();
    }
  });

  it("B04 times out a stalled dequeue workspace check so another workspace can proceed and exits boundedly", async () => {
    const f = h = await fixture();
    const held = { ...terminalRun("held", 0), state: "needsUser" as const, hold: true };
    await f.seed({ runs: [held] });
    await f.launch();
    await failOrigin(f, "origin");
    await f.clock.advance(14_000);
    expect(f.run("origin")?.state).toBe("queued");

    const entered = deferred<void>();
    const stalled = deferred<void>();
    const resolve = f.workspace.resolve.bind(f.workspace);
    f.workspace.resolve = (cwd) => {
      if (cwd !== WORK) return resolve(cwd);
      entered.resolve();
      return stalled.promise.then(() => resolve(cwd));
    };
    try {
      await f.ok(RPC.runsRelease, { runId: held.id });
      await entered.promise;
      await failOrigin(f, "other-origin", "/synthetic/other");
      await f.clock.advance(20_000);
      expect(f.host.requests.map(({ cwd }) => cwd)).toEqual(["/synthetic/other"]);
      expect(f.run("other-origin")?.state).toBe("running");

      await f.clock.advance(620_000);
      expect(f.run("origin")).toMatchObject({ state: "needsUser", noteCode: "workspaceChanged" });
    } finally {
      stalled.resolve();
    }
  });

  it("B05 allows another relay to read its baton while folder metadata resolution is stalled", async () => {
    const f = h = await fixture({ settings: { excludeFolders: ["/synthetic/excluded"] } });
    await f.seed();
    f.host.add("relay-trigger");
    f.host.status("relay-trigger", "failed");
    await f.launch();
    await f.active.reportFailure(f.host.failure("relay-trigger"));
    await f.clock.advance(15_000);
    expect(f.run("relay-trigger")?.state).toBe("running");
    const baton = f.run("relay-trigger")!.batons.at(-1)!;
    const originalResolve = f.workspace.resolve.bind(f.workspace);
    const resolvePath = deferred<Awaited<ReturnType<typeof originalResolve>>>();
    const slowPath = "/synthetic/stalled-folder";
    let resolving = false;
    f.workspace.resolve = (cwd) => {
      if (cwd !== slowPath) return originalResolve(cwd);
      resolving = true;
      return resolvePath.promise;
    };
    try {
      f.host.add("unrelated-workspace", { cwd: slowPath });
      const previousLists = f.host.catalogReads;
      f.active.noteGap({ from: f.clock.now() - 61_000, to: f.clock.now() });
      await f.clock.advance(25_000);
      expect(resolving).toBe(true);
      expect(f.host.catalogReads - previousLists).toBeGreaterThanOrEqual(2);

      const previousReads = f.host.resultReads.filter((id) => id === baton.threadId).length;
      f.host.status(baton.threadId, "completed");
      await f.clock.advance(660_000);
      expect({
        subsequentRead: f.host.resultReads.filter((id) => id === baton.threadId).length > previousReads,
        state: f.run("relay-trigger")?.state,
      }).toEqual({ subsequentRead: true, state: "done" });
    } finally {
      resolvePath.resolve(undefined);
    }
  });

  it("B05 does not bypass folder exclusions when a folder path fails to resolve", async () => {
    const f = h = await fixture({ settings: { excludeFolders: ["/synthetic/excluded"] } });
    await f.seed();
    const originalResolve = f.workspace.resolve.bind(f.workspace);
    const unresolvable = "/synthetic/unresolvable-alias";
    f.workspace.resolve = (cwd) => cwd === unresolvable ? Promise.resolve(undefined) : originalResolve(cwd);
    f.host.add("mystery-origin", { cwd: unresolvable });
    await f.launch();
    await f.clock.advance(40_000);
    expect(f.host.resultReads).not.toContain("mystery-origin");

    f.host.status("mystery-origin", "failed");
    await f.active.reportFailure(f.host.failure("mystery-origin"));
    await f.clock.advance(20_000);
    expect(f.run("mystery-origin")).toBeUndefined();
    expect(f.latest.incidents).toEqual([]);
    expect(f.host.requests).toEqual([]);
  });

  it("B06 retries an interrupted recovery write against a readable state file", async () => {
    const f = h = await fixture();
    await f.seed();
    const pending = deferred<DelegateStartResult>();
    f.host.onStart = () => pending.promise;
    const origin = "synthetic-origin";
    f.host.add(origin);
    f.host.status(origin, "failed");
    await f.launch();
    await f.active.reportFailure(f.host.failure(origin));
    await f.clock.advance(25_000);
    expect(f.host.requests).toHaveLength(1);
    expect(f.run(origin)?.state).toBe("starting");

    let temporaryFailures = 0;
    f.hooks.beforeWrite = (next) => {
      if (next.runs[0]?.noteCode === "startUnrecoverable" && temporaryFailures === 0) {
        temporaryFailures++;
        throw new Error("Synthetic transient recovery write failure");
      }
    };
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "loading" });
    expect(await f.rpc(RPC.runsRelease, { runId: f.run(origin)!.id })).toMatchObject({ error: { code: "LOADING" } });
    pending.resolve({ outcome: "unclear" });
    await f.clock.advance(90_000);

    const stored = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8"));
    expect(temporaryFailures).toBe(1);
    expect(f.host.requests).toHaveLength(1);
    expect({
      health: (await f.ok(RPC.healthGet)).health,
      state: stored.runs[0]?.state,
      hold: stored.runs[0]?.hold,
    }).toEqual({ health: "ok", state: "needsUser", hold: true });
  });

  it("B06 backs off at 5s then 15s on transient startup reads without reporting stateUnreadable", async () => {
    const f = h = await fixture();
    await f.seed();
    const attempts: number[] = [];
    f.hooks.beforeRead = () => {
      attempts.push(f.clock.now());
      if (attempts.length <= 2) throw Object.assign(new Error("Synthetic EBUSY"), { code: "EBUSY" });
    };
    await f.launch();
    expect(attempts).toHaveLength(1);
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "loading", monitoring: false });
    await f.clock.advance(4_999);
    expect(attempts).toHaveLength(1);
    await f.clock.advance(1);
    expect(attempts).toHaveLength(2);
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "loading" });
    await f.clock.advance(14_999);
    expect(attempts).toHaveLength(2);
    await f.clock.advance(1);
    expect(attempts).toHaveLength(3);
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok", monitoring: true });
  });

  it("B07 retains the settings byte limit after the first automatic link revision", async () => {
    const f = h = await fixture();
    await f.seed();
    await f.start().ready;
    const { settings, settingsRevision } = await f.ok(RPC.stateGet);
    const buildFolders = (margin: number) => {
      const folders = Array.from({ length: 64 }, (_, i) => `/${i}/` + "x".repeat(4070));
      const baseBytes = Buffer.byteLength(JSON.stringify({ ...settings, excludeFolders: folders }));
      let padding = MAX_SETTINGS_BYTES - baseBytes - margin;
      for (let i = 0; i < folders.length && padding > 0; i++) {
        const added = Math.min(padding, 4_096 - folders[i]!.length);
        folders[i] += "x".repeat(added);
        padding -= added;
      }
      expect(padding).toBe(0);
      return folders;
    };

    // Leaving 8 or 48 bytes omits headroom for relaySettingsRevision + 64-byte threadLinksRevision and must be rejected.
    for (const insufficientMargin of [8, 48]) {
      const tooTight = buildFolders(insufficientMargin);
      expect(await f.rpc(RPC.settingsUpdate, { patch: { excludeFolders: tooTight }, expectSettingsRevision: settingsRevision }))
        .toMatchObject({ error: { code: "TOO_LARGE" } });
    }

    // Reserving room for both private fields succeeds and stays within 256 KiB after automatic link revision.
    const privateOverhead = Buffer.byteLength(JSON.stringify({
      threadLinksRevision: "f".repeat(64),
      relaySettingsRevision: Number.MAX_SAFE_INTEGER,
    })) - Buffer.byteLength(JSON.stringify({ threadLinksRevision: "" }));
    const fitting = buildFolders(privateOverhead);
    await f.ok(RPC.settingsUpdate, { patch: { excludeFolders: fitting }, expectSettingsRevision: settingsRevision });
    await f.clock.advance();
    expect(f.settings.threadLinksRevision).toEqual(expect.any(String));
    expect(f.settings.threadLinksRevision).not.toBe("");
    expect(Buffer.byteLength(JSON.stringify(f.settings))).toBeLessThanOrEqual(MAX_SETTINGS_BYTES);
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
  });

  it("B07 does not label oversized host settings as stateUnreadable on startup", async () => {
    const f = h = await fixture({
      settings: { excludeFolders: Array.from({ length: 70 }, (_, i) => `/${i}/` + "x".repeat(4080)) },
    });
    await f.seed();
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "faulted" });
  });

  it("B08 keeps configured catalog credential-shaped identifiers out of state.json while keeping safe models", async () => {
    const f = h = await fixture();
    await f.seed();
    const marker = ["ch", "c_", "Q".repeat(43)].join("");
    vi.spyOn(f.host as HostApi, "inspectHarness").mockImplementation(async (harnessId) => ({
      harnessId,
      inspection: {
        status: "ready",
        catalog: {
          defaultModel: { id: marker },
          models: [
            { ref: { id: marker }, label: "Synthetic candidate" },
            { ref: { id: "safe-model" }, label: "Safe candidate" },
          ],
          thinkingOptions: [{ id: marker, label: "Secret thinking" }, { id: "low", label: "Low" }],
          defaultThinkingOptionId: marker,
        },
      },
    }));
    await f.launch();
    const snapshot = await f.ok(RPC.stateGet);
    const pi = snapshot.harnesses.find(({ id }) => id === "pi");
    expect(pi?.models.map(({ id }) => id)).toEqual(["safe-model"]);
    expect(pi?.models[0]?.thinking).toEqual(["low"]);
    expect(pi?.defaultModelId).toBeUndefined();
    expect(pi?.defaultThinkingOptionId).toBeUndefined();

    const chain = snapshot.chains[0]!;
    expect(await f.rpc(RPC.chainsSave, {
      expectRevision: snapshot.revision,
      chain: { ...chain, steps: [{ ...chain.steps[0]!, modelId: marker }] },
    })).toMatchObject({ error: { code: "INVALID" } });
    const bytes = await readFile(path.join(f.dataDir, "state.json"), "utf8");
    expect(bytes.includes(marker)).toBe(false);
  });

  it.each(["chain.id", "chain.name", "step.id", "step.harnessId", "step.modelId", "step.thinkingOptionId", "step.pool"] as const)(
    "B08 rejects chains.save when %s contains a credential-shaped value",
    async (field) => {
      const f = h = await fixture();
      await f.seed();
      await f.launch();
      const { revision } = await f.ok(RPC.stateGet);
      const secret = ["ch", "c_", "K".repeat(43)].join("");
      const candidate: Chain = {
        id: field === "chain.id" ? secret : "custom",
        name: field === "chain.name" ? `Name ${secret}` : "Custom",
        whenExhausted: "stop",
        steps: [{
          id: field === "step.id" ? secret : "step-1",
          harnessId: field === "step.harnessId" ? secret : "pi",
          ...(field === "step.modelId" && { modelId: secret }),
          ...(field === "step.thinkingOptionId" && { thinkingOptionId: secret }),
          ...(field === "step.pool" && { pool: secret }),
          enabled: true,
        }],
      };
      expect(await f.rpc(RPC.chainsSave, { expectRevision: revision, chain: candidate }))
        .toMatchObject({ error: { code: "INVALID" } });
      expect((await readFile(path.join(f.dataDir, "state.json"), "utf8")).includes(secret)).toBe(false);
    },
  );

  it("M02 recaptures the failed baton's available progress after a restart", async () => {
    const f = h = await fixture();
    const chain: Chain = {
      id: "default", name: "Synthetic", whenExhausted: "stop",
      steps: [
        { id: "first", harnessId: "codex", pool: "separate-codex-pool", enabled: true },
        { id: "next", harnessId: "pi", enabled: true },
      ],
    };
    await f.seed({ chains: [chain] });
    const origin = "synthetic-origin";
    addOffChainOrigin(f, origin);
    await f.launch();
    await f.active.reportFailure(f.host.failure(origin));
    await f.clock.advance(25_000);
    const running = f.run(origin)!;
    expect(running.state).toBe("running");
    const baton = running.batons.at(-1)!;

    await f.launch();
    const progress = "Synthetic progress marker after backend restart";
    let advanced = false;
    f.hooks.afterWrite = ({ runs }) => {
      if (advanced || runs[0]?.state !== "packing") return;
      advanced = true;
      const view = f.host.result(baton.threadId);
      f.host.threads.get(baton.threadId)!.view = {
        ...view, status: "running", turn: { turnId: "later-turn", status: "running" },
        result: { availability: "pending" }, progress: [],
      };
    };
    f.host.status(baton.threadId, "failed", QUOTA, progress);
    await f.clock.advance(45_000);

    expect(f.clock.now() - baton.startedAt).toBeLessThan(120_000);
    expect(advanced).toBe(true);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["codex", "pi"]);
    expect(f.host.requests[1]!.task).toContain(progress);
  });

  it("M02 retains captured failed-baton progress across a rejected step until the next baton confirms", async () => {
    const f = h = await fixture();
    const chain: Chain = {
      id: "default", name: "Synthetic", whenExhausted: "stop",
      steps: [
        { id: "first", harnessId: "codex", pool: "separate-codex-pool", enabled: true },
        { id: "rejected", harnessId: "workbuddy", enabled: true },
        { id: "third", harnessId: "pi", enabled: true },
      ],
    };
    await f.seed({ chains: [chain] });
    f.host.onStart = (request) => request.harnessId === "workbuddy"
      ? { outcome: "rejected", errorCode: "HARNESS_NOT_FOUND" }
      : f.host.accept(request);
    await f.launch();
    addOffChainOrigin(f, "origin");
    await f.active.reportFailure(f.host.failure("origin"));
    await f.clock.advance(140_000);
    const baton = f.run("origin")!.batons.at(-1)!;
    const progress = "Synthetic retained baton progress across rejection";
    f.hooks.afterWrite = ({ runs }) => {
      if (runs[0]?.state !== "packing" || runs[0].batons.length < 2) return;
      f.host.threads.get(baton.threadId)!.view.progress = [];
    };
    f.host.status(baton.threadId, "failed", QUOTA, progress);
    await f.clock.advance(60_000);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["codex", "workbuddy", "pi"]);
    expect(f.host.requests[2]!.task).toContain(progress);
  });

  it("M03 uses the predecessor's failed-turn final as progress when its live progress is empty", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    await f.seed();
    await f.launch();
    await failOrigin(f, "origin");
    await f.clock.advance(140_000);
    expect(f.run("origin")?.state).toBe("running");
    const predecessor = f.run("origin")!.batons.at(-1)!;
    const secret = ["ch", "c_", "P".repeat(43)].join("");
    const fallback = `synthetic predecessor fallback ${secret}`;
    f.host.status(predecessor.threadId, "failed", "Synthetic external failure");
    f.host.logEntries.set(predecessor.threadId, {
      ...predecessor,
      turnId: predecessor.watchedTurnId,
      code: "quotaExhausted",
    });
    f.host.onMessages = (id) => {
      const view = f.host.messages(id);
      if (id === predecessor.threadId) {
        view.turns[0]!.messages.push({ id: "synthetic-final", role: "agent", phase: "final", text: fallback });
      }
      return view;
    };
    await f.clock.advance(50_000);
    expect(f.host.requests).toHaveLength(2);
    expect(f.host.requests[1]!.task).toContain("synthetic predecessor fallback");
    expect(f.host.requests[1]!.task).not.toContain(secret);
  });

  it.each([false, true])("M04 dequeues by origin activity after a delayed report (restart=%s)", async (restart) => {
    const f = h = await fixture();
    const held = { ...terminalRun("held", 0), state: "needsUser" as const, hold: true };
    await f.seed({ runs: [held] });
    await f.launch();

    f.host.add("older-activity");
    f.host.status("older-activity", "failed");
    await f.clock.advance(1);
    await failOrigin(f, "newer-activity");
    await f.clock.advance(1);
    await f.active.reportFailure(f.host.failure("older-activity"));
    await f.clock.advance(14_000);
    expect(f.run("older-activity")?.state).toBe("queued");
    expect(f.run("newer-activity")?.state).toBe("queued");

    if (restart) await f.launch();
    await f.clock.advance(10_000);
    expect(f.run("older-activity")?.state).toBe("queued");
    expect(f.run("newer-activity")?.state).toBe("queued");
    await f.ok(RPC.runsRelease, { runId: held.id });
    await f.clock.advance(10_000);
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]!.refs).toEqual(["codex://threads/newer-activity"]);
  });

  it("M04 falls back to createdAt for legacy queued runs without originActiveAt", async () => {
    const f = h = await fixture();
    const held = { ...terminalRun("held", 100), state: "needsUser" as const, hold: true };
    const legacyOlder: RelayRun = {
      ...terminalRun("legacy-older", 50), state: "queued", hold: false, createdAt: NOW - 50, updatedAt: NOW - 50,
      batons: [{ threadId: "legacy-older", watchedTurnId: "turn-legacy-older", attemptN: null, harnessId: "codex", pool: "codex", startedAt: NOW - 60 }],
    };
    const legacyNewer: RelayRun = {
      ...terminalRun("legacy-newer", 10), state: "queued", hold: false, createdAt: NOW - 10, updatedAt: NOW - 10,
      batons: [{ threadId: "legacy-newer", watchedTurnId: "turn-legacy-newer", attemptN: null, harnessId: "codex", pool: "codex", startedAt: NOW - 20 }],
    };
    delete legacyOlder.note;
    delete legacyOlder.noteCode;
    delete legacyNewer.note;
    delete legacyNewer.noteCode;
    f.host.add("legacy-older");
    f.host.status("legacy-older", "failed");
    f.host.add("legacy-newer");
    f.host.status("legacy-newer", "failed");
    await f.seed({ runs: [held, legacyOlder, legacyNewer] });
    await f.launch();
    await f.clock.advance(10_000);
    await f.ok(RPC.runsRelease, { runId: held.id });
    await f.clock.advance(10_000);
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]!.refs).toEqual(["codex://threads/legacy-newer"]);
  });

  it("M05 keeps a newer point-read waiting status when an older folder scan finishes", async () => {
    const f = h = await fixture();
    await f.seed();
    f.host.add("origin");
    f.host.status("origin", "failed");
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin"));
    await f.clock.advance(145_000);
    const link = (await f.ok(RPC.threadLinksGet)).links[0]!;
    expect(link).toBeDefined();
    const staleRows = f.host.rows(WORK);
    const page = deferred<ThreadListPage>();
    let started = false;
    f.host.onFolderList = () => { started = true; return page.promise; };
    try {
      await f.clock.advance(120_000);
      expect(started).toBe(true);
      const view = f.host.threads.get(link.target)!.view;
      view.pendingQuestions = [{ interactionId: "synthetic", kind: "requestUserInput", turnId: view.turn!.turnId, request: {} }];
      await f.clock.advance(22_000);
      expect((await f.ok(RPC.threadLinksGet)).endpoints[link.target]?.status).toBe("waiting");
      page.resolve({ threads: staleRows, nextCursor: null });
      await f.clock.advance();
      expect((await f.ok(RPC.threadLinksGet)).endpoints[link.target]?.status).toBe("waiting");
    } finally {
      page.resolve({ threads: staleRows, nextCursor: null });
    }
  });

  it("M05 paginates multi-page folder lists and does not withdraw links when a later page fails", async () => {
    const f = h = await fixture();
    await f.seed();
    f.host.add("origin");
    f.host.status("origin", "failed");
    let failSecondPage = false;
    f.host.onFolderList = async (cwd, query) => {
      const rows = f.host.rows(cwd);
      if (rows.length < 2) return { threads: rows, nextCursor: null };
      if (!query?.cursor) return { threads: [rows[0]!], nextCursor: "page-2" };
      if (failSecondPage) throw new Error("Synthetic page-2 folder list error");
      return { threads: rows.slice(1), nextCursor: null };
    };
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin"));
    await f.clock.advance(145_000);
    expect((await f.ok(RPC.threadLinksGet)).links).toHaveLength(1);

    failSecondPage = true;
    await f.clock.advance(300_000);
    expect((await f.ok(RPC.threadLinksGet)).links).toHaveLength(1);
  });

  it("M06 publishes inspected harnesses and accepts refresh when optional presentation stalls", async () => {
    const f = h = await fixture();
    const presentation = deferred<null>();
    let called = false;
    f.ctx.harnesses.describe = () => { called = true; return presentation.promise; };
    try {
      await f.launch();
      expect(called).toBe(true);
      const immediate = await f.ok(RPC.stateGet);
      expect(immediate.harnesses.map(({ id }) => id)).toContain("codex");
      expect(await f.ok(RPC.harnessesRefresh)).toEqual({ refreshing: true });
      await f.clock.advance(1_200_000);
      const state = await f.ok(RPC.stateGet);
      expect(state.harnesses.map(({ id }) => id)).toContain("codex");
    } finally {
      presentation.resolve(null);
      await f.clock.advance();
    }
  });

  it("§10 rejects thread IDs with colons and keeps valid thread/turn pairs unambiguous", async () => {
    const f = h = await fixture();
    await f.seed();
    const badOrigin = "synthetic:segment";
    const badThread = f.host.add(badOrigin);
    badThread.view.turn!.turnId = "tail";
    f.host.status(badOrigin, "failed");

    const goodOrigin = "synthetic-origin";
    const goodThread = f.host.add(goodOrigin);
    goodThread.view.turn!.turnId = "segment:tail";
    f.host.status(goodOrigin, "failed");

    const colonSuccessor = "successor:bad";
    let starts = 0;
    f.host.onStart = (request) => {
      if (++starts === 1) return f.host.accept(request, colonSuccessor);
      const accepted = f.host.accept(request, "good-successor");
      f.host.threads.get("good-successor")!.view.turn!.turnId = "segment:tail";
      return accepted;
    };

    await f.launch();
    await f.active.reportFailure(f.host.failure(badOrigin));
    await f.clock.advance(25_000);
    expect(f.run(badOrigin)).toBeUndefined();
    expect(f.host.requests).toHaveLength(0);
    expect(f.latest.handled).toEqual({});
    expect(f.latest.incidents).toEqual([
      expect.objectContaining({ kind: "notRelayed", rule: "invalidMetadata" }),
    ]);

    // A start response returning a thread ID containing a colon is treated as unclear with hold.
    await f.active.reportFailure(f.host.failure(goodOrigin));
    await f.clock.advance(25_000);
    expect(f.run(goodOrigin)).toMatchObject({ state: "needsUser", hold: true, noteCode: "startUnclear" });
    expect(f.run(goodOrigin)!.attempts[0]).toMatchObject({ outcome: "unclear" });
    expect(f.run(goodOrigin)!.attempts[0]!.threadId).toBeUndefined();
    await f.ok(RPC.runsRelease, { runId: f.run(goodOrigin)!.id });

    // Valid colon-free thread IDs with colons inside turn IDs never collide.
    const cleanOrigin = f.host.add("clean-origin");
    cleanOrigin.view.turn!.turnId = "part:one";
    f.host.status("clean-origin", "failed");
    await f.active.reportFailure(f.host.failure("clean-origin"));
    await f.clock.advance(25_000);
    expect(f.run("clean-origin")?.state).toBe("running");
    f.host.status("good-successor", "failed", "Synthetic ordinary failure");
    await f.clock.advance(45_000);
    expect(f.run("clean-origin")?.state).toBe("needsUser");
  });

  it.each([true, false])("§8 uses failed-turn final fallback only when live progress is empty (hasLiveProgress=%s)", async (hasLiveProgress) => {
    const f = h = await fixture();
    await f.seed();
    await f.launch();
    const fallback = "synthetic failed-turn fallback";
    const progress = "synthetic captured progress";
    f.host.add("origin");
    f.host.status("origin", "failed", QUOTA, hasLiveProgress ? progress : undefined);
    f.host.onMessages = (id) => {
      const view = f.host.messages(id);
      if (id === "origin") {
        view.turns[0]!.messages.push({ id: "synthetic-final", role: "agent", phase: "final", text: fallback });
      }
      return view;
    };
    await f.active.reportFailure(f.host.failure("origin"));
    await f.clock.advance(20_000);
    await eventually(() => expect(f.host.requests).toHaveLength(1));
    const body = f.host.requests[0]!.task;
    if (hasLiveProgress) {
      expect(body).toContain(progress);
      expect(body).not.toContain(fallback);
    } else {
      expect(body).toContain(fallback);
    }
  });
});
