import { describe, expect, it } from "vitest";
import { describeAsking, IN_PLACE_STEP_ID, isRunningInPlace, isWaitingInPlace, resumeOffer } from "../../src/core/chain.js";
import {
  ASK_REMINDER_INTERVAL_MS, MAX_ATTEMPTS_PER_RUN, MAX_RELAY_CYCLES, POOL_CLEAR_AFTER_MS, RESUME_RETRY_MS,
} from "../../src/core/limits.js";
import { effectTag, recover, RUN_NOTE_MESSAGES, step } from "../../src/core/machine.js";
import type { MachineContext, MachineEffect, MachineEvent, StepResult } from "../../src/core/machine.js";
import type { Baton, PoolState, RelayRun } from "../../src/core/model.js";
import { parentMessage } from "../../src/core/parent-message.js";
import { modelLimitOf, originHold } from "../../src/core/pools.js";
import { canDequeue, occupiesFolder } from "../../src/core/queue.js";
import { resumeLanguage, resumeMessage } from "../../src/core/resume-message.js";

const NOW = 1_000_000;
const HOUR = 3_600_000;
const pool = (retryAt: number, patch: Partial<PoolState> = {}): PoolState => ({ version: 1, exhaustedAt: 20, retryAt, tries: 1, ...patch });

/** The baton of the conversation that started the run, as `#createRun` writes it: failed for quota at 20. */
const originBaton: Baton = {
  threadId: "origin", watchedTurnId: "turn-1", attemptN: null, harnessId: "claude-code", pool: "claude-code",
  startedAt: 10, endedAt: 20, outcome: "quota", failureRule: "external-log-rate",
};
/** The same baton when its failure was the rate limit of one model: the baton names it (W27, the review of part 1). */
const limitedBaton: Baton = { ...originBaton, modelId: "claude-opus-5-5" };
/** The same baton once a message has been sent to it: the new turn is watched, and the old failure is gone. */
const sentBaton: Baton = {
  threadId: "origin", watchedTurnId: "turn-2", attemptN: null, harnessId: "claude-code", pool: "claude-code", startedAt: NOW - 200_000,
};

function run(state: RelayRun["state"], patch: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run", origin: { threadId: "origin", title: "Secret title", harnessId: "claude-code", failedTurnId: "turn-1" },
    cwd: "/work", cwdReal: "/work", cwdId: { dev: 1, ino: 2 },
    chain: {
      id: "chain", name: "Chain", whenExhausted: "wait",
      steps: [{ id: "a", harnessId: "codex", enabled: true }, { id: "b", harnessId: "pi", enabled: true }],
    },
    maxHops: 6, batons: [originBaton], attempts: [], cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
    state, stateSince: NOW - 100_000, createdAt: 20, updatedAt: NOW - 100_000,
    ...(state === "asking" ? { askReminderAt: NOW + ASK_REMINDER_INTERVAL_MS } : {}),
    ...patch,
  };
}
const waiting = (patch: Partial<RelayRun> = {}) => run("waitingReset", { chosenStepId: IN_PLACE_STEP_ID, retryAt: NOW, ...patch });
const running = (patch: Partial<RelayRun> = {}) => run("running", { batons: [sentBaton], ...patch });

function context(patch: Partial<MachineContext> = {}, askBeforeRelay = false): MachineContext {
  return {
    now: NOW, settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay },
    pools: {}, hostGeneration: "generation", reconciled: true, canDequeue: true, ...patch,
  };
}
const act = (subject: RelayRun, event: MachineEvent, patch: Partial<MachineContext> = {}, askBeforeRelay = false): StepResult =>
  step(subject, "tag" in event ? event : { ...event, tag: effectTag(subject) } as MachineEvent, context(patch, askBeforeRelay));
const types = (result: StepResult) => result.effects.map(({ type }) => type);
const notices = (result: StepResult) => result.effects.flatMap((effect: MachineEffect) => effect.type === "notify" ? [effect.notification] : []);
const resume = (subject: RelayRun, patch: Partial<MachineContext> = {}, askBeforeRelay = true) =>
  step(subject, { type: "runs.answer", choice: { kind: "resume" } }, context(patch, askBeforeRelay));
