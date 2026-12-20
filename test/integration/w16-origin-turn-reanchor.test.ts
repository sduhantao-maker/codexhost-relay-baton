import { statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_QUOTA_RULE } from "../../src/core/classify.js";
import {
  GROUP_TURN_READ_TIMEOUT_MS,
  MAX_CHAIN_ID_LENGTH,
  MAX_CHAIN_NAME_CODE_UNITS,
  MAX_GROUP_LABEL_CODE_UNITS,
  MAX_PERSISTED_CWD_BYTES,
  MAX_PERSISTED_ID_CHARS,
  MAX_PERSISTED_NOTE_CHARS,
  MAX_PERSISTED_RULE_OR_CODE_CHARS,
  MAX_PERSISTED_TITLE_CODE_UNITS,
  THREAD_READ_LOST_AFTER_MS,
} from "../../src/core/limits.js";
import { validThreadId } from "../../src/core/host-id.js";
import type { Chain } from "../../src/core/model.js";
import type { ThreadMessagesView, ThreadMessageTurn } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { createStore } from "../../src/node/store.js";
import { deferred, eventually, fixture, NOW, QUOTA, terminalRun } from "./fixture.js";
import type { Fixture } from "./fixture.js";

const AGY_QUOTA = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 42m31s.";
const OLD_TURN_ID = "turn-old-1";
const NEW_TURN_ID = "turn-new-2";
const THIRD_TURN_ID = "turn-third-3";

const relayChain: Chain = {
  id: "default",
  name: "W16 chain",
  whenExhausted: "wait",
  steps: [
    { id: "step-claude", harnessId: "claude-code", enabled: true },
    { id: "step-agy", harnessId: "antigravity", enabled: true },
    { id: "step-codex", harnessId: "codex", enabled: true },
  ],
};

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function readBackendLog(f: Fixture): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(f.dataDir, "backend.log"), "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeOriginMessages(
  f: Fixture,
  id: string,
  turns: ThreadMessageTurn[],
  totalTurns = turns.length,
): ThreadMessagesView {
  const result = f.host.result(id);
  return {
    ...result,
    totalTurns,
    from: turns.length ? turns[0]!.turnNumber : null,
    to: turns.length ? turns.at(-1)!.turnNumber : null,
    turns,
  };
}

