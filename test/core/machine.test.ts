import { describe, expect, it } from "vitest";
import { ASK_REMINDER_INTERVAL_MS, CONFIRMATION_TIMEOUT_MS, FAST_FAILURE_WINDOW_MS, MAX_ATTEMPTS_PER_RUN, MAX_RELAY_CYCLES, POOL_CLEAR_AFTER_MS } from "../../src/core/limits.js";
import { RUN_NOTE_MESSAGES, begin, effectTag, eventPriority, recover, step } from "../../src/core/machine.js";
import type { EffectTag, MachineContext, MachineEvent, RunNoteCode, StepResult } from "../../src/core/machine.js";
import type { Attempt, Baton, PoolState, RelayRun, RunState } from "../../src/core/model.js";
import { previewNextStep } from "../../src/core/chain.js";
import { markPool } from "../../src/core/pools.js";
import { canDequeue } from "../../src/core/queue.js";

const NOW = 1_000_000;
const active: RunState[] = ["grace", "asking", "packing", "queued", "starting", "confirming", "running", "waitingReset"];
const terminal: RunState[] = ["done", "stopped", "needsUser"];
const identity = { threadId: "successor", turnId: "first-turn" };
const quota = { kind: "quota", rule: "quota-rule" } as const;
const firstAttempt: Attempt = {
  n: 1,
  stepId: "a",
  harnessId: "next",
  pool: "pool-a",
  poolVersionSeen: 2,
  packageHash: "hash-a",
  requestId: "rb-run-1",
  hostGeneration: "generation",
  outcome: "pending",
};
const successor: Baton = {
  threadId: identity.threadId,
  watchedTurnId: identity.turnId,
  attemptN: 1,
  pool: firstAttempt.pool,
  harnessId: firstAttempt.harnessId,
  startedAt: NOW - 200_000,
};

function fixture(state: RunState, patch: Partial<RelayRun> = {}): RelayRun {
  const hasSuccessor = state === "running" || state === "done";
  const hasAttempt = hasSuccessor || state === "confirming" || state === "starting";
  const accepted: Attempt = { ...firstAttempt, sentAt: successor.startedAt, outcome: "accepted", threadId: successor.threadId };
  const origin = { threadId: "origin", title: "Origin", harnessId: "origin-harness", failedTurnId: "failed-turn" };
  const originBaton: Baton = {
    threadId: origin.threadId, watchedTurnId: origin.failedTurnId, harnessId: origin.harnessId,
    startedAt: 10, endedAt: 20, outcome: "quota", attemptN: null, pool: origin.harnessId,
  };
  return {
    id: "run",
    origin,
    cwd: "/workspace",
    cwdReal: "/workspace-real",
    cwdId: { dev: 1, ino: 2 },
    chain: { id: "chain", name: "Chain", whenExhausted: "wait", steps: [
      { id: "a", harnessId: "next", pool: "pool-a", enabled: true, modelId: "requested", thinkingOptionId: "effort" },
      { id: "b", harnessId: "fallback", enabled: true },
    ] },
    maxHops: 6,
    batons: hasSuccessor ? [originBaton, successor] : [originBaton],
    attempts: hasAttempt ? [state === "starting" ? firstAttempt : accepted] : [],
    cycle: 0,
    usedSteps: hasAttempt || state === "waitingReset" ? ["a"] : [],
    deadSteps: [],
    sendRevoked: false,
    hold: false,
    state,
    stateSince: NOW - 300_000,
    createdAt: 20,
    updatedAt: NOW - 300_000,
    deadlineAt: NOW + 10_000,
    ...(state === "grace" ? { graceUntil: NOW } : {}),
    ...(state === "asking" ? { askReminderAt: NOW } : {}),
    ...(state === "waitingReset" ? { retryAt: NOW } : {}),
    ...(state === "queued" || state === "starting" ? { selected: { stepId: "a", packageHash: "hash-a" } } : {}),
    ...patch,
  };
}

function context(patch: Partial<MachineContext> = {}): MachineContext {
  return {
    now: NOW, settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: false },
    pools: {}, hostGeneration: "generation", reconciled: true, canDequeue: true,
    ...patch,
  };
}

function pool(retryAt: number, patch: Partial<PoolState> = {}): PoolState {
  return { version: 2, exhaustedAt: 5, retryAt, tries: 1, ...patch };
}

type WithoutTag<Event> = Event extends { tag: EffectTag } ? Omit<Event, "tag"> : Event;
type EventBody = WithoutTag<MachineEvent>;

function tagged(run: RelayRun, event: EventBody): MachineEvent {
  return { ...event, tag: effectTag(run) };
}

interface Case {
  name: string;
  event: EventBody;
  expect: Partial<Record<RunState, string>>;
  run?: (run: RelayRun) => Partial<RelayRun>;
  ctx?: Partial<MachineContext>;
  untagged?: true;
  omitDeadline?: true;
}

