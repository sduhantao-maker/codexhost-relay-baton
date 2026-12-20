import { afterEach, expect, it } from "vitest";
import { CONFIRMATION_TIMEOUT_MS } from "../../src/core/limits.js";
import type { DelegateStartResult, ThreadMessagesView, ThreadResultView } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, fixture, fixtureChain, NOW, terminalRun, WORK } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

async function failOrigin(id = "origin", task?: string, updatedAt?: number) {
  h.host.add(id, task === undefined ? {} : { task });
  const failed = h.host.status(id, "failed");
  if (updatedAt !== undefined) failed.updatedAt = updatedAt;
  await h.active.reportFailure(h.host.failure(id));
}

it("W6-A replays a pool change already queued when a gap begins, after that run reconciles", async () => {
  h = await fixture();
  const future = NOW + 1_800_000;
  await h.seed({
    chains: [{ ...fixtureChain, steps: [fixtureChain.steps[0]!] }],
    pools: { pi: { version: 1, exhaustedAt: NOW, retryAt: future, tries: 1 } },
    poolCounter: 1,
  });
  await h.launch();
  await failOrigin();
  await h.clock.advance(15_000);
  expect(h.run("origin")).toMatchObject({ state: "waitingReset", retryAt: future });
  const read = deferred<ThreadResultView>();
  h.host.onResult = (id) => id === "origin" ? read.promise : h.host.result(id);
  const { orchestrator } = h.active;
  const observe = orchestrator.stateChanged.bind(orchestrator);
  // Queue the pool event first, then enter the gap before its serialized state mutation runs.
  orchestrator.stateChanged = () => {
    orchestrator.stateChanged = observe;
    observe();
    h.active.noteGap({ from: h.clock.now() - 61_000, to: h.clock.now() });
  };
  await h.ok(RPC.poolsClear, { pool: "pi", expectVersion: 1 });
  await h.clock.advance(5_000);
  expect((await h.ok(RPC.stateGet)).watching.reconciling).toBe(true);
  expect(h.host.requests).toHaveLength(0);
  read.resolve(h.host.result("origin"));
  await h.clock.advance(25_000);
  expect(h.clock.now()).toBeLessThan(future);
  expect(h.run("origin")).toMatchObject({ state: "running", cycle: 1 });
  expect(h.host.requests.map(({ harnessId }) => harnessId)).toEqual(["pi"]);
});

it("W6-B rearms an early confirmation timer to the exact remaining wall-clock deadline after a small rollback", async () => {
  h = await fixture();
  const monotonicNow = h.clock.now;
  let offset = 0;
  h.clock.now = () => monotonicNow() + offset;
  await h.seed();
  h.host.onStart = (request) => {
    const result = h.host.accept(request);
    if (result.outcome === "accepted") h.host.threads.get(result.threadId)!.hasFirstTurn = false;
    return result;
  };
  await h.launch();
  await h.clock.advance(1_237);
  await failOrigin();
  await h.clock.advance(15_000);
  expect(h.run("origin")?.state).toBe("confirming");
  const expiresAt = h.run("origin")!.stateSince + CONFIRMATION_TIMEOUT_MS;
  await h.clock.advance(expiresAt - h.clock.now() - 1);
  offset = -1_203;
  await h.clock.advance(1);
  expect(h.clock.now()).toBe(expiresAt - 1_203);
  expect(h.run("origin")?.state).toBe("confirming");
  await h.clock.advance(1_202);
  expect(h.run("origin")?.state).toBe("confirming");
  expect((await h.ok(RPC.stateGet)).watching.lastGap).toBeUndefined();
  await h.clock.advance(1);
  expect(h.clock.now()).toBe(expiresAt);
  expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true, stateSince: expiresAt });
});

it("W6-B discards a read issued in grace after advancing to packing and observes the next read", async () => {
  h = await fixture();
  await h.seed();
  await h.launch();
  const late = deferred<ThreadResultView>();
  const pack = deferred<ThreadMessagesView>();
  let originReads = 0;
  h.host.onResult = (id) => id === "origin" && ++originReads === 1 ? late.promise : h.host.result(id);
  await failOrigin();
  h.host.onMessages = (id) => id === "origin" ? pack.promise : h.host.messages(id);
  await h.clock.advance(11_000);
  expect(h.run("origin")?.state).toBe("packing");
  const changed = { ...h.host.result("origin"), status: "running" as const, turn: { status: "running" as const, turnId: "different-turn" } };
  late.resolve(changed);
  await h.clock.advance();
  expect(h.run("origin")?.state).toBe("packing");
  h.host.threads.get("origin")!.view = changed;
  await h.clock.advance(22_000);
  expect(h.run("origin")).toMatchObject({ state: "stopped", noteCode: "originContinued" });
  pack.resolve(h.host.messages("origin"));
  await h.clock.advance(10_000);
  expect(h.host.requests).toHaveLength(0);
});

