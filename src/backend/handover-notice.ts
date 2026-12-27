import { groupDelivered } from "../core/group.js";
import type { RelayRun } from "../core/model.js";
import type { PackageLanguage } from "../core/package.js";
import { handoverMessage } from "../core/handover-message.js";
import type { HostApi } from "../core/ports.js";
import { guard } from "../node/guard.js";
import type { BackendLog } from "./background.js";

interface Options {
  api: Pick<HostApi, "sendMailbox">;
  language(): PackageLanguage;
  operational(): boolean;
  /** Whether the conversation has child conversations right now, from the relation table (§6.11). */
  hasChildren(threadId: string): boolean;
  log: BackendLog;
}

/**
 * §6.11. Tells a conversation, once, that its task has moved to the next baton: the origin on the first hand-over, a
 * middle baton on a later one. A conversation without children is left alone, since nothing can wake it and a note
 * would only cost it a turn.
 *
 * Like ParentRelay it acts only on what it sees change between two commits, never on a state it reads after a
 * restart, so nothing is replayed. A run gains a baton exactly once per hand-over, and that is what triggers the
 * note, so each baton gets at most one and nothing needs to be remembered in the run.
 */
export class HandoverNotice {
  constructor(private readonly options: Options) {}

  committed(previous: readonly RelayRun[], current: readonly RelayRun[]): void {
    for (const run of current) {
      const before = previous.find(({ id }) => id === run.id);
      // A run that is new in this commit has only its origin; there is nothing handed over yet.
      if (!before) continue;
      // §6.12. A hand-over of a turn that the group delivered leaves no note: it would start a turn in the session that
      // gave up the seat, which is out of quota and would only fail again. D18: a seat that followed any other failure
      // hands over the member's own task, like an ordinary relay, and the note applies.
      if (groupDelivered(run)) continue;
      for (let index = Math.max(1, before.batons.length); index < run.batons.length; index++) {
        const from = run.batons[index - 1]!.threadId;
        const message = handoverMessage(run.batons[index]!.threadId, this.options.language());
        if (!message || !this.options.hasChildren(from)) continue;
        // The baton is already committed: a failure here is logged and never retried.
        const send = guard("handoverMailboxFailed", async () => {
          if (!this.options.operational()) return;
          await this.options.api.sendMailbox(from, message);
        }, { log: () => this.options.log({ taskName: "handoverMailboxFailed", threadPrefix: from.slice(0, 8) }) });
        void send();
      }
    }
  }
}