const aborts = (value: string) => ({ grace: value, asking: value, packing: value, queued: value, waitingReset: value });
const blocked = { "pool-a": pool(NOW + 1_000), fallback: pool(NOW + 2_000) };
const later = { stateSince: NOW - CONFIRMATION_TIMEOUT_MS };
const cases: Case[] = [
  { name: "cancel", event: { type: "runs.cancel" }, expect: aborts("stopped") },
  { name: "release", event: { type: "runs.release" }, expect: {} },
  { name: "origin continued", event: { type: "originContinued" }, expect: aborts("stopped") },
  { name: "origin unreadable for ten minutes", event: { type: "originUnreadable" }, expect: aborts("needsUser/notify") },
  { name: "disable", event: { type: "sendRevoked", reason: "disabled" }, expect: aborts("stopped") },
  { name: "exclude", event: { type: "sendRevoked", reason: "excluded" }, expect: aborts("stopped") },
  { name: "grace due", event: { type: "graceReached" }, expect: { grace: "grace/reviewOrigin" } },
  { name: "grace early", event: { type: "graceReached" }, run: () => ({ graceUntil: NOW + 1 }), expect: {} },
  { name: "grace unreconciled", event: { type: "graceReached" }, ctx: { reconciled: false }, expect: {} },
  { name: "ask reminder due", event: { type: "askReminderDue" }, expect: { asking: "asking/timer,notify" } },
  { name: "ask reminder early", event: { type: "askReminderDue" }, run: () => ({ askReminderAt: NOW + 1 }), expect: {} },
  { name: "ask reminder unreconciled", event: { type: "askReminderDue" }, ctx: { reconciled: false }, expect: {} },
  { name: "answer plan", event: { type: "runs.answer", choice: { kind: "plan" } }, expect: { asking: "packing/timer,preparePacking" } },
  { name: "answer plan without deadline", event: { type: "runs.answer", choice: { kind: "plan" } }, omitDeadline: true, expect: { asking: "packing/preparePacking" } },
  { name: "answer plan when all pools blocked", event: { type: "runs.answer", choice: { kind: "plan" } }, ctx: { pools: blocked }, expect: {} },
  { name: "answer specific step", event: { type: "runs.answer", choice: { kind: "step", stepId: "b" } }, expect: { asking: "packing/timer,preparePacking" } },
  // W22 part C (D27): a step whose pool is out is a choice with a reminder, and any agent can be chosen as a step of the run's own.
  { name: "answer unavailable step", event: { type: "runs.answer", choice: { kind: "step", stepId: "a" } }, ctx: { pools: blocked }, expect: { asking: "packing/timer,preparePacking" } },
  { name: "answer custom", event: { type: "runs.answer", choice: { kind: "custom", harnessId: "agent-x", modelId: "model-x" } }, expect: { asking: "packing/timer,preparePacking" } },
  { name: "answer custom with every pool blocked", event: { type: "runs.answer", choice: { kind: "custom", harnessId: "agent-x" } }, ctx: { pools: blocked }, expect: { asking: "packing/timer,preparePacking" } },
  { name: "answer unknown step", event: { type: "runs.answer", choice: { kind: "step", stepId: "missing" } }, expect: {} },
  { name: "answer decline", event: { type: "runs.answer", choice: { kind: "decline" } }, expect: { asking: "stopped" } },
  { name: "origin review passed with askBeforeRelay", event: { type: "originReviewed", result: "passed" },
    ctx: { settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: true } },
    expect: { grace: "asking/timer,notify", queued: "starting/start" } },
  { name: "origin review selected pool changed with askBeforeRelay", event: { type: "originReviewed", result: "passed" },
    ctx: { settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: true }, pools: { "pool-a": blocked["pool-a"] } },
    expect: { grace: "asking/timer,notify", queued: "asking/timer,notify" } },
  { name: "start rejected with askBeforeRelay", event: { type: "startRejected", errorCode: "INVALID_ARGUMENT" },
    ctx: { settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: true } },
    expect: { starting: "asking/watchOrigin,timer,notify" } },
  { name: "watched turn quota failure with askBeforeRelay", event: { type: "batonFailed", ...identity, classification: quota, observedAt: NOW },
    ctx: { settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: true } },
    expect: { running: "asking/markPool,watchOrigin,timer,notify" }, untagged: true },
  { name: "retry due with askBeforeRelay", event: { type: "retryReached" },
    ctx: { settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: true } },
    expect: { waitingReset: "asking/timer,notify" } },
  { name: "dequeue eligible", event: { type: "dequeue" }, expect: { queued: "queued/reviewOrigin" } },
  { name: "dequeue blocked", event: { type: "dequeue" }, ctx: { canDequeue: false }, expect: {} },
  { name: "dequeue unreconciled", event: { type: "dequeue" }, ctx: { reconciled: false }, expect: {} },
  { name: "origin review passed", event: { type: "originReviewed", result: "passed" }, expect: {
    grace: "packing/timer,preparePacking", queued: "starting/start",
  } },
  { name: "origin review unreadable", event: { type: "originReviewed", result: "unreadable" }, expect: {} },
  { name: "origin review continued", event: { type: "originReviewed", result: "originContinued" }, expect: { grace: "stopped", queued: "stopped" } },
  { name: "origin review handed back", event: { type: "originReviewed", result: "handedBack" }, expect: { grace: "stopped/notify", queued: "stopped/notify" } },
  { name: "origin review handed back, unreconciled", event: { type: "originReviewed", result: "handedBack" }, ctx: { reconciled: false }, expect: { queued: "stopped/notify" } },
  { name: "origin review changed folder", event: { type: "originReviewed", result: "workspaceChanged" }, expect: { grace: "needsUser/notify", queued: "needsUser/notify" } },
  { name: "origin review excluded", event: { type: "originReviewed", result: "excluded" }, expect: { grace: "stopped", queued: "stopped" } },
  { name: "origin review disabled", event: { type: "originReviewed", result: "disabled" }, expect: { grace: "stopped", queued: "stopped" } },
  { name: "origin review: selected pool changed", event: { type: "originReviewed", result: "passed" },
    ctx: { pools: { "pool-a": blocked["pool-a"] } }, expect: { grace: "packing/timer,preparePacking", queued: "packing/timer,preparePacking" } },
  { name: "origin review: missing selection", event: { type: "originReviewed", result: "passed" },
    run: () => ({ selected: { stepId: "missing", packageHash: "hash" } }), expect: { grace: "packing/timer,preparePacking", queued: "packing/timer,preparePacking" } },
  { name: "origin review: not queue head", event: { type: "originReviewed", result: "passed" }, ctx: { canDequeue: false }, expect: { grace: "packing/timer,preparePacking" } },
  { name: "origin review: blocked slot does not keep an invalid selection", event: { type: "originReviewed", result: "passed" },
    ctx: { canDequeue: false, pools: { "pool-a": blocked["pool-a"] } },
    expect: { grace: "packing/timer,preparePacking", queued: "packing/timer,preparePacking" } },
  { name: "origin review: unreconciled", event: { type: "originReviewed", result: "passed" }, ctx: { reconciled: false }, expect: {} },
  { name: "origin review: grace is not yet due", event: { type: "originReviewed", result: "passed" },
    run: () => ({ graceUntil: NOW + 1 }), expect: { queued: "starting/start" } },
  { name: "deadline early", event: { type: "deadlineReached" }, expect: {} },
  { name: "deadline due", event: { type: "deadlineReached" }, run: () => ({ deadlineAt: NOW }), expect: {
    packing: "needsUser/notify", queued: "needsUser/notify", waitingReset: "needsUser/notify",
  } },
  { name: "start limit still open", event: { type: "startLimitReached" }, expect: {} },
  { name: "start limit hops", event: { type: "startLimitReached" }, run: (run) => ({ batons: [...run.batons, successor], maxHops: 1 }),
    expect: { packing: "needsUser/notify", queued: "needsUser/notify" } },
  { name: "start limit attempts", event: { type: "startLimitReached" }, run: () => ({
    attempts: Array.from({ length: MAX_ATTEMPTS_PER_RUN }, (_, i) => ({ ...firstAttempt, n: i + 1, outcome: "notSent" })),
  }), expect: { packing: "needsUser/notify", queued: "needsUser/notify" } },
  { name: "packing with fresh reads", event: { type: "packingReady", reuseCaptured: false }, expect: { packing: "packing/captureProgress,pack" } },
  { name: "packing with captured context", event: { type: "packingReady", reuseCaptured: true }, expect: { packing: "packing/pack" } },
  { name: "packing no step, can wait", event: { type: "packingReady", reuseCaptured: false }, ctx: { pools: blocked },
    expect: { packing: "waitingReset/timer,timer,notify" } },
  { name: "packing cannot wait", event: { type: "packingReady", reuseCaptured: false }, run: (run) => ({ chain: { ...run.chain, whenExhausted: "stop" } }),
    ctx: { pools: blocked }, expect: { packing: "needsUser/notify" } },
  { name: "packing retry equals deadline", event: { type: "packingReady", reuseCaptured: false }, run: () => ({ deadlineAt: NOW + 1_000 }),
    ctx: { pools: blocked }, expect: { packing: "needsUser/notify" } },
  { name: "package ready", event: { type: "packageReady", stepId: "a", packageHash: "next-hash" }, expect: { packing: "queued/timer" } },
  { name: "package ready without deadline", event: { type: "packageReady", stepId: "a", packageHash: "next-hash" },
    omitDeadline: true, expect: { packing: "queued" } },
  { name: "package ready for an unknown step", event: { type: "packageReady", stepId: "absent", packageHash: "next-hash" }, expect: {} },
  { name: "package ready for a disabled step", event: { type: "packageReady", stepId: "a", packageHash: "next-hash" },
    run: (run) => ({ chain: { ...run.chain, steps: run.chain.steps.map((candidate) => ({ ...candidate, enabled: false })) } }), expect: {} },
  ...(["missingContext", "tooLarge", "unavailable"] as const).map((reason): Case => ({
    name: `package failure: ${reason}`, event: { type: "packageFailed", reason }, expect: { packing: "needsUser/notify" },
  })),
  { name: "start dispatch", event: { type: "startDispatched", sentAt: NOW, poolVersionSeen: 2 }, expect: {} },
  { name: "send gate denies", event: { type: "sendGateDenied" }, expect: { starting: "queued/watchOrigin,timer" } },
  { name: "send gate denies revoked", event: { type: "sendGateDenied" }, run: () => ({ sendRevoked: true }),
    expect: { ...aborts("stopped"), starting: "stopped" } },
  { name: "send gate result cannot undo a sent attempt", event: { type: "sendGateDenied" },
    run: () => ({ attempts: [{ ...firstAttempt, sentAt: NOW - 1 }] }), expect: {} },
  { name: "start accepted", event: { type: "startAccepted", threadId: identity.threadId }, expect: { starting: "confirming/notify,watchConfirmation,timer" } },
  { name: "start response with empty id", event: { type: "startAccepted", threadId: "" }, expect: { starting: "needsUser/notify" } },
  { name: "a dispatched start can be accepted after the deadline", event: { type: "startAccepted", threadId: identity.threadId },
    run: () => ({ deadlineAt: NOW, attempts: [{ ...firstAttempt, sentAt: NOW - 1 }] }), expect: {
      starting: "confirming/notify,watchConfirmation,timer", packing: "needsUser/notify", queued: "needsUser/notify", waitingReset: "needsUser/notify",
    } },
  { name: "a non-pending attempt cannot accept another response", event: { type: "startAccepted", threadId: identity.threadId },
    run: () => ({ attempts: [{ ...firstAttempt, outcome: "rejected" }] }), expect: {} },
  { name: "start rejected", event: { type: "startRejected", errorCode: "INVALID_ARGUMENT" }, expect: { starting: "packing/notify,watchOrigin,timer,preparePacking" } },
  { name: "start rejected after revocation", event: { type: "startRejected" },
    run: () => ({ sendRevoked: true }), expect: { ...aborts("stopped"), starting: "packing/watchOrigin,timer,preparePacking" } },
  { name: "start result unclear", event: { type: "startUnclear" }, expect: { starting: "needsUser/notify" } },
  { name: "confirmation first turn", event: { type: "confirmationRead", result: { kind: "firstTurn", turnId: identity.turnId } },
    expect: { confirming: "running/publishLink,watchBaton,timer" } },
  { name: "confirmation too late", event: { type: "confirmationRead", result: { kind: "firstTurn", turnId: identity.turnId } },
    run: () => later, expect: {} },
  // G2 (§6.12): the three group events mean nothing to a run that does not replace a group member, in any state.
  { name: "group seat moved (not a group run)", event: { type: "groupSeated", turnId: identity.turnId }, expect: {} },
  { name: "group swap failed (not a group run)", event: { type: "groupRebindFailed" }, expect: {} },
  { name: "group seat changed (not a group run)", event: { type: "groupSeatChanged" }, expect: {} },
  ...(["empty", "missingTurnId", "unreadable"] as const).map((kind): Case => ({
    name: `confirmation read: ${kind}`, event: { type: "confirmationRead", result: { kind } },
    expect: kind === "unreadable" ? {} : { confirming: "confirming" },
  })),
  { name: "confirmation expiry early", event: { type: "confirmationExpired" }, expect: {} },
  ...(["empty", "missingTurnId"] as const).map((confirmationRead): Case => ({
    name: `confirmation expires after ${confirmationRead}`, event: { type: "confirmationExpired" },
    run: (run) => ({ ...later, attempts: run.attempts.map((attempt) => ({ ...attempt, confirmationRead })) }),
    expect: { confirming: "needsUser/notify" },
  })),
  { name: "confirmation expires with no successful read", event: { type: "confirmationExpired" },
    run: () => later, expect: { confirming: "needsUser/notify" } },
  { name: "watched turn completed", event: { type: "batonCompleted", ...identity }, expect: { running: "done/notify" }, untagged: true },
  { name: "a later turn completed", event: { type: "batonCompleted", ...identity, turnId: "different" }, expect: {}, untagged: true },
  { name: "a different thread completed", event: { type: "batonCompleted", ...identity, threadId: "different" }, expect: {}, untagged: true },
  { name: "watched turn quota failure", event: { type: "batonFailed", ...identity, classification: quota, observedAt: NOW },
    expect: { running: "packing/markPool,watchOrigin,timer,preparePacking" }, untagged: true },
  { name: "watched turn rate limit after revocation", event: {
    type: "batonFailed", ...identity, classification: { ...quota, kind: "rateLimit" }, observedAt: NOW },
    run: () => ({ sendRevoked: true }), expect: { ...aborts("stopped"), running: "needsUser/notify" }, untagged: true },
  ...(["other", "unknown"] as const).map((kind): Case => ({
    name: `watched turn failure: ${kind}`,
    event: { type: "batonFailed", ...identity, classification: { ...quota, kind }, observedAt: NOW },
    expect: { running: "needsUser/notify" }, untagged: true,
  })),
  { name: "watched turn interrupted", event: { type: "batonInterrupted", ...identity }, expect: { running: "stopped" }, untagged: true },
  { name: "watched thread missing", event: { type: "batonMissing", ...identity }, expect: { running: "needsUser/notify" }, untagged: true },
  { name: "watched turn unreadable for ten minutes", event: { type: "batonUnreadable", ...identity }, expect: { running: "needsUser/notify" }, untagged: true },
  { name: "watched turn reanchored", event: { type: "batonTurnReanchored", threadId: identity.threadId, oldTurnId: identity.turnId, newTurnId: "reanchored-turn" },
    expect: { running: "running" }, untagged: true },
  { name: "watched turn reanchor: old turn mismatch", event: { type: "batonTurnReanchored", threadId: identity.threadId, oldTurnId: "different", newTurnId: "reanchored-turn" },
    expect: {}, untagged: true },
  { name: "watched turn reanchor: thread mismatch", event: { type: "batonTurnReanchored", threadId: "different", oldTurnId: identity.turnId, newTurnId: "reanchored-turn" },
    expect: {}, untagged: true },
  { name: "watched turn reanchor: unchanged turn id", event: { type: "batonTurnReanchored", threadId: identity.threadId, oldTurnId: identity.turnId, newTurnId: identity.turnId },
    expect: {}, untagged: true },
  { name: "watched turn reanchor: empty new turn id", event: { type: "batonTurnReanchored", threadId: identity.threadId, oldTurnId: identity.turnId, newTurnId: "" },
    expect: {}, untagged: true },
  { name: "watched turn reanchor: invalid new turn id", event: { type: "batonTurnReanchored", threadId: identity.threadId, oldTurnId: identity.turnId, newTurnId: "bad\nturn" },
    expect: {}, untagged: true },
  { name: "origin turn reanchored", event: { type: "originTurnReanchored", threadId: "origin", oldTurnId: "failed-turn", newTurnId: "reanchored-origin-turn" },
    expect: { grace: "grace", asking: "asking", packing: "packing", queued: "queued", waitingReset: "waitingReset" }, untagged: true },
  { name: "origin turn reanchor: old turn mismatch", event: { type: "originTurnReanchored", threadId: "origin", oldTurnId: "different", newTurnId: "reanchored-origin-turn" },
    expect: {}, untagged: true },
  { name: "origin turn reanchor: thread mismatch", event: { type: "originTurnReanchored", threadId: "different", oldTurnId: "failed-turn", newTurnId: "reanchored-origin-turn" },
    expect: {}, untagged: true },
  { name: "origin turn reanchor: unchanged turn id", event: { type: "originTurnReanchored", threadId: "origin", oldTurnId: "failed-turn", newTurnId: "failed-turn" },
    expect: {}, untagged: true },
  { name: "origin turn reanchor: empty new turn id", event: { type: "originTurnReanchored", threadId: "origin", oldTurnId: "failed-turn", newTurnId: "" },
    expect: {}, untagged: true },
  { name: "origin turn reanchor: invalid new turn id", event: { type: "originTurnReanchored", threadId: "origin", oldTurnId: "failed-turn", newTurnId: "bad\nturn" },
    expect: {}, untagged: true },
  { name: "stability: no record", event: { type: "batonStable" }, expect: {} },
  { name: "stability: current version", event: { type: "batonStable" }, ctx: { pools: { "pool-a": pool(NOW) } }, expect: { running: "running/clearPool" } },
  { name: "stability: pool version changed", event: { type: "batonStable" }, ctx: { pools: { "pool-a": pool(NOW, { version: 3 }) } }, expect: {} },
  { name: "stability: billable mark", event: { type: "batonStable" }, ctx: { pools: { "pool-a": pool(NOW, { noAutoRecovery: true }) } }, expect: {} },
  { name: "stability: early", event: { type: "batonStable" }, ctx: { pools: { "pool-a": pool(NOW) }, now: successor.startedAt + POOL_CLEAR_AFTER_MS - 1 }, expect: {} },
  { name: "stability: exactly 120 seconds", event: { type: "batonStable" }, ctx: { pools: { "pool-a": pool(NOW) }, now: successor.startedAt + POOL_CLEAR_AFTER_MS }, expect: {} },
  { name: "stability: 120 seconds plus 1 ms", event: { type: "batonStable" }, ctx: { pools: { "pool-a": pool(NOW) }, now: successor.startedAt + POOL_CLEAR_AFTER_MS + 1 }, expect: { running: "running/clearPool" } },
  { name: "retry early", event: { type: "retryReached" }, run: () => ({ retryAt: NOW + 1 }), expect: {} },
  { name: "retry due", event: { type: "retryReached" }, expect: { waitingReset: "packing/timer,preparePacking" } },
  { name: "retry unreconciled", event: { type: "retryReached" }, ctx: { reconciled: false }, expect: {} },
  { name: "retry reaches the deadline at the same time", event: { type: "retryReached" }, run: () => ({ deadlineAt: NOW }), expect: {
    packing: "needsUser/notify", queued: "needsUser/notify", waitingReset: "needsUser/notify",
  } },
  { name: "pool change wakes retry early", event: { type: "poolsChanged" }, run: () => ({ retryAt: NOW + 1 }), expect: { waitingReset: "packing/timer,preparePacking" } },
  { name: "pool change shifts retry", event: { type: "poolsChanged" }, ctx: { pools: blocked }, expect: { waitingReset: "waitingReset/timer" } },
  { name: "pool change does not shift retry", event: { type: "poolsChanged" }, run: () => ({ retryAt: NOW + 1_000 }), ctx: { pools: blocked }, expect: {} },
  { name: "pool change leaves no recovery", event: { type: "poolsChanged" }, run: () => ({ deadSteps: ["a", "b"] }), expect: { waitingReset: "needsUser/notify" } },
  { name: "pool change exceeds cycle limit", event: { type: "poolsChanged" }, run: () => ({ cycle: MAX_RELAY_CYCLES }), expect: { waitingReset: "needsUser/notify" } },
];