/** Exact copy of test.4 (9d8177f) strict `state.json` schema validator from `src/node/store.ts`. */
function matchesTest4StateSchema(value: unknown): boolean {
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
  const recordOf = (checkKey: (k: string) => boolean, checkValue: Check): Check => (v) =>
    isRecord(v) && Object.entries(v).every(([k, m]) => checkKey(k) && checkValue(m));
  const isHandledKey = (key: string): boolean => {
    if (key.length > 4 * MAX_PERSISTED_ID_CHARS + 1) return false;
    const chars = [...key];
    const separator = chars.indexOf(":", Math.max(1, chars.length - MAX_PERSISTED_ID_CHARS - 1));
    return separator !== -1 && separator <= MAX_PERSISTED_ID_CHARS && separator < chars.length - 1;
  };
  const objectWith = (required: Record<string, Check>, optional: Record<string, Check> = {}): Check => (v) =>
    isRecord(v)
    && Object.entries(required).every(([k, check]) => Object.hasOwn(v, k) && check(v[k]))
    && Object.entries(v).every(([k, m]) => Object.hasOwn(required, k) || (Object.hasOwn(optional, k) && optional[k]!(m)));
  const isStep = objectWith({ id: isId, harnessId: isId, enabled: isBoolean }, { modelId: isId, thinkingOptionId: isId, pool: isId });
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

describe("W16 origin failed turn ID reanchoring (D20, §6.2, §6.4, §9.4)", () => {
  it("keeps waiting in asking when the origin's failed turn is renumbered, logs prefixes only, and relays after user confirms", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true, readHostLog: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-ask", { harnessId: "codex", task: "Continue the asking W16 task." });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-ask", "failed", QUOTA, "Origin progress before quota");
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-ask"));

    const asking = f.run("origin-ask")!;
    expect(asking.state).toBe("asking");
    expect(asking.origin.failedTurnId).toBe(OLD_TURN_ID);
    expect(asking.batons[0]?.watchedTurnId).toBe(OLD_TURN_ID);
    const stateSinceBefore = asking.stateSince;

    // Host renumbers the failed turn while waiting for user confirmation.
    f.host.threads.get("origin-ask")!.view.turn!.turnId = NEW_TURN_ID;

    await f.clock.advance(25_000);
    const reanchored = f.run("origin-ask")!;
    expect(reanchored.state).toBe("asking");
    expect(reanchored.stateSince).toBe(stateSinceBefore);
    expect(reanchored.origin.failedTurnId).toBe(NEW_TURN_ID);
    expect(reanchored.batons[0]?.watchedTurnId).toBe(NEW_TURN_ID);
    expect(f.latest.handled[`origin-ask:${OLD_TURN_ID}`]).toBeDefined();
    expect(f.latest.handled[`origin-ask:${NEW_TURN_ID}`]).toBeDefined();

    // Backend log writes task name and 8-char prefixes only, no full IDs.
    const logPath = path.join(f.dataDir, "backend.log");
    await eventually(() => expect(statSync(logPath, { throwIfNoEntry: false })?.size).toBeGreaterThan(0));
    const reanchorLogs = (await readBackendLog(f)).filter((entry) => entry.taskName === "originTurnReanchored");
    expect(reanchorLogs).toEqual([{
      taskName: "originTurnReanchored",
      threadPrefix: "origin-ask".slice(0, 8),
      oldTurnPrefix: OLD_TURN_ID.slice(0, 8),
      newTurnPrefix: NEW_TURN_ID.slice(0, 8),
    }]);
    const rawLog = await readFile(logPath, "utf8");
    expect(rawLog).not.toContain(OLD_TURN_ID);
    expect(rawLog).not.toContain(NEW_TURN_ID);

    // User confirms -> relays normally to the planned step.
    await f.ok(RPC.runsAnswer, { runId: reanchored.id, choice: { kind: "plan" } });
    await f.clock.advance(15_000);
    await eventually(() => expect(f.run("origin-ask")?.state).toBe("running"));
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]?.task).toContain("Origin progress before quota");
  });

  it("reanchors during grace (poll and grace expiry review) and relays normally", async () => {
    // 1. Renumbered mid-grace (caught by #watchOrigin)
    let f = h = await fixture({ settings: { graceMs: 60_000 } });
    await f.seed({ chains: [relayChain] });
    const origin1 = f.host.add("origin-grace-poll", { harnessId: "codex" });
    origin1.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-grace-poll", "failed", QUOTA, "Grace poll progress");
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-grace-poll"));
    expect(f.run("origin-grace-poll")?.state).toBe("grace");

    f.host.threads.get("origin-grace-poll")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-grace-poll")).toMatchObject({
      state: "grace",
      origin: { failedTurnId: NEW_TURN_ID },
      batons: [expect.objectContaining({ watchedTurnId: NEW_TURN_ID })],
    });

    await f.clock.advance(50_000);
    await eventually(() => expect(f.run("origin-grace-poll")?.state).toBe("running"));
    expect(f.host.requests).toHaveLength(1);
    await f.cleanup();

    // 2. Renumbered right before grace expires (caught directly by #reviewOrigin)
    f = h = await fixture({ settings: { graceMs: 10_000 } });
    await f.seed({ chains: [relayChain] });
    const origin2 = f.host.add("origin-grace-review", { harnessId: "codex" });
    origin2.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-grace-review", "failed", QUOTA, "Grace review progress");
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-grace-review"));
    expect(f.run("origin-grace-review")?.state).toBe("grace");

    await f.clock.advance(5_000);
    f.host.threads.get("origin-grace-review")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("origin-grace-review")?.state).toBe("running"));
    expect(f.run("origin-grace-review")?.origin.failedTurnId).toBe(NEW_TURN_ID);
    expect(f.host.requests).toHaveLength(1);
  });

  it("reanchors during packing without interrupting context packaging", async () => {
    const f = h = await fixture({ settings: { graceMs: 10_000 } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-packing", { harnessId: "codex", task: "Packing W16 task" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-packing", "failed", QUOTA, "Packing progress");

    const snapshotGate = deferred<{ kind: "notGit"; recentFiles: string[] }>();
    f.workspace.snapshot = () => snapshotGate.promise;
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-packing"));
    await f.clock.advance(11_000);
    expect(f.run("origin-packing")?.state).toBe("packing");

    // Host renumbers origin turn while packing is waiting on workspace snapshot.
    f.host.threads.get("origin-packing")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-packing")).toMatchObject({
      state: "packing",
      origin: { failedTurnId: NEW_TURN_ID },
      batons: [expect.objectContaining({ watchedTurnId: NEW_TURN_ID })],
    });

    snapshotGate.resolve({ kind: "notGit", recentFiles: [] });
    await f.clock.advance(15_000);
    await eventually(() => expect(f.run("origin-packing")?.state).toBe("running"));
    expect(f.host.requests).toHaveLength(1);
  });

  it("reanchors during queued (while waiting and right at dequeue review) and starts normally", async () => {
    const f = h = await fixture({ settings: { graceMs: 10_000 } });
    const held = { ...terminalRun("held-folder", 100), state: "needsUser" as const, hold: true };
    await f.seed({ chains: [relayChain], runs: [held] });
    const origin = f.host.add("origin-queued", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-queued", "failed", QUOTA, "Queued progress");
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-queued"));
    await f.clock.advance(15_000);
    expect(f.run("origin-queued")?.state).toBe("queued");

    // First renumbering while sitting in queued (#watchOrigin)
    f.host.threads.get("origin-queued")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-queued")).toMatchObject({
      state: "queued",
      origin: { failedTurnId: NEW_TURN_ID },
      batons: [expect.objectContaining({ watchedTurnId: NEW_TURN_ID })],
    });

    // Second renumbering right before dequeue review (#reviewOrigin)
    f.host.threads.get("origin-queued")!.view.turn!.turnId = THIRD_TURN_ID;
    await f.ok(RPC.runsRelease, { runId: held.id });
    await f.clock.advance(15_000);
    await eventually(() => expect(f.run("origin-queued")?.state).toBe("running"));
    expect(f.run("origin-queued")).toMatchObject({
      origin: { failedTurnId: THIRD_TURN_ID },
      batons: [
        expect.objectContaining({ threadId: "origin-queued", watchedTurnId: THIRD_TURN_ID }),
        expect.objectContaining({ harnessId: "claude-code" }),
      ],
    });
    expect(f.latest.handled[`origin-queued:${THIRD_TURN_ID}`]).toBeDefined();
    expect(f.host.requests).toHaveLength(1);
  });

  it("reanchors during waitingReset and continues once the quota pool recovers", async () => {
    const f = h = await fixture({ settings: { graceMs: 10_000 } });
    const singleStep: Chain = {
      id: "default",
      name: "Wait chain",
      whenExhausted: "wait",
      steps: [{ id: "only-claude", harnessId: "claude-code", enabled: true }],
    };
    await f.seed({
      chains: [singleStep],
      pools: { "claude-code": { version: 1, exhaustedAt: NOW - 1_000, retryAt: NOW + 120_000, tries: 1 } },
      poolCounter: 1,
    });
    const origin = f.host.add("origin-wait", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-wait", "failed", QUOTA, "Waiting progress");
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-wait"));
    await f.clock.advance(15_000);
    expect(f.run("origin-wait")?.state).toBe("waitingReset");

    f.host.threads.get("origin-wait")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-wait")).toMatchObject({
      state: "waitingReset",
      origin: { failedTurnId: NEW_TURN_ID },
      batons: [expect.objectContaining({ watchedTurnId: NEW_TURN_ID })],
    });

    await f.clock.advance(100_000);
    await eventually(() => expect(f.run("origin-wait")?.state).toBe("running"));
    expect(f.host.requests).toHaveLength(1);
  });

  it("reanchors a multi-turn origin (turn 3 of 3) and stops with originContinued if turn 4 appears (even if turn 4 also failed)", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-multi", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-multi", "failed", QUOTA, "Turn 3 progress");

    let turn3Id = OLD_TURN_ID;
    let turn4: ThreadMessageTurn | undefined;
    f.host.onMessages = (id, range) => {
      if (id !== "origin-multi") return f.host.messages(id);
      const allTurns: ThreadMessageTurn[] = [
        { turnId: "t1", turnNumber: 1, status: "completed", messages: [{ id: "u1", role: "user", text: "Task 1" }, { id: "a1", role: "agent", phase: "final", text: "Done 1" }] },
        { turnId: "t2", turnNumber: 2, status: "completed", messages: [{ id: "u2", role: "user", text: "Task 2" }, { id: "a2", role: "agent", phase: "final", text: "Done 2" }] },
        { turnId: turn3Id, turnNumber: 3, status: "failed", messages: [{ id: "u3", role: "user", text: "Task 3" }] },
        ...(turn4 ? [turn4] : []),
      ];
      const filtered = range
        ? allTurns.filter((t) => (range.from === undefined || t.turnNumber >= range.from) && (range.to === undefined || t.turnNumber <= range.to))
        : allTurns;
      return makeOriginMessages(f, id, filtered, allTurns.length);
    };

    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-multi"));
    expect(f.run("origin-multi")?.state).toBe("asking");

    // Host renumbers turn 3 (totalTurns remains 3) -> reanchors and stays asking.
    turn3Id = NEW_TURN_ID;
    f.host.threads.get("origin-multi")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-multi")).toMatchObject({
      state: "asking",
      origin: { failedTurnId: NEW_TURN_ID },
    });

    // User genuinely starts turn 4 and turn 4 also fails (totalTurns becomes 4) -> originContinued.
    turn4 = { turnId: THIRD_TURN_ID, turnNumber: 4, status: "failed", messages: [{ id: "u4", role: "user", text: "Task 4" }] };
    f.host.threads.get("origin-multi")!.view.turn = { turnId: THIRD_TURN_ID, status: "failed" };
    await f.clock.advance(25_000);
    expect(f.run("origin-multi")).toMatchObject({
      state: "stopped",
      noteCode: "originContinued",
    });
  });

  it("stops with originContinued when the origin genuinely starts a new turn or the anchored turn is no longer failed", async () => {
    // 1. Total turns increases while latest turn is failed
    let f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin1 = f.host.add("origin-new-turn", { harnessId: "codex" });
    origin1.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-new-turn", "failed", QUOTA);
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-new-turn"));
    expect(f.run("origin-new-turn")?.state).toBe("asking");

    f.host.threads.get("origin-new-turn")!.view.turn = { turnId: NEW_TURN_ID, status: "failed" };
    f.host.onMessages = (id, range) => {
      if (id !== "origin-new-turn") return f.host.messages(id);
      const turns: ThreadMessageTurn[] = [
        { turnId: OLD_TURN_ID, turnNumber: 1, status: "failed", messages: [{ id: "u1", role: "user", text: "T1" }] },
        { turnId: NEW_TURN_ID, turnNumber: 2, status: "failed", messages: [{ id: "u2", role: "user", text: "T2" }] },
      ];
      const filtered = range
        ? turns.filter((t) => (range.from === undefined || t.turnNumber >= range.from) && (range.to === undefined || t.turnNumber <= range.to))
        : turns;
      return makeOriginMessages(f, id, filtered, 2);
    };
    await f.clock.advance(25_000);
    expect(f.run("origin-new-turn")).toMatchObject({ state: "stopped", noteCode: "originContinued" });
    await f.cleanup();

    // 2. Total turns unchanged, but anchored turn is no longer failed (became completed on Codex)
    f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin2 = f.host.add("origin-not-failed", { harnessId: "codex" });
    origin2.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-not-failed", "failed", QUOTA);
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-not-failed"));
    expect(f.run("origin-not-failed")?.state).toBe("asking");

    f.host.threads.get("origin-not-failed")!.view.turn!.turnId = NEW_TURN_ID;
    f.host.complete("origin-not-failed", "Recovered somehow");
    await f.clock.advance(25_000);
    expect(f.run("origin-not-failed")).toMatchObject({ state: "stopped", noteCode: "originContinued" });
  });

  it("reanchors an Antigravity rule-0 completed 429 origin turn and stops if replaced by a normal completed reply", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true, readHostLog: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-agy", { harnessId: "antigravity", task: "Antigravity origin task" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.complete("origin-agy", AGY_QUOTA, { progress: "AGY progress" });
    await f.launch();
    await f.active.reportFailure({
      ...f.host.failure("origin-agy"),
      evidence: {
        threadId: "origin-agy",
        turnId: OLD_TURN_ID,
        harnessId: "antigravity",
        turnStatus: "completed",
        message: AGY_QUOTA,
        hostGeneration: f.host.generation,
      },
    });
    expect(f.run("origin-agy")).toMatchObject({
      state: "asking",
      batons: [expect.objectContaining({ failureRule: ANTIGRAVITY_QUOTA_RULE })],
    });

    // Host renumbers the completed 429 turn -> reanchors and stays asking.
    f.host.threads.get("origin-agy")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-agy")).toMatchObject({
      state: "asking",
      origin: { failedTurnId: NEW_TURN_ID },
      batons: [expect.objectContaining({ watchedTurnId: NEW_TURN_ID })],
    });

    // User confirms -> relays normally.
    await f.ok(RPC.runsAnswer, { runId: f.run("origin-agy")!.id, choice: { kind: "plan" } });
    await f.clock.advance(15_000);
    await eventually(() => expect(f.run("origin-agy")?.state).toBe("running"));
    expect(f.host.requests).toHaveLength(1);
    await f.cleanup();

    // If the renumbered completed turn no longer carries a 429 reply -> originContinued.
    const f2 = h = await fixture({ settings: { askBeforeRelay: true, readHostLog: true } });
    await f2.seed({ chains: [relayChain] });
    const origin2 = f2.host.add("origin-agy-normal", { harnessId: "antigravity", task: "Antigravity task 2" });
    origin2.view.turn!.turnId = OLD_TURN_ID;
    f2.host.complete("origin-agy-normal", AGY_QUOTA);
    await f2.launch();
    await f2.active.reportFailure({
      ...f2.host.failure("origin-agy-normal"),
      evidence: {
        threadId: "origin-agy-normal",
        turnId: OLD_TURN_ID,
        harnessId: "antigravity",
        turnStatus: "completed",
        message: AGY_QUOTA,
        hostGeneration: f2.host.generation,
      },
    });
    expect(f2.run("origin-agy-normal")?.state).toBe("asking");

    f2.host.threads.get("origin-agy-normal")!.view.turn!.turnId = NEW_TURN_ID;
    f2.host.complete("origin-agy-normal", "Normal non-429 answer.");
    await f2.clock.advance(25_000);
    expect(f2.run("origin-agy-normal")).toMatchObject({ state: "stopped", noteCode: "originContinued" });
  });

  it("treats a failed supplemental messages read as unreadable instead of originContinued, and recovers when readable again", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-unreadable-msg", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-unreadable-msg", "failed", QUOTA);
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-unreadable-msg"));
    expect(f.run("origin-unreadable-msg")?.state).toBe("asking");

    // Turn ID changes, but supplemental view:"messages" read fails transiently for 3 minutes.
    f.host.threads.get("origin-unreadable-msg")!.view.turn!.turnId = NEW_TURN_ID;
    let failMessages = true;
    f.host.onMessages = (id) => {
      if (id === "origin-unreadable-msg" && failMessages) throw Object.assign(new Error("Temporary messages outage"), { code: "TIMEOUT" });
      return f.host.messages(id);
    };

    await f.clock.advance(3 * 60_000);
    expect(f.run("origin-unreadable-msg")?.state).toBe("asking");
    expect(f.run("origin-unreadable-msg")?.origin.failedTurnId).toBe(OLD_TURN_ID);

    // Supplemental messages read recovers -> reanchors and stays asking.
    failMessages = false;
    await f.clock.advance(25_000);
    expect(f.run("origin-unreadable-msg")).toMatchObject({
      state: "asking",
      origin: { failedTurnId: NEW_TURN_ID },
    });

    // If supplemental messages read stays failing for 10 full minutes after another renumber -> originUnreadable (not originContinued).
    f.host.threads.get("origin-unreadable-msg")!.view.turn!.turnId = THIRD_TURN_ID;
    failMessages = true;
    await f.clock.advance(THREAD_READ_LOST_AFTER_MS + 30_000);
    expect(f.run("origin-unreadable-msg")).toMatchObject({
      state: "needsUser",
      noteCode: "originUnreadable",
    });
  });

  it("persists reanchored IDs across backend restart, stays compatible with test.4 state.json schema, and falls back after restart without in-memory anchor", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-restart", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-restart", "failed", QUOTA, "Restart progress");
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-restart"));

    // State written at creation must satisfy test.4's strict schema.
    const rawBeforeReanchor = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8"));
    expect(matchesTest4StateSchema(rawBeforeReanchor)).toBe(true);

    // Reanchor before restart.
    f.host.threads.get("origin-restart")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-restart")?.origin.failedTurnId).toBe(NEW_TURN_ID);

    // State written after reanchor must satisfy test.4's strict schema and load cleanly via createStore.
    const rawAfterReanchor = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8"));
    expect(matchesTest4StateSchema(rawAfterReanchor)).toBe(true);
    await expect(createStore(f.dataDir).readState()).resolves.toMatchObject({
      runs: [expect.objectContaining({
        origin: expect.objectContaining({ failedTurnId: NEW_TURN_ID }),
        batons: [expect.objectContaining({ watchedTurnId: NEW_TURN_ID })],
      })],
    });
    const files = await readdir(f.dataDir);
    expect(files.filter((name) => name !== "state.json")).toEqual(files.filter((name) => name.startsWith("backend.log")));

    // Restart backend: loads NEW_TURN_ID from state.json, continues watching without re-logging reanchor.
    await f.launch();
    await f.clock.advance(25_000);
    expect(f.run("origin-restart")).toMatchObject({
      state: "asking",
      origin: { failedTurnId: NEW_TURN_ID },
    });
    const reanchorLogs = (await readBackendLog(f)).filter((entry) => entry.taskName === "originTurnReanchored");
    expect(reanchorLogs).toHaveLength(1);

    // Because anchor is in-memory only, a NEW renumbering AFTER restart has no anchor and falls back to originContinued.
    f.host.threads.get("origin-restart")!.view.turn!.turnId = THIRD_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-restart")).toMatchObject({
      state: "stopped",
      noteCode: "originContinued",
    });
  });

  it("prevents duplicate claims when the same failure is reported again under the new turn ID (before or after reanchoring)", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-dedup", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-dedup", "failed", QUOTA);
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-dedup"));
    expect(f.latest.runs).toHaveLength(1);

    // Host renumbers turn 1 from OLD -> NEW.
    f.host.threads.get("origin-dedup")!.view.turn!.turnId = NEW_TURN_ID;

    // 1. Ordinary lookback reports (origin-dedup, NEW) BEFORE #watchOrigin runs -> must NOT create a second run!
    await f.active.reportFailure(f.host.failure("origin-dedup"));
    expect(f.latest.runs).toHaveLength(1);

    // 2. #watchOrigin runs -> reanchors existing run and syncs handled[origin-dedup:NEW].
    await f.clock.advance(25_000);
    expect(f.latest.runs).toHaveLength(1);
    expect(f.run("origin-dedup")).toMatchObject({
      state: "asking",
      origin: { failedTurnId: NEW_TURN_ID },
    });
    expect(f.latest.handled[`origin-dedup:${OLD_TURN_ID}`]).toBeDefined();
    expect(f.latest.handled[`origin-dedup:${NEW_TURN_ID}`]).toBeDefined();

    // 3. Re-reporting (origin-dedup, NEW) or (origin-dedup, OLD) after reanchor does NOT create a second run.
    await f.active.reportFailure(f.host.failure("origin-dedup"));
    f.host.threads.get("origin-dedup")!.view.turn!.turnId = OLD_TURN_ID;
    await f.active.reportFailure(f.host.failure("origin-dedup"));
    expect(f.latest.runs).toHaveLength(1);
  });

  it("falls back cleanly to originContinued if messages could not be read when creating the run", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-no-anchor", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.status("origin-no-anchor", "failed", QUOTA);
    let blockMessages = true;
    f.host.onMessages = (id) => {
      if (id === "origin-no-anchor" && blockMessages) throw Object.assign(new Error("Unreadable messages"), { code: "TIMEOUT" });
      return f.host.messages(id);
    };
    await f.launch();

    const failed = f.host.failure("origin-no-anchor");
    await f.active.reportFailure(failed);
    expect(f.run("origin-no-anchor")).toBeUndefined();

    // After GROUP_TURN_READ_TIMEOUT_MS (2 minutes), run is created without an anchor.
    await f.clock.advance(GROUP_TURN_READ_TIMEOUT_MS + 1_000);
    await f.active.reportFailure({ ...failed, observedAt: f.clock.now() });
    expect(f.run("origin-no-anchor")?.state).toBe("asking");

    // Later renumber has no anchor -> falls back to originContinued.
    blockMessages = false;
    f.host.threads.get("origin-no-anchor")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-no-anchor")).toMatchObject({ state: "stopped", noteCode: "originContinued" });
  });

  it("records the anchor for dev.simulateFailure so renumbering the simulated turn continues while a new turn stops", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [relayChain] });
    const origin = f.host.add("origin-sim", { harnessId: "codex" });
    origin.view.turn!.turnId = OLD_TURN_ID;
    f.host.complete("origin-sim", "Simulated completed turn");
    await f.launch();

    const { runId } = await f.ok(RPC.devSimulateFailure, { threadId: "origin-sim" });
    expect(f.run("origin-sim")?.id).toBe(runId);

    // Same turn renumbered (totalTurns remains 1) -> reanchors and continues.
    f.host.threads.get("origin-sim")!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    expect(f.run("origin-sim")).toMatchObject({
      id: runId,
      state: "asking",
      origin: { failedTurnId: NEW_TURN_ID },
    });
    expect(f.latest.handled[`origin-sim:${NEW_TURN_ID}`]).toBeDefined();

    // User confirms -> relays normally.
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "plan" } });
    await f.clock.advance(15_000);
    await eventually(() => expect(f.run("origin-sim")?.state).toBe("running"));
    expect(f.host.requests).toHaveLength(1);
    await f.cleanup();

    // Advancing to a second turn stops the simulated run with originContinued.
    const f2 = h = await fixture({ settings: { askBeforeRelay: true } });
    await f2.seed({ chains: [relayChain] });
    const origin2 = f2.host.add("origin-sim-next", { harnessId: "codex" });
    origin2.view.turn!.turnId = OLD_TURN_ID;
    f2.host.complete("origin-sim-next", "Simulated turn 1");
    await f2.launch();
    const { runId: runId2 } = await f2.ok(RPC.devSimulateFailure, { threadId: "origin-sim-next" });
    f2.host.threads.get("origin-sim-next")!.view.turn = { turnId: NEW_TURN_ID, status: "completed" };
    f2.host.onMessages = (id, range) => {
      if (id !== "origin-sim-next") return f2.host.messages(id);
      const turns: ThreadMessageTurn[] = [
        { turnId: OLD_TURN_ID, turnNumber: 1, status: "completed", messages: [{ id: "u1", role: "user", text: "T1" }] },
        { turnId: NEW_TURN_ID, turnNumber: 2, status: "completed", messages: [{ id: "u2", role: "user", text: "T2" }] },
      ];
      const filtered = range
        ? turns.filter((t) => (range.from === undefined || t.turnNumber >= range.from) && (range.to === undefined || t.turnNumber <= range.to))
        : turns;
      return makeOriginMessages(f2, id, filtered, 2);
    };
    await f2.clock.advance(25_000);
    expect(f2.run("origin-sim-next")).toMatchObject({ id: runId2, state: "stopped", noteCode: "originContinued" });
  });

  it("W16 item 4a: defers an ordinary fast-failure report for a running baton's renumbered turn 1 so #watchBaton claims it", async () => {
    const f = h = await fixture({ settings: { graceMs: 10_000, readHostLog: true } });
    await f.seed({ chains: [relayChain] });
    f.host.onStart = (request) => {
      const result = f.host.accept(request);
      if (result.outcome === "accepted" && f.host.requests.length === 1) {
        f.host.threads.get(result.threadId)!.view.turn!.turnId = OLD_TURN_ID;
      }
      return result;
    };
    f.host.add("origin-baton-race", { harnessId: "codex" });
    f.host.status("origin-baton-race", "failed", QUOTA);
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-baton-race"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin-baton-race")?.state).toBe("running"));

    const baton = f.run("origin-baton-race")!.batons.at(-1)!;
    expect(baton.watchedTurnId).toBe(OLD_TURN_ID);

    // Baton turn 1 is renumbered OLD -> NEW and immediately fails with quota BEFORE #watchBaton polls.
    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;
    f.host.status(baton.threadId, "failed", "External Harness failed during execution", "Baton progress");
    f.host.logEntries.set(baton.threadId, {
      harnessId: baton.harnessId,
      threadId: baton.threadId,
      turnId: NEW_TURN_ID,
      code: "quotaExhausted",
    });

    // Ordinary lookback reports (baton, NEW) before #watchBaton polls -> must defer, NOT create a second run!
    await f.active.reportFailure(f.host.failure(baton.threadId));
    expect(f.latest.runs).toHaveLength(1);
    expect(f.run(baton.threadId)).toBeUndefined();

    // #watchBaton reanchors turn 1 to NEW and advances the original run to baton 2 (antigravity).
    await f.clock.advance(45_000);
    await eventually(() => expect(f.host.requests).toHaveLength(2));
    expect(f.latest.runs).toHaveLength(1);
    expect(f.run("origin-baton-race")?.batons[1]).toMatchObject({
      threadId: baton.threadId,
      watchedTurnId: NEW_TURN_ID,
      outcome: "quota",
    });
    expect(f.run("origin-baton-race")?.batons[2]).toMatchObject({ harnessId: "antigravity" });
  });

  it("W16 item 4b: matches external host log entries recorded under the pre-reanchor turn ID of a reanchored baton", async () => {
    const f = h = await fixture({ settings: { graceMs: 10_000, readHostLog: true } });
    await f.seed({ chains: [relayChain] });
    f.host.onStart = (request) => {
      const result = f.host.accept(request);
      if (result.outcome === "accepted" && f.host.requests.length === 1) {
        f.host.threads.get(result.threadId)!.view.turn!.turnId = OLD_TURN_ID;
      }
      return result;
    };
    f.host.add("origin-old-log", { harnessId: "codex" });
    f.host.status("origin-old-log", "failed", QUOTA);
    await f.launch();
    await f.active.reportFailure(f.host.failure("origin-old-log"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin-old-log")?.state).toBe("running"));

    const baton = f.run("origin-old-log")!.batons.at(-1)!;
    expect(baton.harnessId).toBe("claude-code");
    expect(baton.watchedTurnId).toBe(OLD_TURN_ID);

    // Host logged the failure under OLD_TURN_ID, then renumbered turn 1 to NEW_TURN_ID.
    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;
    f.host.status(baton.threadId, "failed", "External Harness failed during execution", "Claude progress");
    f.host.logEntries.set(baton.threadId, {
      harnessId: "claude-code",
      threadId: baton.threadId,
      turnId: OLD_TURN_ID,
      code: "quotaExhausted",
    });

    await f.clock.advance(45_000);
    await eventually(() => expect(f.host.requests).toHaveLength(2));
    expect(f.run("origin-old-log")?.state).toBe("running");
    expect(f.run("origin-old-log")?.batons[1]).toMatchObject({
      threadId: baton.threadId,
      watchedTurnId: NEW_TURN_ID,
      outcome: "quota",
    });
    expect(f.run("origin-old-log")?.batons[2]).toMatchObject({ harnessId: "antigravity" });
  });
});
