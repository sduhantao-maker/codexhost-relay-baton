import { validThreadId } from "../core/host-id.js";
import { MAX_HANDOFF_BACKFILLS_PER_PASS, MAX_HANDOFF_LINK_TRIES } from "../core/limits.js";
import type { RelayRun } from "../core/model.js";
import type { HandoffChain, HostApi, HostConnection } from "../core/ports.js";
import { guard } from "../node/guard.js";
import type { BackendLog } from "./background.js";
import type { ThreadLinks } from "./links.js";

interface Options {
  api: Pick<HostApi, "linkHandoff" | "unlinkHandoff" | "readHandoffChain">;
  connection(): HostConnection;
  operational(): boolean;
  log: BackendLog;
}

/** What the failure of a host call says about itself: its code, never its text. */
function codeOf(error: unknown): string {
  const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/u.test(code) ? code : "REQUEST_FAILED";
}

/**
 * §11.6 and §6.4 (contract C3 and C4). The relay's side of the host's hand-over records.
 *
 * - Every hand-over the relay confirms is registered with the host, right after the commit that made the baton, so that
 *   the host's own "hand this back" works on a conversation the relay handed the task over from, and the host's thread
 *   tree knows the hand-over like one of its own. A failure is logged and not retried at once. The next periodic scan pass
 *   registers what is still missing among the links the folder lists confirm, once more per link and no more
 *   than {@link MAX_HANDOFF_BACKFILLS_PER_PASS} a pass; registering the same pair again is harmless to the host.
 * - When the link list withdraws a link (an end was absent from two complete lists, or was not found), the registration
 *   is withdrawn too, and only a registration this backend made.
 * - `readChain` is the question asked before a new baton starts: where does the host say the task is?
 *
 * Whether the host has these routes is learned from its first answer, and remembered for that host run (its generation):
 * a host that answers "unknown route" is not asked again, and one line in the log says so. A new host run starts over,
 * with its memory of what was registered, and the number of tries per link. The link routes and the chain route are
 * remembered apart, since a host could have one without the other.
 *
 * The registrations are sent one after the other, so that a host that does not have the route hears of it once and not
 * once per link of a scan pass.
 */
export class HostHandoff {
  #generation: string | undefined;
  #linkUnsupported = false;
  #chainUnsupported = false;
  /** What the host accepted from this backend in this host run, by target: the source it was registered with. */
  readonly #registered = new Map<string, string>();
  /** The requests made for a pair (`source>target`) in this host run. */
  readonly #tries = new Map<string, number>();
  /** Targets with a request queued or on its way. */
  readonly #pending = new Set<string>();
  #queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: Options) {}