function summary({ run, effects }: StepResult): string {
  return [run.state, effects.map(({ type }) => type).join(",")].filter(Boolean).join("/");
}

function expectTerminalNote(run: RelayRun): void {
  expect(terminal).toContain(run.state);
  expect(Object.hasOwn(RUN_NOTE_MESSAGES, run.noteCode ?? "")).toBe(true);
  expect(run.note).toBe(RUN_NOTE_MESSAGES[run.noteCode as RunNoteCode]);
}

describe("I1: every nonterminal state × event and guard variant", () => {
  it.each(cases)("$name", ({ event, expect: expected, run: patch, ctx, untagged, omitDeadline }) => {
    for (const state of active) {
      const base = fixture(state);
      const run = { ...base, ...patch?.(base) };
      if (omitDeadline) delete run.deadlineAt;
      const sent = untagged ? event as MachineEvent : tagged(run, event);
      const machineContext = context(ctx);
      const outcome = step(run, sent, machineContext);
      expect(summary(outcome), state).toBe(expected[state] ?? state);
      if (outcome.run.state !== state) {
        expect(outcome.run.stateSince).toBe(Math.max(machineContext.now, run.stateSince + 1));
      }
      if (terminal.includes(outcome.run.state)) expectTerminalNote(outcome.run);
      if (expected[state] === undefined && !["sendRevoked", "startDispatched"].includes(event.type)) {
        expect(outcome.run, state).toBe(run);
      }
      if (state === "asking" && event.type === "askReminderDue" && expected.asking) {
        expect(outcome.run.askReminderAt).toBe(machineContext.now + ASK_REMINDER_INTERVAL_MS);
      }
      if (state === "running" && event.type === "batonTurnReanchored" && expected.running) {
        expect(outcome.run.batons.at(-1)?.watchedTurnId).toBe(event.newTurnId);
      }
      if (event.type === "originTurnReanchored" && expected[state]) {
        expect(outcome.run.origin.failedTurnId).toBe(event.newTurnId);
        expect(outcome.run.batons[0]?.watchedTurnId).toBe(event.newTurnId);
        expect(outcome.run.stateSince).toBe(run.stateSince);
      }
      for (const effect of outcome.effects) expect(effect.tag).toEqual(effectTag(outcome.run));
      for (const mismatchedTag of [
        { runId: "different-run" }, { state: "done" as const },
        { stateSince: run.stateSince - 1 }, { stateSince: run.stateSince + 1 }, { attemptN: 999 },
      ]) {
        expect(step(run, { ...sent, tag: { ...effectTag(run), ...mismatchedTag } }, context(ctx))).toEqual({ run, effects: [] });
      }
    }
  });

  it.each([
    ["originContinued", "stopped", "originContinued"],
    ["disabled", "stopped", "disabled"],
    ["excluded", "stopped", "excluded"],
    ["workspaceChanged", "needsUser", "workspaceChanged"],
  ] as const)("handles a queued review result of %s after the start slot is taken", (result, state, noteCode) => {
    const run = fixture("queued");
    const review = step(run, { type: "dequeue" }, context({ canDequeue: canDequeue(run, [run], true) }))
      .effects.find((effect) => effect.type === "reviewOrigin")!;
    const other = fixture("starting", { id: "other", cwdId: { dev: 1, ino: 3 } });
    const eligible = canDequeue(run, [run, other], true);
    expect(eligible).toBe(false);
    for (const reconciled of [true, false]) {
      const stopped = step(run, { type: "originReviewed", result, tag: review.tag }, context({ canDequeue: eligible, reconciled }));
      expect(stopped.run).toMatchObject({ state, noteCode });
    }
  });

  it("prioritizes cancellation, revocation and the deadline over advancing events", () => {
    const run = fixture("queued", { deadlineAt: NOW });
    const advancement = tagged(run, { type: "originReviewed", result: "passed" });
    const deadline: MachineEvent = { type: "deadlineReached" };
    const revoke: MachineEvent = { type: "sendRevoked", reason: "excluded" };
    const cancel: MachineEvent = { type: "runs.cancel" };
    const process = (events: MachineEvent[]) => events.sort((a, b) => eventPriority(a) - eventPriority(b))
      .reduce((current, event) => step(current, event, context()).run, run);
    expect(process([advancement, deadline, revoke, cancel]).note).toBe("Relay was cancelled.");
    expect(process([advancement, deadline, revoke]).sendRevoked).toBe(true);
    expect(process([advancement, deadline]).state).toBe("needsUser");
    expect(step(run, advancement, context()).run.state).toBe("needsUser");
    expect(step(run, cancel, context({ settings: { ...context().settings, enabled: false } })).run.sendRevoked).toBe(true);
  });

  it("keeps revocation sticky across setting changes and continues an accepted dispatch", () => {
    for (const state of active) {
      for (const settings of [
        { ...context().settings, enabled: false },
        { ...context().settings, excludeThreads: ["origin"] },
        { ...context().settings, excludeFolders: ["/workspace-real"] },
      ]) {
        const revoked = step(fixture(state), { type: "poolsChanged" }, context({ settings })).run;
        expect(revoked.sendRevoked).toBe(true);
        expect(revoked.state).toBe(aborts("stopped")[state as "grace"] ?? state);
        const after = step(revoked, { type: "poolsChanged" }, context()).run;
        expect(after).toBe(revoked);
      }
    }

    const original = fixture("starting");
    const revoked = step(original, { type: "sendRevoked", reason: "disabled" }, context()).run;
    const rejected = step(revoked, tagged(revoked, { type: "startRejected" }), context()).run;
    expect(rejected).toMatchObject({ state: "packing", sendRevoked: true, attempts: [{ outcome: "rejected" }] });
    expect(step(rejected, tagged(rejected, { type: "packingReady", reuseCaptured: false }), context()).run.state).toBe("stopped");
    const recovered = recover(rejected, NOW).run;
    expect(recovered).toMatchObject({ state: "stopped", noteCode: "revoked" });
    expectTerminalNote(recovered);
    const accepted = step(revoked, tagged(revoked, { type: "startAccepted", threadId: "successor" }), context()).run;
    expect(accepted).toMatchObject({ state: "confirming", sendRevoked: true });
    expect(step(accepted, tagged(accepted, { type: "confirmationRead", result: { kind: "firstTurn", turnId: "first-turn" } }), context()).run)
      .toMatchObject({ state: "running", sendRevoked: true });
  });

  it("revokes an origin inside an excluded directory and leaves same-prefix siblings eligible", () => {
    const settings = { ...context().settings, excludeFolders: ["/work/"] };
    const excluded = context({ settings });
    const child = fixture("grace", { cwdReal: "/work/project" });
    const atCreation = begin(child, excluded).run;
    expect(atCreation).toMatchObject({ state: "stopped", sendRevoked: true, noteCode: "excluded" });
    expectTerminalNote(atCreation);
    expect(step(child, { type: "graceReached" }, excluded).run)
      .toMatchObject({ state: "stopped", sendRevoked: true, noteCode: "excluded" });
    const inFlight = fixture("starting", { cwdReal: child.cwdReal });
    expect(step(inFlight, { type: "poolsChanged" }, excluded).run).toMatchObject({ state: "starting", sendRevoked: true });
    const sibling = fixture("grace", { cwdReal: "/workbench/project" });
    expect(step(sibling, { type: "graceReached" }, excluded).run).toBe(sibling);
  });

  it("records the package, pending attempt, dispatch snapshot, and confirmed baton", () => {
    const packet = fixture("packing");
    const queued = step(packet, tagged(packet, { type: "packageReady", stepId: "a", packageHash: "package" }), context()).run;
    expect(queued.selected).toEqual({ stepId: "a", packageHash: "package" });
    const started = step(queued, tagged(queued, { type: "originReviewed", result: "passed" }), context({
      pools: { "pool-a": pool(NOW) },
    }));
    expect(started.run).toMatchObject({
      state: "starting", stateSince: NOW + 1, updatedAt: NOW, usedSteps: ["a"],
      attempts: [{ ...firstAttempt, modelId: "requested", thinkingOptionId: "effort", packageHash: "package" }],
    });
    expect(started.effects[0]).toMatchObject({ type: "start", attemptN: 1, tag: { attemptN: 1 } });
    const dispatch = tagged(started.run, { type: "startDispatched", sentAt: NOW + 1, poolVersionSeen: 7 });
    const dispatched = step(started.run, dispatch, context({ now: NOW + 2, pools: { "pool-a": pool(NOW, { version: 8 }) } })).run;
    expect(dispatched.attempts[0]).toMatchObject({ sentAt: NOW + 1, poolVersionSeen: 7 });
    expect(step(dispatched, dispatch, context()).run).toBe(dispatched);

    const acceptance = step(dispatched, tagged(dispatched, {
      type: "startAccepted", threadId: identity.threadId, effectiveModelId: "effective",
    }), context({ now: started.run.stateSince }));
    const confirming = acceptance.run;
    expect(confirming.stateSince).toBe(started.run.stateSince + 1);
    expect(acceptance.effects).toContainEqual({
      type: "timer", timer: "confirmation", at: confirming.stateSince + CONFIRMATION_TIMEOUT_MS, tag: effectTag(confirming),
    });
    expect(confirming.attempts[0]).toMatchObject({
      outcome: "accepted", threadId: identity.threadId, modelId: "requested", effectiveModelId: "effective",
    });
    expect(confirming.batons).toHaveLength(1);
    const persisted: RelayRun = JSON.parse(JSON.stringify(confirming));
    const afterRestart = recover(persisted, NOW + 3);
    expect(afterRestart.effects).toContainEqual({
      type: "timer", timer: "confirmation", at: confirming.stateSince + CONFIRMATION_TIMEOUT_MS, tag: effectTag(confirming),
    });
    const running = step(afterRestart.run, tagged(afterRestart.run, {
      type: "confirmationRead", result: { kind: "firstTurn", turnId: identity.turnId },
    }), context({ now: NOW + 4 }));
    expect(running.run.batons[1]).toEqual({ ...successor, modelId: "effective", startedAt: NOW + 1 });
    expect(running.effects).toContainEqual({ type: "timer", timer: "stable", at: NOW + 1 + POOL_CLEAR_AFTER_MS + 1, tag: effectTag(running.run) });
    const conflicting = step(afterRestart.run, tagged(afterRestart.run, {
      type: "confirmationRead", result: { kind: "firstTurn", turnId: identity.turnId, modelId: "read-side-model" },
    }), context({ now: NOW + 4 }));
    expect(conflicting.run.batons[1]?.modelId).toBe("effective");
  });

  it("preserves the correct attempt outcomes and occupancy for startup results", () => {
    const run = fixture("starting");
    const denied = step(run, tagged(run, { type: "sendGateDenied" }), context()).run;
    expect(denied).toMatchObject({ hold: false, usedSteps: [], attempts: [{ outcome: "notSent" }], selected: run.selected });
    const rejected = step(run, tagged(run, { type: "startRejected", errorCode: "INVALID_ARGUMENT" }), context()).run;
    expect(rejected).toMatchObject({ hold: false, deadSteps: ["a"], usedSteps: ["a"], attempts: [{ outcome: "rejected", errorCode: "INVALID_ARGUMENT" }] });
    expect(rejected.selected).toBeUndefined();
    const uncertain = step(run, tagged(run, { type: "startUnclear", errorCode: "TIMEOUT" }), context()).run;
    expect(uncertain).toMatchObject({ hold: true, attempts: [{ outcome: "unclear", errorCode: "TIMEOUT" }] });
  });

  it("holds the directory when an accepted response has no conversation ID", () => {
    const run = fixture("starting");
    const outcome = step(run, tagged(run, { type: "startAccepted", threadId: "" }), context());
    expect(outcome.run).toMatchObject({
      state: "needsUser", hold: true, noteCode: "startUnclear", attempts: [{ outcome: "unclear" }],
    });
    expect(outcome.run.attempts.at(-1)?.threadId).toBeUndefined();
    expect(outcome.effects.map(({ type }) => type)).toEqual(["notify"]);
  });

  it.each(["", undefined])("expires a persisted confirmation with invalid conversation ID %j", (threadId) => {
    const accepted: Attempt = { ...firstAttempt, outcome: "accepted", ...(threadId === undefined ? {} : { threadId }) };
    const run = fixture("confirming", { ...later, attempts: [accepted] });
    const recovered = recover(run, NOW - 1);
    expect(recovered.effects).toEqual([{ type: "timer", timer: "confirmation", at: NOW, tag: effectTag(run) }]);
    expect(step(recovered.run, tagged(recovered.run, { type: "confirmationExpired" }), context()).run)
      .toMatchObject({ state: "needsUser", hold: true, noteCode: "confirmationUnclear" });
  });

  it("retains the original confirmation expiry and last successful read through restart", () => {
    const run = fixture("confirming", later);
    const read = (current: RelayRun, kind: "empty" | "missingTurnId" | "unreadable") =>
      step(current, tagged(current, { type: "confirmationRead", result: { kind } }), context({ now: NOW - 2 }));
    const emptyRead = read(run, "empty");
    expect(emptyRead.run.attempts.at(-1)?.confirmationRead).toBe("empty");
    expect(emptyRead.run.stateSince).toBe(run.stateSince);
    expect(emptyRead.effects).toEqual([]);
    const repeated = read(emptyRead.run, "empty");
    expect(repeated.run).toBe(emptyRead.run);
    expect(repeated.effects).toEqual([]);
    const idless = read(emptyRead.run, "missingTurnId").run;
    expect(idless.attempts.at(-1)?.confirmationRead).toBe("missingTurnId");
    expect(idless.stateSince).toBe(run.stateSince);
    for (const outcome of ["empty", "missingTurnId", undefined] as const) {
      const beforeRestart = outcome === "empty" ? emptyRead.run : outcome === "missingTurnId" ? idless : run;
      const persisted: RelayRun = JSON.parse(JSON.stringify(beforeRestart));
      const recovered = recover(persisted, NOW - 1);
      expect(recovered.effects).toContainEqual({ type: "timer", timer: "confirmation", at: NOW, tag: effectTag(persisted) });
      const unreadable = read(recovered.run, "unreadable");
      expect(unreadable.run).toBe(recovered.run);
      expect(unreadable.effects).toEqual([]);
      const expired = step(unreadable.run, tagged(unreadable.run, { type: "confirmationExpired" }), context()).run;
      expect(expired).toMatchObject({
        hold: true,
        noteCode: outcome === "empty" ? "emptySession" : "confirmationUnclear",
        attempts: [{ threadId: identity.threadId, outcome: outcome === "empty" ? "emptySession" : "accepted" }],
      });
      expect(expired.note).not.toContain("codex://");
    }
  });

  it("records terminal outcomes of the watched turn and marks only unrevoked quota failures", () => {
    const run = fixture("running");
    for (const [type, outcome, hold] of [
      ["batonCompleted", "completed", false], ["batonInterrupted", "interrupted", false],
      ["batonMissing", "lost", false], ["batonUnreadable", "lost", true],
    ] as const) {
      const ended = step(run, { type, ...identity }, context()).run;
      expect(ended).toMatchObject({ hold, batons: [run.batons[0], { ...successor, endedAt: NOW, outcome }] });
    }
    for (const [observedAt, reuseCaptured] of [
      [successor.startedAt + FAST_FAILURE_WINDOW_MS - 1, true], [successor.startedAt + FAST_FAILURE_WINDOW_MS, false],
    ] as const) {
      const failure = { type: "batonFailed", ...identity, classification: quota, observedAt } as const;
      const ended = step(run, failure, context());
      expect(ended.run.batons.at(-1)).toMatchObject({ endedAt: observedAt, outcome: "quota", failureRule: quota.rule });
      expect(ended.effects[0]).toMatchObject({ type: "markPool", pool: "pool-a", classification: quota, failedAt: observedAt });
      expect(ended.effects.at(-1)).toMatchObject({ type: "preparePacking", reuseCaptured });
      const marked = markPool({ pools: {}, poolCounter: 0 }, "pool-a", {}, observedAt, NOW);
      const picked = step(ended.run, tagged(ended.run, { type: "packingReady", reuseCaptured }), context({ pools: marked.pools }));
      expect(picked.effects.at(-1)).toMatchObject({ type: "pack", stepId: "b", reuseCaptured });
    }
  });

  it("sets the original grace timer and recovers every persisted state", () => {
    const grace = fixture("grace");
    expect(begin(grace, context()).effects.map(({ type }) => type)).toEqual(["watchOrigin", "timer", "notify"]);
    expect(recover(grace, NOW).run.graceUntil).toBe(NOW + 30_000);
    const laterGrace = fixture("grace", { graceUntil: NOW + 40_000 });
    expect(recover(laterGrace, NOW).run).toBe(laterGrace);
    expect(summary(recover(fixture("packing"), NOW))).toBe("packing/watchOrigin,timer,preparePacking");
    const recoveredQueue = recover(fixture("queued"), NOW);
    expect(summary(recoveredQueue)).toBe("packing/watchOrigin,timer,preparePacking");
    expect(recoveredQueue.run.selected).toBeUndefined();
    const recoveredStart = recover(fixture("starting"), NOW).run;
    expect(recoveredStart).toMatchObject({
      hold: true, state: "needsUser", noteCode: "startUnrecoverable", attempts: [{ outcome: "unclear" }],
      note: "The pending start could not be recovered. Check the working folder and the conversation list.",
    });
    expectTerminalNote(recoveredStart);
    const missingStart = recover(fixture("starting", { attempts: [] }), NOW).run;
    expect(missingStart).toMatchObject({ hold: true, state: "needsUser", noteCode: "startUnrecoverable" });
    expectTerminalNote(missingStart);
    expect(summary(recover(fixture("confirming"), NOW))).toBe("confirming/watchConfirmation,timer");
    const recoveredRunning = recover(fixture("running"), NOW);
    expect(summary(recoveredRunning)).toBe("running/watchBaton,timer");
    expect(recoveredRunning.effects).toContainEqual({
      type: "timer", timer: "stable", at: successor.startedAt + POOL_CLEAR_AFTER_MS + 1, tag: effectTag(recoveredRunning.run),
    });
    const waiting = fixture("waitingReset");
    expect(recover(waiting, NOW).run).toBe(waiting);
    expect(summary(recover(waiting, NOW))).toBe("waitingReset/watchOrigin,timer,timer");
  });

  it("enforces hop and request limits before selecting or allocating another attempt", () => {
    for (const state of ["packing", "queued"] as const) {
      const noMoreAttempts = fixture(state, { attempts: Array.from({ length: MAX_ATTEMPTS_PER_RUN }, (_, i) => ({ ...firstAttempt, n: i + 1, outcome: "notSent" })) });
      const advance: EventBody = state === "packing" ? { type: "packingReady", reuseCaptured: false } : { type: "originReviewed", result: "passed" };
      expect(step(noMoreAttempts, tagged(noMoreAttempts, advance), context()).run)
        .toMatchObject({ noteCode: "attemptLimit", note: "The start attempt limit was reached." });
      const noMoreHops = fixture(state, { maxHops: 1, batons: [...fixture(state).batons, successor] });
      expect(step(noMoreHops, tagged(noMoreHops, advance), context()).run)
        .toMatchObject({ noteCode: "hopLimit", note: "The relay hop limit was reached." });
    }
  });
});

