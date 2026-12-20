import { expect, test } from "vitest";
import type { Attempt, PersistedState, RelayRun, RunState } from "../../src/core/model.js";
import type { FailureObservation } from "../../src/core/ports.js";
import { handledKey, route } from "../../src/core/route.js";
import type { RouteContext } from "../../src/core/route.js";

const ordinary: Extract<FailureObservation, { source: "ordinary" }> = {
  source: "ordinary",
  evidence: {
    threadId: "successor",
    turnId: "failed",
    harnessId: "codex",
    turnStatus: "failed",
    message: "You've hit your usage limit.",
    hostGeneration: "generation",
  },
  running: { threadId: "successor", turnId: "failed", hostGeneration: "generation", observedAt: 30 },
  progress: [],
  firstSeenAt: 20,
  observedAt: 40,
  topLevel: true,
};
const baton: FailureObservation = {
  source: "baton",
  runId: "run",
  evidence: ordinary.evidence,
  progress: [],
  observedAt: ordinary.observedAt,
};
const ctx = { cwdId: { dev: 1, ino: 2 }, enabled: true, relayChildren: true, excluded: false, topLevel: true } as const;
const key = handledKey("successor", "failed");
const attempt = {
  n: 1,
  stepId: "next",
  harnessId: "codex",
  pool: "codex",
  poolVersionSeen: 0,
  requestId: "request",
  packageHash: "hash",
  hostGeneration: "generation",
  sentAt: 10,
  outcome: "accepted",
  threadId: "successor",
} satisfies Attempt;

function run(state: RunState, attempts: Attempt[] = [attempt]): RelayRun {
  return {
    id: "run",
    origin: { threadId: "origin", title: "", harnessId: "codex", failedTurnId: "initial" },
    cwd: "/workspace-alias",
    cwdReal: "/workspace",
    cwdId: ctx.cwdId,
    chain: { id: "default", name: "", steps: [], whenExhausted: "stop" },
    maxHops: 6,
    batons: [
      { threadId: "origin", attemptN: null, harnessId: "codex", pool: "codex", watchedTurnId: "initial", startedAt: 0 },
      { threadId: "successor", attemptN: 1, harnessId: "codex", pool: "codex", watchedTurnId: "failed", startedAt: 10 },
    ],
    attempts,
    cycle: 0,
    usedSteps: ["next"],
    deadSteps: [],
    sendRevoked: false,
    hold: false,
    state,
    stateSince: 10,
    createdAt: 0,
    updatedAt: 10,
  };
}

function snapshot(runs: RelayRun[] = [], handled: Record<string, number> = {}): Pick<PersistedState, "handled" | "runs"> {
  return { runs, handled };
}

test("I7: discards an already handled observation before considering its run", () => {
  const running = snapshot([run("running")], { [key]: 0 });
  expect(route(ordinary, running, ctx)).toEqual({ kind: "discard" });
  expect(route(baton, running, ctx)).toEqual({ kind: "discard" });
});

test("routes an exact current baton before applying the ordinary-dialogue gates", () => {
  const expected = {
    kind: "run",
    runId: "run",
    event: {
      type: "batonFailed",
      threadId: "successor",
      turnId: "failed",
      classification: { kind: "quota", rule: "codex-usage" },
      observedAt: 40,
    },
    handledKey: key,
  };
  const disabled = { ...ctx, enabled: false, excluded: true, topLevel: false };
  expect(route(baton, snapshot([run("running")]), disabled)).toEqual(expected);
  expect(route(ordinary, snapshot([run("running")]), disabled)).toEqual({ kind: "defer" });
});

test("W1-01: an ordinary failure leaves the current baton for the run's quota evidence", () => {
  const evidence = {
    ...ordinary.evidence,
    harnessId: "claude-code",
    message: "External Harness failed during execution",
  };
  const running = snapshot([run("running")]);
  expect(route({ ...ordinary, evidence }, running, ctx)).toEqual({ kind: "defer" });
  expect(route({ ...baton, evidence: { ...evidence, logCode: "quotaExhausted" } }, running, ctx)).toMatchObject({
    kind: "run",
    runId: "run",
    handledKey: key,
    event: { classification: { kind: "quota", rule: "external-log-quota" } },
  });
});