const identity = { threadId: "origin", turnId: "turn-2" };
const quota = { kind: "quota", rule: "external-log-quota" } as const;

describe("the pools of the conversation that started the run (§6.4)", () => {
  it("is free when nothing marks its agent's pool", () => {
    expect(originHold(originBaton, {}, NOW)).toBeUndefined();
    expect(originHold(originBaton, { codex: pool(NOW + HOUR), "claude-code": pool(NOW) }, NOW)).toBeUndefined();
  });

  it("is held by the agent's pool until that pool's time", () => {
    expect(originHold(originBaton, { "claude-code": pool(NOW + HOUR) }, NOW)).toEqual({ retryAt: NOW + HOUR });
  });

  it("is held by the pool of the model the failure named, and both have to be free: the later time counts", () => {
    const model = { "claude-code:claude-opus-5-5": pool(NOW + 2 * HOUR) };
    expect(originHold(limitedBaton, model, NOW)).toEqual({ retryAt: NOW + 2 * HOUR });
    expect(originHold(limitedBaton, { ...model, "claude-code": pool(NOW + HOUR) }, NOW)).toEqual({ retryAt: NOW + 2 * HOUR });
    expect(originHold(limitedBaton, { ...model, "claude-code": pool(NOW + 3 * HOUR) }, NOW)).toEqual({ retryAt: NOW + 3 * HOUR });
    expect(originHold(limitedBaton, model, NOW + 2 * HOUR)).toBeUndefined();
  });

  it("takes the pool of the model the baton names, by name and whenever it was marked", () => {
    // Another run may have marked the same model again since: when the mark was made says nothing.
    const marked = { "claude-code:claude-opus-5-5": pool(NOW + HOUR, { exhaustedAt: NOW - 1 }) };
    expect(originHold(limitedBaton, marked, NOW)).toEqual({ retryAt: NOW + HOUR });
    // Another model's pool is not this one's, and a baton that names no model has none.
    expect(originHold(limitedBaton, { "claude-code:claude-sonnet-5-5": pool(NOW + HOUR) }, NOW)).toBeUndefined();
    expect(originHold(originBaton, marked, NOW)).toBeUndefined();
    // It holds the baton that runs on the model too, not only one whose turn has just failed.
    expect(originHold({ ...sentBaton, modelId: "claude-opus-5-5" }, marked, NOW)).toEqual({ retryAt: NOW + HOUR });
  });

  it("is held for good by a mark that does not recover by itself, on either pool", () => {
    expect(originHold(originBaton, { "claude-code": pool(NOW + HOUR, { noAutoRecovery: true }) }, NOW)).toEqual({ noAutoRecovery: true });
    expect(originHold(limitedBaton, {
      "claude-code": pool(NOW + HOUR), "claude-code:claude-opus-5-5": pool(NOW, { noAutoRecovery: true }),
    }, NOW)).toEqual({ noAutoRecovery: true });
  });
});

describe("the model and the time that the reason line names (§12.2, §14)", () => {
  // This failure was seen at 20. Another run's failure on the same model has dated the model's mark at 30 since.
  const marked = (patch: Partial<PoolState> = {}) => ({ "claude-code:claude-opus-5-5": pool(NOW + HOUR, { exhaustedAt: 30, ...patch }) });
  const named = { modelId: "claude-opus-5-5", retryAt: NOW + HOUR };

  it("finds the baton's own model by name once another run's failure has dated its mark anew", () => {
    expect(modelLimitOf(limitedBaton, marked(), NOW)).toEqual(named);
    // An older mark on the agent's pool is another failure's.
    expect(modelLimitOf(limitedBaton, { ...marked(), "claude-code": pool(NOW + HOUR, { exhaustedAt: 5 }) }, NOW)).toEqual(named);
  });

  it("names no model for a failure that was not that model's, however the model is marked", () => {
    // A successor's baton names the model it ran on. A quota failure that marked the agent's own pool named no model.
    expect(modelLimitOf(limitedBaton, { ...marked(), "claude-code": pool(NOW + HOUR) }, NOW)).toBeUndefined();
    expect(modelLimitOf({ ...limitedBaton, outcome: "failed" }, marked(), NOW)).toBeUndefined();
    expect(modelLimitOf(originBaton, marked(), NOW)).toBeUndefined();
  });

  it("has no time to name once the model's time has come, or for a mark that does not recover by itself", () => {
    expect(modelLimitOf(limitedBaton, marked({ retryAt: NOW }), NOW)).toBeUndefined();
    expect(modelLimitOf(limitedBaton, marked({ noAutoRecovery: true }), NOW)).toBeUndefined();
  });
});