it.each([NOW, NOW - 1])("discards an old packing callback after a round trip at clock time %d", (now) => {
  const run = fixture("packing", { stateSince: NOW });
  const oldPackage = { type: "packageReady", stepId: "a", packageHash: "old-package", tag: effectTag(run) } as const;
  const queued = step(run, oldPackage, context({ now })).run;
  expect(queued.stateSince).toBe(NOW + 1);
  const marked = context({ now, pools: { "pool-a": pool(NOW + 1) } });
  const repacking = step(queued, tagged(queued, { type: "originReviewed", result: "passed" }), marked).run;
  expect(repacking).toMatchObject({ state: "packing", stateSince: NOW + 2 });
  expect(step(repacking, tagged(repacking, { type: "packingReady", reuseCaptured: false }), marked).effects.at(-1))
    .toMatchObject({ type: "pack", stepId: "b" });
  expect(step(repacking, oldPackage, marked)).toEqual({ run: repacking, effects: [] });
  const future = { ...oldPackage, tag: { ...effectTag(repacking), stateSince: repacking.stateSince + 1 } };
  expect(step(repacking, future, marked)).toEqual({ run: repacking, effects: [] });
});

it("reuses captured context after a fast quota failure through blocked steps, rejection and recovery cycles", () => {
  const run = fixture("running");
  const fastBaton = { ...successor, startedAt: NOW - 1 };
  run.batons = [run.batons[0]!, fastBaton];
  run.chain.steps.push({ id: "c", enabled: true, harnessId: "third" });

  const picked = (prepared: StepResult, ctx: MachineContext) => {
    const prepare = prepared.effects.find((effect) => effect.type === "preparePacking")!;
    expect(prepare.reuseCaptured).toBe(true);
    const packing = step(prepared.run, { type: "packingReady", tag: prepare.tag, reuseCaptured: prepare.reuseCaptured }, ctx);
    expect(packing.effects.map(({ type }) => type)).toEqual(["pack"]);
    return packing.effects.find((effect) => effect.type === "pack")!;
  };

  const failure = step(run, { type: "batonFailed", ...identity, classification: quota, observedAt: NOW }, context());
  const next = picked(failure, context());
  expect(next.stepId).toBe("b");
  const queued = step(failure.run, { type: "packageReady", tag: next.tag, stepId: next.stepId, packageHash: "next" }, context()).run;
  const recovering = context({ pools: { fallback: pool(NOW + 1), "pool-a": pool(NOW + 2) } });
  const rechecked = step(queued, tagged(queued, { type: "originReviewed", result: "passed" }), recovering);
  const third = picked(rechecked, recovering);
  expect(third.stepId).toBe("c");
  for (const persisted of [queued, rechecked.run]) {
    expect(recover(persisted, NOW).effects.find((effect) => effect.type === "preparePacking"))
      .toMatchObject({ reuseCaptured: false });
  }

  const nextQueue = step(rechecked.run, { type: "packageReady", tag: third.tag, stepId: third.stepId, packageHash: "third" }, recovering).run;
  const starting = step(nextQueue, tagged(nextQueue, { type: "originReviewed", result: "passed" }), recovering).run;
  const rejected = step(starting, tagged(starting, { type: "startRejected" }), recovering);
  const prepare = rejected.effects.find((effect) => effect.type === "preparePacking")!;
  expect(prepare.reuseCaptured).toBe(true);
  const waiting = step(rejected.run, { type: "packingReady", tag: prepare.tag, reuseCaptured: prepare.reuseCaptured }, recovering).run;
  expect(waiting).toMatchObject({ state: "waitingReset", retryAt: NOW + 1 });
  const retryContext = { ...recovering, now: NOW + 1 };
  const retried = step(waiting, { type: "retryReached" }, retryContext);
  const retriedPack = picked(retried, retryContext);
  expect(retriedPack.stepId).toBe("b");

  const ready = step(retried.run, { type: "packageReady", tag: retriedPack.tag, stepId: "b", packageHash: "retry" }, retryContext).run;
  const retryStart = step(ready, tagged(ready, { type: "originReviewed", result: "passed" }), retryContext).run;
  const accepted = step(retryStart, tagged(retryStart, { type: "startAccepted", threadId: "new-successor" }), retryContext).run;
  const nextBaton = step(accepted, tagged(accepted, {
    type: "confirmationRead", result: { kind: "firstTurn", turnId: "new-first-turn" },
  }), retryContext).run;
  const observedAt = nextBaton.batons.at(-1)!.startedAt + FAST_FAILURE_WINDOW_MS;
  const newFailure = step(nextBaton, {
    type: "batonFailed", threadId: "new-successor", turnId: "new-first-turn", classification: quota, observedAt,
  }, context({ now: observedAt }));
  expect(newFailure.effects.find((effect) => effect.type === "preparePacking")).toMatchObject({ reuseCaptured: false });
});