it("W6-B an in-flight pre-gap read cannot reconcile the same queued phase", async () => {
  h = await fixture();
  const hold = { ...terminalRun("held", 100), state: "needsUser" as const, hold: true };
  await h.seed({ runs: [hold] });
  await h.launch();
  await failOrigin();
  await h.clock.advance(15_000);
  expect(h.run("origin")?.state).toBe("queued");
  const beforeGap = deferred<ThreadResultView>();
  const afterGap = deferred<ThreadResultView>();
  let reads = 0;
  h.host.onResult = (id) => id === "origin" ? (++reads === 1 ? beforeGap.promise : afterGap.promise) : h.host.result(id);
  await h.clock.advance(20_000);
  expect(reads).toBe(1);
  h.active.noteGap({ from: h.clock.now() - 61_000, to: h.clock.now() });
  await h.ok(RPC.runsRelease, { runId: hold.id });
  beforeGap.resolve(h.host.result("origin"));
  await h.clock.advance(10_000);
  expect(reads).toBe(2);
  expect((await h.ok(RPC.stateGet)).watching.reconciling).toBe(true);
  expect(h.host.requests).toHaveLength(0);
  afterGap.resolve(h.host.result("origin"));
  await h.clock.advance(12_000);
  expect((await h.ok(RPC.stateGet)).watching.reconciling).toBe(false);
  expect(h.run("origin")?.state).toBe("running");
  expect(h.host.requests).toHaveLength(1);
});

it("W6-C reviews only the highest-priority queued candidate while its review is pending", async () => {
  h = await fixture();
  const hold = { ...terminalRun("held", 100), state: "needsUser" as const, hold: true };
  await h.seed({ runs: [hold] });
  await h.launch();
  await failOrigin("older", "Synthetic task for older queued origin", NOW - 2_000);
  await failOrigin("newer", "Synthetic task for newer queued origin", NOW - 500);
  await h.clock.advance(14_000);
  expect(h.run("older")?.state).toBe("queued");
  expect(h.run("newer")?.state).toBe("queued");
  const review = deferred<ThreadResultView>();
  const reviews: string[] = [];
  h.host.onResult = (id) => {
    reviews.push(id);
    return id === "newer" ? review.promise : h.host.result(id);
  };
  await h.ok(RPC.runsRelease, { runId: hold.id });
  h.active.orchestrator.tick();
  await h.clock.advance(1);
  h.active.orchestrator.tick();
  await h.clock.advance(1);
  expect(reviews).toEqual(["newer"]);
  expect(h.host.requests).toHaveLength(0);
  review.resolve(h.host.result("newer"));
  await h.clock.advance(9_000);
  expect(h.host.requests).toHaveLength(1);
  expect(h.host.requests[0]?.task).toContain("Synthetic task for newer queued origin");
  expect(h.run("newer")?.state).toBe("running");
  expect(h.run("older")?.state).toBe("queued");
});

it.each(["empty", "missingTurnId"] as const)("keeps the last successful %s confirmation read over restart and subsequent read failure", async (evidence) => {
  h = await fixture();
  await h.seed();
  h.host.onStart = (request) => {
    const result = h.host.accept(request);
    if (result.outcome === "accepted") h.host.threads.get(result.threadId)!.hasFirstTurn = evidence === "missingTurnId";
    return result;
  };
  if (evidence === "missingTurnId") {
    h.host.onMessages = (id) => {
      const view = h.host.messages(id);
      return id.startsWith("successor-") ? { ...view, turn: null, turns: view.turns.map((turn) => ({ ...turn, turnId: null })) } : view;
    };
  }
  await h.launch();
  await failOrigin();
  await h.clock.advance(20_000);
  expect(h.run("origin")?.state).toBe("confirming");
  const attempt = h.run("origin")!.attempts.at(-1)!;
  expect(attempt.confirmationRead).toBe(evidence);
  const expiresAt = h.run("origin")!.stateSince + CONFIRMATION_TIMEOUT_MS;
  h.host.quarantined.add(attempt.threadId!);
  await h.launch();
  expect(h.run("origin")!.attempts.at(-1)?.confirmationRead).toBe(evidence);
  await h.clock.advance(expiresAt - h.clock.now());
  expect(h.run("origin")).toMatchObject({
    state: "needsUser", hold: true, noteCode: evidence === "empty" ? "emptySession" : "confirmationUnclear",
    attempts: [{ outcome: evidence === "empty" ? "emptySession" : "accepted" }],
  });
  expect(h.host.requests).toHaveLength(1);
});