describe("whether the conversation can be asked to carry on (§6.2)", () => {
  it("offers it with the time it would have to wait, only when that is later than now", () => {
    expect(resumeOffer(run("asking"), {}, NOW)).toEqual({});
    expect(resumeOffer(run("asking"), { "claude-code": pool(NOW + HOUR) }, NOW)).toEqual({ retryAt: NOW + HOUR });
    expect(resumeOffer(run("asking"), { "claude-code": pool(NOW) }, NOW)).toEqual({});
  });

  it("does not offer it once a successor has taken the task, to a turn the group delivered, or to a billing mark", () => {
    const successor: Baton = { threadId: "next", watchedTurnId: "t", attemptN: 1, harnessId: "codex", pool: "codex", startedAt: 30 };
    expect(resumeOffer(run("asking", { batons: [originBaton, successor] }), {}, NOW)).toBeUndefined();
    const group = { roomId: "r", memberId: "m", roomTitle: "R", displayName: "D" };
    expect(resumeOffer(run("asking", { group: { ...group, redeliverFrom: 4 } }), {}, NOW)).toBeUndefined();
    // A member whose turn was not the group's can carry on: the seat stays where it is.
    expect(resumeOffer(run("asking", { group }), {}, NOW)).toEqual({});
    expect(resumeOffer(run("asking"), { "claude-code": pool(NOW, { noAutoRecovery: true }) }, NOW)).toBeUndefined();
  });

  it("tells the page in the question's data", () => {
    expect(describeAsking(run("asking"), {}, NOW).resume).toEqual({});
    expect(describeAsking(run("asking"), { "claude-code": pool(NOW + HOUR) }, NOW).resume).toEqual({ retryAt: NOW + HOUR });
    expect(describeAsking(run("asking"), { "claude-code": pool(NOW, { noAutoRecovery: true }) }, NOW)).not.toHaveProperty("resume");
  });
});

describe("answering resume (§6.2)", () => {
  it.each([true, false])("waits in place with the pool's time, without a notice (ask before relaying: %s)", (askBeforeRelay) => {
    const asked = run("asking");
    const result = resume(asked, { pools: { "claude-code": pool(NOW + HOUR) } }, askBeforeRelay);
    expect(result.run).toMatchObject({ state: "waitingReset", chosenStepId: IN_PLACE_STEP_ID, retryAt: NOW + HOUR, batons: asked.batons });
    expect(result.run).not.toHaveProperty("askReminderAt");
    expect(isWaitingInPlace(result.run)).toBe(true);
    expect(types(result)).toEqual(["timer"]);
    expect(notices(result)).toEqual([]);
  });

  it("asks for the time now when the pool is already free", () => {
    expect(resume(run("asking")).run).toMatchObject({ state: "waitingReset", retryAt: NOW });
  });

  it("does not count against the limits on new conversations", () => {
    const attempts = Array.from({ length: MAX_ATTEMPTS_PER_RUN }, (_, index) => ({
      n: index + 1, stepId: "a", harnessId: "codex", pool: "codex", poolVersionSeen: 0, packageHash: "h", requestId: "r",
      hostGeneration: "generation", outcome: "rejected" as const,
    }));
    expect(resume(run("asking", { attempts, maxHops: 1, deadSteps: ["a", "b"] })).run.state).toBe("waitingReset");
  });

  it("changes nothing when it cannot be chosen", () => {
    const billed = run("asking");
    expect(resume(billed, { pools: { "claude-code": pool(NOW, { noAutoRecovery: true }) } }).run).toBe(billed);
    const delivered = run("asking", { group: { roomId: "r", memberId: "m", roomTitle: "R", displayName: "D", redeliverFrom: 1 } });
    expect(resume(delivered).run).toBe(delivered);
    const handedOn = run("asking", { batons: [originBaton, { ...sentBaton, threadId: "next", attemptN: 1 }] });
    expect(resume(handedOn).run).toBe(handedOn);
  });

  it("is an answer only while asking", () => {
    for (const state of ["grace", "packing", "queued", "waitingReset", "running"] as const) {
      const subject = run(state);
      expect(resume(subject).run).toBe(subject);
    }
  });
});