it("I3: reselects an invalid queued step only after its pool inputs change", () => {
  const run = fixture("packing");
  const ready = context({ pools: { "pool-a": pool(NOW) } });
  const prepare = (packing: RelayRun, ctx: MachineContext) => step(packing,
    tagged(packing, { type: "packingReady", reuseCaptured: false }), ctx).effects.at(-1);
  expect(prepare(run, ready)).toMatchObject({ type: "pack", stepId: "a" });
  const queued = step(run, tagged(run, { type: "packageReady", stepId: "a", packageHash: "first" }), ready).run;
  const adjusted = { ...ready, now: NOW - 1 };
  const repacking = step(queued, tagged(queued, { type: "originReviewed", result: "passed" }), adjusted).run;
  expect(repacking).toMatchObject({ state: "packing" });
  expect(repacking.selected).toBeUndefined();
  expect(prepare(repacking, adjusted)).toMatchObject({ type: "pack", stepId: "b" });
  expect(prepare(repacking, ready)).toMatchObject({ type: "pack", stepId: "a" });
});

it("assigns a distinct English message to every terminal note code", () => {
  const messages = Object.values(RUN_NOTE_MESSAGES);
  expect(new Set(messages).size).toBe(messages.length);
  const run = fixture("running");
  const completed = step(run, { type: "batonCompleted", ...identity }, context()).run;
  expect(completed).toMatchObject({ state: "done", noteCode: "completed", note: "Relay completed." });
});

