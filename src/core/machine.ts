import { isQuotaFailure, ruleKind, SIMULATED_RULE } from "./classify.js";
import {
  customStepOf, IN_PLACE_STEP_ID, isRunningInPlace, isStepSelectable, isWaitingInPlace, nextRetryAt, originTurnId, plannedStep,
  resumeOffer, selectStep,
} from "./chain.js";
import type { DefaultModels } from "./chain.js";
import { isConversationExcluded } from "./exclusion.js";
import { validId } from "./host-id.js";
import {
  ASK_REMINDER_INTERVAL_MS,
  CONFIRMATION_TIMEOUT_MS,
  FAST_FAILURE_WINDOW_MS,
  MAX_ATTEMPTS_PER_RUN,
  MAX_RELAY_CYCLES,
  POOL_CLEAR_AFTER_MS,
  RECOVERY_GRACE_MS,
  RESUME_RETRY_MS,
} from "./limits.js";
import type { Attempt, Baton, Classification, PoolState, RelayRun, RunState, Settings } from "./model.js";
import { failurePool, getPool, markPool, modelLimitOf, originHold, ownPoolNames, ownPoolVersion, poolName } from "./pools.js";
import type { FailureCause, RelayNotification } from "./ports.js";
import type { RunAnswerChoice } from "./rpc.js";

export const RUN_NOTE_MESSAGES = {
  cancelled: "Relay was cancelled.",
  disabled: "Relay was disabled.",
  excluded: "The origin was excluded from relay.",
  revoked: "Relay was revoked.",
  revokedAfterQuota: "Relay was revoked. The task will not pass to another conversation.",
  originContinued: "The original conversation has continued.",
  originUnreadable: "The original conversation could not be read for 10 minutes.",
  workspaceChanged: "The working folder is missing or has changed.",
  deadlineReached: "The relay deadline was reached.",
  hopLimit: "The relay hop limit was reached.",
  attemptLimit: "The start attempt limit was reached.",
  cycleLimit: "The relay recovery cycle limit was reached.",
  noStep: "No relay step is available or can recover.",
  noStepBeforeDeadline: "No relay step can recover before the relay deadline.",
  packageMissingContext: "The original task and the interrupted progress are both missing.",
  packageTooLarge: "The relay package exceeded its size limit.",
  packageUnavailable: "The relay package could not be prepared.",
  startUnclear: "The start result is unclear. Check the working folder and the conversation list.",
  startUnrecoverable: "The pending start could not be recovered. Check the working folder and the conversation list.",
  emptySession: "The new conversation exists, but no task was seen.",
  confirmationUnclear: "The new conversation exists, but task delivery could not be confirmed.",
  batonFailed: "The current relay turn failed.",
  batonInterrupted: "The turn was interrupted by a stop or a host restart.",
  batonMissing: "The current relay conversation is missing.",
  batonUnreadable: "The current relay conversation could not be read for 10 minutes.",
  // §6.4 (contract C4). The host says the task now sits in another conversation than the one the relay hands it on from.
  handedBack: "The task was handed back to another conversation.",
  // G2 (§6.12). Only a run that replaces a group member can end with these two.
  groupRebindFailed: "Couldn't move the group seat to the new session. Replace the member in the group yourself.",
  groupSeatChanged: "The member was already replaced in the group, so the relay stopped.",
  // D17 (§6.2). The user chose not to relay when asked.
  declined: "You chose not to relay.",
  completed: "Relay completed.",
  // W27 (D30). Only a run whose conversation carries on in itself ends with these two.
  resumed: "The original conversation carried on and finished after its quota came back.",
  resumeFailed: "The quota should be back, but the message to continue could not be sent. Please continue the conversation yourself.",
} as const;

export type RunNoteCode = keyof typeof RUN_NOTE_MESSAGES;

type TerminalState = "done" | "stopped" | "needsUser";

export interface EffectTag {
  runId: string;
  state: RunState;
  stateSince: number;
  attemptN: number | null;
}

type Revocation = "disabled" | "excluded";
type Review = "passed" | "unreadable" | "originContinued" | "workspaceChanged" | "handedBack" | Revocation;
type BatonIdentity = { threadId: string; turnId: string };

export type BatonFailedEvent = BatonIdentity & {
  type: "batonFailed";
  classification: Classification;
  observedAt: number;
  /**
   * §6.12. Only for a run that replaces a group member: where the next seat swap replays from. The turn that failed was
   * read, and `redeliverFrom` is absent when it was not delivered by the group, so the next swap replays nothing.
   */
  group?: { redeliverFrom?: number };
};

/** §9.4 (D19). The host renumbered the current baton's first turn; reanchor `watchedTurnId` to it. */
export type BatonTurnReanchoredEvent = {
  type: "batonTurnReanchored";
  threadId: string;
  oldTurnId: string;
  newTurnId: string;
};

/** §6.4, §9.4 (D20). The host renumbered the origin's failed turn; reanchor `origin.failedTurnId` and `batons[0].watchedTurnId`. */
export type OriginTurnReanchoredEvent = {
  type: "originTurnReanchored";
  threadId: string;
  oldTurnId: string;
  newTurnId: string;
};

type TaggedEvent =
  | { type: "originReviewed"; result: Review }
  | { type: "packingReady"; reuseCaptured: boolean }
  | { type: "packageReady"; stepId: string; packageHash: string }
  | { type: "packageFailed"; reason: "missingContext" | "tooLarge" | "unavailable" }
  | { type: "startDispatched"; sentAt: number; poolVersionSeen: number }
  | { type: "sendGateDenied" }
  | { type: "startAccepted"; threadId: string; effectiveModelId?: string }
  | { type: "startRejected" | "startUnclear"; errorCode?: string }
  | {
    type: "confirmationRead";
    result: { kind: "empty" | "missingTurnId" | "unreadable" }
      | { kind: "firstTurn"; turnId: string; modelId?: string };
  }
  | { type: "confirmationExpired" }
  /** §6.12. The seat of the group member now belongs to the new session. `turnId` is the new session's first turn. */
  | { type: "groupSeated"; turnId: string }
  /** §6.12. The host refused to move the seat, or the swap did not go through in three tries. */
  | { type: "groupRebindFailed" }
  /**
   * §6.12. Looked at before the swap: the seat is held by someone else, or the member is gone. Someone replaced the
   * member in the group in the meantime, so the seat is left alone.
   */
  | { type: "groupSeatChanged" }
  /** Emit after a successful read of the fixed watched turn still running. */
  | { type: "batonStable" }
  /** W27 (§10). The host took the message to the conversation that started the run: it has a new turn, `turnId`. */
  | { type: "resumeAccepted"; turnId: string; sentAt: number }
  /** W27. The message did not go through: look again, and try again, in a while. */
  | { type: "resumeRetry" }
  /** W27. It has not gone through `MAX_RESUME_FAILURES` times in a row. */
  | { type: "resumeGaveUp" };

