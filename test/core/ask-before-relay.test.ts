import { describe, expect, it } from "vitest";
import { ASK_REMINDER_INTERVAL_MS } from "../../src/core/limits.js";
import { RUN_NOTE_MESSAGES, begin, effectTag, recover, step } from "../../src/core/machine.js";
import type { MachineContext, MachineEvent } from "../../src/core/machine.js";
import type { Baton, PoolState, RelayRun, RunState } from "../../src/core/model.js";
import { parentMessage } from "../../src/core/parent-message.js";

const NOW = 1_000_000;
const quota = { kind: "quota", rule: "codex-usage" } as const;
const pool = (retryAt: number, patch: Partial<PoolState> = {}): PoolState => ({
  version: 1, exhaustedAt: NOW - 10_000, retryAt, tries: 1, ...patch,
});

function makeRun(state: RunState, patch: Partial<RelayRun> = {}): RelayRun {
  const originBaton: Baton = {
    threadId: "origin", watchedTurnId: "turn-0", attemptN: null,
    harnessId: "codex", pool: "codex", startedAt: 100, endedAt: 200, outcome: "quota", failureRule: "codex-usage",
  };
  return {
    id: "run-ask",
    origin: { threadId: "origin", title: "Fix tests", harnessId: "codex", failedTurnId: "turn-0" },
    cwd: "/work",
    cwdReal: "/work",
    cwdId: { dev: 1, ino: 2 },
    chain: {
      id: "default", name: "Default", whenExhausted: "wait",
      steps: [
        { id: "step-claude", harnessId: "claude-code", modelId: "claude-opus-5-5", thinkingOptionId: "max", enabled: true },
        { id: "step-codex", harnessId: "codex", modelId: "gpt-6.2-sol", thinkingOptionId: "ultra", enabled: true },
        { id: "step-deepseek", harnessId: "deepseek-harness", modelId: "deepseek-v4-pro", enabled: true },
        { id: "step-disabled", harnessId: "pi", enabled: false },
      ],
    },
    maxHops: 6,
    batons: [originBaton],
    attempts: [],
    cycle: 0,
    usedSteps: [],
    deadSteps: [],
    sendRevoked: false,
    hold: false,
    state,
    stateSince: NOW - 10_000,
    createdAt: 200,
    updatedAt: NOW - 10_000,
    ...(state === "grace" ? { graceUntil: NOW } : {}),
    ...(state === "asking" ? { askReminderAt: NOW + ASK_REMINDER_INTERVAL_MS } : {}),
    ...patch,
  };
}

function makeCtx(patch: Partial<MachineContext> = {}): MachineContext {
  return {
    now: NOW,
    settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: true },
    pools: { codex: pool(NOW + 1_800_000) },
    hostGeneration: "gen-1",
    reconciled: true,
    canDequeue: true,
    ...patch,
  };
}