test("W1-01: stale baton reports cannot claim a failure or mark it handled", () => {
  const running = snapshot([run("running")]);
  expect(route({ ...baton, runId: "different-run" }, running, ctx)).toEqual({ kind: "discard" });
  expect(route({ ...baton, evidence: { ...baton.evidence, turnId: "later" } }, running, ctx))
    .toEqual({ kind: "discard" });
  expect(route(baton, snapshot([run("done")]), ctx)).toEqual({ kind: "discard" });
  expect(route(baton, snapshot(), ctx)).toEqual({ kind: "discard" });
});

test("does not claim a later turn, a previous baton, or a terminal run's failure", () => {
  const newerTurn = {
    ...ordinary,
    evidence: { ...ordinary.evidence, turnId: "later" },
    running: { ...ordinary.running, turnId: "later" },
  };
  expect(route(newerTurn, snapshot([run("running")]), ctx)).toMatchObject({
    kind: "ordinary", action: "classify",
  });
  const previous = {
    ...ordinary,
    evidence: { ...ordinary.evidence, threadId: "origin", turnId: "initial" },
    running: { ...ordinary.running, threadId: "origin", turnId: "initial" },
  };
  expect(route(previous, snapshot([run("running")]), ctx)).toMatchObject({
    kind: "ordinary", action: "classify",
  });
  expect(route(ordinary, snapshot([run("done")]), ctx)).toMatchObject({
    kind: "ordinary", action: "classify",
  });
});

test.each(["starting", "confirming"] as const)("defers an ordinary observation in the just-started folder during %s", (state) => {
  expect(route(ordinary, snapshot([run(state)]), ctx)).toEqual({ kind: "defer" });
  expect(route({ ...ordinary, createdAt: 11 }, snapshot([run(state)]), { ...ctx, enabled: false }))
    .toEqual({ kind: "defer" });
  expect(route({ ...ordinary, createdAt: 10 }, snapshot([run(state)]), ctx))
    .toEqual({ kind: "defer" });
  expect(route({ ...ordinary, firstSeenAt: 10 }, snapshot([run(state)]), ctx))
    .toEqual({ kind: "defer" });
});

test("does not defer without a matching folder identity, a sent attempt, or an appearance at or after sending", () => {
  const { cwdId: _cwdId, ...unresolved } = ctx;
  const { sentAt: _sentAt, ...unsent } = attempt;
  const starting = snapshot([run("starting")]);
  const expected = { kind: "ordinary", action: "classify", handledKey: key };
  expect(route(ordinary, starting, unresolved)).toEqual(expected);
  expect(route(ordinary, starting, { ...ctx, cwdId: { dev: 3, ino: 2 } })).toEqual(expected);
  expect(route(ordinary, starting, { ...ctx, cwdId: { dev: 1, ino: 3 } })).toEqual(expected);
  expect(route(ordinary, snapshot([run("starting", [attempt, { ...unsent, n: 2, outcome: "pending" }])]), ctx))
    .toEqual(expected);
  expect(route({ ...ordinary, createdAt: 0 }, starting, ctx)).toEqual(expected);
});

test("re-evaluates deferred observations after confirmation or a rejected start", () => {
  expect(route(ordinary, snapshot([run("starting")]), ctx)).toEqual({ kind: "defer" });
  expect(route(ordinary, snapshot([run("confirming")]), ctx)).toEqual({ kind: "defer" });
  expect(route(baton, snapshot([run("running")]), ctx)).toMatchObject({ kind: "run", handledKey: key });
  expect(route(ordinary, snapshot([run("packing")]), ctx))
    .toEqual({ kind: "ordinary", action: "classify", handledKey: key });
});

test("W1-02: a successor appearing at sentAt remains claimable after confirmation", () => {
  const sameMillisecond = { ...ordinary, createdAt: attempt.sentAt };
  const starting = snapshot([run("starting")]);
  for (let delivery = 0; delivery < 2; delivery++) {
    expect(route(sameMillisecond, starting, ctx)).toEqual({ kind: "defer" });
  }
  const running = snapshot([run("running")]);
  const claimed = route(baton, running, ctx);
  expect(claimed).toMatchObject({ kind: "run", handledKey: key });
  const handled = snapshot(running.runs, { [key]: sameMillisecond.observedAt });
  expect(route(baton, handled, ctx)).toEqual({ kind: "discard" });
  expect(route(sameMillisecond, handled, ctx)).toEqual({ kind: "discard" });
});

