import { classify, isFailureEvidence } from "./classify.js";
import type { BatonFailedEvent } from "./machine.js";
import type { PersistedState, RelayRun } from "./model.js";
import type { FailureObservation } from "./ports.js";
import { sameFolder } from "./queue.js";

export interface RouteContext {
  cwdId?: RelayRun["cwdId"];
  topLevel: boolean | "unknown";
  excluded: boolean;
  enabled: boolean;
  relayChildren: boolean;
  /** W16 (§6.1, D19). Turn number of an ordinary failure when verified against a running baton watching turn 1. */
  turnNumber?: number;
  /** W16 (§6.1, D20). True when an ordinary failure matches the anchored failed turn of an active run's origin. */
  sameOriginTurn?: boolean;
}

export type FailureRoute =
  | { kind: "discard" }
  | { kind: "run"; runId: string; event: BatonFailedEvent; handledKey: string }
  | { kind: "defer" }
  | { kind: "ordinary"; action: "awaitParents" }
  | { kind: "ordinary"; action: "classify" | "handledOnly"; handledKey: string };

export function handledKey(threadId: string, turnId: string): string {
  return `${threadId}:${turnId}`;
}

export function route(
  observation: FailureObservation,
  state: Pick<PersistedState, "handled" | "runs">,
  ctx: RouteContext,
): FailureRoute {
  const { evidence, observedAt } = observation;
  const { threadId, turnId } = evidence;
  const key = handledKey(threadId, turnId);
  if (Object.hasOwn(state.handled, key) || !isFailureEvidence(evidence)) return { kind: "discard" };

  const currentRun = state.runs.find((run) => {
    if (observation.source === "baton" && observation.runId !== run.id) return false;
    const baton = run.batons.at(-1);
    if (run.state !== "running" || baton?.threadId !== threadId) return false;
    if (baton.watchedTurnId === turnId) return true;
    return observation.source === "ordinary" && baton.attemptN !== null && ctx.turnNumber === 1;
  });
  if (observation.source === "baton") {
    if (!currentRun) return { kind: "discard" };
    return {
      kind: "run",
      runId: currentRun.id,
      event: { type: "batonFailed", threadId, turnId, classification: classify(evidence, observedAt), observedAt },
      handledKey: key,
    };
  }
  if (currentRun) return { kind: "defer" };

  if (ctx.sameOriginTurn && state.runs.some((run) =>
    (run.state === "grace" || run.state === "asking" || run.state === "packing" || run.state === "queued" || run.state === "waitingReset")
    && run.origin.threadId === threadId,
  )) {
    return { kind: "defer" };
  }

  if (ctx.cwdId !== undefined) {
    const cwdId = ctx.cwdId;
    const appearedAt = observation.createdAt ?? observation.firstSeenAt;
    const awaitingStart = state.runs.some((run) => {
      if ((run.state !== "starting" && run.state !== "confirming") || !sameFolder(run.cwdId, cwdId)) return false;
      const sentAt = run.attempts.at(-1)?.sentAt;
      return sentAt !== undefined && appearedAt >= sentAt;
    });
    if (awaitingStart) return { kind: "defer" };
  }

  if (!ctx.enabled || ctx.excluded || (ctx.topLevel === false && !ctx.relayChildren) ||
    observation.running.threadId !== threadId || observation.running.turnId !== turnId ||
    observation.running.hostGeneration !== evidence.hostGeneration) {
    return { kind: "ordinary", action: "handledOnly", handledKey: key };
  }
  if (ctx.topLevel === "unknown") return { kind: "ordinary", action: "awaitParents" };
  return { kind: "ordinary", action: "classify", handledKey: key };
}