type ObservationEvent =
  | { type: "runs.cancel" | "runs.release" | "originContinued" | "originUnreadable" }
  | { type: "runs.answer"; choice: RunAnswerChoice }
  | { type: "graceReached" | "askReminderDue" | "dequeue" | "deadlineReached" | "startLimitReached" | "retryReached" | "poolsChanged" }
  | { type: "sendRevoked"; reason: Revocation }
  | (BatonIdentity & { type: "batonCompleted" | "batonInterrupted" | "batonMissing" | "batonUnreadable" })
  | BatonFailedEvent
  | BatonTurnReanchoredEvent
  | OriginTurnReanchoredEvent;

export type MachineEvent = (TaggedEvent & { tag: EffectTag }) | (ObservationEvent & { tag?: EffectTag });

type Timer = "grace" | "askReminder" | "deadline" | "retry" | "confirmation" | "stable";
type Action =
  | { type: "watchOrigin" | "reviewOrigin" | "watchBaton" | "publishLink" }
  /** W27 (§10). Send the message that asks the conversation that started the run to carry on. */
  | { type: "sendResume" }
  | { type: "watchConfirmation"; effectiveModelId?: string }
  | { type: "preparePacking"; reuseCaptured: boolean }
  /** §6.12. The new session's first turn was seen: move the group seat to it. The run stays in `confirming` meanwhile. */
  | { type: "seatGroupMember"; threadId: string; turnId: string }
  /** §6.12. Say in the group that the seat has changed hands. Emitted with the commit that enters `running`. */
  | { type: "postGroupNotice" }
  | { type: "captureProgress"; threadId: string; turnId: string }
  | { type: "pack"; stepId: string; reuseCaptured: boolean }
  | { type: "start"; attemptN: number }
  | { type: "notify"; notification: RelayNotification }
  | { type: "markPool"; pool: string; classification: Classification; failedAt: number }
  | { type: "clearPool"; pool: string; versionSeen: number }
  | { type: "timer"; timer: Timer; at: number };

export type MachineEffect = Action & { tag: EffectTag };

export interface MachineContext {
  now: number;
  settings: Pick<Settings, "enabled" | "excludeThreads" | "excludeFolders" | "askBeforeRelay">;
  pools: Readonly<Record<string, PoolState>>;
  hostGeneration: string;
  reconciled: boolean;
  /** Recheck with queue.canDequeue on the same state snapshot used to commit the step. */
  canDequeue: boolean;
  /**
   * D27 (§6.4). The default model of each agent, from the host's catalog: a step that names no model runs on it, and its model's pool is
   * that one. Without it (or without the agent in it) only the agent's pool counts.
   */
  defaultModels?: DefaultModels;
}

export interface StepResult {
  run: RelayRun;
  effects: MachineEffect[];
}

export function isTerminal(state: RunState): boolean {
  return state === "done" || state === "stopped" || state === "needsUser";
}

export function effectTag(run: RelayRun): EffectTag {
  return {
    runId: run.id,
    state: run.state,
    stateSince: run.stateSince,
    attemptN: run.attempts.at(-1)?.n ?? null,
  };
}

function matches(run: RelayRun, tag: EffectTag): boolean {
  const current = effectTag(run);
  return tag.runId === current.runId && tag.state === current.state
    && tag.stateSince === current.stateSince && tag.attemptN === current.attemptN;
}

function result(run: RelayRun, ...actions: Action[]): StepResult {
  const tag = effectTag(run);
  return { run, effects: actions.map((action) => ({ ...action, tag })) };
}

function timer(name: Timer, at: number): Action {
  return { type: "timer", timer: name, at };
}

function deadlineTimer(run: RelayRun): Action[] {
  return run.deadlineAt === undefined ? [] : [timer("deadline", run.deadlineAt)];
}

function notify(
  run: RelayRun, kind: "done" | "needsUser" | "waitingReset" | "startAccepted" | "startRejected" | "resumed" | "resumedDone",
  harnessName?: string,
): Action {
  return {
    type: "notify",
    notification: {
      kind, harnessName: harnessName ?? run.batons.at(-1)?.harnessId ?? run.origin.harnessId,
      ...(run.group === undefined ? {} : { group: true as const }),
    },
  };
}

/** D27 (§15). Why the user hears of the failure of the baton that is handed on from: the rule that judged it, as a simulation or a rate limit. */
function failureCause(rule: string | undefined): FailureCause | undefined {
  if (rule === SIMULATED_RULE) return "simulated";
  return rule !== undefined && ruleKind(rule) === "rateLimit" ? "rateLimit" : undefined;
}

function askingNotify(run: RelayRun, pools: Readonly<Record<string, PoolState>>, now: number, defaults?: DefaultModels): Action {
  const next = plannedStep(run, pools, now, defaults)?.step;
  const cause = failureCause(run.batons.at(-1)?.failureRule);
  return {
    type: "notify",
    notification: {
      kind: "asking",
      harnessName: run.batons.at(-1)?.harnessId ?? run.origin.harnessId,
      ...(next ? { nextHarnessName: next.harnessId } : {}),
      ...(cause === undefined ? {} : { cause }),
      ...(run.group === undefined ? {} : { group: true as const }),
    },
  };
}

function move(run: RelayRun, state: RunState, now: number): RelayRun {
  const stateSince = now > run.stateSince ? now : run.stateSince + 1;
  const next = { ...run, state, stateSince, updatedAt: now };
  if (state !== "grace") delete next.graceUntil;
  if (state !== "asking") delete next.askReminderAt;
  if (state !== "waitingReset") delete next.retryAt;
  if (state !== "queued" && state !== "starting") delete next.selected;
  if (state !== "packing" && state !== "queued") delete next.chosenStepId;
  delete next.note;
  delete next.noteCode;
  return next;
}