  /** The host run in force now, dropping what was learned about an earlier one. Undefined while no host is connected. */
  #sync(): string | undefined {
    const connection = this.options.connection();
    if (connection.health !== "ok") return undefined;
    const generation = connection.host.hostGeneration;
    if (generation !== this.#generation) {
      this.#generation = generation;
      this.#linkUnsupported = false;
      this.#chainUnsupported = false;
      this.#registered.clear();
      this.#tries.clear();
      this.#pending.clear();
    }
    return generation;
  }

  /**
   * Only newly committed hand-overs register, like the notes and subscriptions that follow a hand-over. A state read after
   * a restart registers nothing here: the scan passes back-fill what the host is missing. A group member's replacement
   * counts like any other (§6.12): its baton exists only once the seat has moved.
   */
  committed(previous: readonly RelayRun[], current: readonly RelayRun[]): void {
    for (const run of current) {
      const before = previous.find(({ id }) => id === run.id);
      // A run that is new in this commit has only its origin; there is nothing handed over yet.
      if (!before) continue;
      for (let index = Math.max(1, before.batons.length); index < run.batons.length; index++) {
        // The commit is the confirmation, so its time is the confirmation's.
        this.#enqueue(run.batons[index - 1]!.threadId, run.batons[index]!.threadId, run.stateSince);
      }
    }
  }

  /**
   * Follows the link list: withdraws what it withdrew, and on a periodic pass registers what is still missing. Called after
   * every scan of a folder (`pass` false) and at the end of every pass over all of them (`pass` true).
   */
  reconcile(links: Pick<ThreadLinks, "presentLinks" | "takeWithdrawn">, pass: boolean): void {
    if (!this.options.operational() || this.#sync() === undefined) return;
    for (const { source, target } of links.takeWithdrawn()) {
      if (!this.#linkUnsupported && this.#registered.get(target) === source) this.#enqueueUnlink(source, target);
    }
    if (!pass || this.#linkUnsupported) return;
    let budget = MAX_HANDOFF_BACKFILLS_PER_PASS;
    for (const { source, target, createdAtMs } of links.presentLinks()) {
      if (budget === 0) break;
      if (!this.#wanted(source, target)) continue;
      budget--;
      this.#enqueue(source, target, createdAtMs);
    }
  }

  /**
   * The chain the host holds for a conversation, or `undefined` when the host does not have the route (nothing to go by,
   * and no more questions in this host run). A failure to answer is thrown: the caller does not go on as if it knew.
   */
  async readChain(threadId: string): Promise<HandoffChain | undefined> {
    this.#sync();
    if (this.#chainUnsupported) return undefined;
    const generation = this.#generation;
    try {
      return await this.options.api.readHandoffChain(threadId);
    } catch (error) {
      if (codeOf(error) === "ROUTE_UNSUPPORTED" && this.#generation === generation) {
        if (!this.#chainUnsupported) this.options.log({ taskName: "handoffChainUnsupported" });
        this.#chainUnsupported = true;
        return undefined;
      }
      throw error;
    }
  }

  /** Whether a registration for this pair is still to be made in this host run: not accepted, not out of tries. */
  #missing(source: string, target: string): boolean {
    return validThreadId(source) && validThreadId(target) && source !== target && !this.#linkUnsupported
      && this.#registered.get(target) !== source && (this.#tries.get(`${source}>${target}`) ?? 0) < MAX_HANDOFF_LINK_TRIES;
  }

  /** Missing, and no request for the target is queued or on its way. */
  #wanted(source: string, target: string): boolean {
    return this.#missing(source, target) && !this.#pending.has(target);
  }

  #enqueue(source: string, target: string, createdAtMs: number): void {
    if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) return;
    if (!this.options.operational() || this.#sync() === undefined || !this.#wanted(source, target)) return;
    this.#later(target, () => this.#link(source, target, createdAtMs));
  }

  #enqueueUnlink(source: string, target: string): void {
    if (this.#pending.has(target)) return;
    this.#later(target, () => this.#unlink(source, target));
  }

  /** One request at a time. The task checks again when its turn comes: the route may have turned out to be missing. */
  #later(target: string, task: () => Promise<void>): void {
    this.#pending.add(target);
    const generation = this.#generation;
    const run = guard("handoffRegistry", async () => {
      try {
        if (this.#generation === generation) await task();
      } finally {
        if (this.#generation === generation) this.#pending.delete(target);
      }
    }, { log: this.options.log });
    this.#queue = this.#queue.then(run);
  }

  async #link(source: string, target: string, createdAtMs: number): Promise<void> {
    const generation = this.#generation;
    if (!this.options.operational() || !this.#missing(source, target)) return;
    const key = `${source}>${target}`;
    this.#tries.set(key, (this.#tries.get(key) ?? 0) + 1);
    try {
      await this.options.api.linkHandoff({ sourceThreadId: source, targetThreadId: target, createdAtMs });
      if (this.#generation === generation) this.#registered.set(target, source);
    } catch (error) {
      if (this.#generation === generation) this.#failed("handoffLinkFailed", error, target);
    }
  }

  async #unlink(source: string, target: string): Promise<void> {
    const generation = this.#generation;
    if (!this.options.operational() || this.#linkUnsupported || this.#registered.get(target) !== source) return;
    try {
      await this.options.api.unlinkHandoff(target);
      if (this.#generation === generation) {
        // Withdrawn: it may be registered afresh, with a new set of tries, if the link comes back.
        this.#registered.delete(target);
        this.#tries.delete(`${source}>${target}`);
      }
    } catch (error) {
      if (this.#generation === generation) this.#failed("handoffUnlinkFailed", error, target);
    }
  }

  #failed(taskName: "handoffLinkFailed" | "handoffUnlinkFailed", error: unknown, target: string): void {
    const code = codeOf(error);
    if (code === "ROUTE_UNSUPPORTED") {
      // The host does not have the link routes in this run: one line, and no more requests until it is another run.
      if (!this.#linkUnsupported) this.options.log({ taskName: "handoffLinkUnsupported" });
      this.#linkUnsupported = true;
      return;
    }
    // The task name, the kind of failure and the first characters of the conversation id: nothing from the error text.
    this.options.log({ taskName, errorCategory: code, threadPrefix: target.slice(0, 8) });
  }
}
