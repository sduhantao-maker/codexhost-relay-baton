import { validThreadId } from "./host-id.js";
import { MAX_CHILD_WATCHES } from "./limits.js";
import type { RelayRun } from "./model.js";
import type { PackageChild } from "./package.js";

/**
 * §6.11. Whose children the package of one baton lists, and which sessions that list leaves out. The first baton of a
 * run is the origin, which counts once.
 *
 * `before` is how many of the run's batons come before the baton the list is for: all of them when its package is made,
 * since that baton does not exist yet, and the new baton's own index once it is confirmed and the subscription (W10) is
 * made from the same list.
 *
 * Out of the list go every baton of the run, also the later ones, and every session a start attempt created, whether or
 * not it ever showed a task. They are the relay's own sessions, never children.
 */
export function childScope(
  run: Pick<RelayRun, "origin" | "batons" | "attempts">,
  before = run.batons.length,
): { owners: string[]; own: Set<string> } {
  const owners = [...new Set([run.origin.threadId, ...run.batons.slice(0, before).map(({ threadId }) => threadId)])];
  const own = new Set([
    ...run.batons.map(({ threadId }) => threadId),
    ...run.attempts.flatMap(({ threadId }) => threadId === undefined ? [] : [threadId]),
  ]);
  return { owners, own };
}

/**
 * §6.11 (W10, round 3). The failure code of a watch whose reply echoes another conversation to notify than the one asked
 * for. The client of src/node/external-api.ts raises it, and `isSubscriptionRejection` counts it.
 */
export const NOTIFY_MISMATCH_CODE = "NOTIFY_MISMATCH";

/**
 * The failure codes that say the host does not accept this kind of subscription, whichever child it was made for. They are
 * what the client of src/node/external-api.ts gives to what host 0.35.1 answers: it answers every control error with HTTP
 * 400 and the error's own code, and only a bad token with HTTP 401 (which the client calls CREDENTIALS_REJECTED, as it does
 * an HTTP 403).
 * - INVALID_ARGUMENT: an argument the host does not take (a conversation to notify that is not the calling client's own, on
 *   a host that does not allow it), a Runtime without watches, or a route it does not know. The host says all three so.
 * - UNSUPPORTED: something it does not support.
 * - FORBIDDEN, UNAUTHORIZED, CREDENTIALS_REJECTED: no permission.
 * - NOTIFY_MISMATCH: the reply echoes another conversation to notify.
 * Nothing else is in the set: THREAD_NOT_FOUND and RUNTIME_UNREACHABLE concern one conversation, INTERNAL_ERROR and the
 * replies the client could not use concern one call, and a timeout, a broken connection or missing credentials are no
 * answer at all.
 */
const SUBSCRIPTION_REJECTED_CODES: ReadonlySet<string> = new Set([
  "INVALID_ARGUMENT", "UNSUPPORTED", "FORBIDDEN", "UNAUTHORIZED", "CREDENTIALS_REJECTED", NOTIFY_MISMATCH_CODE,
]);

/**
 * §6.11 (W10, round 3). Whether a failed subscription says the host does not accept this kind of subscription. If it does,
 * the host would not accept it for the next child either, so the rest of the hand-over is not tried, whichever child this
 * was. A failure that concerns one conversation or one call is skipped instead. The code decides, not the status: a timeout
 * in the middle of a body still has the status of the answer that had begun. A failure with no code counts as neither.
 */
export function isSubscriptionRejection(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && SUBSCRIPTION_REJECTED_CODES.has(code);
}

/**
 * §6.11 (W10). The children a new baton is subscribed to, taken from the list its package shows: those running or waiting
 * for an answer, in the order of that list, each thread once (the first entry wins, as in the package), at most
 * MAX_CHILD_WATCHES. An idle child has ended, so no notice would ever come from it. A thread id the host could not have
 * given is left out.
 */
export function childrenToWatch(children: readonly PackageChild[]): string[] {
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const { threadId, state } of children) {
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    if (state === "idle" || !validThreadId(threadId)) continue;
    picked.push(threadId);
    if (picked.length === MAX_CHILD_WATCHES) break;
  }
  return picked;
}