function finish(run: RelayRun, state: TerminalState, now: number, noteCode: RunNoteCode): RelayRun {
  return { ...move(run, state, now), noteCode, note: RUN_NOTE_MESSAGES[noteCode] };
}

function stop(run: RelayRun, now: number, noteCode: RunNoteCode): StepResult {
  return result(finish(run, "stopped", now, noteCode));
}

function needsUser(run: RelayRun, now: number, noteCode: RunNoteCode, hold = false, ...before: Action[]): StepResult {
  return result(finish({ ...run, hold }, "needsUser", now, noteCode), ...before, notify(run, "needsUser"));
}

function enterAsking(run: RelayRun, ctx: MachineContext, ...before: Action[]): StepResult {
  const limit = startLimit(run);
  if (limit) return needsUser(run, ctx.now, limit, false, ...before);
  if (run.deadlineAt !== undefined && ctx.now >= run.deadlineAt) {
    return needsUser(run, ctx.now, "deadlineReached", false, ...before);
  }
  // D27: a step the host refused is a choice again, and the user may pick an agent that is not in the chain. Asking has no one to
  // ask about only when nothing in the chain is switched on.
  if (!run.chain.steps.some((step) => step.enabled)) {
    return needsUser(run, ctx.now, "noStep", false, ...before);
  }
  const watch: Action[] = abortable(run.state) ? [] : [{ type: "watchOrigin" }];
  const askReminderAt = ctx.now + ASK_REMINDER_INTERVAL_MS;
  const next: RelayRun = { ...move(run, "asking", ctx.now), askReminderAt };
  let poolsForNotify = ctx.pools;
  for (const action of before) {
    if (action.type === "markPool") {
      poolsForNotify = markPool({ pools: poolsForNotify, poolCounter: 0 }, action.pool, action.classification, action.failedAt, ctx.now).pools;
    }
  }
  return result(next, ...before, ...watch, timer("askReminder", askReminderAt), askingNotify(next, poolsForNotify, ctx.now, ctx.defaultModels));
}

function enterPacking(run: RelayRun, now: number, ...before: Action[]): StepResult {
  const watch: Action[] = abortable(run.state) ? [] : [{ type: "watchOrigin" }];
  const baton = run.batons.at(-1);
  const reuseCaptured = baton !== undefined && baton.attemptN !== null && baton.outcome === "quota"
    && baton.endedAt !== undefined && baton.endedAt < baton.startedAt + FAST_FAILURE_WINDOW_MS;
  return result(move(run, "packing", now), ...before, ...watch, ...deadlineTimer(run), { type: "preparePacking", reuseCaptured });
}

function replaceAttempt(run: RelayRun, attempt: Attempt): RelayRun {
  return { ...run, attempts: [...run.attempts.slice(0, -1), attempt] };
}

/** Call after creating the grace or asking record and marking the origin's quota pool. */
export function begin(run: RelayRun, ctx: MachineContext): StepResult {
  if (run.state === "asking") {
    const reason = revocation(run, ctx);
    if (reason || run.sendRevoked) return stop({ ...run, sendRevoked: true }, ctx.now, reason ?? "revoked");
    const limit = startLimit(run);
    if (limit) return needsUser(run, ctx.now, limit);
    const remindAt = run.askReminderAt ?? ctx.now + ASK_REMINDER_INTERVAL_MS;
    const next = run.askReminderAt === remindAt ? run : { ...run, askReminderAt: remindAt };
    return result(next, { type: "watchOrigin" }, timer("askReminder", remindAt), askingNotify(next, ctx.pools, ctx.now, ctx.defaultModels));
  }
  if (run.state !== "grace" || run.graceUntil === undefined) return result(run);
  const reason = revocation(run, ctx);
  if (reason || run.sendRevoked) return stop({ ...run, sendRevoked: true }, ctx.now, reason ?? "revoked");

  const next = selectStep(run, ctx.pools, ctx.now, ctx.defaultModels);
  // D27 (§15): with the question turned off, this notice is the one place the user hears why. A simulation marks no pool, whatever the table
  // holds; for any other failure, the model whose pool it marked and the time that comes back are the same as the question would name.
  const failed = run.batons.at(-1);
  const cause = failureCause(failed?.failureRule);
  const limit = failed === undefined || cause === "simulated" ? undefined : modelLimitOf(failed, ctx.pools, ctx.now);
  return result(run, { type: "watchOrigin" }, timer("grace", run.graceUntil), {
    type: "notify",
    notification: {
      kind: "grace",
      harnessName: run.origin.harnessId,
      ...(next ? { nextHarnessName: next.harnessId } : {}),
      graceMs: Math.max(0, run.graceUntil - ctx.now),
      ...(cause === undefined ? {} : { cause }),
      ...(limit === undefined ? {} : { modelLimit: limit }),
      ...(run.group === undefined ? {} : { group: true as const }),
    },
  });
}

function revocation(run: RelayRun, ctx: MachineContext): Revocation | undefined {
  if (!ctx.settings.enabled) return "disabled";
  if (isConversationExcluded(ctx.settings, run.origin.threadId, run.cwdReal)) return "excluded";
  return undefined;
}

function abortable(state: RunState): boolean {
  return state === "grace" || state === "asking" || state === "packing" || state === "queued" || state === "waitingReset";
}

function timedStartState(state: RunState): boolean {
  return state === "packing" || state === "queued" || state === "waitingReset";
}

function startLimit(run: RelayRun): RunNoteCode | undefined {
  if (run.batons.length - 1 >= run.maxHops) return "hopLimit";
  if (run.attempts.length >= MAX_ATTEMPTS_PER_RUN) return "attemptLimit";
  return undefined;
}

function waitOrStop(run: RelayRun, ctx: MachineContext): StepResult {
  const retryAt = nextRetryAt(run, ctx.pools, ctx.now, ctx.defaultModels);
  if (retryAt === undefined) return needsUser(run, ctx.now, "noStep");
  if (run.deadlineAt !== undefined && retryAt >= run.deadlineAt) {
    return needsUser(run, ctx.now, "noStepBeforeDeadline");
  }

  const retryTimer = timer("retry", Math.min(retryAt, run.deadlineAt ?? retryAt));
  if (run.state === "waitingReset") {
    if (run.retryAt === retryAt) return result(run);
    return result({ ...run, retryAt, updatedAt: ctx.now }, retryTimer);
  }
  return result({ ...move(run, "waitingReset", ctx.now), retryAt }, retryTimer, ...deadlineTimer(run), notify(run, "waitingReset"));
}