describe("waiting in place (§6.2)", () => {
  it("reviews the origin when its time comes, and keeps the setting that asks out of it", () => {
    for (const askBeforeRelay of [false, true]) {
      const result = act(waiting(), { type: "retryReached" }, {}, askBeforeRelay);
      expect(result.run.state).toBe("waitingReset");
      expect(types(result)).toEqual(["reviewOrigin"]);
    }
  });

  it("does nothing before the time, unless a change of the pool table says it is free", () => {
    const early = waiting({ retryAt: NOW + 1 });
    expect(act(early, { type: "retryReached" }).run).toBe(early);
    expect(act(early, { type: "retryReached" }).effects).toEqual([]);
    expect(types(act(early, { type: "poolsChanged" }))).toEqual(["reviewOrigin"]);
    expect(act(waiting(), { type: "retryReached" }, { reconciled: false }).effects).toEqual([]);
  });

  it("takes a new time while the pool is still out, and gives up for a billing mark", () => {
    const later = act(waiting(), { type: "retryReached" }, { pools: { "claude-code": pool(NOW + HOUR) } });
    expect(later.run).toMatchObject({ state: "waitingReset", retryAt: NOW + HOUR, chosenStepId: IN_PLACE_STEP_ID });
    expect(types(later)).toEqual(["timer"]);
    const unchanged = act(later.run, { type: "poolsChanged" }, { pools: { "claude-code": pool(NOW + HOUR) } });
    expect(unchanged.run).toBe(later.run);
    const billed = act(waiting(), { type: "poolsChanged" }, { pools: { "claude-code": pool(NOW, { noAutoRecovery: true }) } });
    expect(billed.run).toMatchObject({ state: "needsUser", noteCode: "noStep", hold: false });
    expect(types(billed)).toEqual(["notify"]);
  });

  it("does not need the chain: a chain that never waits, or whose steps are all out, changes nothing", () => {
    const chain = { id: "chain", name: "Chain", whenExhausted: "stop" as const, steps: [] };
    expect(types(act(waiting({ chain }), { type: "retryReached" }))).toEqual(["reviewOrigin"]);
  });

  it("does not choose a step or pack", () => {
    for (const event of [{ type: "retryReached" }, { type: "poolsChanged" }, { type: "packingReady", reuseCaptured: false }] as MachineEvent[]) {
      const result = act(waiting({ usedSteps: ["a"] }), event);
      expect(result.run.state).toBe("waitingReset");
      expect(result.run.usedSteps).toEqual(["a"]);
      expect(types(result)).not.toContain("preparePacking");
    }
  });

  it("sends only after the review passed, and only while the pool is still free", () => {
    const subject = waiting();
    const passed = act(subject, { type: "originReviewed", result: "passed" } as MachineEvent);
    expect(passed.run).toBe(subject);
    expect(types(passed)).toEqual(["sendResume"]);
    const marked = act(subject, { type: "originReviewed", result: "passed" } as MachineEvent, { pools: { "claude-code": pool(NOW + HOUR) } });
    expect(marked.run.retryAt).toBe(NOW + HOUR);
    expect(types(marked)).toEqual(["timer"]);
    expect(act(subject, { type: "originReviewed", result: "passed" } as MachineEvent, { reconciled: false }).effects).toEqual([]);
    expect(act(subject, { type: "originReviewed", result: "unreadable" } as MachineEvent).effects).toEqual([]);
  });

  it.each([
    ["originContinued", "stopped", "originContinued"],
    ["workspaceChanged", "needsUser", "workspaceChanged"],
    ["handedBack", "stopped", "handedBack"],
    ["disabled", "stopped", "disabled"],
    ["excluded", "stopped", "excluded"],
  ] as const)("ends as any waiting run does when the review says %s", (review, state, noteCode) => {
    const result = act(waiting(), { type: "originReviewed", result: review } as MachineEvent);
    expect(result.run).toMatchObject({ state, noteCode });
    expect(types(result)).not.toContain("sendResume");
  });

  it("ends like any waiting run on cancel, the switch, exclusion, a continued origin and one that cannot be read", () => {
    expect(act(waiting(), { type: "runs.cancel" }).run).toMatchObject({ state: "stopped", noteCode: "cancelled" });
    expect(act(waiting(), { type: "sendRevoked", reason: "disabled" }).run).toMatchObject({ state: "stopped", noteCode: "disabled" });
    expect(act(waiting(), { type: "originContinued" }).run).toMatchObject({ state: "stopped", noteCode: "originContinued" });
    expect(act(waiting(), { type: "originUnreadable" }).run).toMatchObject({ state: "needsUser", noteCode: "originUnreadable" });
  });

  it("goes to running with the new turn when the message is taken", () => {
    const result = act(waiting(), { type: "resumeAccepted", turnId: "turn-2", sentAt: NOW - 5 } as MachineEvent);
    expect(result.run.state).toBe("running");
    expect(result.run.batons).toEqual([{
      threadId: "origin", watchedTurnId: "turn-2", attemptN: null, harnessId: "claude-code", pool: "claude-code", startedAt: NOW - 5,
    }]);
    expect(result.run.origin.failedTurnId).toBe("turn-1");
    expect(result.run).not.toHaveProperty("chosenStepId");
    expect(result.run).not.toHaveProperty("retryAt");
    expect(isRunningInPlace(result.run)).toBe(true);
    expect(types(result)).toEqual(["watchBaton", "timer", "notify"]);
    expect(notices(result)).toEqual([{ kind: "resumed", harnessName: "claude-code" }]);
    const limited = act(waiting({ batons: [limitedBaton] }), { type: "resumeAccepted", turnId: "turn-2", sentAt: NOW } as MachineEvent);
    expect(limited.run.batons[0]).toHaveProperty("modelId", "claude-opus-5-5");
  });

  it("tries again in a minute when the message did not go through, and gives up after the last try", () => {
    const again = act(waiting(), { type: "resumeRetry" } as MachineEvent);
    expect(again.run).toMatchObject({ state: "waitingReset", retryAt: NOW + RESUME_RETRY_MS, chosenStepId: IN_PLACE_STEP_ID });
    expect(again.run.stateSince).toBe(waiting().stateSince);
    expect(types(again)).toEqual(["timer"]);
    const over = act(waiting(), { type: "resumeGaveUp" } as MachineEvent);
    expect(over.run).toMatchObject({ state: "needsUser", noteCode: "resumeFailed", hold: false });
    expect(over.run.note).toBe(RUN_NOTE_MESSAGES.resumeFailed);
    expect(types(over)).toEqual(["notify"]);
  });

  it("ignores the answers of a send for a run that is not waiting in place", () => {
    const events = [
      { type: "resumeAccepted", turnId: "turn-2", sentAt: NOW }, { type: "resumeRetry" }, { type: "resumeGaveUp" },
    ] as MachineEvent[];
    const others = [
      run("asking"), run("grace", { graceUntil: NOW }), run("waitingReset", { retryAt: NOW }), running(),
    ];
    for (const subject of others) for (const event of events) expect(act(subject, event).run).toBe(subject);
  });

  it("follows a renumbered turn: the turn that failed again is the watched one, and the origin's first stays", () => {
    const again = waiting({ batons: [{ ...originBaton, watchedTurnId: "turn-2" }] });
    const result = act(again, { type: "originTurnReanchored", threadId: "origin", oldTurnId: "turn-2", newTurnId: "turn-2b" });
    expect(result.run.batons[0]?.watchedTurnId).toBe("turn-2b");
    expect(result.run.origin.failedTurnId).toBe("turn-1");
    expect(result.run.stateSince).toBe(again.stateSince);
    // Before any message, the watched turn is the failed one: both move, as for any waiting run.
    const first = act(waiting(), { type: "originTurnReanchored", threadId: "origin", oldTurnId: "turn-1", newTurnId: "turn-1b" });
    expect(first.run.batons[0]?.watchedTurnId).toBe("turn-1b");
    expect(first.run.origin.failedTurnId).toBe("turn-1b");
    const stale = act(again, { type: "originTurnReanchored", threadId: "origin", oldTurnId: "turn-1", newTurnId: "turn-9" });
    expect(stale.run).toBe(again);
  });

  it("keeps its time across a restart, and keeps watching the origin", () => {
    const subject = waiting({ retryAt: NOW + HOUR });
    const result = recover(subject, NOW);
    expect(result.run).toBe(subject);
    expect(types(result)).toEqual(["watchOrigin", "timer"]);
  });
});

