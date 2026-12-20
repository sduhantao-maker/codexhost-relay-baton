import { DEEPSEEK_HARNESS_ID } from "../core/classify.js";
import { BALANCE_FALLBACK_MAX_AGE_MS, BALANCE_READ_INTERVAL_MS } from "../core/limits.js";
import type { PoolState } from "../core/model.js";
import type { Clock, HarnessBalance, HostApi } from "../core/ports.js";
import type { HarnessBalanceReading, StateSnapshot } from "../core/rpc.js";
import { guard } from "../node/guard.js";
import type { BackendLog } from "./background.js";
import { ReadPriority } from "./scheduler.js";
import type { Scheduler } from "./scheduler.js";

interface BalanceOptions {
  clock: Clock;
  api: Pick<HostApi, "readHarnessBalance">;
  scheduler: Pick<Scheduler, "read">;
  /** The host generation of the connection that is up, or `undefined` while there is none. */
  generation(): string | undefined;
  /** True while the backend is up (not loading, frozen or stopped) and the host is connected. */
  canRead(): boolean;
  /** The pool table's record for a pool name. */
  pool(name: string): PoolState | undefined;
  /** Gives the pool a mark that does not recover by itself. Resolves true when the pool table changed. */
  markPool(name: string, failedAt: number): Promise<boolean>;
  /** Removes a pool that holds a mark that does not recover by itself. Resolves true when the pool table changed. */
  clearPool(name: string): Promise<boolean>;
  log?: BackendLog;
}

/** What one read of the host came to: no read was made, or the host's answer, or a failure with its code. */
type Answer = { skipped: true } | { skipped?: undefined; balance: HarnessBalance | undefined; failure?: string };

const failureCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;

/**
 * W20 (D25, §7, §9.2, §12.2). DeepSeek's adapter reports every failed turn the same way, so the relay cannot tell from the failure
 * that the balance is gone. It reads the balance instead: every ten minutes in the background, and once when a DeepSeek turn fails.
 *
 * - A balance that is not above 0 gives the pool `deepseek-harness` a mark that does not recover by itself, so the chain skips
 *   DeepSeek's steps. A balance above 0 removes such a mark again; any other mark waits for its own retry time, as always.
 * - It keeps the last reading, with the time it was read, for the page. It belongs to one host generation: a new generation starts
 *   afresh, and nothing is carried over from the old one.
 * - It logs what changed (used up, recovered, cannot be read) and never the amount or the agent. It writes nothing of its own to
 *   disk: the pool table is the only thing that outlives it, through the same writes as any other pool mark.
 *
 * Only the pool `deepseek-harness` is looked after. A step that names another pool for DeepSeek keeps that pool's marks as they are.
 */
export class BalanceWatch {
  #host: string | undefined;
  #last: HarnessBalanceReading | undefined;
  #known: "spent" | "funded" | undefined;
  #unreadable = false;
  #active = false;
  #stopped = false;
  #polling: Promise<void> | undefined;
  #cancel: (() => void) | undefined;
  readonly #guardedPoll: () => Promise<void | undefined>;
  readonly #guardedRecord: (host: string, answer: Answer) => Promise<void | undefined>;

  constructor(private readonly opts: BalanceOptions) {
    const log = opts.log ?? (() => {});
    this.#guardedPoll = guard("deepseekBalance", () => this.#pollOnce(), { log });
    this.#guardedRecord = guard("deepseekBalance", (host: string, answer: Answer) => this.#record(host, answer), { log });
  }

