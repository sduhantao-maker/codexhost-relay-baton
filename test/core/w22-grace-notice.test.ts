import { describe, expect, it } from "vitest";
import { begin } from "../../src/core/machine.js";
import type { MachineContext } from "../../src/core/machine.js";
import type { Baton, PoolState, RelayRun, RunState } from "../../src/core/model.js";
import { modelLimitOf } from "../../src/core/pools.js";

// W22, the review of parts B and the answers to what was left to decide: when "ask me before relaying" is off, the notice that the relay
// goes ahead in a while says what really happened, as the one that asks does (D27, §15).
const NOW = Date.UTC(2026, 11, 16, 4, 6, 0);
const ENDED = NOW - 1_000;
const SONNET = "claude-sonnet-5-5";
const SONNET_POOL = `claude-code:${SONNET}`;
const HOURS_2 = 2 * 3_600_000;

const pool = (retryAt: number, patch: Partial<PoolState> = {}): PoolState => ({ version: 3, exhaustedAt: ENDED, retryAt, tries: 1, ...patch });

function failedRun(state: RunState, failureRule: string | undefined, patch: Partial<RelayRun> = {}): RelayRun {
  const origin: Baton = {
    threadId: "origin", watchedTurnId: "turn-0", attemptN: null, harnessId: "claude-code", pool: "claude-code",
    startedAt: NOW - 60_000, endedAt: ENDED, outcome: "quota", ...(failureRule === undefined ? {} : { failureRule }),
  };
  return {
    id: "run-grace", origin: { threadId: "origin", title: "Task", harnessId: "claude-code", failedTurnId: "turn-0" },
    cwd: "/work", cwdReal: "/work", cwdId: { dev: 1, ino: 2 },
    chain: {
      id: "default", name: "Default", whenExhausted: "wait",
      steps: [{ id: "step-claude", harnessId: "claude-code", enabled: true }, { id: "step-codex", harnessId: "codex", enabled: true }],
    },
    maxHops: 6, batons: [origin], attempts: [], cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
    state, stateSince: NOW, createdAt: NOW, updatedAt: NOW,
    ...(state === "grace" ? { graceUntil: NOW + 90_000 } : { askReminderAt: NOW + 600_000 }),
    ...patch,
  };
}

const ctx = (pools: Record<string, PoolState> = {}, askBeforeRelay = false): MachineContext => ({
  now: NOW, settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay }, pools,
  hostGeneration: "g", reconciled: true, canDequeue: true,
});

function noticeOf(run: RelayRun, context: MachineContext): Record<string, unknown> {
  const effect = begin(run, context).effects.find(({ type }) => type === "notify");
  return (effect as { notification: Record<string, unknown> }).notification;
}

const grace = (extra: Record<string, unknown> = {}) => ({
  kind: "grace", harnessName: "claude-code", nextHarnessName: "codex", graceMs: 90_000, ...extra,
});

describe("W22 review: the grace notification says why the relay goes ahead (D27, §15)", () => {
  it.each<[string, string | undefined]>([
    ["simulated", "simulated"],
    ["external-log-rate", "rateLimit"],
    ["claude-rate", "rateLimit"],
    ["claude-cooling-down", "rateLimit"],
    ["codex-usage", undefined],
    ["external-log-quota", undefined],
    ["some-future-rule", undefined],
  ])("tells the cause of rule %s: %s", (rule, cause) => {
    // The same words as the notice that asks: by the rule that judged the failure. Another rule says nothing of the cause.
    expect(noticeOf(failedRun("grace", rule), ctx())).toStrictEqual(grace(cause === undefined ? {} : { cause }));
  });

  it("says nothing of the cause when no rule is on record", () => {
    expect(noticeOf(failedRun("grace", undefined), ctx())).toStrictEqual(grace());
  });

  it("names the model and the time it comes back, when this failure marked the pool of that model", () => {
    const pools = { [SONNET_POOL]: pool(NOW + HOURS_2) };
    expect(noticeOf(failedRun("grace", "claude-cooling-down"), ctx(pools))).toStrictEqual(
      grace({ cause: "rateLimit", modelLimit: { modelId: SONNET, retryAt: NOW + HOURS_2 } }),
    );
    // A run that replaces a group member says so as before, and the cause comes with it.
    const seat = { roomId: "room-1", memberId: "member-1", roomTitle: "Design", displayName: "Frontend" };
    expect(noticeOf(failedRun("grace", "external-log-rate", { group: seat }), ctx(pools))).toStrictEqual(
      grace({ cause: "rateLimit", modelLimit: { modelId: SONNET, retryAt: NOW + HOURS_2 }, group: true }),
    );
  });

  it("leaves the model and the time out when no pool of a model was marked by this failure, or its time has come", () => {
    const rule = "external-log-rate";
    // The mark is older than this failure (another failure made it), or it is the pool of another agent, or nothing is marked.
    expect(noticeOf(failedRun("grace", rule), ctx({ [SONNET_POOL]: pool(NOW + HOURS_2, { exhaustedAt: ENDED - 3_600_000 }) }))).toStrictEqual(grace({ cause: "rateLimit" }));
    expect(noticeOf(failedRun("grace", rule), ctx({ [`codex:${SONNET}`]: pool(NOW + HOURS_2) }))).toStrictEqual(grace({ cause: "rateLimit" }));
    expect(noticeOf(failedRun("grace", rule), ctx({ "claude-code": pool(NOW + HOURS_2) }))).toStrictEqual(grace({ cause: "rateLimit" }));
    expect(noticeOf(failedRun("grace", rule), ctx())).toStrictEqual(grace({ cause: "rateLimit" }));
    // Its time has come: nothing is held back any more.
    expect(noticeOf(failedRun("grace", rule), ctx({ [SONNET_POOL]: pool(NOW) }))).toStrictEqual(grace({ cause: "rateLimit" }));
    // A mark that does not recover by itself has no time to name.
    expect(noticeOf(failedRun("grace", rule), ctx({ [SONNET_POOL]: pool(NOW + HOURS_2, { noAutoRecovery: true }) }))).toStrictEqual(grace({ cause: "rateLimit" }));
  });

  it("does not take the pool of a model for the mark of a simulated failure, which marks none", () => {
    const pools = { [SONNET_POOL]: pool(NOW + HOURS_2) };
    expect(noticeOf(failedRun("grace", "simulated"), ctx(pools))).toStrictEqual(grace({ cause: "simulated" }));
  });

  it("finds the model in one place for the card, the records page and this notice", () => {
    const baton = failedRun("grace", "claude-cooling-down").batons[0]!;
    expect(modelLimitOf(baton, { [SONNET_POOL]: pool(NOW + HOURS_2) }, NOW)).toEqual({ modelId: SONNET, retryAt: NOW + HOURS_2 });
    expect(modelLimitOf({ ...baton, pool: "other" }, { [SONNET_POOL]: pool(NOW + HOURS_2) }, NOW)).toBeUndefined();
    expect(modelLimitOf({ harnessId: "claude-code" }, { [SONNET_POOL]: pool(NOW + HOURS_2) }, NOW)).toBeUndefined();
  });

  it("keeps the notice that asks to the cause alone: the question on the screen names the model and the time", () => {
    const pools = { [SONNET_POOL]: pool(NOW + HOURS_2) };
    const asked = failedRun("asking", "claude-cooling-down");
    expect(noticeOf(asked, ctx(pools, true))).toStrictEqual({
      kind: "asking", harnessName: "claude-code", nextHarnessName: "codex", cause: "rateLimit",
    });
  });
});