test("distinguishes ordinary classification, handled-only, and unresolved parents", () => {
  const expected = { kind: "ordinary", action: "handledOnly", handledKey: key };
  const gates: RouteContext[] = [
    { ...ctx, enabled: false },
    { ...ctx, topLevel: false, relayChildren: false },
    { ...ctx, excluded: true },
    { ...ctx, excluded: true, topLevel: "unknown" },
  ];
  for (const gate of gates) expect(route(ordinary, snapshot(), gate)).toEqual(expected);
  expect(route(ordinary, snapshot(), { ...ctx, topLevel: "unknown" }))
    .toEqual({ kind: "ordinary", action: "awaitParents" });
  expect(route(ordinary, snapshot(), ctx)).toEqual({ kind: "ordinary", action: "classify", handledKey: key });
  expect(route(ordinary, snapshot(), { ...ctx, topLevel: false }))
    .toEqual({ kind: "ordinary", action: "classify", handledKey: key });
  for (const mismatch of [{ threadId: "other" }, { turnId: "other" }, { hostGeneration: "other" }]) {
    const neverSawRunning = { ...ordinary, running: { ...ordinary.running, ...mismatch } };
    expect(route(neverSawRunning, snapshot(), ctx)).toEqual(expected);
  }
});

test("discards a non-failure even if it identifies the current baton", () => {
  expect(route({ ...baton, evidence: { ...baton.evidence, turnStatus: "completed" } }, snapshot([run("running")]), ctx))
    .toEqual({ kind: "discard" });
  expect(route({
    ...baton,
    evidence: { ...baton.evidence, harnessId: "antigravity", turnStatus: "completed", message: "Normal completed reply." },
  }, snapshot([run("running")]), ctx)).toEqual({ kind: "discard" });
});

test("routes Antigravity rule 0 completed evidence for both current batons and ordinary conversations", () => {
  const agyQuota = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 42m31s.";
  const agyEvidence = {
    ...ordinary.evidence,
    harnessId: "antigravity",
    turnStatus: "completed",
    message: agyQuota,
  };
  const agyRun = run("running");
  agyRun.batons[1] = { ...agyRun.batons[1]!, harnessId: "antigravity", pool: "antigravity" };
  expect(route({ ...baton, evidence: agyEvidence }, snapshot([agyRun]), ctx)).toEqual({
    kind: "run",
    runId: "run",
    event: {
      type: "batonFailed",
      threadId: "successor",
      turnId: "failed",
      classification: {
        kind: "quota",
        rule: "antigravity-quota",
        resetsAt: baton.observedAt + (42 * 60 + 31) * 1_000,
      },
      observedAt: baton.observedAt,
    },
    handledKey: key,
  });
  expect(route({ ...ordinary, evidence: agyEvidence }, snapshot([agyRun]), ctx)).toEqual({ kind: "defer" });
  expect(route({ ...ordinary, evidence: agyEvidence }, snapshot(), ctx))
    .toEqual({ kind: "ordinary", action: "classify", handledKey: key });
});

test("W16: defers an ordinary observation matching a running baton's renumbered turn 1, but still classifies turn 2+", () => {
  const renumbered = {
    ...ordinary,
    evidence: { ...ordinary.evidence, turnId: "renumbered-turn-1" },
    running: { ...ordinary.running, turnId: "renumbered-turn-1" },
  };
  const running = snapshot([run("running")]);
  expect(route(renumbered, running, { ...ctx, turnNumber: 1 })).toEqual({ kind: "defer" });
  expect(route(renumbered, running, { ...ctx, turnNumber: 2 })).toMatchObject({ kind: "ordinary", action: "classify" });
  expect(route(renumbered, running, ctx)).toMatchObject({ kind: "ordinary", action: "classify" });
});

test("W16: defers an ordinary observation matching the anchored failed turn of an active run's origin", () => {
  const originRenumbered = {
    ...ordinary,
    evidence: { ...ordinary.evidence, threadId: "origin", turnId: "renumbered-origin" },
    running: { ...ordinary.running, threadId: "origin", turnId: "renumbered-origin" },
  };
  for (const state of ["asking", "grace", "packing", "queued", "waitingReset"] as const) {
    expect(route(originRenumbered, snapshot([run(state)]), { ...ctx, sameOriginTurn: true }), state).toEqual({ kind: "defer" });
    expect(route(originRenumbered, snapshot([run(state)]), ctx), state).toMatchObject({ kind: "ordinary", action: "classify" });
  }
  expect(route(originRenumbered, snapshot([run("done")]), { ...ctx, sameOriginTurn: true })).toMatchObject({
    kind: "ordinary", action: "classify",
  });
});
