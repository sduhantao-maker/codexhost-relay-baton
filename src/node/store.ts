import { validThreadId } from "../core/host-id.js";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  MAX_CHAIN_ID_LENGTH,
  MAX_CHAIN_NAME_CODE_UNITS,
  MAX_GROUP_LABEL_CODE_UNITS,
  MAX_PERSISTED_CWD_BYTES,
  MAX_PERSISTED_ID_CHARS,
  MAX_PERSISTED_NOTE_CHARS,
  MAX_PERSISTED_RULE_OR_CODE_CHARS,
  MAX_PERSISTED_TITLE_CODE_UNITS,
  MAX_STATE_BYTES,
} from "../core/limits.js";
import type { PersistedState } from "../core/model.js";
import type { StateStore } from "../core/ports.js";

const STATE_FILE = "state.json";
type StoreErrorCode = "CORRUPT_FILE" | "NEWER_VERSION" | "STATE_FULL" | "STALE" | "INVALID_DATA";

export class StoreError extends Error {
  readonly file = STATE_FILE;

  constructor(readonly code: StoreErrorCode) {
    super(`${STATE_FILE}: ${code}`);
    this.name = "StoreError";
  }
}

type Check = (value: unknown) => boolean;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const codeUnits = (max: number): Check => (value) => typeof value === "string" && value.length <= max;
const characters = (max: number): Check => (value) => typeof value === "string" && (
  value.length <= max || (value.length <= 2 * max && [...value].length <= max)
);
const isTitle = codeUnits(MAX_PERSISTED_TITLE_CODE_UNITS);
const isCwd: Check = (value) => typeof value === "string" && Buffer.byteLength(value) <= MAX_PERSISTED_CWD_BYTES;
const isId = characters(MAX_PERSISTED_ID_CHARS);
const isRuleOrCode = characters(MAX_PERSISTED_RULE_OR_CODE_CHARS);
const isBoolean: Check = (value) => typeof value === "boolean";
const isNumber: Check = (value) => typeof value === "number" && Number.isFinite(value);
const isCount: Check = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isVersionOne: Check = (value) => value === 1;
const oneOf = (...values: string[]): Check => (value) => typeof value === "string" && values.includes(value);
const arrayOf = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);
const recordOf = (checkKey: (key: string) => boolean, checkValue: Check): Check => (value) =>
  isRecord(value) && Object.entries(value).every(([key, member]) => checkKey(key) && checkValue(member));

function isHandledKey(key: string): boolean {
  if (key.length > 4 * MAX_PERSISTED_ID_CHARS + 1) return false;
  const chars = [...key];
  // IDs are opaque and may themselves contain colons. Find a split with both IDs in bounds.
  const separator = chars.indexOf(":", Math.max(1, chars.length - MAX_PERSISTED_ID_CHARS - 1));
  return separator !== -1 && separator <= MAX_PERSISTED_ID_CHARS && separator < chars.length - 1;
}

function objectWith(required: Record<string, Check>, optional: Record<string, Check> = {}): Check {
  return (value) => isRecord(value)
    && Object.entries(required).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]))
    && Object.entries(value).every(([key, member]) =>
      Object.hasOwn(required, key) || (Object.hasOwn(optional, key) && optional[key]!(member)));
}