describe("W13 askBeforeRelay state machine", () => {
  it("begins in asking with watchOrigin, a 10-minute reminder timer and an asking notification", () => {
    const run = makeRun("asking", { stateSince: NOW, askReminderAt: NOW + ASK_REMINDER_INTERVAL_MS });
    const started = begin(run, makeCtx());
    expect(started.run.state).toBe("asking");
    expect(started.run.askReminderAt).toBe(NOW + ASK_REMINDER_INTERVAL_MS);
    expect(started.effects).toEqual([
      { type: "watchOrigin", tag: effectTag(started.run) },
      { type: "timer", timer: "askReminder", at: NOW + ASK_REMINDER_INTERVAL_MS, tag: effectTag(started.run) },
      {
        type: "notify",
        notification: { kind: "asking", harnessName: "codex", nextHarnessName: "deepseek-harness" },
        tag: effectTag(started.run),
      },
    ]);
  });

  it("answers with plan using ring order (core/chain selectStep) and enters packing with chosenStepId", () => {
    const run = makeRun("asking");
    const answered = step(run, { type: "runs.answer", choice: { kind: "plan" } }, makeCtx());
    expect(answered.run.state).toBe("packing");
    expect(answered.run.chosenStepId).toBe("step-deepseek");
    expect(answered.run.askReminderAt).toBeUndefined();
    expect(answered.effects).toContainEqual({ type: "preparePacking", reuseCaptured: false, tag: effectTag(answered.run) });

    const packed = step(answered.run, { type: "packingReady", reuseCaptured: true, tag: effectTag(answered.run) }, makeCtx());
    expect(packed.effects.at(-1)).toMatchObject({ type: "pack", stepId: "step-deepseek" });
  });

  it("answers with an alternative enabled step and packs that step instead of the plan", () => {
    const run = makeRun("asking");
    const answered = step(run, { type: "runs.answer", choice: { kind: "step", stepId: "step-claude" } }, makeCtx());
    expect(answered.run.state).toBe("packing");
    expect(answered.run.chosenStepId).toBe("step-claude");

    const packed = step(answered.run, { type: "packingReady", reuseCaptured: true, tag: effectTag(answered.run) }, makeCtx());
    expect(packed.effects.at(-1)).toMatchObject({ type: "pack", stepId: "step-claude" });
  });

  it("declines and stops with noteCode declined", () => {
    const run = makeRun("asking");
    const declined = step(run, { type: "runs.answer", choice: { kind: "decline" } }, makeCtx());
    expect(declined.run).toMatchObject({
      state: "stopped",
      noteCode: "declined",
      note: RUN_NOTE_MESSAGES.declined,
      hold: false,
    });
    expect(declined.run.askReminderAt).toBeUndefined();
    expect(declined.effects).toEqual([]);
  });

  // W22 part C (D27) changed this: a step whose pool is out, or that the host refused earlier, is a choice with a reminder now.
  // The cases for those are in w22-custom-choice.test.ts.
  it("rejects answers when the target step is missing or disabled, and a plan when none can be planned", () => {
    const run = makeRun("asking", { deadSteps: ["step-deepseek"] });
    const ctx = makeCtx({ pools: { codex: pool(NOW + 1_800_000) } });

    // Disabled step
    expect(step(run, { type: "runs.answer", choice: { kind: "step", stepId: "step-disabled" } }, ctx).run).toBe(run);
    // Missing/deleted step
    expect(step(run, { type: "runs.answer", choice: { kind: "step", stepId: "step-deleted" } }, ctx).run).toBe(run);

    // No available planned step at all
    const allBlocked = makeCtx({
      pools: {
        codex: pool(NOW + 1_800_000),
        "claude-code": pool(NOW + 1_800_000),
        "deepseek-harness": pool(NOW + 1_800_000),
      },
    });
    expect(step(run, { type: "runs.answer", choice: { kind: "plan" } }, allBlocked).run).toBe(run);
  });

  it("stays in asking and re-arms the 10-minute reminder when askReminderDue fires", () => {
    const run = makeRun("asking", { askReminderAt: NOW });
    const early = step(run, { type: "askReminderDue" }, makeCtx({ now: NOW - 1 }));
    expect(early.run).toBe(run);
    expect(early.effects).toEqual([]);

    const unreconciled = step(run, { type: "askReminderDue" }, makeCtx({ reconciled: false }));
    expect(unreconciled.run).toBe(run);

    const reminded = step(run, { type: "askReminderDue" }, makeCtx({ now: NOW }));
    expect(reminded.run.state).toBe("asking");
    expect(reminded.run.stateSince).toBe(run.stateSince);
    expect(reminded.run.askReminderAt).toBe(NOW + ASK_REMINDER_INTERVAL_MS);
    expect(reminded.effects).toEqual([
      { type: "timer", timer: "askReminder", at: NOW + ASK_REMINDER_INTERVAL_MS, tag: effectTag(reminded.run) },
      {
        type: "notify",
        notification: { kind: "asking", harnessName: "codex", nextHarnessName: "deepseek-harness" },
        tag: effectTag(reminded.run),
      },
    ]);
  });

  it("handles originContinued, sendRevoked, and originUnreadable in asking like grace", () => {
    const run = makeRun("asking");
    expect(step(run, { type: "originContinued" }, makeCtx()).run).toMatchObject({ state: "stopped", noteCode: "originContinued" });
    expect(step(run, { type: "sendRevoked", reason: "disabled" }, makeCtx()).run).toMatchObject({ state: "stopped", noteCode: "disabled", sendRevoked: true });
    expect(step(run, { type: "sendRevoked", reason: "excluded" }, makeCtx()).run).toMatchObject({ state: "stopped", noteCode: "excluded", sendRevoked: true });
    expect(step(run, { type: "originUnreadable" }, makeCtx()).run).toMatchObject({ state: "needsUser", noteCode: "originUnreadable" });
  });

  it("recovers asking on restart preserving askReminderAt and without sending an immediate duplicate notice", () => {
    const run = makeRun("asking", { askReminderAt: NOW + 123_000 });
    const recovered = recover(run, NOW);
    expect(recovered.run).toBe(run);
    expect(recovered.effects).toEqual([
      { type: "watchOrigin", tag: effectTag(run) },
      { type: "timer", timer: "askReminder", at: NOW + 123_000, tag: effectTag(run) },
    ]);
  });

  it("asks again before the second hop when a running baton hits quota with askBeforeRelay enabled", () => {
    const hop1: Baton = {
      threadId: "baton-1", watchedTurnId: "turn-1", attemptN: 1,
      harnessId: "claude-code", modelId: "claude-opus-5-5", pool: "claude-code", startedAt: NOW - 300_000,
    };
    const running = makeRun("running", {
      batons: [makeRun("running").batons[0]!, hop1],
      usedSteps: ["step-claude"],
    });
    const failedEvent: MachineEvent = {
      type: "batonFailed", threadId: "baton-1", turnId: "turn-1", classification: quota, observedAt: NOW,
    };

    const asked = step(running, failedEvent, makeCtx());
    expect(asked.run.state).toBe("asking");
    expect(asked.run.askReminderAt).toBe(NOW + ASK_REMINDER_INTERVAL_MS);
    expect(asked.effects.map((e) => e.type)).toEqual(["markPool", "watchOrigin", "timer", "notify"]);
    expect(asked.effects.find((e) => e.type === "notify")).toMatchObject({
      notification: { kind: "asking", harnessName: "claude-code", nextHarnessName: "deepseek-harness" },
    });

    // When askBeforeRelay is off, batonFailed still goes straight to packing.
    const auto = step(running, failedEvent, makeCtx({
      settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: false },
    }));
    expect(auto.run.state).toBe("packing");
  });

  // W22 part A (D27, §15): the notification carries why the relay is asked, from the rule that judged the failure.
  it.each<[string, string | undefined]>([
    ["simulated", "simulated"],
    ["external-log-rate", "rateLimit"],
    ["claude-rate", "rateLimit"],
    ["codex-usage", undefined],
    ["external-log-quota", undefined],
    ["some-future-rule", undefined],
  ])("tells the cause of rule %s to the user in the asking notification and its reminders: %s", (rule, cause) => {
    const origin = makeRun("asking").batons[0]!;
    const run = makeRun("asking", { stateSince: NOW, batons: [{ ...origin, failureRule: rule }] });
    const expected = { kind: "asking", harnessName: "codex", nextHarnessName: "deepseek-harness", ...(cause === undefined ? {} : { cause }) };

    const started = begin(run, makeCtx());
    expect(started.effects.find((effect) => effect.type === "notify")).toMatchObject({ notification: expected });
    expect("cause" in (started.effects.find((effect) => effect.type === "notify") as { notification: object }).notification).toBe(cause !== undefined);

    const due = { ...run, askReminderAt: NOW };
    const reminded = step(due, { type: "askReminderDue" }, makeCtx({ now: NOW }));
    expect(reminded.effects.find((effect) => effect.type === "notify")).toMatchObject({ notification: expected });
    expect("cause" in (reminded.effects.find((effect) => effect.type === "notify") as { notification: object }).notification).toBe(cause !== undefined);
  });

  it("names the failed baton's own cause when a later baton hits a rate limit", () => {
    const hop1: Baton = {
      threadId: "baton-1", watchedTurnId: "turn-1", attemptN: 1,
      harnessId: "claude-code", modelId: "claude-opus-5-5", pool: "claude-code", startedAt: NOW - 300_000,
    };
    const running = makeRun("running", { batons: [makeRun("running").batons[0]!, hop1], usedSteps: ["step-claude"] });
    const asked = step(running, {
      type: "batonFailed", threadId: "baton-1", turnId: "turn-1", observedAt: NOW,
      classification: { kind: "rateLimit", rule: "external-log-rate" },
    }, makeCtx());
    expect(asked.effects.find((effect) => effect.type === "notify")).toMatchObject({
      notification: { kind: "asking", harnessName: "claude-code", cause: "rateLimit" },
    });
  });

  it("formats parent mailbox messages for asking and declined", () => {
    const childAsking = makeRun("asking", { parentThreadId: "parent-1" });
    expect(parentMessage(childAsking, "zh")).toContain("codex://threads/origin");
    expect(parentMessage(childAsking, "zh")).toContain("等待用户确认");
    expect(parentMessage(childAsking, "en")).toContain("codex://threads/origin");
    expect(parentMessage(childAsking, "en")).toContain("waiting for your confirmation");

    const childDeclined = makeRun("stopped", { parentThreadId: "parent-1", noteCode: "declined", note: RUN_NOTE_MESSAGES.declined });
    expect(parentMessage(childDeclined, "zh")).toContain("你选择了不接力");
    expect(parentMessage(childDeclined, "en")).toContain("You chose not to relay.");
  });
});
