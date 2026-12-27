import { isRunningInPlace } from "./chain.js";
import type { RelayRun } from "./model.js";

type QueueRun = Pick<RelayRun, "id" | "state" | "hold" | "cwdId"> & Partial<Pick<RelayRun, "batons">>;

export interface QueueStatus {
  reconciled: boolean;
  originActiveAt: number;
}

export function sameFolder(left: RelayRun["cwdId"], right: RelayRun["cwdId"]): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function occupiesFolder(run: Pick<RelayRun, "state" | "hold"> & Partial<Pick<RelayRun, "batons">>): boolean {
  // W27: a conversation that carries on in itself was working in that folder already; the relay opened nothing there.
  return run.state === "starting" || run.state === "confirming" || (run.state === "running" && !isRunningInPlace(run))
    || (run.hold && (run.state === "done" || run.state === "stopped" || run.state === "needsUser"));
}

/** Check against the current snapshot when committing the transition to starting. */
export function canDequeue(run: QueueRun, runs: readonly QueueRun[], reconciled: boolean): boolean {
  return run.state === "queued" && reconciled && !runs.some((other) => other.id !== run.id
    && (other.state === "starting" || (occupiesFolder(other) && sameFolder(run.cwdId, other.cwdId))));
}

export function nextQueuedRun<Run extends QueueRun>(
  runs: readonly Run[],
  statuses: ReadonlyMap<string, QueueStatus>,
): Run | undefined {
  let next: Run | undefined;
  let newestActivity = -Infinity;
  for (const run of runs) {
    const status = statuses.get(run.id);
    if (status && status.originActiveAt > newestActivity && canDequeue(run, runs, status.reconciled)) {
      next = run;
      newestActivity = status.originActiveAt;
    }
  }
  return next;
}