it("keeps the effective model from the accepted response until first-turn confirmation after restart", async () => {
  h = await fixture();
  await h.seed();
  h.host.onStart = (request) => {
    const result = h.host.accept(request);
    if (result.outcome === "accepted") h.host.threads.get(result.threadId)!.hasFirstTurn = false;
    return result;
  };
  await h.launch();
  await failOrigin();
  await h.clock.advance(20_000);
  const attempt = h.run("origin")!.attempts.at(-1)!;
  expect(h.run("origin")?.state).toBe("confirming");
  expect(attempt.effectiveModelId).toBe("synthetic-model");
  h.host.threads.get(attempt.threadId!)!.hasFirstTurn = true;
  await h.launch();
  await h.clock.advance(10_000);
  expect(h.run("origin")?.state).toBe("running");
  expect(h.run("origin")?.batons.at(-1)?.modelId).toBe("synthetic-model");
  expect(h.host.requests).toHaveLength(1);
});

it("defers repeated ordinary reports for a successor created in the same millisecond as its send", async () => {
  h = await fixture({ settings: { readHostLog: true } });
  await h.seed();
  const response = deferred<DelegateStartResult>();
  h.host.onStart = (request) => {
    if (h.host.requests.length > 1) return h.host.accept(request);
    h.host.add("same-ms", { cwd: WORK, harnessId: request.harnessId });
    h.host.status("same-ms", "failed", "Synthetic external failure");
    return response.promise;
  };
  await h.launch();
  await failOrigin();
  await h.clock.advance(15_000);
  const report = h.host.failure("same-ms");
  expect(h.run("origin")!.attempts[0]!.sentAt).toBe(h.host.threads.get("same-ms")!.createdAt);
  await Promise.all([h.active.reportFailure(report), h.active.reportFailure(report)]);
  expect(h.latest.handled["same-ms:turn-same-ms"]).toBeUndefined();
  h.host.logEntries.set("same-ms", { threadId: "same-ms", turnId: "turn-same-ms", harnessId: "pi", code: "quotaExhausted" });
  response.resolve({ outcome: "accepted", threadId: "same-ms" });
  await h.clock.advance(30_000);
  expect(h.latest.handled["same-ms:turn-same-ms"]).toBeDefined();
  expect(h.latest.runs).toHaveLength(1);
  expect(h.run("origin")?.batons[1]?.outcome).toBe("quota");
  expect(h.latest.pools.pi?.tries).toBe(1);
});

it("an ordinary report cannot claim a confirmed baton before its own failure read", async () => {
  h = await fixture({ settings: { readHostLog: true } });
  await h.seed();
  await h.launch();
  await failOrigin();
  await h.clock.advance(15_000);
  const successor = h.run("origin")!.batons.at(-1)!;
  expect(h.run("origin")?.state).toBe("running");
  const { threadId, watchedTurnId: turnId, harnessId } = successor;
  h.host.status(threadId, "failed", "Synthetic external failure without a log result yet");
  await h.active.reportFailure(h.host.failure(threadId));
  expect(h.latest.handled[`${threadId}:${turnId}`]).toBeUndefined();
  expect(h.run("origin")?.state).toBe("running");
  h.host.logEntries.set(threadId, { threadId, turnId, harnessId, code: "quotaExhausted" });
  await h.clock.advance(30_000);
  expect(h.latest.handled[`${threadId}:${turnId}`]).toBeDefined();
  expect(h.run("origin")?.batons[1]?.outcome).toBe("quota");
  expect(h.latest.pools.pi?.tries).toBe(1);
});

it("treats a fresh accepted response with an empty thread id as unclear and keeps the folder held", async () => {
  h = await fixture();
  await h.seed();
  h.host.onStart = () => ({ outcome: "accepted", threadId: "" });
  await h.launch();
  await failOrigin();
  await h.clock.advance(18_000);
  expect(h.host.requests).toHaveLength(1);
  expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true, noteCode: "startUnclear" });
  expect(h.host.messageReads).not.toContain("");
});


