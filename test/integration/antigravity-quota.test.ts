import { afterEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_QUOTA_RULE } from "../../src/core/classify.js";
import type { Chain } from "../../src/core/model.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { eventually, fixture } from "./fixture.js";
import type { Fixture } from "./fixture.js";

const AGY_QUOTA = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 42m31s.";
const RESET_DURATION_MS = (42 * 60 + 31) * 1_000;

const overnightChain: Chain = {
  id: "default",
  name: "Overnight chain",
  whenExhausted: "wait",
  steps: [
    { id: "step-claude", harnessId: "claude-code", enabled: true },
    { id: "step-agy", harnessId: "antigravity", enabled: true },
    { id: "step-deepseek", harnessId: "deepseek-harness", enabled: true },
    { id: "step-codex", harnessId: "codex", enabled: true },
  ],
};

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function startClaudeToAntigravity(f: Fixture) {
  await f.seed({ chains: [overnightChain] });
  f.host.add("claude-origin", { harnessId: "claude-code", task: "Run the overnight suite." });
  await f.launch();
  await f.clock.advance(2_000);
  const failed = f.host.status("claude-origin", "failed", "External Harness failed during execution", "Claude progress");
  f.host.logEntries.set("claude-origin", {
    harnessId: "claude-code",
    threadId: "claude-origin",
    turnId: failed.view.turn!.turnId,
    code: "quotaExhausted",
  });
  await f.clock.advance(20_000);
  await eventually(() => expect(f.run("claude-origin")?.state).toBe("grace"));
  await f.clock.advance(25_000);
  await eventually(() => expect(f.run("claude-origin")?.state).toBe("running"));
  const run = f.run("claude-origin")!;
  expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["antigravity"]);
  expect(run.batons.at(-1)?.harnessId).toBe("antigravity");
  return run.batons.at(-1)!;
}