describe("running in place (§6.2, §9.4)", () => {
  it("is done when the turn completes, says so, and clears the pools marked before it started", () => {
    const pools = {
      "claude-code": pool(NOW - 1, { version: 3, exhaustedAt: sentBaton.startedAt - 1 }),
      "claude-code:claude-opus-5-5": pool(NOW - 1, { version: 4, exhaustedAt: sentBaton.startedAt - 1 }),
      "claude-code:claude-sonnet-5-5": pool(NOW + HOUR, { version: 5, exhaustedAt: sentBaton.startedAt - 1 }),
    };
    const result = act(running({ batons: [{ ...sentBaton, modelId: "claude-opus-5-5" }] }), { type: "batonCompleted", ...identity }, { pools });
    expect(result.run).toMatchObject({ state: "done", noteCode: "resumed", batons: [{ outcome: "completed", endedAt: NOW }] });
    expect(result.run.note).toBe(RUN_NOTE_MESSAGES.resumed);
    expect(result.effects.filter(({ type }) => type === "clearPool")).toMatchObject([
      { pool: "claude-code", versionSeen: 3 }, { pool: "claude-code:claude-opus-5-5", versionSeen: 4 },
    ]);
    expect(notices(result)).toEqual([{ kind: "resumedDone", harnessName: "claude-code" }]);
  });

  it("leaves a pool that was marked since it started, or that does not recover by itself", () => {
    for (const patch of [{ exhaustedAt: sentBaton.startedAt }, { exhaustedAt: sentBaton.startedAt - 1, noAutoRecovery: true }]) {
      const result = act(running(), { type: "batonCompleted", ...identity }, { pools: { "claude-code": pool(NOW + HOUR, patch) } });
      expect(types(result)).not.toContain("clearPool");
    }
  });

  it("clears the pools once it has run on for the stability window", () => {
    const pools = { "claude-code": pool(NOW - 1, { version: 3, exhaustedAt: 20 }) };
    const stable = act(running(), { type: "batonStable" } as MachineEvent, { pools, now: sentBaton.startedAt + POOL_CLEAR_AFTER_MS + 1 });
    expect(types(stable)).toEqual(["clearPool"]);
    expect(act(running(), { type: "batonStable" } as MachineEvent, { pools, now: sentBaton.startedAt + POOL_CLEAR_AFTER_MS }).effects).toEqual([]);
  });

  it.each([false, true])("goes back to waiting when the quota runs out again, without asking (ask before relaying: %s)", (askBeforeRelay) => {
    const result = act(running(), { type: "batonFailed", ...identity, classification: quota, observedAt: NOW }, {}, askBeforeRelay);
    expect(result.run).toMatchObject({
      state: "waitingReset", cycle: 1, chosenStepId: IN_PLACE_STEP_ID, batons: [{ outcome: "quota", endedAt: NOW, failureRule: quota.rule }],
    });
    // The first backoff of a fresh mark is thirty minutes.
    expect(result.run.retryAt).toBe(NOW + 30 * 60_000);
    expect(types(result)).toEqual(["markPool", "watchOrigin", "timer", "notify"]);
    expect(result.effects[0]).toMatchObject({ type: "markPool", pool: "claude-code", failedAt: NOW });
    expect(notices(result)).toEqual([{ kind: "waitingReset", harnessName: "claude-code" }]);
  });

  it("marks and waits for the pool of the model that the new failure names", () => {
    const classification = { ...quota, modelId: "claude-opus-5-5", resetsAt: NOW + 2 * HOUR };
    const result = act(running(), { type: "batonFailed", ...identity, classification, observedAt: NOW });
    expect(result.effects[0]).toMatchObject({ type: "markPool", pool: "claude-code:claude-opus-5-5" });
    expect(result.run.retryAt).toBe(NOW + 2 * HOUR);
    expect(result.run.batons[0]).toHaveProperty("modelId", "claude-opus-5-5");
  });

  it("keeps the model of the latest failure on the baton: a new name replaces it, and a failure that names none drops it", () => {
    const opus = running({ batons: [{ ...sentBaton, modelId: "claude-opus-5-5" }] });
    const failed = (modelId?: string) => act(opus, {
      type: "batonFailed", ...identity, classification: { ...quota, ...(modelId === undefined ? {} : { modelId }) }, observedAt: NOW,
    }).run.batons[0]!;
    expect(failed("claude-sonnet-5-5")).toHaveProperty("modelId", "claude-sonnet-5-5");
    expect(failed()).not.toHaveProperty("modelId");
  });

  it("ends where it stands for a billing failure, a revocation, the last cycle, another failure, a stop and a lost conversation", () => {
    const fail = (subject: RelayRun, classification = quota as { kind: "quota" | "other"; rule: string; noAutoRecovery?: boolean }) =>
      act(subject, { type: "batonFailed", ...identity, classification, observedAt: NOW });
    const billed = fail(running(), { ...quota, noAutoRecovery: true });
    expect(billed.run).toMatchObject({ state: "needsUser", noteCode: "noStep", cycle: 1 });
    expect(types(billed)).toEqual(["markPool", "notify"]);
    expect(fail(running({ sendRevoked: true })).run).toMatchObject({ state: "needsUser", noteCode: "revokedAfterQuota" });
    const last = fail(running({ cycle: MAX_RELAY_CYCLES - 1 }));
    expect(last.run).toMatchObject({ state: "needsUser", noteCode: "cycleLimit", cycle: MAX_RELAY_CYCLES });
    expect(types(last)).toEqual(["markPool", "notify"]);
    expect(fail(running({ cycle: MAX_RELAY_CYCLES - 2 })).run.state).toBe("waitingReset");
    expect(fail(running(), { kind: "other", rule: "external-other" }).run).toMatchObject({ state: "needsUser", noteCode: "batonFailed" });
    expect(act(running(), { type: "batonInterrupted", ...identity }).run).toMatchObject({ state: "stopped", noteCode: "batonInterrupted" });
    for (const [type, noteCode] of [["batonMissing", "batonMissing"], ["batonUnreadable", "batonUnreadable"]] as const) {
      expect(act(running(), { type, ...identity }).run).toMatchObject({ state: "needsUser", noteCode, hold: false });
    }
  });

  it("follows a renumbered turn: the baton has no attempt, and that does not stop it", () => {
    const result = act(running(), { type: "batonTurnReanchored", threadId: "origin", oldTurnId: "turn-2", newTurnId: "turn-2b" });
    expect(result.run.batons[0]?.watchedTurnId).toBe("turn-2b");
    expect(result.run.stateSince).toBe(running().stateSince);
  });

  it("is not cancelled by the page: it is the user's own conversation", () => {
    const subject = running();
    expect(act(subject, { type: "runs.cancel" }).run).toBe(subject);
  });

  it("goes on watching the same turn after a restart", () => {
    const result = recover(running(), NOW);
    expect(types(result)).toEqual(["watchBaton", "timer"]);
  });
});

