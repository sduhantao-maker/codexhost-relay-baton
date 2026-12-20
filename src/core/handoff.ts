import { HANDOFF_WINDOW_MS } from "./limits.js";
import type { Baton } from "./model.js";
import type { HandoffChain } from "./ports.js";

export const ALREADY_HANDED_OFF_RULE = "alreadyHandedOff";

/** The only part of a run the decision reads: its confirmed batons, the origin first, and the room a group run sits in. */
type HandoffRun = { batons: readonly Pick<Baton, "threadId" | "startedAt">[]; group?: { roomId: string } };

/**
 * §6.11. A conversation that has handed its task to the next baton of a relay run can be woken again, for example by
 * the child conversations it delegated, and fail on quota once more. That must not start a second relay for the same
 * task. It holds for every baton, not only the origin: baton i handed the task over when baton i + 1 started, and the
 * last baton of a run has handed nothing over, so a run's last baton is never covered by its own run.
 *
 * A failure counts as "after the hand-over" when it is observed strictly later than that next baton's `startedAt` and
 * no more than 24 hours after it (exactly 24 hours is still inside). The run may be in any state: it only matters that
 * the next baton was confirmed. When several hand-overs of the thread fit, the latest one decides.
 *
 * §6.12. The groups are counted apart for a failure of a turn the group delivered (`roomId` given): it only looks at runs
 * that replaced a member of that room, so one conversation that sits in two groups hands over each seat on its own.
 * Any other failure (`roomId` absent) looks at every run, with a seat or without. W14 (D18): the seat goes with the
 * task whoever delivered it, so a conversation that gave up a seat and is woken again by a child session or a private
 * chat has handed its task over like any other, and is not relayed a second time.
 *
 * Returns the thread of the last baton of that run, which is where the task is now, and the time of the hand-over that
 * decided (the next baton's `startedAt`), so that a hand-back after it can be recognized (`handedBackTo`).
 */
export function alreadyHandedOff(
  runs: readonly HandoffRun[],
  threadId: string,
  failedAt: number,
  roomId?: string,
): { handedOffTo: string; handedOffAt: number } | undefined {
  let found: { at: number; handedOffTo: string } | undefined;
  for (const run of runs) {
    if (roomId !== undefined && run.group?.roomId !== roomId) continue;
    const last = run.batons.at(-1);
    if (!last) continue;
    for (let index = 0; index + 1 < run.batons.length; index++) {
      if (run.batons[index]!.threadId !== threadId) continue;
      const handoffAt = run.batons[index + 1]!.startedAt;
      const since = failedAt - handoffAt;
      if (since <= 0 || since > HANDOFF_WINDOW_MS) continue;
      if (!found || handoffAt > found.at) found = { at: handoffAt, handedOffTo: last.threadId };
    }
  }
  return found && { handedOffTo: found.handedOffTo, handedOffAt: found.at };
}

/**
 * §6.11 (work package R). A hand-over that would stop a failure may have been undone: the user handed the work back to
 * the conversation in the host (contract C2), and since then it is the head of the host's chain again. That is so when
 * the head of the chain is this conversation and it received its context at or after the hand-over. It then holds the
 * task once more, and a failure of its own is a new case, to be relayed as any other.
 *
 * Anything less is no proof, and the hand-over stands: another conversation at the head (the task is where the hand-over
 * left it, or was passed on again), a context older than the hand-over (an earlier chapter, not a hand-back), a head
 * with no time (a conversation nobody handed anything to), or no chain at all because the host could not be asked.
 */
export function handedBackTo(chain: HandoffChain | undefined, threadId: string, handedOffAt: number): boolean {
  if (chain === undefined || chain.headThreadId !== threadId) return false;
  const receivedAtMs = chain.threads.find((member) => member.threadId === threadId)?.receivedAtMs;
  return receivedAtMs !== undefined && receivedAtMs >= handedOffAt;
}

/**
 * §6.4 (contract C4). Whether the host's chain says that the task has moved away from `holder`, the baton the relay would
 * hand it on from: the origin before the first start, the baton that failed before a later one. The chain's head is the
 * conversation that received context last. While that is the holder, nobody has touched the task. When it is another
 * conversation, the user has handed the task back to an earlier one or on to another (the host's own hand-over counts as
 * well), and starting a new baton would run the task twice.
 *
 * The head only counts when it received its context at or after the moment the holder began the work that failed
 * (`holder.startedAt`). One that received it earlier belongs to history: the user went back to a conversation that had
 * handed a task on, and carried on in it, and the chain still ends where that earlier hand-over led. Without this a
 * conversation that was once relayed from could never be relayed from again. A head without a time, or one the chain
 * does not list, cannot be shown to be old, so it counts as a move: the question is the user's to settle, not a guess.
 */
export function taskMovedAway(chain: HandoffChain, holder: { threadId: string; startedAt: number }): boolean {
  if (chain.headThreadId === holder.threadId) return false;
  const head = chain.threads.find(({ threadId }) => threadId === chain.headThreadId);
  return head?.receivedAtMs === undefined || head.receivedAtMs >= holder.startedAt;
}