it("I2: repeated internal events reach a fixed point within four sweeps per state and pool snapshot", () => {
  const internal: EventBody[] = [
    { type: "graceReached" }, { type: "askReminderDue" }, { type: "packingReady", reuseCaptured: false }, { type: "dequeue" },
    { type: "deadlineReached" }, { type: "startLimitReached" }, { type: "retryReached" },
    { type: "poolsChanged" }, { type: "confirmationExpired" }, { type: "batonStable" },
  ];
  for (const state of [...active, ...terminal]) {
    for (const pools of [{}, blocked]) {
      let run = fixture(state);
      let stable = false;
      for (let i = 0; i < 4; i += 1) {
        const before = run;
        for (const event of internal) {
          const transition = step(run, tagged(run, event), context({ pools }));
          expect(transition.effects.some(({ type }) => type === "start")).toBe(false);
          run = transition.run;
        }
        if (run === before) {
          stable = true;
          break;
        }
      }
      expect(stable, state).toBe(true);
    }
  }
});

it("I7: delivering the same failed turn twice has no second effect", () => {
  const run = fixture("running");
  const event = { type: "batonFailed", ...identity, classification: quota, observedAt: NOW } as const;
  const first = step(run, event, context());
  expect(first.effects.filter(({ type }) => type === "markPool")).toHaveLength(1);
  expect(step(first.run, event, context())).toEqual({ run: first.run, effects: [] });
  const nextBaton = { ...successor, threadId: "next-baton", watchedTurnId: "next-first-turn" };
  const laterRun = fixture("running", { batons: [...first.run.batons, nextBaton] });
  expect(step(laterRun, event, context())).toEqual({ run: laterRun, effects: [] });
});

it("I3: an exhausted single-step run selects the same step only in a new recovery cycle", () => {
  const queued = fixture("queued");
  queued.chain.steps = queued.chain.steps.slice(0, 1);
  const marked = { "pool-a": pool(NOW + 1) };
  const recheck = step(queued, tagged(queued, { type: "originReviewed", result: "passed" }), context({ pools: marked }));
  expect(recheck.run.state).toBe("packing");
  expect(recheck.run.selected).toBeUndefined();
  const packing = { ...recheck.run, usedSteps: ["a"] };
  const waiting = step(packing, tagged(packing, { type: "packingReady", reuseCaptured: false }), context({ pools: marked })).run;
  expect(waiting).toMatchObject({ state: "waitingReset", cycle: 0, retryAt: NOW + 1, usedSteps: ["a"] });
  expect(step(waiting, { type: "retryReached" }, context({ pools: marked })).run).toBe(waiting);

  const ready = context({ now: NOW + 1, pools: marked });
  const next = step(waiting, { type: "retryReached" }, ready).run;
  expect(next).toMatchObject({ state: "packing", cycle: 1, usedSteps: [] });
  expect(step(next, tagged(next, { type: "packingReady", reuseCaptured: false }), ready).effects.at(-1))
    .toMatchObject({ type: "pack", stepId: "a" });
});

it("I11: all terminal states ignore every event except releasing a hold", () => {
  for (const state of terminal) {
    for (const hold of [true, false]) {
      const run = fixture(state, { hold });
      for (const { event } of cases) {
        const outcome = step(run, tagged(run, event), context({ settings: { ...context().settings, enabled: false } }));
        if (event.type === "runs.release" && hold) {
          expect(outcome).toEqual({ run: { ...run, hold: false }, effects: [] });
          expect(step(outcome.run, { type: "runs.release" }, context()).run).toBe(outcome.run);
        } else {
          expect(outcome.run).toBe(run);
          expect(outcome.effects).toEqual([]);
        }
      }
      expect(recover(run, NOW)).toEqual({ run, effects: [] });
    }
  }
});

// ---- W9 / §6.4: the ring order after the origin (I21) ----
const ringChain = (): RelayRun["chain"] => ({
  id: "ring", name: "Ring", whenExhausted: "wait", steps: [
    { id: "claude", harnessId: "claude-code", enabled: true },
    { id: "codex", harnessId: "codex", enabled: true },
    { id: "agy", harnessId: "antigravity", enabled: true },
    { id: "deepseek", harnessId: "deepseek-harness", enabled: true },
  ],
});
const originOn = (harnessId: string) => ({ threadId: "origin", title: "Origin", harnessId, failedTurnId: "failed-turn" });