/**
 * §6.4. The review found, in the host's own records, that the task has moved to another conversation. The run stops, as
 * for a continued origin, and says so in a notification that names the agent of the baton that held the task.
 */
function handedBack(run: RelayRun, now: number): StepResult {
  return result(finish(run, "stopped", now, "handedBack"), {
    type: "notify",
    notification: {
      kind: "handedBack", harnessName: run.batons.at(-1)?.harnessId ?? run.origin.harnessId,
      ...(run.group === undefined ? {} : { group: true as const }),
    },
  });
}

function forOriginReview(run: RelayRun, review: Review, ctx: MachineContext): StepResult {
  if (review === "unreadable") return result(run);
  if (review === "disabled" || review === "excluded") {
    return stop({ ...run, sendRevoked: true }, ctx.now, review);
  }
  if (review === "originContinued") return stop(run, ctx.now, "originContinued");
  if (review === "handedBack") return handedBack(run, ctx.now);
  if (review === "workspaceChanged") return needsUser(run, ctx.now, "workspaceChanged");
  // W27: a conversation that carries on in itself is sent its message: no step, no package, no queue.
  if (run.state === "waitingReset") return ctx.reconciled ? whenFree(run, ctx, { type: "sendResume" }) : result(run);
  if (run.state === "grace") return ctx.settings.askBeforeRelay ? enterAsking(run, ctx) : enterPacking(run, ctx.now);
  if (!ctx.reconciled) return result(run);

  const limit = startLimit(run);
  if (limit) return needsUser(run, ctx.now, limit);
  const selected = run.selected;
  const chosen = run.chain.steps.find((candidate) => candidate.id === selected?.stepId);
  // D27: the step the user chose is started as chosen, whatever its pool says (the reminder was shown when it was chosen). One the
  // relay picked itself has to be selectable still.
  const userChose = chosen !== undefined && run.chosenStepId === chosen.id;
  if (!selected || !chosen || !(userChose ? chosen.enabled : isStepSelectable(run, chosen, ctx.pools, ctx.now, ctx.defaultModels))) {
    return ctx.settings.askBeforeRelay || run.chosenStepId !== undefined ? enterAsking(run, ctx) : enterPacking(run, ctx.now);
  }
  if (!ctx.canDequeue) return result(run);

  const n = (run.attempts.at(-1)?.n ?? 0) + 1;
  const pool = poolName(chosen);
  const attempt: Attempt = {
    n,
    stepId: chosen.id,
    harnessId: chosen.harnessId,
    ...(chosen.modelId === undefined ? {} : { modelId: chosen.modelId }),
    ...(chosen.thinkingOptionId === undefined ? {} : { thinkingOptionId: chosen.thinkingOptionId }),
    pool,
    // D27: the highest version among the pools this start will use (the step's, and its model's), so that a later mark is told from them.
    poolVersionSeen: ownPoolVersion(ctx.pools, pool, chosen.modelId ?? ctx.defaultModels?.[chosen.harnessId]),
    packageHash: selected.packageHash,
    requestId: `rb-${run.id}-${n}`,
    hostGeneration: ctx.hostGeneration,
    outcome: "pending",
  };
  return result({
    ...move(run, "starting", ctx.now),
    attempts: [...run.attempts, attempt],
    usedSteps: [...run.usedSteps, chosen.id],
  }, { type: "start", attemptN: n });
}

function asking(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  if (event.type === "askReminderDue") {
    if (!ctx.reconciled || run.askReminderAt === undefined || ctx.now < run.askReminderAt) return result(run);
    const nextAt = ctx.now + ASK_REMINDER_INTERVAL_MS;
    return result({ ...run, askReminderAt: nextAt, updatedAt: ctx.now }, timer("askReminder", nextAt), askingNotify(run, ctx.pools, ctx.now, ctx.defaultModels));
  }
  if (event.type !== "runs.answer") return result(run);
  const { choice } = event;
  if (choice.kind === "decline") return stop(run, ctx.now, "declined");
  if (choice.kind === "resume") {
    // W27: the conversation carries on in itself. The limits on new conversations do not count: none is opened.
    const offer = resumeOffer(run, ctx.pools, ctx.now);
    if (!offer) return result(run);
    const retryAt = offer.retryAt ?? ctx.now;
    if (run.deadlineAt !== undefined && retryAt >= run.deadlineAt) return needsUser(run, ctx.now, "noStepBeforeDeadline");
    return result({ ...move(run, "waitingReset", ctx.now), chosenStepId: IN_PLACE_STEP_ID, retryAt },
      timer("retry", retryAt), ...deadlineTimer(run));
  }
  const limit = startLimit(run);
  if (limit) return needsUser(run, ctx.now, limit);
  if (choice.kind === "plan") {
    const plan = plannedStep(run, ctx.pools, ctx.now, ctx.defaultModels);
    if (!plan) return result(run);
    const next: RelayRun = plan.newCycle
      ? { ...run, usedSteps: [], cycle: run.cycle + 1, chosenStepId: plan.step.id }
      : { ...run, chosenStepId: plan.step.id };
    return enterPacking(next, ctx.now);
  }
  if (choice.kind === "custom") {
    // D27: the choice becomes a step of this run alone, after the others. It is used once, like any step: the run records it as used.
    const added = customStepOf(run, choice);
    return enterPacking({ ...run, chain: { ...run.chain, steps: [...run.chain.steps, added] }, chosenStepId: added.id }, ctx.now);
  }
  // D27: any step that is switched on can be chosen, one whose pool is out and one the host refused too. A refused step the user
  // chooses again is no longer counted as refused: if the host refuses it again, it is recorded again.
  const chosen = run.chain.steps.find((candidate) => candidate.id === choice.stepId);
  if (!chosen?.enabled) return result(run);
  const usedSteps = run.usedSteps.includes(chosen.id)
    ? run.usedSteps.filter((id) => id !== chosen.id)
    : run.usedSteps;
  const deadSteps = run.deadSteps.includes(chosen.id) ? run.deadSteps.filter((id) => id !== chosen.id) : run.deadSteps;
  return enterPacking({ ...run, usedSteps, deadSteps, chosenStepId: chosen.id }, ctx.now);
}

