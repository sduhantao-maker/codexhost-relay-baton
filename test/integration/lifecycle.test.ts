import { statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_ATTEMPTS_PER_RUN, MAX_WATCHED_THREADS } from "../../src/core/limits.js";
import { effectTag } from "../../src/core/machine.js";
import type { DelegateStartResult, ThreadResultView } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, QUOTA, WORK } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

async function origin(id = "origin", cwd = WORK) {
  h.host.add(id, { cwd });
  h.host.status(id, "failed");
  await h.active.reportFailure(h.host.failure(id));
}

async function advanceTo(id: string, state: string, ms = 0) {
  await h.clock.advance(ms);
  await eventually(() => expect(h.run(id)?.state).toBe(state));
}

describe("W6 activation", () => {
  it("registers all handlers synchronously and reports loading while disk reads are suspended", async () => {
    h = await fixture();
    const read = deferred<void>();
    h.hooks.beforeRead = () => read.promise;
    const backend = h.start();
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "loading" });
    expect(await h.ok(RPC.stateGet)).toMatchObject({ runs: [], incidents: [], chains: [], harnesses: [] });
    expect(await h.rpc(RPC.threadLinksGet)).toMatchObject({ error: { code: "LOADING" } });
    expect(await h.rpc(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: 0 }))
      .toMatchObject({ error: { code: "LOADING" } });
    expect(h.host.connectionChecks).toEqual([]);
    read.resolve(undefined);
    await backend.ready;
    await h.clock.advance();
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok", monitoring: true });
  });

  it.each([
    "{broken",
    '{"version":2}',
    '{"version":1,"revision":0,"runs":[],"pools":{},"poolCounter":0,"handled":{},"incidents":[]}',
  ])("preserves an unreadable state file byte for byte", async (text) => {
    h = await fixture();
    await mkdir(h.dataDir, { recursive: true });
    const file = path.join(h.dataDir, "state.json");
    await writeFile(file, text, { mode: 0o600 });
    await h.launch();
    await h.clock.advance(180_000);
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "stateUnreadable" });
    expect(await h.rpc(RPC.chainsDelete, { id: "default", expectRevision: 0 })).toMatchObject({ error: { code: "FROZEN" } });
    expect(await readFile(file, "utf8")).toBe(text);
    expect(h.host.requests).toEqual([]);
    expect(h.host.catalogReads).toBe(0);
  });

  it("rejects a data directory outside the supported root before reading state or connecting", async () => {
    h = await fixture({ alternateDataDir: true });
    h.hooks.beforeRead = () => { throw new Error("Unexpected state read"); };
    await h.launch();
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "unsupportedDataDir" });
    await h.clock.advance(180_000);
    expect(h.host.connectionChecks).toEqual([]);
  });

  it("probes the host at least every 30 seconds and reports monitoring off when the master switch is off", async () => {
    h = await fixture({ settings: { enabled: false } });
    h.host.health = "noCredentials";
    await h.launch();
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "noCredentials", monitoring: false });
    await h.clock.advance(34_000);
    h.host.health = "ok";
    await h.clock.advance(330_000);
    const checks = h.host.connectionChecks;
    expect(checks.length).toBeGreaterThan(5);
    for (let i = 1; i < checks.length; i++) expect(checks[i]! - checks[i - 1]!).toBeLessThanOrEqual(30_000);
    const health = await h.ok(RPC.healthGet);
    expect(health).toMatchObject({ health: "ok", monitoring: false, lastScanAt: 0 });
    expect(h.clock.now() - health.heartbeatAt).toBeLessThan(90_000);
  });

  it("reports watch capacity and uses resolved folders consistently for discovery and routing", async () => {
    h = await fixture({ settings: { excludeFolders: ["/synthetic/real"] } });
    await h.seed();
    h.aliases.set("/synthetic/alias", "/synthetic/real/subdirectory");
    h.host.add("excluded-origin", { cwd: "/synthetic/alias" });
    for (let index = 0; index <= MAX_WATCHED_THREADS; index++) h.host.add(`watched-${index}`);
    await h.launch();
    await h.clock.advance(25_000);
    const { watching } = await h.ok(RPC.stateGet);
    expect(watching).toMatchObject({ count: MAX_WATCHED_THREADS, atCapacity: true });
    expect(watching.threads).toHaveLength(MAX_WATCHED_THREADS);
    expect(h.host.resultReads).not.toContain("excluded-origin");
    h.host.status("excluded-origin", "failed");
    await h.active.reportFailure(h.host.failure("excluded-origin"));
    expect(h.latest.handled["excluded-origin:turn-excluded-origin"]).toBeDefined();
    expect(h.run("excluded-origin")).toBeUndefined();
  });

  it("I5/I17 process rejection closes the live gate synchronously and logs only structured error details", async () => {
    h = await fixture({ registerGuards: true });
    await h.seed();
    const prior = process.listeners("unhandledRejection");
    const permit = deferred<void>();
    h.host.beforePermit = () => permit.promise;
    await h.launch();
    const onProcessRejection = process.listeners("unhandledRejection").find((listener) => !prior.includes(listener));
    expect(onProcessRejection).toBeDefined();
    await origin();
    await advanceTo("origin", "starting", 13_000);
    const privateText = "Synthetic private fault sentinel gamma eleven";
    const secret = `chc_${"Q".repeat(43)}`;
    const error = Object.assign(new Error(`${privateText} ${secret}`), { code: "SYNTHETIC_FAULT" });
    onProcessRejection!(error, Promise.resolve());
    permit.resolve(undefined);
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "faulted" });
    expect(await h.rpc(RPC.runsRelease, { runId: h.run("origin")!.id })).toMatchObject({ error: { code: "FROZEN" } });
    await h.clock.advance(80_000);
    expect(h.host.requests).toEqual([]);
    const logPath = path.join(h.dataDir, "backend.log");
    await eventually(() => expect(statSync(logPath, { throwIfNoEntry: false })?.size).toBeGreaterThan(0));
    const log = await readFile(logPath, "utf8");
    expect(log).toContain('"taskName":"unhandledRejection"');
    expect(log).toContain('"errorCode":"SYNTHETIC_FAULT"');
    expect(log).not.toContain(privateText);
    expect(log).not.toContain(secret);
    expect(h.notices.filter(({ kind }) => kind === "faulted")).toEqual([{ kind: "faulted" }]);
  });
});

