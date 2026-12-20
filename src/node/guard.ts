import { GUARD_RETRY_BACKOFF_MS, MAX_PERSISTED_RULE_OR_CODE_CHARS } from "../core/limits.js";

export type ProcessFault = "uncaughtException" | "unhandledRejection";

export interface GuardLogEntry {
  taskName: string;
  errorClass: string;
  errorCode?: string | number;
}

type GuardLogger = (entry: GuardLogEntry) => void | Promise<void>;

interface GuardOptions {
  log: GuardLogger;
  /** Schedule the next polling cycle, never a resend of an in-flight operation. */
  retry?: {
    delaysMs?: readonly [number, ...number[]];
    schedule: (delayMs: number) => void | Promise<void>;
  };
}

async function logFailure(log: GuardLogger, taskName: string, error: unknown): Promise<void> {
  try {
    const entry: GuardLogEntry = { taskName, errorClass: "UnknownError" };
    if (error instanceof Error) {
      const className = Object.getPrototypeOf(error)?.constructor?.name;
      if (typeof className === "string" && /^[a-z_$][a-z0-9_$]*$/iu.test(className)) {
        entry.errorClass = className;
      }
      const code: unknown = "code" in error ? error.code : undefined;
      if (
        (typeof code === "number" && Number.isSafeInteger(code)) ||
        (typeof code === "string" && code.length <= MAX_PERSISTED_RULE_OR_CODE_CHARS && /^[a-z0-9._-]+$/iu.test(code))
      ) {
        entry.errorCode = code;
      }
    }
    await log(entry);
  } catch {
    // Logging failures must not escape as unhandled rejections.
  }
}

/** Catch background failures and back off until success (§4). Use a fixed task name in the log. */
export function guard<Args extends unknown[], Result>(
  taskName: string,
  task: (...args: Args) => Result | Promise<Result>,
  { log, retry }: GuardOptions,
): (...args: Args) => Promise<Result | undefined> {
  let failures = 0;
  const delaysMs = retry?.delaysMs ?? GUARD_RETRY_BACKOFF_MS;
  return async (...args) => {
    try {
      const result = await task(...args);
      failures = 0;
      return result;
    } catch (error) {
      void logFailure(log, taskName, error);
      if (retry) {
        const delay = delaysMs[failures] ?? delaysMs[0];
        failures = Math.min(failures + 1, delaysMs.length - 1);
        try {
          await retry.schedule(delay);
        } catch (error) {
          void logFailure(log, taskName, error);
        }
      }
      return undefined;
    }
  };
}

/** The hook closes the send gate, stops timers and sets health synchronously (§4, §6.8). */
export function registerProcessGuards(
  onFreeze: (fault: ProcessFault) => void,
  log: GuardLogger,
): () => void {
  let frozen = false;
  function freeze(fault: ProcessFault, error: unknown): void {
    if (frozen) return;
    frozen = true;
    // Strict rejection mode can deliver the same failure through both events.
    try {
      void Promise.resolve(onFreeze(fault)).catch((error: unknown) => logFailure(log, "freezeCallback", error));
    } catch (error) {
      void logFailure(log, "freezeCallback", error);
    }
    void logFailure(log, fault, error);
  }

  const onException = (error: unknown, origin: NodeJS.UncaughtExceptionOrigin) => freeze(origin, error);
  const onRejection = (error: unknown) => freeze("unhandledRejection", error);
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  return () => {
    process.off("uncaughtException", onException);
    process.off("unhandledRejection", onRejection);
  };
}