it("expires a recovered legacy confirmation with an empty thread id while preserving its hold", async () => {
  h = await fixture();
  const baseline = terminalRun("origin", 0);
  const confirming = {
    ...baseline, state: "confirming" as const,
    attempts: [{
      n: 1, stepId: "reject-first", harnessId: "pi", pool: "pi", poolVersionSeen: 0,
      packageHash: "synthetic-hash", requestId: "synthetic-request", hostGeneration: h.host.generation,
      sentAt: NOW - 1, outcome: "accepted" as const, threadId: "",
    }],
  };
  await h.seed({ runs: [confirming] });
  await h.launch();
  await h.clock.advance(CONFIRMATION_TIMEOUT_MS - 1);
  expect(h.run("origin")?.state).toBe("confirming");
  await h.clock.advance(1);
  expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true, noteCode: "confirmationUnclear" });
  expect(h.host.messageReads).not.toContain("");
  expect(h.host.requests).toHaveLength(0);
  expect(await h.ok(RPC.runsRelease, { runId: confirming.id })).toMatchObject({ state: "needsUser", hold: false });
});

it.each([false, true])("reuses content through a fast baton failure and rejection when available (restarted: %s)", async (restart) => {
  h = await fixture({ settings: { readHostLog: true } });
  await h.seed({ chains: [{ ...fixtureChain, steps: [
    { id: "first", harnessId: "pi", enabled: true },
    { id: "rejected", harnessId: "workbuddy", enabled: true },
    { id: "last", harnessId: "claude-code", enabled: true },
  ] }] });
  h.host.onStart = (request) => request.harnessId === "workbuddy"
    ? { outcome: "rejected", errorCode: "HARNESS_NOT_FOUND" }
    : h.host.accept(request);
  await h.launch();
  await failOrigin("origin", "Synthetic original task for reuse regression");
  await h.clock.advance(23_000);
  expect(h.run("origin")?.state).toBe("running");
  const prior = h.run("origin")!.batons.at(-1)!;
  const originReads = h.host.messageReads.filter((id) => id === "origin").length;
  if (restart) await h.launch();
  h.host.status(prior.threadId, "failed", "Synthetic external failure", "Synthetic successor-only progress");
  h.host.logEntries.set(prior.threadId, { harnessId: prior.harnessId, threadId: prior.threadId, turnId: prior.watchedTurnId, code: "quotaExhausted" });
  await h.clock.advance(75_000);
  expect(h.host.requests.map(({ harnessId }) => harnessId)).toEqual(["pi", "workbuddy", "claude-code"]);
  expect(h.run("origin")?.state).toBe("running");
  const context = h.host.requests.at(-1)!.task;
  expect(context).toContain("Synthetic original task for reuse regression");
  const finalOriginReads = h.host.messageReads.filter((id) => id === "origin").length;
  if (restart) {
    expect(finalOriginReads).toBeGreaterThan(originReads);
    expect(context).toContain("Synthetic successor-only progress");
  } else {
    expect(finalOriginReads).toBe(originReads);
    expect(context).not.toContain("Synthetic successor-only progress");
  }
});


it.each(["before", "after"] as const)("I8 crashes %s an empty confirmation read commits", async (edge) => {
  h = await fixture();
  await h.seed();
  h.host.onStart = (request) => {
    const result = h.host.accept(request);
    if (result.outcome === "accepted") h.host.threads.get(result.threadId)!.hasFirstTurn = false;
    return result;
  };
  await h.launch();
  let crashed = false;
  h.hooks[edge === "before" ? "beforeWrite" : "afterWrite"] = (next) => {
    if (crashed || next.runs[0]?.attempts.at(-1)?.confirmationRead !== "empty") return;
    crashed = true;
    h.active.stop();
    throw new Error("Synthetic crash at confirmation evidence commit");
  };
  await failOrigin();
  await h.clock.advance(20_000);
  expect(crashed).toBe(true);
  const saved = h.run("origin")!;
  expect(saved.state).toBe("confirming");
  expect(saved.attempts.at(-1)?.confirmationRead).toBe(edge === "after" ? "empty" : undefined);
  h.host.quarantined.add(saved.attempts.at(-1)!.threadId!);
  delete h.hooks.beforeWrite;
  delete h.hooks.afterWrite;
  await h.launch();
  await h.clock.advance(saved.stateSince + CONFIRMATION_TIMEOUT_MS - h.clock.now());
  expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true,
    noteCode: edge === "after" ? "emptySession" : "confirmationUnclear" });
  expect(h.host.requests).toHaveLength(1);
});