function packing(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  if (event.type !== "packingReady" && event.type !== "packageReady" && event.type !== "packageFailed" && event.type !== "startLimitReached") return result(run);
  const limit = startLimit(run);
  if (limit) return needsUser(run, ctx.now, limit);
  if (event.type === "packingReady") {
    // D27: the step the user chose is packed as chosen. It is not sent back to the question because its pool is out.
    const chosen = run.chosenStepId !== undefined
      ? run.chain.steps.find((step) => step.id === run.chosenStepId && step.enabled)
      : selectStep(run, ctx.pools, ctx.now, ctx.defaultModels);
    if (!chosen) {
      if (run.chosenStepId !== undefined) return enterAsking(run, ctx);
      return waitOrStop(run, ctx);
    }
    const baton = run.batons.at(-1);
    const pack: Action = { type: "pack", stepId: chosen.id, reuseCaptured: event.reuseCaptured };
    if (!event.reuseCaptured && baton) {
      return result(run, { type: "captureProgress", threadId: baton.threadId, turnId: baton.watchedTurnId }, pack);
    }
    return result(run, pack);
  }
  if (event.type === "packageReady") {
    if (!run.chain.steps.some((candidate) => candidate.id === event.stepId && candidate.enabled)) return result(run);
    return result({
      ...move(run, "queued", ctx.now),
      selected: { stepId: event.stepId, packageHash: event.packageHash },
    }, ...deadlineTimer(run));
  }
  if (event.type === "packageFailed") {
    const codes = {
      missingContext: "packageMissingContext",
      tooLarge: "packageTooLarge",
      unavailable: "packageUnavailable",
    } as const;
    return needsUser(run, ctx.now, codes[event.reason]);
  }
  return result(run);
}

function unclearStart(
  run: RelayRun,
  attempt: Attempt,
  now: number,
  noteCode: "startUnclear" | "startUnrecoverable",
  errorCode?: string,
): StepResult {
  const record: Attempt = { ...attempt, outcome: "unclear", ...(errorCode === undefined ? {} : { errorCode }) };
  return needsUser(replaceAttempt(run, record), now, noteCode, true);
}

function watchConfirmation(run: RelayRun, ...before: Action[]): StepResult {
  const attempt = run.attempts.at(-1);
  const watch: Action[] = attempt?.outcome === "accepted" && attempt.threadId ? [{
    type: "watchConfirmation",
    ...(attempt.effectiveModelId === undefined ? {} : { effectiveModelId: attempt.effectiveModelId }),
  }] : [];
  return result(run, ...before, ...watch, timer("confirmation", run.stateSince + CONFIRMATION_TIMEOUT_MS));
}

function starting(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  const attempt = run.attempts.at(-1);
  if (attempt?.outcome !== "pending") return result(run);
  switch (event.type) {
    case "startDispatched":
      if (attempt.sentAt !== undefined) return result(run);
      return result({
        ...replaceAttempt(run, {
          ...attempt,
          sentAt: event.sentAt,
          poolVersionSeen: event.poolVersionSeen,
        }),
        updatedAt: ctx.now,
      });
    case "sendGateDenied": {
      if (attempt.sentAt !== undefined) return result(run);
      const next = replaceAttempt(
        { ...run, usedSteps: run.usedSteps.filter((id) => id !== attempt.stepId) },
        { ...attempt, outcome: "notSent" },
      );
      if (run.sendRevoked) return stop(next, ctx.now, "revoked");
      return result(move(next, "queued", ctx.now), { type: "watchOrigin" }, ...deadlineTimer(run));
    }
    case "startAccepted": {
      if (!event.threadId) return unclearStart(run, attempt, ctx.now, "startUnclear");
      const next = replaceAttempt(run, {
        ...attempt,
        outcome: "accepted",
        threadId: event.threadId,
        ...(event.effectiveModelId === undefined ? {} : { effectiveModelId: event.effectiveModelId }),
      });
      return watchConfirmation(move(next, "confirming", ctx.now), notify(run, "startAccepted", attempt.harnessId));
    }
    case "startRejected": {
      const rejected: Attempt = {
        ...attempt,
        outcome: "rejected",
        ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
      };
      const next = replaceAttempt({ ...run, deadSteps: [...run.deadSteps, attempt.stepId] }, rejected);
      if (run.sendRevoked) return enterPacking(next, ctx.now);
      if (ctx.settings.askBeforeRelay) return enterAsking(next, ctx);
      return enterPacking(next, ctx.now, notify(run, "startRejected", attempt.harnessId));
    }
    case "startUnclear":
      return unclearStart(run, attempt, ctx.now, "startUnclear", event.errorCode);
    default:
      return result(run);
  }
}

/** The confirmed new session as a baton. It always watches the session's first turn (§5, §9.4). */
function confirmedBaton(run: RelayRun, attempt: Attempt & { threadId: string }, turnId: string): Baton {
  return {
    threadId: attempt.threadId,
    attemptN: attempt.n,
    harnessId: attempt.harnessId,
    ...(attempt.effectiveModelId === undefined ? {} : { modelId: attempt.effectiveModelId }),
    pool: attempt.pool,
    watchedTurnId: turnId,
    startedAt: attempt.sentAt ?? run.stateSince,
  };
}