it("I21: a run created before W9 keeps choosing from its own origin's position, with no new field needed", () => {
  // The persisted shape is unchanged: origin.harnessId, usedSteps and the pools are all the choice needs.
  // Codex origin, Antigravity already used: the ring continues with DeepSeek. Chain order from step 1 would give Claude Code.
  const old = fixture("packing", { origin: originOn("codex"), chain: ringChain(), usedSteps: ["agy"] });
  const pools = { codex: pool(NOW + 5_000), antigravity: pool(NOW + 5_000) };
  const picked = step(old, tagged(old, { type: "packingReady", reuseCaptured: true }), context({ pools }));
  expect(picked.effects.at(-1)).toMatchObject({ type: "pack", stepId: "deepseek" });
  const afterDeepseek = { ...old, usedSteps: ["agy", "deepseek"] };
  expect(step(afterDeepseek, tagged(afterDeepseek, { type: "packingReady", reuseCaptured: true }), context({ pools })).effects.at(-1))
    .toMatchObject({ type: "pack", stepId: "claude" });
  // A queued selection is re-judged by the same rule: it only has to still be selectable.
  const queued = fixture("queued", { origin: originOn("codex"), chain: ringChain(), usedSteps: [], selected: { stepId: "deepseek", packageHash: "hash" } });
  expect(step(queued, tagged(queued, { type: "originReviewed", result: "passed" }), context({ pools })).run.state).toBe("starting");
});

it("I21: the grace notice, the first pick and the page preview all name the same next step", () => {
  const harnesses = ["claude-code", "codex", "antigravity", "deepseek-harness", "not-on-the-chain"];
  const expectedNext = { "claude-code": "codex", codex: "antigravity", antigravity: "deepseek-harness", "deepseek-harness": "claude-code", "not-on-the-chain": "claude-code" };
  for (const harnessId of harnesses) {
    const chain = ringChain();
    const marked = markPool({ pools: {}, poolCounter: 0 }, harnessId, {}, NOW, NOW);
    const ctx = context({ pools: marked.pools });

    const grace = fixture("grace", { origin: originOn(harnessId), chain });
    const notice = begin(grace, ctx).effects.find(({ type }) => type === "notify");
    expect(notice).toMatchObject({ notification: { kind: "grace", nextHarnessName: expectedNext[harnessId as keyof typeof expectedNext] } });

    const packing = fixture("packing", { origin: originOn(harnessId), chain });
    const pack = step(packing, tagged(packing, { type: "packingReady", reuseCaptured: true }), ctx).effects.at(-1);
    const stepId = pack?.type === "pack" ? pack.stepId : undefined;
    const picked = chain.steps.find(({ id }) => id === stepId);
    expect(picked?.harnessId).toBe(expectedNext[harnessId as keyof typeof expectedNext]);

    expect(previewNextStep(chain, { pools: {}, poolCounter: 0 }, harnessId, NOW))
      .toEqual({ kind: "step", harnessId: picked!.harnessId });
  }
});

describe("a run that replaces a group member (G2, design §6.12)", () => {
  const seat = { roomId: "room-1", memberId: "member-1", roomTitle: "Design", displayName: "Frontend", redeliverFrom: 9 };
  const groupRun = (state: RunState = "confirming", patch: Partial<RelayRun> = {}) => fixture(state, { group: seat, ...patch });
  const firstTurn = (run: RelayRun) =>
    step(run, tagged(run, { type: "confirmationRead", result: { kind: "firstTurn", turnId: identity.turnId } }), context());
  const types = (outcome: StepResult) => outcome.effects.map(({ type }) => type);

  it("asks for the seat to be moved when the first turn is seen, and stays in confirming with nothing recorded", () => {
    const run = groupRun();
    const outcome = firstTurn(run);
    expect(outcome.run).toBe(run);
    expect(outcome.effects).toEqual([{ type: "seatGroupMember", threadId: identity.threadId, turnId: identity.turnId, tag: effectTag(run) }]);
    // The same first turn read again asks again; the orchestrator keeps one swap going at a time.
    expect(firstTurn(run).effects).toEqual(outcome.effects);
  });

  it("makes the baton at once for a run that does not replace a group member", () => {
    const outcome = firstTurn(fixture("confirming"));
    expect(outcome.run).toMatchObject({ state: "running", batons: [{ threadId: "origin" }, { threadId: identity.threadId }] });
    expect(types(outcome)).toEqual(["publishLink", "watchBaton", "timer"]);
  });

  it("groupSeated: enters running with the baton and the seat record, and asks for the link, the watch and the notice together", () => {
    const run = groupRun();
    const outcome = step(run, tagged(run, { type: "groupSeated", turnId: identity.turnId }), context());
    expect(outcome.run).toMatchObject({
      state: "running",
      batons: [{ threadId: "origin" }, { threadId: identity.threadId, watchedTurnId: identity.turnId, attemptN: 1, startedAt: successor.startedAt }],
      group: { ...seat, seatedThreadId: identity.threadId, seatedAt: NOW },
    });
    expect(types(outcome)).toEqual(["publishLink", "watchBaton", "timer", "postGroupNotice"]);
    for (const effect of outcome.effects) expect(effect.tag).toEqual(effectTag(outcome.run));
  });

  it("groupSeated once the ten minutes are over is ignored: the expiry decides", () => {
    const run = groupRun("confirming", later);
    expect(step(run, tagged(run, { type: "groupSeated", turnId: identity.turnId }), context()).run).toBe(run);
    expect(step(run, tagged(run, { type: "confirmationExpired" }), context()).run).toMatchObject({ state: "needsUser", hold: true });
  });

  it("groupRebindFailed: stops without a baton, with its note code and a notification naming the new session's agent", () => {
    const run = groupRun();
    const outcome = step(run, tagged(run, { type: "groupRebindFailed" }), context());
    expect(outcome.run).toMatchObject({ state: "stopped", noteCode: "groupRebindFailed", hold: false });
    expect(outcome.run.batons).toEqual(run.batons);
    expect(outcome.run.group).toEqual(run.group);
    expectTerminalNote(outcome.run);
    expect(outcome.effects).toEqual([{
      type: "notify", notification: { kind: "groupRebindFailed", harnessName: firstAttempt.harnessId, group: true }, tag: effectTag(outcome.run),
    }]);
  });

  it("groupSeatChanged: stops without a baton, with its note code and a notification naming the member's own agent", () => {
    const run = groupRun();
    const outcome = step(run, tagged(run, { type: "groupSeatChanged" }), context());
    expect(outcome.run).toMatchObject({ state: "stopped", noteCode: "groupSeatChanged", hold: false });
    expect(outcome.run.note).toBe("The member was already replaced in the group, so the relay stopped.");
    expect(outcome.run.batons).toEqual(run.batons);
    expectTerminalNote(outcome.run);
    expect(outcome.effects).toEqual([{
      type: "notify", notification: { kind: "groupSeatChanged", harnessName: "origin-harness", group: true }, tag: effectTag(outcome.run),
    }]);
    // Later in a run it is the last baton's agent that held the seat.
    const later = groupRun("confirming", { batons: [...run.batons, { ...successor, harnessId: "second-harness", threadId: "second", endedAt: NOW, outcome: "quota" }] });
    expect(step(later, tagged(later, { type: "groupSeatChanged" }), context()).effects[0])
      .toMatchObject({ notification: { harnessName: "second-harness" } });
  });

  it.each([
    ["a run that is not a group run", () => fixture("confirming")],
    ["a run in another state", () => groupRun("running")],
    ["a run whose last attempt was never accepted", () => groupRun("confirming", { attempts: [{ ...firstAttempt, outcome: "pending" }] })],
  ])("ignores the group events for %s", (_name, make) => {
    const run = make();
    for (const event of [{ type: "groupSeated", turnId: identity.turnId }, { type: "groupRebindFailed" }, { type: "groupSeatChanged" }] as const) {
      expect(step(run, tagged(run, event), context()).run, event.type).toBe(run);
    }
  });

  it("ignores them when the tag is stale, as every tagged event", () => {
    const run = groupRun();
    const stale = { ...effectTag(run), stateSince: run.stateSince - 1 };
    for (const event of [{ type: "groupSeated", turnId: identity.turnId }, { type: "groupRebindFailed" }, { type: "groupSeatChanged" }] as const) {
      expect(step(run, { ...event, tag: stale }, context()).run, event.type).toBe(run);
    }
  });

  describe("the replay point of the next swap comes from the turn that failed", () => {
    const seated = (patch: Partial<NonNullable<RelayRun["group"]>> = {}) =>
      groupRun("running", { group: { ...seat, seatedThreadId: identity.threadId, seatedAt: NOW - 1, ...patch } });
    const fails = (run: RelayRun, group?: { redeliverFrom?: number }, classification: typeof quota | { kind: "other"; rule: string } = quota) =>
      step(run, tagged(run, { type: "batonFailed", ...identity, classification, observedAt: NOW, ...(group && { group }) }), context()).run;

    it("takes the smallest message of that turn", () => {
      expect(fails(seated(), { redeliverFrom: 30 })).toMatchObject({ state: "packing", group: { redeliverFrom: 30, seatedThreadId: identity.threadId } });
    });

    it("drops it when the turn was not delivered by the group, so the next swap replays nothing", () => {
      const next = fails(seated(), {});
      expect(next.state).toBe("packing");
      expect(next.group).not.toHaveProperty("redeliverFrom");
      expect(next.group).toMatchObject({ roomId: seat.roomId, memberId: seat.memberId, seatedThreadId: identity.threadId });
    });

    it("leaves it alone when the event says nothing about the group, and for a failure that is not about quota", () => {
      expect(fails(seated())).toMatchObject({ state: "packing", group: { redeliverFrom: 9 } });
      expect(fails(seated(), { redeliverFrom: 30 }, { kind: "other", rule: "x" })).toMatchObject({ state: "needsUser", group: { redeliverFrom: 9 } });
    });

    it("sets it for a run that has none yet", () => {
      const none = seated();
      delete none.group!.redeliverFrom;
      expect(fails(none, { redeliverFrom: 4 }).group).toMatchObject({ redeliverFrom: 4 });
    });

    it("does nothing to a run that does not replace a group member", () => {
      const run = fixture("running");
      expect(fails(run, { redeliverFrom: 30 })).not.toHaveProperty("group");
    });
  });
});

