import { childrenToWatch, childScope, isSubscriptionRejection } from "../core/children.js";
import { groupDelivered } from "../core/group.js";
import { validThreadId } from "../core/host-id.js";
import { CHILD_WATCH_TIMEOUT_MS } from "../core/limits.js";
import type { RelayRun } from "../core/model.js";
import type { PackageChild } from "../core/package.js";
import type { HostApi } from "../core/ports.js";
import type { BackendLog } from "./background.js";

interface Options {
  api: Pick<HostApi, "watchThread">;
  operational(): boolean;
  /** The children a package lists for these owners, from the relation table, minus the given sessions (§6.11). */
  childrenOf(threadIds: readonly string[], except: ReadonlySet<string>): readonly PackageChild[];
  log: BackendLog;
}

/**
 * §6.11 (W10). Subscribes the baton that has just taken a task over to the child conversations of the origin and of the
 * earlier batons that are still running or waiting for an answer, so it is told when they finish or ask a question, as
 * the conversation that started them is. Their parent does not change (the host records it, the relay cannot alter it),
 * and the batons that handed the task on keep the subscriptions they have.
 *
 * A class of its own, next to HandoverNotice. The two act at the same moment, but HandoverNotice writes to the baton
 * that handed over when the table says it has children, while this one calls another route for the baton that took
 * over, from the list a package shows, and logs under its own name. A hand-over with children for only one of them
 * must still do that one's part.
 *
 * Like HandoverNotice it acts only on what it sees change between two commits, never on a state read after a restart,
 * so nothing is replayed. A run gains a baton exactly once per hand-over, and that is what triggers it.
 *
 * The subscriptions of one hand-over are made one at a time. If the host says it does not accept this kind of
 * subscription (an argument it does not take, no support, no permission, or a reply that echoes another conversation to
 * notify: a host that cannot notify another conversation says so), the rest of that hand-over are not tried, wherever in
 * the list that happens, and one line under the task name `childWatchStopped` says so. A failure that concerns one
 * conversation or one call (it is gone, its agent cannot be reached, a timeout) is skipped and logged as
 * `childWatchFailed`, and the next child follows. Nothing carries over to the next hand-over.
 */
export class ChildWatch {
  constructor(private readonly options: Options) {}

  committed(previous: readonly RelayRun[], current: readonly RelayRun[]): void {
    for (const run of current) {
      const before = previous.find(({ id }) => id === run.id);
      // A run that is new in this commit has only its origin; there is nothing handed over yet.
      if (!before) continue;
      // §6.11, §6.12. A hand-over of a turn that the group delivered subscribes nobody, as it sends no hand-over note
      // either. D18: a seat that followed another failure hands over the member's own task, so its children are followed.
      if (groupDelivered(run)) continue;
      for (let index = Math.max(1, before.batons.length); index < run.batons.length; index++) {
        const successor = run.batons[index]!.threadId;
        const { owners, own } = childScope(run, index);
        // The list is read now, from the table as this commit leaves it. The calls that follow cannot change it.
        const targets = childrenToWatch(this.options.childrenOf(owners, own));
        if (targets.length > 0 && validThreadId(successor)) void this.#subscribe(successor, targets);
      }
    }
  }

  async #subscribe(successor: string, targets: readonly string[]): Promise<void> {
    // One at a time, since the host reads each conversation as it registers the watch.
    for (const child of targets) {
      if (!this.options.operational()) return;
      try {
        await this.options.api.watchThread(child, successor, CHILD_WATCH_TIMEOUT_MS);
      } catch (error) {
        // The baton is already committed: a failure is logged, by task name only, and never retried.
        if (isSubscriptionRejection(error)) {
          // The host does not accept this kind of subscription, so it would not accept it for the next child either.
          // A host that supports it does not change its mind later in the list, so it does not matter where this is.
          this.#log("childWatchStopped");
          return;
        }
        // This one conversation or this one call failed (it is gone, its agent cannot be reached, a timeout, a broken
        // connection): the others are not affected, and they follow.
        this.#log("childWatchFailed");
      }
    }
  }

  #log(taskName: "childWatchFailed" | "childWatchStopped"): void {
    try {
      this.options.log({ taskName });
    } catch {
      // A log that cannot be written must not stop the relay.
    }
  }
}