function confirming(run: RelayRun, event: MachineEvent, now: number): StepResult {
  const attempt = run.attempts.at(-1);
  const expiresAt = run.stateSince + CONFIRMATION_TIMEOUT_MS;
  if (event.type === "confirmationExpired" && now >= expiresAt) {
    if (attempt?.outcome === "accepted" && attempt.confirmationRead === "empty") {
      const next = replaceAttempt(run, { ...attempt, outcome: "emptySession" });
      return needsUser(next, now, "emptySession", true);
    }
    return needsUser(run, now, "confirmationUnclear", true);
  }
  // §6.12. A group member's seat is moved while the run still reads "confirming". The new session counts as a baton, and
  // so gets a link, only once the host has moved the seat; if it never does, nothing links the old member to it.
  if (event.type === "groupRebindFailed") {
    if (!run.group || attempt?.outcome !== "accepted") return result(run);
    return result(finish(run, "stopped", now, "groupRebindFailed"),
      { type: "notify", notification: { kind: "groupRebindFailed", harnessName: attempt.harnessId, group: true } });
  }
  // The agent named is the member's own (the one that ran out of quota and held the seat), not the new session's.
  if (event.type === "groupSeatChanged") {
    if (!run.group || attempt?.outcome !== "accepted") return result(run);
    return result(finish(run, "stopped", now, "groupSeatChanged"), {
      type: "notify",
      notification: { kind: "groupSeatChanged", harnessName: run.batons.at(-1)?.harnessId ?? run.origin.harnessId, group: true },
    });
  }
  if (event.type === "groupSeated") {
    if (!run.group || now >= expiresAt || attempt?.outcome !== "accepted" || !attempt.threadId) return result(run);
    const baton = confirmedBaton(run, { ...attempt, threadId: attempt.threadId }, event.turnId);
    return result({
      ...move(run, "running", now),
      batons: [...run.batons, baton],
      group: { ...run.group, seatedThreadId: attempt.threadId, seatedAt: now },
    }, { type: "publishLink" }, { type: "watchBaton" }, stableTimer(baton), { type: "postGroupNotice" });
  }
  if (event.type !== "confirmationRead" || now >= expiresAt || attempt?.outcome !== "accepted" || !attempt.threadId) return result(run);
  if (event.result.kind === "empty" || event.result.kind === "missingTurnId") {
    if (attempt.confirmationRead === event.result.kind) return result(run);
    return result({ ...replaceAttempt(run, { ...attempt, confirmationRead: event.result.kind }), updatedAt: now });
  }
  if (event.result.kind !== "firstTurn" || !event.result.turnId) return result(run);
  if (run.group) return result(run, { type: "seatGroupMember", threadId: attempt.threadId, turnId: event.result.turnId });

  const baton = confirmedBaton(run, { ...attempt, threadId: attempt.threadId }, event.result.turnId);
  return result({ ...move(run, "running", now), batons: [...run.batons, baton] },
    { type: "publishLink" }, { type: "watchBaton" }, stableTimer(baton));
}

function stableTimer(baton: Baton): Action {
  return timer("stable", baton.startedAt + POOL_CLEAR_AFTER_MS + 1);
}

function finishBaton(run: RelayRun, baton: Baton, outcome: NonNullable<Baton["outcome"]>, endedAt: number, failureRule?: string): RelayRun {
  return {
    ...run,
    batons: [...run.batons.slice(0, -1), { ...baton, outcome, endedAt, ...(failureRule === undefined ? {} : { failureRule }) }],
  };
}

function running(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  const baton = run.batons.at(-1);
  if (!baton) return result(run);
  if (event.type === "batonStable") {
    if (ctx.now <= baton.startedAt + POOL_CLEAR_AFTER_MS) return result(run);
    const attempt = run.attempts.find(({ n }) => n === baton.attemptN);
    if (!attempt) return result(run);
    // D27: a baton that ran on clears the pools it used: its step's, and its model's. A pool of another model says nothing of it. A pool
    // is cleared only when it is not marked since the start: its version is not past the highest the start saw (versions only rise).
    const modelId = attempt.modelId ?? baton.modelId ?? ctx.defaultModels?.[baton.harnessId];
    const clears: Action[] = ownPoolNames(baton.pool, modelId).flatMap((name): Action[] => {
      const held = getPool(ctx.pools, name);
      return held && held.version <= attempt.poolVersionSeen && !held.noAutoRecovery
        ? [{ type: "clearPool", pool: name, versionSeen: held.version }] : [];
    });
    return result(run, ...clears);
  }
  if (event.type === "batonTurnReanchored") {
    if (
      baton.threadId !== event.threadId || baton.watchedTurnId !== event.oldTurnId
      || !validId(event.newTurnId) || event.newTurnId === baton.watchedTurnId
    ) return result(run);
    return result({
      ...run,
      batons: [...run.batons.slice(0, -1), { ...baton, watchedTurnId: event.newTurnId }],
      updatedAt: ctx.now,
    });
  }
  if (!("threadId" in event) || !("turnId" in event) || baton.threadId !== event.threadId || baton.watchedTurnId !== event.turnId) {
    return result(run);
  }
  switch (event.type) {
    case "batonCompleted":
      return result(finish(finishBaton(run, baton, "completed", ctx.now), "done", ctx.now, "completed"), notify(run, "done"));
    case "batonFailed": {
      const quota = isQuotaFailure(event.classification);
      let next = finishBaton(run, baton, quota ? "quota" : "failed", event.observedAt, event.classification.rule);
      // §6.12. Where the next seat swap replays from is read off the turn that just failed: from its first group
      // message, or not at all when the group did not deliver it.
      if (quota && next.group !== undefined && event.group !== undefined) {
        const group = { ...next.group };
        delete group.redeliverFrom;
        next = { ...next, group: event.group.redeliverFrom === undefined ? group : { ...group, redeliverFrom: event.group.redeliverFrom } };
      }
      if (!quota) return needsUser(next, ctx.now, "batonFailed");
      if (run.sendRevoked) return needsUser(next, ctx.now, "revokedAfterQuota");
      const mark: Action = {
        type: "markPool",
        // D27: a failure that names a model marks that model's pool, not the agent's.
        pool: failurePool(baton.pool, event.classification),
        classification: event.classification,
        failedAt: event.observedAt,
      };
      return ctx.settings.askBeforeRelay ? enterAsking(next, ctx, mark) : enterPacking(next, ctx.now, mark);
    }
    case "batonInterrupted":
      return stop(finishBaton(run, baton, "interrupted", ctx.now), ctx.now, "batonInterrupted");
    case "batonMissing":
    case "batonUnreadable":
      return needsUser(finishBaton(run, baton, "lost", ctx.now), ctx.now,
        event.type === "batonMissing" ? "batonMissing" : "batonUnreadable",
        event.type === "batonUnreadable");
  }
}