describe("handedBack: the task has moved to another conversation in the host (§6.2, §6.4, contract C4)", () => {
  const originBaton = fixture("queued").batons[0]!;

  it("stops the run with its own note code and says so in a notification that names the baton's agent", () => {
    for (const state of ["grace", "queued"] as const) {
      const run = fixture(state);
      const outcome = step(run, tagged(run, { type: "originReviewed", result: "handedBack" }), context());
      expect(outcome.run).toMatchObject({ state: "stopped", noteCode: "handedBack", note: RUN_NOTE_MESSAGES.handedBack, hold: false });
      expect(outcome.run.sendRevoked).toBe(false);
      expect(outcome.effects).toEqual([{
        type: "notify", notification: { kind: "handedBack", harnessName: "origin-harness" }, tag: effectTag(outcome.run),
      }]);
    }
    expect(RUN_NOTE_MESSAGES.handedBack).toBe("The task was handed back to another conversation.");
  });

  it("names the agent of the baton that holds the task, not the origin's, when a baton failed first", () => {
    const run = fixture("queued", { batons: [originBaton, { ...successor, outcome: "quota", endedAt: NOW - 1_000 }] });
    const outcome = step(run, tagged(run, { type: "originReviewed", result: "handedBack" }), context());
    expect(outcome.effects).toEqual([expect.objectContaining({ notification: { kind: "handedBack", harnessName: "next" } })]);
  });

  it("words the notification for a group member's run as a group member", () => {
    const run = fixture("queued", { group: { roomId: "room", memberId: "member", roomTitle: "Room", displayName: "Member" } });
    const outcome = step(run, tagged(run, { type: "originReviewed", result: "handedBack" }), context());
    expect(outcome.effects).toEqual([expect.objectContaining({
      notification: { kind: "handedBack", harnessName: "origin-harness", group: true },
    })]);
  });

  it("frees the folder: the run is stopped, not held, and a stopped run does not move again", () => {
    const run = fixture("queued");
    const stopped = step(run, tagged(run, { type: "originReviewed", result: "handedBack" }), context()).run;
    expect(stopped.hold).toBe(false);
    const later = step(stopped, tagged(stopped, { type: "originReviewed", result: "passed" }), context());
    expect(later.run).toBe(stopped);
    expect(later.effects).toEqual([]);
  });

  it("does not stop a run that is not waiting for a review: the result is ignored in the other states", () => {
    for (const state of ["asking", "packing", "starting", "confirming", "running", "waitingReset"] as const) {
      const run = fixture(state);
      expect(step(run, tagged(run, { type: "originReviewed", result: "handedBack" }), context()).run.state, state).toBe(state);
    }
  });
});

describe("batonTurnReanchored: reanchor turn 1 when the host renumbers it (W15, design §9.4, D19)", () => {
  const newTurnId = "24ad3a92-reanchored";
  const reanchorEvent = {
    type: "batonTurnReanchored" as const,
    threadId: identity.threadId,
    oldTurnId: identity.turnId,
    newTurnId,
  };

  it("updates watchedTurnId without changing stateSince or emitting effects, and is idempotent", () => {
    const run = fixture("running");
    const outcome = step(run, tagged(run, reanchorEvent), context());
    expect(outcome.effects).toEqual([]);
    expect(outcome.run.state).toBe("running");
    expect(outcome.run.stateSince).toBe(run.stateSince);
    expect(outcome.run.updatedAt).toBe(NOW);
    expect(outcome.run.batons).toEqual([run.batons[0], { ...successor, watchedTurnId: newTurnId }]);
    expect(effectTag(outcome.run)).toEqual(effectTag(run));

    // Delivering the same reanchor event a second time is a no-op because watchedTurnId already changed.
    const repeated = step(outcome.run, tagged(outcome.run, reanchorEvent), context());
    expect(repeated.run).toBe(outcome.run);
    expect(repeated.effects).toEqual([]);
  });

  it("matches subsequent baton events against the new turn ID and ignores the old one", () => {
    const run = fixture("running");
    const reanchored = step(run, reanchorEvent, context()).run;

    for (const [type, expectedState] of [
      ["batonCompleted", "done"],
      ["batonInterrupted", "stopped"],
      ["batonMissing", "needsUser"],
      ["batonUnreadable", "needsUser"],
    ] as const) {
      expect(step(reanchored, { type, ...identity }, context()).run).toBe(reanchored);
      expect(step(reanchored, { type, threadId: identity.threadId, turnId: newTurnId }, context()).run.state).toBe(expectedState);
    }

    expect(step(reanchored, { type: "batonFailed", ...identity, classification: quota, observedAt: NOW }, context()).run).toBe(reanchored);
    const failed = step(reanchored, { type: "batonFailed", threadId: identity.threadId, turnId: newTurnId, classification: quota, observedAt: NOW }, context());
    expect(failed.run.state).toBe("packing");
    expect(failed.run.batons.at(-1)).toMatchObject({ watchedTurnId: newTurnId, outcome: "quota" });
  });

  it("still reanchors when sendRevoked is true", () => {
    const revoked = fixture("running", { sendRevoked: true });
    const outcome = step(revoked, reanchorEvent, context());
    expect(outcome.run.state).toBe("running");
    expect(outcome.run.batons.at(-1)?.watchedTurnId).toBe(newTurnId);
  });

  // W27: a running run with only the origin baton is a conversation that carries on in itself, and the host may renumber its turn.
  it("reanchors the origin's baton when it is the one the run watches, and nothing else of the origin", () => {
    const inPlace = fixture("running", { batons: [fixture("grace").batons[0]!] });
    const outcome = step(inPlace, {
      type: "batonTurnReanchored",
      threadId: inPlace.origin.threadId,
      oldTurnId: inPlace.origin.failedTurnId,
      newTurnId,
    }, context());
    expect(outcome.run.batons).toEqual([{ ...inPlace.batons[0]!, watchedTurnId: newTurnId }]);
    expect(outcome.run.origin).toBe(inPlace.origin);
  });
});

describe("originTurnReanchored: reanchor the origin's failed turn when the host renumbers it (W16, design §6.4, §9.4, D20)", () => {
  const newTurnId = "cc33dd44-reanchored";
  const reanchorEvent = {
    type: "originTurnReanchored" as const,
    threadId: "origin",
    oldTurnId: "failed-turn",
    newTurnId,
  };

  it("updates origin.failedTurnId and batons[0].watchedTurnId in all abortable states without changing stateSince or effects, and is idempotent", () => {
    for (const state of ["asking", "grace", "packing", "queued", "waitingReset"] as const) {
      const run = fixture(state);
      const outcome = step(run, tagged(run, reanchorEvent), context());
      expect(outcome.effects, state).toEqual([]);
      expect(outcome.run.state, state).toBe(state);
      expect(outcome.run.stateSince, state).toBe(run.stateSince);
      expect(outcome.run.updatedAt, state).toBe(NOW);
      expect(outcome.run.origin.failedTurnId, state).toBe(newTurnId);
      expect(outcome.run.batons[0]?.watchedTurnId, state).toBe(newTurnId);
      expect(effectTag(outcome.run), state).toEqual(effectTag(run));

      const repeated = step(outcome.run, tagged(outcome.run, reanchorEvent), context());
      expect(repeated.run, state).toBe(outcome.run);
      expect(repeated.effects, state).toEqual([]);
    }
  });

  it("only updates batons[0] when later batons also exist on the run", () => {
    const base = fixture("asking");
    const withSecondBaton = {
      ...base,
      batons: [base.batons[0]!, { ...successor, outcome: "quota" as const, endedAt: NOW - 10 }],
    };
    const outcome = step(withSecondBaton, reanchorEvent, context());
    expect(outcome.run.origin.failedTurnId).toBe(newTurnId);
    expect(outcome.run.batons[0]?.watchedTurnId).toBe(newTurnId);
    expect(outcome.run.batons[1]?.watchedTurnId).toBe(successor.watchedTurnId);
  });

  it("is ignored in starting, confirming, running, and terminal states", () => {
    for (const state of ["starting", "confirming", "running", "done", "stopped", "needsUser"] as const) {
      const run = fixture(state);
      const outcome = step(run, reanchorEvent, context());
      expect(outcome.run, state).toBe(run);
      expect(outcome.effects, state).toEqual([]);
    }
  });

  it("gives precedence to revocation and deadline over reanchoring", () => {
    const revoked = fixture("asking", { sendRevoked: true });
    expect(step(revoked, reanchorEvent, context()).run).toMatchObject({ state: "stopped", noteCode: "revoked" });

    const expired = fixture("queued", { deadlineAt: NOW });
    expect(step(expired, reanchorEvent, context()).run).toMatchObject({ state: "needsUser", noteCode: "deadlineReached" });
  });
});