describe("Antigravity quota recognition", () => {
  it("hands off from Antigravity to DeepSeek when Antigravity completes with a 429 reply, marking the pool with reset time", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const agyBaton = await startClaudeToAntigravity(f);
    const writesBefore = f.observedWrites.length;

    f.host.complete(agyBaton.threadId, AGY_QUOTA, { progress: "Antigravity intermediate progress" });
    await f.clock.advance(45_000);
    await eventually(() => expect(f.host.requests).toHaveLength(2));

    const run = f.run("claude-origin")!;
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["antigravity", "deepseek-harness"]);
    expect(run.state).toBe("running");
    expect(run.batons[1]).toMatchObject({
      threadId: agyBaton.threadId,
      harnessId: "antigravity",
      outcome: "quota",
      failureRule: ANTIGRAVITY_QUOTA_RULE,
    });
    expect(run.batons[2]).toMatchObject({ harnessId: "deepseek-harness" });
    expect(f.observedWrites.slice(writesBefore).some(({ runs }) =>
      runs.some(({ id, state }) => id === run.id && state === "packing"))).toBe(true);

    const endedAt = run.batons[1]!.endedAt!;
    expect(f.latest.pools.antigravity).toMatchObject({
      tries: 1,
      exhaustedAt: endedAt,
      retryAt: endedAt + RESET_DURATION_MS,
    });
    expect(f.latest.handled[`${agyBaton.threadId}:${agyBaton.watchedTurnId}`]).toBeDefined();
    expect(f.host.logReads).not.toContain(agyBaton.threadId);
  });

  it("also detects an Antigravity baton 429 completion via readThreadMessages when view:result lacks text", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const agyBaton = await startClaudeToAntigravity(f);

    // Simulate a baton whose watched turn 1 completed with 429 while result text is unavailable in view:result.
    f.host.complete(agyBaton.threadId, AGY_QUOTA, { unavailableResult: true });
    await f.clock.advance(45_000);
    await eventually(() => expect(f.host.requests).toHaveLength(2));

    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["antigravity", "deepseek-harness"]);
    const run = f.run("claude-origin")!;
    expect(run.batons[1]).toMatchObject({ outcome: "quota", failureRule: ANTIGRAVITY_QUOTA_RULE });
    expect(f.latest.pools.antigravity?.retryAt).toBe(run.batons[1]!.endedAt! + RESET_DURATION_MS);
  });

  it("also detects an Antigravity baton 429 completion when a second turn has already started", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const agyBaton = await startClaudeToAntigravity(f);
    const thread = f.host.threads.get(agyBaton.threadId)!;
    thread.view = {
      ...thread.view,
      status: "running",
      turn: { turnId: "later-turn", status: "running" },
      result: { availability: "pending" },
    };
    f.host.onMessages = (id, range) => {
      if (id !== agyBaton.threadId) return f.host.messages(id);
      const base = f.host.messages(id);
      return {
        ...base,
        totalTurns: 2,
        from: range?.from ?? 1,
        to: range?.to ?? 1,
        turns: [{
          turnId: agyBaton.watchedTurnId,
          turnNumber: 1,
          status: "completed",
          messages: [
            { id: "u1", role: "user", text: thread.task },
            { id: "a1", role: "agent", phase: "final", text: AGY_QUOTA },
          ],
        }],
      };
    };

    await f.clock.advance(45_000);
    await eventually(() => expect(f.host.requests).toHaveLength(2));

    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["antigravity", "deepseek-harness"]);
    const run = f.run("claude-origin")!;
    expect(run.batons[1]).toMatchObject({ outcome: "quota", failureRule: ANTIGRAVITY_QUOTA_RULE });
    expect(f.latest.pools.antigravity?.retryAt).toBe(run.batons[1]!.endedAt! + RESET_DURATION_MS);
  });

  it("marks the relay done when an Antigravity baton completes normally", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const agyBaton = await startClaudeToAntigravity(f);

    f.host.complete(agyBaton.threadId, "All checks passed and changes are verified.");
    await f.clock.advance(30_000);
    await eventually(() => expect(f.run("claude-origin")?.state).toBe("done"));

    const run = f.run("claude-origin")!;
    expect(run.noteCode).toBe("completed");
    expect(run.batons[1]).toMatchObject({ threadId: agyBaton.threadId, outcome: "completed" });
    expect(f.latest.pools.antigravity).toBeUndefined();
    expect(f.host.requests).toHaveLength(1);
  });

  it("starts a relay run and hands off when an Antigravity origin completes with a 429 reply", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    await f.seed({ chains: [overnightChain] });
    f.host.add("agy-origin", { harnessId: "antigravity", task: "Continue the Antigravity origin task." });
    await f.launch();
    await f.clock.advance(2_000);
    expect(f.host.resultReads).toContain("agy-origin");

    f.host.complete("agy-origin", AGY_QUOTA, { progress: "Origin work before 429" });
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("agy-origin")?.state).toBe("grace"));

    const graceRun = f.run("agy-origin")!;
    expect(graceRun.batons[0]).toMatchObject({
      threadId: "agy-origin",
      harnessId: "antigravity",
      outcome: "quota",
      failureRule: ANTIGRAVITY_QUOTA_RULE,
    });
    expect(f.latest.pools.antigravity).toMatchObject({
      tries: 1,
      exhaustedAt: graceRun.batons[0]!.endedAt!,
      retryAt: graceRun.batons[0]!.endedAt! + RESET_DURATION_MS,
    });

    // Advance past grace: origin review must treat the completed rule-0 turn as still matching and hand off.
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("agy-origin")?.state).toBe("running"));
    // W9 (§6.4): the ring starts after the origin's own step (Antigravity), so DeepSeek comes first.
    // This used to be "claude-code", the first step of the chain.
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["deepseek-harness"]);
    expect(f.host.requests[0]!.task).toContain("Continue the Antigravity origin task.");
  });

  it("I21: the settings-page preview for a running Antigravity thread names the step the relay then takes", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    await f.seed({ chains: [overnightChain] });
    f.host.add("agy-preview", { harnessId: "antigravity", task: "Preview the next step." });
    await f.launch();
    await f.clock.advance(2_000);
    const listed = (await f.ok(RPC.stateGet)).watching.threads.find(({ threadId }) => threadId === "agy-preview");
    // User report 2026-12-05: after Antigravity the chain continues with DeepSeek, not back at step 1.
    expect(listed?.next).toEqual({ kind: "step", harnessId: "deepseek-harness" });

    f.host.complete("agy-preview", AGY_QUOTA);
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("agy-preview")?.state).toBe("grace"));
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("agy-preview")?.state).toBe("running"));
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["deepseek-harness"]);
  });

  it("stops an Antigravity rule-0 origin run during grace if the user starts a new turn on the origin", async () => {
    const f = h = await fixture({ settings: { readHostLog: true, graceMs: 60_000 } });
    await f.seed({ chains: [overnightChain] });
    f.host.add("agy-origin-continue", { harnessId: "antigravity", task: "Origin task" });
    await f.launch();
    await f.clock.advance(2_000);

    f.host.complete("agy-origin-continue", AGY_QUOTA);
    await f.clock.advance(20_000);
    await eventually(() => expect(f.run("agy-origin-continue")?.state).toBe("grace"));

    const thread = f.host.threads.get("agy-origin-continue")!;
    thread.view = {
      ...thread.view,
      status: "running",
      turn: { turnId: "turn-2", status: "running" },
      result: { availability: "pending" },
    };
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("agy-origin-continue")).toMatchObject({
      state: "stopped",
      noteCode: "originContinued",
    }));
    expect(f.host.requests).toHaveLength(0);
  });
});