function waiting(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  if (!ctx.reconciled || (event.type !== "retryReached" && event.type !== "poolsChanged")) return result(run);
  if (event.type === "retryReached" && (run.retryAt === undefined || ctx.now < run.retryAt)) return result(run);
  if (run.cycle >= MAX_RELAY_CYCLES) return needsUser(run, ctx.now, "cycleLimit");
  if (selectStep({ ...run, usedSteps: [] }, ctx.pools, ctx.now, ctx.defaultModels)) {
    const recycled = { ...run, usedSteps: [], cycle: run.cycle + 1 };
    return ctx.settings.askBeforeRelay ? enterAsking(recycled, ctx) : enterPacking(recycled, ctx.now);
  }
  return waitOrStop(run, ctx);
}

/** Sets when a run that waits in place is looked at again. */
function waitInPlace(run: RelayRun, retryAt: number, ctx: MachineContext): StepResult {
  if (run.deadlineAt !== undefined && retryAt >= run.deadlineAt) return needsUser(run, ctx.now, "noStepBeforeDeadline");
  if (run.retryAt === retryAt) return result(run);
  return result({ ...run, retryAt, updatedAt: ctx.now }, timer("retry", retryAt));
}

/** Does `action` when the origin's pools are free; otherwise waits for them, or gives up on a mark that does not recover by itself. */
function whenFree(run: RelayRun, ctx: MachineContext, action: Action): StepResult {
  const origin = run.batons[0];
  const hold = origin && originHold(origin, ctx.pools, ctx.now);
  if (!hold) return result(run, action);
  return hold.retryAt === undefined ? needsUser(run, ctx.now, "noStep") : waitInPlace(run, hold.retryAt, ctx);
}

/**
 * W27 (§6.2). The conversation that started the run waits for its own quota, to be sent its message. No step is chosen, nothing is packed
 * or queued, and the setting that asks before a relay has no say: the user has said what to do. It ends like any waiting run.
 */
function waitingInPlace(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  switch (event.type) {
    case "retryReached":
    case "poolsChanged":
      if (!ctx.reconciled || (event.type === "retryReached" && (run.retryAt === undefined || ctx.now < run.retryAt))) return result(run);
      return whenFree(run, ctx, { type: "reviewOrigin" });
    case "originReviewed":
      return forOriginReview(run, event.result, ctx);
    case "resumeAccepted": {
      const origin = run.batons[0];
      if (!origin || !validId(event.turnId)) return result(run);
      // The new turn is watched and the old failure is gone. The baton stays the only one: nothing is handed on.
      const { threadId, harnessId, pool, modelId } = origin;
      const baton: Baton = {
        threadId, attemptN: null, harnessId, pool, watchedTurnId: event.turnId, startedAt: event.sentAt,
        ...(modelId === undefined ? {} : { modelId }),
      };
      const next = { ...move(run, "running", ctx.now), batons: [baton] };
      return result(next, { type: "watchBaton" }, stableTimer(baton), notify(next, "resumed"));
    }
    case "resumeRetry":
      return waitInPlace(run, ctx.now + RESUME_RETRY_MS, ctx);
    case "resumeGaveUp":
      return needsUser(run, ctx.now, "resumeFailed");
    default:
      return result(run);
  }
}

/** §12.2, W27. The pools of the origin that no failure since it carried on has marked: its agent's, and that of the model it names. */
function clearOriginPools(baton: Baton, ctx: MachineContext): Action[] {
  return ownPoolNames(baton.pool, baton.modelId).flatMap((name): Action[] => {
    const held = getPool(ctx.pools, name);
    return held && !held.noAutoRecovery && held.exhaustedAt < baton.startedAt ? [{ type: "clearPool", pool: name, versionSeen: held.version }] : [];
  });
}

/**
 * W27 (§6.2). The conversation that started the run carries on in itself. It is read as any baton, but nothing is handed on from it: when
 * its quota runs out again it goes back to waiting, and the run never asks or relays.
 */
function runningInPlace(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  const baton = run.batons[0]!;
  if (event.type === "batonStable") {
    return ctx.now <= baton.startedAt + POOL_CLEAR_AFTER_MS ? result(run) : result(run, ...clearOriginPools(baton, ctx));
  }
  if (event.type === "batonTurnReanchored") return running(run, event, ctx);
  if (!("threadId" in event) || !("turnId" in event) || baton.threadId !== event.threadId || baton.watchedTurnId !== event.turnId) {
    return result(run);
  }
  switch (event.type) {
    case "batonCompleted": {
      const done = finish(finishBaton(run, baton, "completed", ctx.now), "done", ctx.now, "resumed");
      return result(done, ...clearOriginPools(baton, ctx), notify(done, "resumedDone"));
    }
    case "batonFailed": {
      const quota = isQuotaFailure(event.classification);
      // W27: the model that this failure names, if it names one, is the one the run now waits for; the earlier one is forgotten.
      const { modelId: _earlier, ...unnamed } = baton;
      const { modelId } = event.classification;
      const failed = finishBaton(run, modelId === undefined ? unnamed : { ...unnamed, modelId },
        quota ? "quota" : "failed", event.observedAt, event.classification.rule);
      if (!quota) return needsUser(failed, ctx.now, "batonFailed");
      if (run.sendRevoked) return needsUser(failed, ctx.now, "revokedAfterQuota");
      const pool = failurePool(baton.pool, event.classification);
      const mark: Action = { type: "markPool", pool, classification: event.classification, failedAt: event.observedAt };
      const again = { ...failed, cycle: run.cycle + 1 };
      if (again.cycle >= MAX_RELAY_CYCLES) return needsUser(again, ctx.now, "cycleLimit", false, mark);
      // What the table will say once the mark is in: the time the run now waits for, or that nothing recovers by itself.
      const { pools } = markPool({ pools: ctx.pools, poolCounter: 0 }, pool, event.classification, event.observedAt, ctx.now);
      const hold = originHold(again.batons[0]!, pools, ctx.now);
      if (hold?.noAutoRecovery) return needsUser(again, ctx.now, "noStep", false, mark);
      const retryAt = hold?.retryAt ?? ctx.now;
      if (again.deadlineAt !== undefined && retryAt >= again.deadlineAt) {
        return needsUser(again, ctx.now, "noStepBeforeDeadline", false, mark);
      }
      const next = { ...move(again, "waitingReset", ctx.now), chosenStepId: IN_PLACE_STEP_ID, retryAt };
      return result(next, mark, { type: "watchOrigin" }, timer("retry", retryAt), ...deadlineTimer(next), notify(next, "waitingReset"));
    }
    case "batonInterrupted":
      return stop(finishBaton(run, baton, "interrupted", ctx.now), ctx.now, "batonInterrupted");
    case "batonMissing":
    case "batonUnreadable":
      // No new conversation was opened, so there is none to check: the folder is not held.
      return needsUser(finishBaton(run, baton, "lost", ctx.now), ctx.now, event.type);
    default:
      return result(run);
  }
}

