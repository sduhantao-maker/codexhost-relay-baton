import { constants } from "node:fs";
import { lstat, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { BACKEND_LOG_ROTATE_BYTES, WORKSPACE_GIT_TIMEOUT_MS } from "../core/limits.js";
import type { Clock, WorkspaceProbe } from "../core/ports.js";
import { maskSecrets } from "../core/redact.js";
import { guard, type GuardLogEntry } from "../node/guard.js";

export type BackendLog = (entry: GuardLogEntry | {
  taskName: string;
  elapsedMs?: number;
  errorCategory?: string;
  threadPrefix?: string;
  oldTurnPrefix?: string;
  newTurnPrefix?: string;
  /** D22: how many pins went. Only the count is logged, never which conversation or agent. */
  removed?: number;
  /** D23: how many agents the line is about. Only the count is logged, never which agents. */
  count?: number;
}) => void;

export class TimeoutError extends Error {
  readonly code = "TIMEOUT";

  constructor(message = "Operation timed out") {
    super(message);
    this.name = "TimeoutError";
  }
}

export function withTimeout<T>(clock: Clock, ms: number, task: Promise<T>, timers?: Set<() => void>): Promise<T> {
  let settled = false;
  let cancel: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    const clear = () => {
      if (!cancel) return;
      cancel();
      timers?.delete(cancel);
      cancel = undefined;
    };
    cancel = clock.setTimeout(() => {
      if (settled) return;
      settled = true;
      timers?.delete(cancel!);
      cancel = undefined;
      reject(new TimeoutError());
    }, ms);
    timers?.add(cancel);
    task.then(
      (value) => {
        if (settled) return;
        settled = true;
        clear();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clear();
        reject(error);
      },
    );
  });
}

export const WORKSPACE_RESOLVE_TIMEOUT_MS = WORKSPACE_GIT_TIMEOUT_MS;
const MAX_CONCURRENT_WORKSPACE_RESOLVES = 4;
const MAX_QUEUED_WORKSPACE_RESOLVES = 200;

export type ResolvedWorkspace = Awaited<ReturnType<WorkspaceProbe["resolve"]>>;
export type WorkspaceResolution =
  | { status: "ok"; workspace: ResolvedWorkspace }
  | { status: "timeout" }
  | { status: "error" };

/** Bound local filesystem path resolution independently of the host read slots (§4). */
export class WorkspaceResolver {
  readonly #queue: (() => void)[] = [];
  readonly #timers = new Set<() => void>();
  #active = 0;

  constructor(
    private readonly clock: Clock,
    private readonly workspace: Pick<WorkspaceProbe, "resolve">,
    private readonly timeoutMs = WORKSPACE_RESOLVE_TIMEOUT_MS,
  ) {}

  resolve(cwd: string, timeoutMs = this.timeoutMs): Promise<WorkspaceResolution> {
    return new Promise<WorkspaceResolution>((resolve) => {
      const start = () => {
        this.#active++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          this.#active--;
          this.#drain();
        };
        let task: Promise<ResolvedWorkspace>;
        try {
          task = Promise.resolve(this.workspace.resolve(cwd));
        } catch (error) {
          task = Promise.reject(error);
        }
        withTimeout(this.clock, timeoutMs, task, this.#timers).then(
          (workspace) => {
            release();
            resolve({ status: "ok", workspace });
          },
          (error) => {
            release();
            resolve({ status: error instanceof TimeoutError ? "timeout" : "error" });
          },
        );
      };
      if (this.#active < MAX_CONCURRENT_WORKSPACE_RESOLVES) {
        start();
      } else if (this.#queue.length < MAX_QUEUED_WORKSPACE_RESOLVES) {
        this.#queue.push(start);
      } else {
        resolve({ status: "timeout" });
      }
    });
  }

  stop(): void {
    for (const cancel of this.#timers) cancel();
    this.#timers.clear();
    this.#queue.length = 0;
  }

  #drain(): void {
    while (this.#active < MAX_CONCURRENT_WORKSPACE_RESOLVES) {
      const next = this.#queue.shift();
      if (!next) break;
      next();
    }
  }
}

export function createBackendLog(directory: string): BackendLog {
  const path = join(directory, "backend.log");
  let writes = Promise.resolve();
  return (entry) => {
    const line = `${maskSecrets(JSON.stringify(entry))}\n`;
    writes = writes.then(async () => {
      const info = await lstat(path).catch(() => undefined);
      if (info && !info.isFile()) return;
      if (info && info.size + Buffer.byteLength(line) > BACKEND_LOG_ROTATE_BYTES) {
        await rename(path, `${path}.1`);
      }
      const file = await open(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        await file.chmod(0o600);
        await file.writeFile(line);
      } finally {
        await file.close();
      }
    }).catch(() => undefined);
  };
}

export function repeat(clock: Clock, interval: number, name: string, task: () => void | Promise<void>, log: BackendLog): () => void {
  let stopped = false;
  let cancel: (() => void) | undefined;
  function schedule(delay: number) {
    if (!stopped) cancel = clock.setTimeout(() => { void run(); }, delay);
  }
  const run = guard(name, async () => {
    if (stopped) return;
    const startedAt = clock.now();
    await task();
    schedule(Math.max(0, interval - Math.max(0, clock.now() - startedAt)));
  }, { log, retry: { schedule } });
  schedule(0);
  return () => {
    stopped = true;
    cancel?.();
  };
}