describe("the working folder is not taken in place (§6.4)", () => {
  it("leaves the folder to the runs that need one", () => {
    expect(occupiesFolder(running())).toBe(false);
    expect(occupiesFolder(waiting())).toBe(false);
    expect(occupiesFolder(run("running", { batons: [originBaton, { ...sentBaton, attemptN: 1 }] }))).toBe(true);
    const queued = run("queued", { id: "other", batons: [originBaton] });
    expect(canDequeue(queued, [queued, running()], true)).toBe(true);
    expect(canDequeue(queued, [queued, run("running", { batons: [originBaton, { ...sentBaton, attemptN: 1 }] })], true)).toBe(false);
  });
});

describe("words (§6.10, §14)", () => {
  it("sends the conversation the fixed message, in both languages", () => {
    expect(resumeMessage("zh")).toBe("[接力棒] 额度应该已经恢复了。上一轮做到一半时额度用完，请接着把它做完。先看一眼工作文件夹和上一轮做到了哪里，已经完成的步骤不要重做。这条消息是自动发的，不代表用户同意了任何事：本来要问用户的，照常问。");
    expect(resumeMessage("en")).toBe("[Relay Baton] The quota should be back. The last turn stopped halfway when it ran out; please carry on and finish it. First check the working folder and how far the last turn got, and do not redo steps that are done. This message was sent automatically and is not the user's approval of anything: ask the user whatever you would have asked.");
  });

  it.each<[string, string[], "zh" | "en"]>([
    ["Chinese", ["帮我把这张图重画一遍，图例放到右边。"], "zh"],
    ["English", ["Redraw this figure with the legend on the right."], "en"],
    ["Chinese with English words in it", ["把 build.ts 里的 TypeError 修一下"], "zh"],
    ["Chinese in one message and English in another", ["Run the tests first.", "然后提交。"], "zh"],
    ["Japanese with hiragana", ["この図の凡例を右に移して"], "en"],
    ["Japanese with katakana", ["図表タイトル削除"], "en"],
    ["English with Chinese punctuation", ["run `npm test`，OK？"], "en"],
  ])("takes the language of the message from what the user wrote: %s", (_name, texts, language) => {
    expect(resumeLanguage(texts)).toBe(language);
  });

  it("has no language to take when the user wrote nothing", () => {
    expect(resumeLanguage([])).toBeUndefined();
    expect(resumeLanguage(["", " \n"])).toBeUndefined();
  });

  it("tells the parent that a child carried on in place", () => {
    const done = run("done", { parentThreadId: "parent", batons: [{ ...sentBaton, outcome: "completed" }], noteCode: "resumed" });
    expect(parentMessage(done, "zh")).toBe("[接力棒] 子对话 codex://threads/origin 已在原对话里接着做完。请读它的结果再继续。");
    expect(parentMessage(done, "en")).toBe("[Relay Baton] Child conversation codex://threads/origin carried on in place and has finished. Read its result before continuing.");
    // A relay that ended with a successor keeps its words.
    const relayed = run("done", { batons: [originBaton, { ...sentBaton, threadId: "next", attemptN: 1 }] });
    expect(parentMessage(relayed, "en")).toBe("[Relay Baton] The child conversation that took over, codex://threads/next, has finished. Read its result before continuing.");
  });

  it("tells the parent why a child needs the user", () => {
    const failed = run("needsUser", { noteCode: "resumeFailed", batons: [originBaton] });
    expect(parentMessage(failed, "zh")).toBe("[接力棒] 子对话 codex://threads/origin 的接力停下了：额度应该已恢复，但没能在原对话里继续，请自己去发一句。需要你处理。");
    expect(parentMessage(failed, "en")).toContain("The quota should be back, but the message to continue could not be sent. Please continue the conversation yourself.");
  });

  it("has the two new reason codes", () => {
    expect(RUN_NOTE_MESSAGES.resumed).toBe("The original conversation carried on and finished after its quota came back.");
    expect(RUN_NOTE_MESSAGES.resumeFailed).toBe("The quota should be back, but the message to continue could not be sent. Please continue the conversation yourself.");
  });
});