it("relays two simultaneous monitored quota failures through rejection, queue, restart, quota recovery and completion", async () => {
  h = await fixture({ settings: { readHostLog: true, keepAwake: "runs" } });
  await h.seed();
  h.host.add("original-a");
  h.host.add("original-b");
  h.host.onStart = (request) => request.harnessId === "pi"
    ? { outcome: "rejected", errorCode: "HARNESS_NOT_FOUND" } : h.host.accept(request);
  await h.launch();
  await h.clock.advance(2_000);
  expect(h.host.resultReads).toEqual(expect.arrayContaining(["original-a", "original-b"]));
  h.host.status("original-a", "failed", QUOTA, "Synthetic progress one");
  h.host.status("original-b", "failed", QUOTA, "Synthetic progress two");
  await h.clock.advance(20_000);
  await eventually(() => expect(h.latest.runs).toHaveLength(2));
  expect(h.latest.runs.map(({ state }) => state)).toEqual(["grace", "grace"]);
  expect(h.wake).toContain("acquire");
  expect(h.host.requests).toHaveLength(0);
  const beforeGrace = h.clock.now();
  await h.launch();
  expect(h.latest.runs.every((run) => run.graceUntil! >= beforeGrace + 30_000)).toBe(true);
  await h.clock.advance(39_000);
  await eventually(() => {
    expect(h.latest.runs.map(({ state }) => state).sort()).toEqual(["queued", "running"]);
  });
  const first = h.latest.runs.find((run) => run.state === "running")!;
  const second = h.latest.runs.find((run) => run.state === "queued")!;
  const firstRequestIds = new Set(first.attempts.map(({ requestId }) => requestId));
  expect(h.host.requests.filter(({ requestId }) => firstRequestIds.has(requestId)).map(({ harnessId }) => harnessId)).toEqual(["pi", "claude-code"]);
  expect(first.attempts.map(({ outcome }) => outcome)).toEqual(["rejected", "accepted"]);
  expect(first.batons.at(-1)?.modelId).toBe("synthetic-model");
  const firstSuccessor = first.batons.at(-1)!.threadId;
  const failure = h.host.status(firstSuccessor, "failed", "Synthetic external error", "Synthetic successor progress");
  h.host.logEntries.set(firstSuccessor, { harnessId: "claude-code", threadId: firstSuccessor, turnId: failure.view.turn!.turnId, code: "quotaExhausted" });
  await h.clock.advance(65_000);
  await eventually(() => expect(h.run(first.origin.threadId)?.state).toBe("waitingReset"));
  expect(h.host.logReads).toContain(firstSuccessor);
  expect(h.run(first.origin.threadId)?.batons.at(-1)?.outcome).toBe("quota");
  expect(h.run(second.origin.threadId)?.state).toBe("waitingReset");
  expect(h.host.requests.map(({ harnessId }) => harnessId).sort()).toEqual(["claude-code", "pi", "pi"]);

  const retry = h.run(first.origin.threadId)!.retryAt!;
  await h.launch();
  expect(h.run(first.origin.threadId)?.retryAt).toBe(retry);
  expect(h.host.requests).toHaveLength(3);
  await h.clock.advance(retry - h.clock.now() + 15_000);
  await eventually(() => expect(h.latest.runs.map(({ state }) => state).sort()).toEqual(["queued", "running"]));
  const resumed = h.latest.runs.find((run) => run.state === "running")!;
  h.host.status(resumed.batons.at(-1)!.threadId, "completed");
  await h.clock.advance(30_000);
  await eventually(() => expect(h.run(resumed.origin.threadId)?.state).toBe("done"));
  const last = h.latest.runs.find((run) => run.state === "running")!;
  h.host.status(last.batons.at(-1)!.threadId, "completed");
  await h.clock.advance(85_000);
  await eventually(() => expect(h.latest.runs.map(({ state }) => state)).toEqual(["done", "done"]));
  expect(h.host.requests).toHaveLength(5);
  expect(new Set(h.host.requests.map(({ requestId }) => requestId)).size).toBe(5);
  for (const { runs } of h.observedWrites) {
    expect(runs.filter(({ state, hold }) => hold || state === "starting" || state === "confirming" || state === "running").length).toBeLessThanOrEqual(1);
  }
  expect(h.notices.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["grace", "startRejected", "startAccepted", "waitingReset", "done"]));
  expect(h.wake.at(-1)).toBe("release");
  const snapshot = await h.ok(RPC.stateGet);
  expect(snapshot.runs.every((run) => run.chainId === "default" && run.noteCode === "completed" && run.attempts.every((item) => item.sentAt !== undefined))).toBe(true);
});

