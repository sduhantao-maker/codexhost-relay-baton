import { isTerminal } from "../core/machine.js";
import type { RelayRun } from "../core/model.js";
import type { PackageLanguage } from "../core/package.js";
import { parentMessage } from "../core/parent-message.js";
import type { HostApi } from "../core/ports.js";
import { guard } from "../node/guard.js";
import type { BackendLog } from "./background.js";
import { ReadPriority, type Scheduler } from "./scheduler.js";

interface Options {
  api: HostApi;
  scheduler: Scheduler;
  language(): PackageLanguage;
  operational(): boolean;
  absentFromSweeps(parentId: string): boolean;
  log: BackendLog;
}

export class ParentRelay {
  readonly #deliveries = new Map<string, Promise<void | undefined>>();

  constructor(private readonly options: Options) {}

  async isMissing(parentId: string): Promise<boolean> {
    if (this.options.absentFromSweeps(parentId)) return true;
    try {
      await this.options.scheduler.read(ReadPriority.Relay, () => this.options.api.readThreadResult(parentId));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "THREAD_NOT_FOUND") return true;
    }
    return this.options.absentFromSweeps(parentId);
  }

  /** Only newly committed transitions send. Reading an existing state after restart never replays it. */
  committed(previous: RelayRun[], current: RelayRun[]): void {
    for (const run of current) {
      const parentId = run.parentThreadId;
      const before = previous.find(({ id }) => id === run.id);
      const started = !before && (run.state === "grace" || run.state === "asking");
      const ended = isTerminal(run.state) && (!before || !isTerminal(before.state));
      if (!parentId || (!started && !ended)) continue;
      const message = parentMessage(run, this.options.language());
      if (!message) continue;
      const send = guard("parentMailboxFailed", async () => {
        if (!this.options.operational() || await this.isMissing(parentId) || !this.options.operational()) return;
        await this.options.api.sendMailbox(parentId, message);
      }, { log: () => this.options.log({ taskName: "parentMailboxFailed", threadPrefix: parentId.slice(0, 8) }) });
      const delivery = (this.#deliveries.get(run.id) ?? Promise.resolve()).then(send);
      this.#deliveries.set(run.id, delivery);
      void delivery.then(() => {
        if (this.#deliveries.get(run.id) === delivery) this.#deliveries.delete(run.id);
      });
    }
  }
}