const isStep = objectWith(
  { id: isId, harnessId: isId, enabled: isBoolean },
  { modelId: isId, thinkingOptionId: isId, pool: isId },
);
const isChain = objectWith({
  id: characters(MAX_CHAIN_ID_LENGTH), name: codeUnits(MAX_CHAIN_NAME_CODE_UNITS),
  steps: arrayOf(isStep), whenExhausted: oneOf("wait", "stop"),
});
const isAttempt = objectWith(
  {
    n: isCount, stepId: isId, harnessId: isId, pool: isId, poolVersionSeen: isCount,
    packageHash: isId, requestId: isId, hostGeneration: isId,
    outcome: oneOf("pending", "notSent", "accepted", "rejected", "unclear", "emptySession"),
  },
  {
    modelId: isId, thinkingOptionId: isId, sentAt: isNumber, threadId: isId, errorCode: isRuleOrCode,
    effectiveModelId: isId, confirmationRead: oneOf("empty", "missingTurnId"),
  },
);
const isBaton = objectWith(
  {
    threadId: isId, attemptN: (value) => value === null || isCount(value), harnessId: isId,
    pool: isId, watchedTurnId: isId, startedAt: isNumber,
  },
  {
    modelId: isId, endedAt: isNumber, failureRule: isRuleOrCode,
    outcome: oneOf("quota", "completed", "interrupted", "failed", "lost"),
  },
);
const isPositiveCount: Check = (value) => isCount(value) && (value as number) >= 1;
const isGroupLabel = codeUnits(MAX_GROUP_LABEL_CODE_UNITS);
/** G2 (§6.12). The seat of a group member the run replaces. Names are already redacted when they are written. */
const isRunGroup = objectWith(
  { roomId: isId, memberId: isId, roomTitle: isGroupLabel, displayName: isGroupLabel },
  { redeliverFrom: isPositiveCount, seatedThreadId: validThreadId, seatedAt: isNumber },
);
const isRun = objectWith(
  {
    id: isId, origin: objectWith({ threadId: isId, title: isTitle, harnessId: isId, failedTurnId: isId }),
    cwd: isCwd, cwdReal: isCwd, cwdId: objectWith({ dev: isNumber, ino: isNumber }),
    chain: isChain, maxHops: isCount, batons: arrayOf(isBaton), attempts: arrayOf(isAttempt), cycle: isCount,
    usedSteps: arrayOf(isId), deadSteps: arrayOf(isId), sendRevoked: isBoolean, hold: isBoolean,
    state: oneOf("grace", "asking", "packing", "queued", "starting", "confirming", "running", "waitingReset", "done", "stopped", "needsUser"),
    stateSince: isNumber, createdAt: isNumber, updatedAt: isNumber,
  },
  {
    selected: objectWith({ stepId: isId, packageHash: isId }),
    chosenStepId: isId,
    graceUntil: isNumber, askReminderAt: isNumber, retryAt: isNumber, deadlineAt: isNumber, note: characters(MAX_PERSISTED_NOTE_CHARS), noteCode: isRuleOrCode,
    originActiveAt: isNumber, parentThreadId: validThreadId, group: isRunGroup,
  },
);
const isPool = objectWith(
  { version: isCount, exhaustedAt: isNumber, retryAt: isNumber, tries: isCount },
  { noAutoRecovery: isBoolean },
);
const isIncidentGroup = objectWith({}, {
  room: codeUnits(MAX_GROUP_LABEL_CODE_UNITS),
  member: codeUnits(MAX_GROUP_LABEL_CODE_UNITS),
});
const isIncident = objectWith(
  {
    id: isId, threadId: isId, title: isTitle, harnessId: isId, turnId: isId, at: isNumber,
    kind: oneOf("other", "unknown", "notRelayed"), rule: isRuleOrCode,
  },
  {
    group: isIncidentGroup,
    handedOffTo: isId,
  },
);
const isState = objectWith({
  version: isVersionOne, revision: isCount, chains: arrayOf(isChain), runs: arrayOf(isRun),
  pools: recordOf(isId, isPool), poolCounter: isCount, handled: recordOf(isHandledKey, isNumber),
  incidents: arrayOf(isIncident),
});
const emptyState = (): PersistedState => ({
  version: 1,
  revision: 0,
  chains: [{ id: "default", name: "", steps: [], whenExhausted: "wait" }],
  runs: [],
  pools: {},
  poolCounter: 0,
  handled: {},
  incidents: [],
});

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function hasOwner(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

async function privateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || !hasOwner(info.uid)) throw new Error("Invalid store directory");
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

/** A damaged or newer file blocks replacement, including on a later process start. */
async function readStateFile(file: string): Promise<PersistedState | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile() || !hasOwner(info.uid)) throw new StoreError("CORRUPT_FILE");
    if (info.size > MAX_STATE_BYTES) throw new StoreError("STATE_FULL");

    const text = await handle.readFile("utf8");
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new StoreError("CORRUPT_FILE");
    }
    if (isRecord(value) && typeof value.version === "number" && Number.isInteger(value.version) && value.version > 1) {
      throw new StoreError("NEWER_VERSION");
    }
    if (!isState(value)) throw new StoreError("CORRUPT_FILE");
    if ((info.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    return value as PersistedState;
  } finally {
    await handle.close();
  }
}

async function writeStateFile(file: string, value: PersistedState): Promise<void> {
  const text = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(text) > MAX_STATE_BYTES) throw new StoreError("STATE_FULL");
  if (!isState(JSON.parse(text))) throw new StoreError("INVALID_DATA");

  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Use one store per backend to serialize writes to the shared snapshot (§16). */
export function createStore(dir: string): StateStore {
  const file = path.join(dir, STATE_FILE);
  let writes = Promise.resolve();

  async function readState(): Promise<PersistedState> {
    await privateDirectory(dir);
    return await readStateFile(file) ?? emptyState();
  }

  return {
    readState,
    async writeState(state) {
      const snapshot = structuredClone(state);
      const result = writes.then(async () => {
        const current = await readState();
        if (current.revision !== snapshot.revision) throw new StoreError("STALE");
        snapshot.revision += 1;
        await writeStateFile(file, snapshot);
        return snapshot;
      });
      writes = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
