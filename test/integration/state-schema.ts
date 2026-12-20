import { validThreadId } from "../../src/core/host-id.js";
import {
  MAX_CHAIN_ID_LENGTH,
  MAX_CHAIN_NAME_CODE_UNITS,
  MAX_GROUP_LABEL_CODE_UNITS,
  MAX_PERSISTED_CWD_BYTES,
  MAX_PERSISTED_ID_CHARS,
  MAX_PERSISTED_NOTE_CHARS,
  MAX_PERSISTED_RULE_OR_CODE_CHARS,
  MAX_PERSISTED_TITLE_CODE_UNITS,
} from "../../src/core/limits.js";

/**
 * Exact copy of test.7 (26b3f87) strict `state.json` schema validator from `src/node/store.ts`. W21: `src/node/store.ts` has not
 * changed since 26b3f87, so this is also the validator of 0.2.4-test.1 (f18e120), the version a rollback goes back to.
 */
export function matchesTest7StateSchema(value: unknown): boolean {
  type Check = (v: unknown) => boolean;
  const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const codeUnits = (max: number): Check => (v) => typeof v === "string" && v.length <= max;
  const characters = (max: number): Check => (v) => typeof v === "string" && (
    v.length <= max || (v.length <= 2 * max && [...v].length <= max)
  );
  const isTitle = codeUnits(MAX_PERSISTED_TITLE_CODE_UNITS);
  const isCwd: Check = (v) => typeof v === "string" && Buffer.byteLength(v) <= MAX_PERSISTED_CWD_BYTES;
  const isId = characters(MAX_PERSISTED_ID_CHARS);
  const isRuleOrCode = characters(MAX_PERSISTED_RULE_OR_CODE_CHARS);
  const isBoolean: Check = (v) => typeof v === "boolean";
  const isNumber: Check = (v) => typeof v === "number" && Number.isFinite(v);
  const isCount: Check = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const isVersionOne: Check = (v) => v === 1;
  const oneOf = (...values: string[]): Check => (v) => typeof v === "string" && values.includes(v);
  const arrayOf = (check: Check): Check => (v) => Array.isArray(v) && v.every(check);
  const recordOf = (checkKey: (key: string) => boolean, checkValue: Check): Check => (v) =>
    isRecord(v) && Object.entries(v).every(([key, member]) => checkKey(key) && checkValue(member));
  const isHandledKey = (key: string): boolean => {
    if (key.length > 4 * MAX_PERSISTED_ID_CHARS + 1) return false;
    const chars = [...key];
    const separator = chars.indexOf(":", Math.max(1, chars.length - MAX_PERSISTED_ID_CHARS - 1));
    return separator !== -1 && separator <= MAX_PERSISTED_ID_CHARS && separator < chars.length - 1;
  };
  const objectWith = (required: Record<string, Check>, optional: Record<string, Check> = {}): Check => (v) =>
    isRecord(v)
    && Object.entries(required).every(([key, check]) => Object.hasOwn(v, key) && check(v[key]))
    && Object.entries(v).every(([key, member]) =>
      Object.hasOwn(required, key) || (Object.hasOwn(optional, key) && optional[key]!(member)));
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
      threadId: isId, attemptN: (v) => v === null || isCount(v), harnessId: isId,
      pool: isId, watchedTurnId: isId, startedAt: isNumber,
    },
    {
      modelId: isId, endedAt: isNumber, failureRule: isRuleOrCode,
      outcome: oneOf("quota", "completed", "interrupted", "failed", "lost"),
    },
  );
  const isPositiveCount: Check = (v) => isCount(v) && (v as number) >= 1;
  const isGroupLabel = codeUnits(MAX_GROUP_LABEL_CODE_UNITS);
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
      graceUntil: isNumber, askReminderAt: isNumber, retryAt: isNumber, deadlineAt: isNumber,
      note: characters(MAX_PERSISTED_NOTE_CHARS), noteCode: isRuleOrCode,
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
    { group: isIncidentGroup, handedOffTo: isId },
  );
  const isState = objectWith({
    version: isVersionOne, revision: isCount, chains: arrayOf(isChain), runs: arrayOf(isRun),
    pools: recordOf(isId, isPool), poolCounter: isCount, handled: recordOf(isHandledKey, isNumber),
    incidents: arrayOf(isIncident),
  });
  return isState(value);
}
