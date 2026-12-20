import {
  MAX_CONCURRENT_READS,
  MAX_CONCURRENT_STARTS,
  MAX_QUEUED_REQUESTS,
  READ_FAIRNESS_BATCH,
  READ_PRIORITY_LEVELS,
} from "../core/limits.js";
import type { Clock } from "../core/ports.js";

export const ReadPriority = {
  Relay: 1,
  Watched: 2,
  Recent: 3,
  Parents: 4,
  Links: 5,
  Sweep: 6,
  Harnesses: 7,
} as const;

export type ReadPriority = (typeof ReadPriority)[keyof typeof ReadPriority];

export class SchedulerQueueError extends Error {
  readonly code = "SCHEDULER_QUEUE_FULL";

  constructor() {
    super("Scheduler queue is full");
    this.name = "SchedulerQueueError";
  }
}

interface Job {
  run(onSettled: () => void): Promise<void>;
  reject(error: SchedulerQueueError): void;
}

/** §9.2. HostApi owns request timeouts and settles before a slot can be reused. */
export class Scheduler {
  readonly #reads: Job[][] = Array.from({ length: READ_PRIORITY_LEVELS }, () => []);
  readonly #starts: Job[] = [];
  readonly #lagMs = Array<number>(READ_PRIORITY_LEVELS).fill(0);
  #activeReads = 0;
  #activeStarts = 0;
  #readsInBatch = 0;

  constructor(private readonly clock: Clock) {}

  read<T>(priority: ReadPriority, task: () => T | Promise<T>): Promise<T> {
    return this.#enqueue(this.#reads[priority - 1]!, task);
  }

  start<T>(task: () => T | Promise<T>): Promise<T> {
    return this.#enqueue(this.#starts, task);
  }

  snapshotLagMs(): number[] {
    return [...this.#lagMs];
  }

  #enqueue<T>(queue: Job[], task: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      queue.push({
        run: async (onSettled) => {
          try {
            resolve(await task());
          } catch (error) {
            reject(error);
          } finally {
            onSettled();
          }
        },
        reject,
      });
      this.#drain();
      const queuedReads = this.#reads.reduce((count, jobs) => count + jobs.length, 0);
      if (queuedReads + this.#starts.length > MAX_QUEUED_REQUESTS) {
        // Keep FIFO within each level by discarding its newest pending entry.
        const lowest = this.#reads.findLast((jobs) => jobs.length) ?? this.#starts;
        lowest.pop()?.reject(new SchedulerQueueError());
      }
    });
  }

  #drain(): void {
    while (this.#activeStarts < MAX_CONCURRENT_STARTS) {
      const job = this.#starts.shift();
      if (!job) break;
      this.#activeStarts++;
      void job.run(() => {
        this.#activeStarts--;
        this.#drain();
      });
    }

    while (this.#activeReads < MAX_CONCURRENT_READS) {
      const lowest = this.#readsInBatch === READ_FAIRNESS_BATCH - 1;
      const index = lowest
        ? this.#reads.findLastIndex((jobs) => jobs.length)
        : this.#reads.findIndex((jobs) => jobs.length);
      const job = this.#reads[index]?.shift();
      if (!job) break;
      this.#readsInBatch = (this.#readsInBatch + 1) % READ_FAIRNESS_BATCH;
      this.#activeReads++;
      const startedAt = this.clock.now();
      void job.run(() => {
        this.#lagMs[index] = Math.max(0, this.clock.now() - startedAt);
        this.#activeReads--;
        this.#drain();
      });
    }
  }
}