/** Reduce simultaneous events in this order. The caller still rechecks guards on each event. */
export function eventPriority(event: MachineEvent): number {
  switch (event.type) {
    case "runs.cancel": return 0;
    case "sendRevoked": return 1;
    case "deadlineReached":
    case "startLimitReached":
    case "confirmationExpired": return 2;
    case "originContinued":
    case "originUnreadable":
    case "batonCompleted":
    case "batonFailed":
    case "batonInterrupted":
    case "batonMissing":
    case "batonUnreadable": return 3;
    default: return 4;
  }
}

export function step(run: RelayRun, event: MachineEvent, ctx: MachineContext): StepResult {
  if (isTerminal(run.state)) {
    return result(event.type === "runs.release" && run.hold ? { ...run, hold: false } : run);
  }
  if (event.tag && !matches(run, event.tag)) return result(run);

  const reason = event.type === "sendRevoked" ? event.reason : revocation(run, ctx);
  if (abortable(run.state) && event.type === "runs.cancel") {
    return stop(reason ? { ...run, sendRevoked: true } : run, ctx.now, "cancelled");
  }
  if (abortable(run.state) && (reason || run.sendRevoked)) {
    return stop({ ...run, sendRevoked: true }, ctx.now, reason ?? "revoked");
  }
  if (reason && !run.sendRevoked) run = { ...run, sendRevoked: true, updatedAt: ctx.now };
  if (abortable(run.state) && event.type === "originContinued") return stop(run, ctx.now, "originContinued");
  if (abortable(run.state) && event.type === "originUnreadable") {
    return needsUser(run, ctx.now, "originUnreadable");
  }
  if (timedStartState(run.state) && run.deadlineAt !== undefined && ctx.now >= run.deadlineAt) {
    return needsUser(run, ctx.now, "deadlineReached");
  }
  if (abortable(run.state) && event.type === "originTurnReanchored") {
    // W27: waiting in place, the watched turn is the one that failed last (`batons[0]`), and the origin's first failed turn stays.
    const watched = originTurnId(run);
    if (
      run.origin.threadId !== event.threadId
      || watched !== event.oldTurnId
      || !validId(event.newTurnId)
      || event.newTurnId === watched
    ) return result(run);
    const first = run.batons[0];
    const batons = first && first.attemptN === null && first.threadId === run.origin.threadId && first.watchedTurnId === event.oldTurnId
      ? [{ ...first, watchedTurnId: event.newTurnId }, ...run.batons.slice(1)]
      : run.batons;
    return result({
      ...run,
      origin: run.origin.failedTurnId === event.oldTurnId ? { ...run.origin, failedTurnId: event.newTurnId } : run.origin,
      batons,
      updatedAt: ctx.now,
    });
  }

  switch (run.state) {
    case "grace": {
      if (!ctx.reconciled || run.graceUntil === undefined || ctx.now < run.graceUntil) return result(run);
      if (event.type === "graceReached") return result(run, { type: "reviewOrigin" });
      return event.type === "originReviewed" ? forOriginReview(run, event.result, ctx) : result(run);
    }
    case "asking":
      return asking(run, event, ctx);
    case "packing":
      return packing(run, event, ctx);
    case "queued":
      if (event.type === "startLimitReached") {
        const limit = startLimit(run);
        if (limit) return needsUser(run, ctx.now, limit);
      }
      if (event.type === "originReviewed") return forOriginReview(run, event.result, ctx);
      if (event.type === "dequeue" && ctx.reconciled && ctx.canDequeue) return result(run, { type: "reviewOrigin" });
      return result(run);
    case "starting":
      return starting(run, event, ctx);
    case "confirming":
      return confirming(run, event, ctx.now);
    case "running":
      return isRunningInPlace(run) ? runningInPlace(run, event, ctx) : running(run, event, ctx);
    case "waitingReset":
      return isWaitingInPlace(run) ? waitingInPlace(run, event, ctx) : waiting(run, event, ctx);
    default:
      return result(run);
  }
}

export function recover(run: RelayRun, now: number): StepResult {
  if (run.sendRevoked && abortable(run.state)) return stop(run, now, "revoked");
  switch (run.state) {
    case "grace": {
      const graceUntil = Math.max(run.graceUntil ?? 0, now + RECOVERY_GRACE_MS);
      const next = graceUntil === run.graceUntil ? run : { ...run, graceUntil, updatedAt: now };
      return result(next, { type: "watchOrigin" }, timer("grace", graceUntil));
    }
    case "asking": {
      const askReminderAt = run.askReminderAt ?? now + ASK_REMINDER_INTERVAL_MS;
      const next = askReminderAt === run.askReminderAt ? run : { ...run, askReminderAt, updatedAt: now };
      return result(next, { type: "watchOrigin" }, timer("askReminder", askReminderAt));
    }
    case "packing":
    case "queued": {
      const next = run.state === "queued" ? move(run, "packing", now) : run;
      return result(next, { type: "watchOrigin" }, ...deadlineTimer(next), { type: "preparePacking", reuseCaptured: false });
    }
    case "starting": {
      const attempt = run.attempts.at(-1);
      return attempt?.outcome === "pending" ? unclearStart(run, attempt, now, "startUnrecoverable")
        : needsUser(run, now, "startUnrecoverable", true);
    }
    case "confirming":
      return watchConfirmation(run);
    case "running": {
      const baton = run.batons.at(-1);
      return result(run, { type: "watchBaton" }, ...(baton ? [stableTimer(baton)] : []));
    }
    case "waitingReset":
      return result(run, { type: "watchOrigin" }, ...deadlineTimer(run),
        ...(run.retryAt === undefined ? [] : [timer("retry", Math.min(run.retryAt, run.deadlineAt ?? run.retryAt))]));
    default:
      return result(run);
  }
}