describe("W6 send and claim invariants", () => {
  it.each(["freeze", "reconcile", "disabled", "revoked", "cached generation", "deadline", "attempt limit"] as const)(
    "I5 actual host receives nothing at the live gate after %s changes",
    async (reason) => {
      h = await fixture({ memoryStore: true });
      await h.seed();
      const permit = deferred<void>();
      h.host.beforePermit = () => permit.promise;
      await h.launch();
      await origin();
      await advanceTo("origin", "starting", 12_000);
      const run = h.run("origin")!;
      switch (reason) {
        case "freeze": h.active.freeze(); break;
        case "reconcile": {
          h.host.onResult = () => deferred<ThreadResultView>().promise;
          h.active.noteGap({ from: h.clock.now(), to: h.clock.now() + 61_000 });
          break;
        }
        case "disabled": {
          // Inject only the master-switch branch. Its public RPC also revokes each live run.
          const { settings } = await h.ok(RPC.stateGet);
          settings.enabled = false;
          expect(run.sendRevoked).toBe(false);
          break;
        }
        case "revoked": run.sendRevoked = true; break;
        case "cached generation": h.host.generation = "different-generation"; break;
        case "deadline": run.deadlineAt = h.clock.now(); break;
        case "attempt limit": {
          const attempt = run.attempts[0]!;
          run.attempts.unshift(...Array.from({ length: MAX_ATTEMPTS_PER_RUN }, (_, index) => ({ ...attempt, n: index + 2, outcome: "rejected" as const })));
          break;
        }
      }
      permit.resolve(undefined);
      await h.clock.advance();
      expect(h.host.requests).toEqual([]);
      if (reason === "freeze") {
        expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "faulted" });
        expect(h.notices.filter(({ kind }) => kind === "faulted")).toHaveLength(1);
      }
    },
  );

  it("I5 rejects an attempt recorded for the previous generation with healthy new credentials, then reviews and sends again", async () => {
    h = await fixture();
    await h.seed();
    const firstGeneration = h.host.generation;
    const nextGeneration = "replacement-generation";
    const permit = deferred<void>();
    let dispatchChecks = 0;
    h.host.beforePermit = () => { if (++dispatchChecks === 1) return permit.promise; };
    await h.launch();
    await origin();
    await advanceTo("origin", "starting", 12_000);
    expect(dispatchChecks).toBe(1);
    const firstAttempt = h.run("origin")!.attempts[0]!;
    expect(firstAttempt).toMatchObject({ hostGeneration: firstGeneration, outcome: "pending" });
    expect(firstAttempt.sentAt).toBeUndefined();

    h.host.generation = nextGeneration;
    h.host.add("generation-probe");
    // Successful dry-run reads verify the new generation and update the backend connection cache.
    const job = await h.ok(RPC.dryRunStart, { threadId: "generation-probe" });
    await h.clock.advance();
    expect(await h.ok(RPC.dryRunGet, job)).toMatchObject({ status: "done" });
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect((await h.ok(RPC.stateGet)).watching.reconciling).toBe(false);

    permit.resolve();
    await h.clock.advance();
    expect(h.host.requests).toEqual([]);
    const denied = h.run("origin")!;
    expect(denied.state).toBe("queued");
    expect(denied.attempts).toEqual([{ ...firstAttempt, outcome: "notSent" }]);
    const readsAfterDenial = h.host.resultReads.filter((id) => id === "origin").length;
    await advanceTo("origin", "running", 15_000);
    expect(h.host.resultReads.filter((id) => id === "origin").length).toBeGreaterThan(readsAfterDenial);
    const retry = h.run("origin")!.attempts[1]!;
    expect(retry).toMatchObject({ hostGeneration: nextGeneration, outcome: "accepted" });
    expect(retry.sentAt).toBeDefined();
    expect(h.host.requests.map(({ requestId }) => requestId)).toEqual([retry.requestId]);
  });

  it("I6 duplicate start effect dispatch cannot resend and an unclear start blocks only its folder until release", async () => {
    h = await fixture();
    await h.seed();
    const permit = deferred<void>();
    h.host.beforePermit = () => permit.promise;
    h.host.callPermitTwice = true;
    h.host.onStart = (request) => h.host.requests.length === 1 ? { outcome: "unclear" } : h.host.accept(request);
    await h.launch();
    await origin("same-folder-first");
    await origin("same-folder-second");
    await origin("other-folder", "/synthetic/other");
    await advanceTo("same-folder-first", "starting", 13_000);
    const run = h.run("same-folder-first")!;
    const effect = { type: "start" as const, attemptN: run.attempts.at(-1)!.n, tag: effectTag(run) };
    h.active.orchestrator.dispatch(effect);
    h.active.orchestrator.dispatch(effect);
    permit.resolve(undefined);
    await h.clock.advance(21_000);
    await eventually(() => {
      expect(h.run("same-folder-first")).toMatchObject({ state: "needsUser", hold: true, noteCode: "startUnclear" });
      expect(h.run("same-folder-second")?.state).toBe("queued");
      expect(h.run("other-folder")?.state).toBe("running");
    });
    expect(h.host.requests.map(({ cwd }) => cwd)).toEqual([WORK, "/synthetic/other"]);
    const held = h.run("same-folder-first")!;
    const reads = h.host.resultReads.length;
    await h.launch();
    await h.clock.advance(23_000);
    expect(h.host.requests).toHaveLength(2);
    expect(h.host.resultReads.length).toBeGreaterThan(reads);
    expect(h.run("same-folder-first")).toEqual(held);
    await h.ok(RPC.runsRelease, { runId: held.id });
    await h.clock.advance(8_000);
    await eventually(() => expect(h.host.requests.map(({ cwd }) => cwd)).toEqual([WORK, "/synthetic/other", WORK]));
    expect(h.run("same-folder-first")).toEqual({ ...held, hold: false });
  });

  it("I7 duplicate reports write the claim, grace run and quota pool atomically", async () => {
    h = await fixture();
    await h.seed();
    await h.launch();
    h.host.add("origin");
    h.host.status("origin", "failed");
    const failed = h.host.failure("origin");
    await Promise.all([h.active.reportFailure(failed), h.active.reportFailure(failed)]);
    const commits = h.observedWrites.filter(({ handled }) => Object.hasOwn(handled, "origin:turn-origin"));
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ runs: [{ state: "grace" }], pools: { codex: { tries: 1 } } });
    await advanceTo("origin", "running", 22_000);
    expect(h.host.requests).toHaveLength(1);
  });

  it("I15 reports during the start window stay unclaimed until the first turn is confirmed", async () => {
    h = await fixture({ settings: { readHostLog: true } });
    await h.seed();
    const response = deferred<DelegateStartResult>();
    h.host.onStart = (request) => h.host.requests.length === 1 ? response.promise : h.host.accept(request);
    await h.launch();
    await origin();
    await advanceTo("origin", "starting", 12_000);
    await eventually(() => expect(h.host.requests).toHaveLength(1));
    h.clock.jump(1);
    h.host.add("early-successor", { harnessId: "pi" });
    h.host.status("early-successor", "failed", "Synthetic external failure");
    h.host.logEntries.set("early-successor", {
      threadId: "early-successor", turnId: "turn-early-successor", harnessId: "pi", code: "quotaExhausted",
    });
    const failed = h.host.failure("early-successor");
    await Promise.all([h.active.reportFailure(failed), h.active.reportFailure(failed)]);
    expect(h.latest.handled["early-successor:turn-early-successor"]).toBeUndefined();
    response.resolve({ outcome: "accepted", threadId: "early-successor" });
    await h.clock.advance(40_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    expect(h.latest.handled["early-successor:turn-early-successor"]).toBeDefined();
    expect(h.latest.runs).toHaveLength(1);
    expect(h.latest.pools.pi?.tries).toBe(1);
    expect(h.host.requests).toHaveLength(2);
  });
});