  /** Reads now, then every ten minutes. */
  start(): void {
    if (this.#active) return;
    this.#active = true;
    this.#stopped = false;
    void this.refresh();
    this.#schedule();
  }

  stop(): void {
    this.#active = false;
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = undefined;
  }

  /** Reads now, unless a read is already on its way. The promise settles when it is done and never rejects. */
  refresh(): Promise<void> {
    if (!this.#active || !this.opts.canRead()) return this.#polling ?? Promise.resolve();
    if (this.#polling) return this.#polling;
    const poll: Promise<void> = this.#guardedPoll().then(() => undefined).finally(() => {
      if (this.#polling === poll) this.#polling = undefined;
    });
    this.#polling = poll;
    return poll;
  }

  /** The last balance read from this host generation, for `state.get`. */
  reading(): HarnessBalanceReading | undefined {
    this.#sync(this.opts.generation());
    return this.#last;
  }

  /**
   * A DeepSeek turn failed: is the balance used up? Reads it afresh (a relay waits for the answer, so at the top read level) and
   * records it like a background read, pool mark included. When the read gives no balance, a reading of "used up" from the last ten
   * minutes still counts, because a balance does not come back by itself; any other reading, or none, does not.
   */
  async spentNow(): Promise<boolean> {
    const host = this.opts.generation();
    if (this.#stopped || host === undefined || !this.opts.canRead()) return false;
    const answer = await this.#ask(host, ReadPriority.Relay);
    if (answer.skipped || this.#stopped || this.opts.generation() !== host) return false;
    // A pool that could not be written does not change what the balance is.
    await this.#guardedRecord(host, answer);
    if (answer.balance) return answer.balance.amount <= 0;
    this.#sync(host);
    const last = this.#last;
    return last !== undefined && last.amount <= 0 && this.opts.clock.now() - last.at <= BALANCE_FALLBACK_MAX_AGE_MS;
  }

  #schedule(): void {
    this.#cancel = this.opts.clock.setTimeout(() => {
      if (!this.#active) return;
      void this.refresh();
      this.#schedule();
    }, BALANCE_READ_INTERVAL_MS);
  }

  /** What was read in an earlier host generation is not this generation's. No connection leaves it as it is. */
  #sync(host: string | undefined): void {
    if (host === undefined || host === this.#host) return;
    this.#host = host;
    this.#last = undefined;
    this.#known = undefined;
    this.#unreadable = false;
  }

  async #pollOnce(): Promise<void> {
    const host = this.opts.generation();
    if (host === undefined || !this.opts.canRead()) return;
    const answer = await this.#ask(host, ReadPriority.Harnesses);
    if (answer.skipped || this.#stopped || this.opts.generation() !== host) return;
    await this.#record(host, answer);
  }

  async #ask(host: string, priority: ReadPriority): Promise<Answer> {
    try {
      return await this.opts.scheduler.read(priority, async (): Promise<Answer> => {
        // The read waited its turn; the host it was meant for may have restarted since.
        if (this.opts.generation() !== host || !this.opts.canRead()) return { skipped: true };
        return { balance: await this.opts.api.readHarnessBalance(DEEPSEEK_HARNESS_ID, { refresh: true }) };
      });
    } catch (error) {
      const code = failureCode(error);
      return { balance: undefined, ...(code === undefined ? {} : { failure: code }) };
    }
  }

  async #record(host: string, answer: Answer): Promise<void> {
    if (answer.skipped) return;
    this.#sync(host);
    const log = (taskName: string) => this.opts.log?.({ taskName });
    // A host without this agent has no balance to read and nothing to be told: that is not a read that failed.
    if (answer.failure === "HARNESS_NOT_FOUND") {
      this.#last = undefined;
      this.#known = undefined;
      this.#unreadable = false;
      return;
    }
    const { balance } = answer;
    if (balance === undefined) {
      if (!this.#unreadable) {
        this.#unreadable = true;
        log("deepseekBalanceUnreadable");
      }
      return;
    }
    const reading: HarnessBalanceReading = { ...balance, at: this.opts.clock.now() };
    this.#last = reading;
    this.#unreadable = false;
    const spent = balance.amount <= 0;
    const previous = this.#known;
    this.#known = spent ? "spent" : "funded";
    // News is the balance changing sides; a pool that someone cleared, or one left from an earlier run, is told when it is written.
    const news = spent ? previous !== "spent" : previous === "spent";
    if (news) log(spent ? "deepseekBalanceExhausted" : "deepseekBalanceRecovered");
    const pool = this.opts.pool(DEEPSEEK_HARNESS_ID);
    if (spent && !pool?.noAutoRecovery) {
      if (await this.opts.markPool(DEEPSEEK_HARNESS_ID, reading.at) && !news) log("deepseekBalanceExhausted");
    } else if (!spent && pool?.noAutoRecovery) {
      if (await this.opts.clearPool(DEEPSEEK_HARNESS_ID) && !news) log("deepseekBalanceRecovered");
    }
  }
}

/** W20 (D25, §13). The catalog with the last reading on DeepSeek's entry. It is given back as it is when there is nothing to add. */
export function withBalance<T extends Pick<StateSnapshot, "harnesses">>(snapshot: T, reading: HarnessBalanceReading | undefined): T {
  if (!reading || !snapshot.harnesses.some(({ id }) => id === DEEPSEEK_HARNESS_ID)) return snapshot;
  return {
    ...snapshot,
    harnesses: snapshot.harnesses.map((item) => item.id === DEEPSEEK_HARNESS_ID ? { ...item, balance: reading } : item),
  };
}
