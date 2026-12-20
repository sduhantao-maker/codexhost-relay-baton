import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_QUOTA_RULE } from "../../src/core/classify.js";
import { MAX_PERSISTED_ID_CHARS, THREAD_READ_LOST_AFTER_MS } from "../../src/core/limits.js";
import type { Chain } from "../../src/core/model.js";
import { eventually, fixture, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";

const AGY_QUOTA = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 42m31s.";
const OLD_TURN_ID = "turn-old-1";
const NEW_TURN_ID = "turn-new-2";

const relayChain: Chain = {
  id: "default",
  name: "W15 chain",
  whenExhausted: "wait",
  steps: [
    { id: "step-agy", harnessId: "antigravity", enabled: true },
    { id: "step-claude", harnessId: "claude-code", enabled: true },
    { id: "step-codex", harnessId: "codex", enabled: true },
  ],
};

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function startRunningBaton(
  f: Fixture,
  options: { firstStep?: "antigravity" | "claude-code"; initialTurnId?: string } = {},
) {
  const firstStep = options.firstStep ?? "antigravity";
  const chain: Chain = firstStep === "antigravity"
    ? relayChain
    : {
      ...relayChain,
      steps: [
        { id: "step-claude", harnessId: "claude-code", enabled: true },
        { id: "step-deepseek", harnessId: "deepseek-harness", enabled: true },
        { id: "step-codex", harnessId: "codex", enabled: true },
      ],
    };
  await f.seed({ chains: [chain] });
  f.host.onStart = (request) => {
    const result = f.host.accept(request);
    if (result.outcome === "accepted" && f.host.requests.length === 1 && options.initialTurnId !== undefined) {
      f.host.threads.get(result.threadId)!.view.turn!.turnId = options.initialTurnId;
    }
    return result;
  };
  f.host.add("origin", { harnessId: "codex", task: "Continue the W15 synthetic task." });
  await f.launch();
  f.host.status("origin", "failed", QUOTA, "Origin progress");
  await f.active.reportFailure(f.host.failure("origin"));
  await f.clock.advance(25_000);
  await eventually(() => expect(f.run("origin")?.state).toBe("running"));
  const run = f.run("origin")!;
  return run.batons.at(-1)!;
}

async function readBackendLog(f: Fixture): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(f.dataDir, "backend.log"), "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("W15 baton turn ID reanchoring (D19, §9.4)", () => {
  it("reanchors to turn 1 when the host renumbers it after confirmation, logs prefixes only, and completes normally", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });
    expect(baton.watchedTurnId).toBe(OLD_TURN_ID);
    const stateSinceBefore = f.run("origin")!.stateSince;

    // Host replaces turn 1's ID while the baton keeps running.
    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;

    // Stay running well past the 10-minute unreadable limit: must stay running, never batonUnreadable.
    await f.clock.advance(THREAD_READ_LOST_AFTER_MS + 60_000);
    const running = f.run("origin")!;
    expect(running.state).toBe("running");
    expect(running.stateSince).toBe(stateSinceBefore);
    expect(running.batons.at(-1)?.watchedTurnId).toBe(NEW_TURN_ID);

    // Persisted on disk with the new turn ID.
    const onDisk = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8"));
    expect(onDisk.runs[0].batons[1].watchedTurnId).toBe(NEW_TURN_ID);

    // Log writes one line with task name and 8-char prefixes only, no full IDs.
    const logPath = path.join(f.dataDir, "backend.log");
    await eventually(() => expect(statSync(logPath, { throwIfNoEntry: false })?.size).toBeGreaterThan(0));
    const entries = await readBackendLog(f);
    const reanchorLogs = entries.filter((entry) => entry.taskName === "batonTurnReanchored");
    expect(reanchorLogs).toEqual([{
      taskName: "batonTurnReanchored",
      threadPrefix: baton.threadId.slice(0, 8),
      oldTurnPrefix: OLD_TURN_ID.slice(0, 8),
      newTurnPrefix: NEW_TURN_ID.slice(0, 8),
    }]);
    const rawLog = await readFile(logPath, "utf8");
    expect(rawLog).not.toContain(OLD_TURN_ID);
    expect(rawLog).not.toContain(NEW_TURN_ID);

    // Turn 1 completes under the new ID -> process finishes cleanly.
    f.host.complete(baton.threadId, "All requested changes are done.");
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin")?.state).toBe("done"));
    expect(f.run("origin")).toMatchObject({
      state: "done",
      noteCode: "completed",
      hold: false,
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: NEW_TURN_ID, outcome: "completed" }),
      ],
    });
  });

  it("reanchors to turn 1 and completes even when a second turn has already started", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });
    const thread = f.host.threads.get(baton.threadId)!;

    // Host renumbered turn 1, turn 1 completed, and the user already started turn 2.
    thread.view = {
      ...thread.view,
      status: "running",
      turn: { turnId: "later-turn-2", status: "running" },
      result: { availability: "pending" },
    };
    f.host.onMessages = (id, range) => {
      if (id !== baton.threadId) return f.host.messages(id);
      const base = f.host.messages(id);
      return {
        ...base,
        totalTurns: 2,
        from: range?.from ?? 1,
        to: range?.to ?? 1,
        turns: [{
          turnId: NEW_TURN_ID,
          turnNumber: 1,
          status: "completed",
          messages: [
            { id: "u1", role: "user", text: thread.task },
            { id: "a1", role: "agent", phase: "final", text: "Turn 1 completed normally." },
          ],
        }],
      };
    };

    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin")?.state).toBe("done"));
    expect(f.run("origin")?.batons.at(-1)).toMatchObject({
      threadId: baton.threadId,
      watchedTurnId: NEW_TURN_ID,
      outcome: "completed",
    });
  });

  it("relays to the next baton when turn 1 is renumbered and fails with Antigravity quota (429)", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });

    // Host renumbers turn 1 and turn 1 ends with Antigravity 429 before the next poll.
    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;
    f.host.complete(baton.threadId, AGY_QUOTA, { progress: "Antigravity progress before quota" });

    await f.clock.advance(45_000);
    await eventually(() => expect(f.host.requests).toHaveLength(2));
    const run = f.run("origin")!;
    expect(run.state).toBe("running");
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["antigravity", "claude-code"]);
    expect(run.batons[1]).toMatchObject({
      threadId: baton.threadId,
      watchedTurnId: NEW_TURN_ID,
      outcome: "quota",
      failureRule: ANTIGRAVITY_QUOTA_RULE,
    });
    expect(run.batons[2]).toMatchObject({ harnessId: "claude-code" });
    expect(f.latest.handled[`${baton.threadId}:${NEW_TURN_ID}`]).toBeDefined();
    expect(f.latest.pools.antigravity?.tries).toBe(1);
  });

  it("relays to the next baton when turn 1 is renumbered and fails with external-log quota", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "claude-code", initialTurnId: OLD_TURN_ID });

    // Host renumbers turn 1 and fails it with quotaExhausted in the host log under the new turn ID.
    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;
    f.host.status(baton.threadId, "failed", "External Harness failed during execution", "Claude progress");
    f.host.logEntries.set(baton.threadId, {
      harnessId: "claude-code",
      threadId: baton.threadId,
      turnId: NEW_TURN_ID,
      code: "quotaExhausted",
    });

    await f.clock.advance(45_000);
    await eventually(() => expect(f.host.requests).toHaveLength(2));
    const run = f.run("origin")!;
    expect(run.state).toBe("running");
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["claude-code", "deepseek-harness"]);
    expect(run.batons[1]).toMatchObject({
      threadId: baton.threadId,
      watchedTurnId: NEW_TURN_ID,
      outcome: "quota",
    });
    expect(run.batons[2]).toMatchObject({ harnessId: "deepseek-harness" });
    expect(f.latest.handled[`${baton.threadId}:${NEW_TURN_ID}`]).toBeDefined();
    expect(f.latest.pools["claude-code"]?.tries).toBe(1);
  });

  it("persists the reanchored turn ID across a backend restart and keeps watching it", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });

    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin")?.batons.at(-1)?.watchedTurnId).toBe(NEW_TURN_ID));

    // Restart backend: must load the new turn ID from disk and watch it without re-logging reanchor.
    await f.launch();
    expect(f.run("origin")).toMatchObject({
      state: "running",
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: NEW_TURN_ID }),
      ],
    });
    await f.clock.advance(25_000);
    expect(f.run("origin")?.state).toBe("running");

    f.host.complete(baton.threadId, "Finished after restart.");
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin")?.state).toBe("done"));
    expect(f.run("origin")).toMatchObject({
      state: "done",
      noteCode: "completed",
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: NEW_TURN_ID, outcome: "completed" }),
      ],
    });
    const reanchorLogs = (await readBackendLog(f)).filter((entry) => entry.taskName === "batonTurnReanchored");
    expect(reanchorLogs).toHaveLength(1);
  });

  it("clears prior unreadable timing when a readable turn 1 is reanchored instead of extending the 10-minute clock", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });

    // Real read failures for 8 minutes.
    f.host.quarantined.add(baton.threadId);
    await f.clock.advance(8 * 60_000);
    expect(f.run("origin")?.state).toBe("running");

    // Host becomes readable again, with turn 1 renumbered.
    f.host.quarantined.delete(baton.threadId);
    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;
    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin")?.batons.at(-1)?.watchedTurnId).toBe(NEW_TURN_ID));

    // Another 3 minutes of real read failure (11 minutes after the first error, only 3 minutes of new outage): must still be running.
    f.host.quarantined.add(baton.threadId);
    await f.clock.advance(3 * 60_000);
    expect(f.run("origin")?.state).toBe("running");

    // After a full fresh 10 minutes of real read failure, batonUnreadable triggers as usual.
    await f.clock.advance(8 * 60_000);
    await eventually(() => expect(f.run("origin")).toMatchObject({
      state: "needsUser",
      hold: true,
      noteCode: "batonUnreadable",
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: NEW_TURN_ID, outcome: "lost" }),
      ],
    }));
  });

  it("still marks batonUnreadable after 10 minutes of genuine read failures", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });

    f.host.quarantined.add(baton.threadId);
    await f.clock.advance(THREAD_READ_LOST_AFTER_MS - 30_000);
    expect(f.run("origin")?.state).toBe("running");

    await f.clock.advance(60_000);
    await eventually(() => expect(f.run("origin")).toMatchObject({
      state: "needsUser",
      hold: true,
      noteCode: "batonUnreadable",
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: OLD_TURN_ID, outcome: "lost" }),
      ],
    }));
  });

  it("still counts toward batonUnreadable when the session is readable but has no turns at all", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });
    const thread = f.host.threads.get(baton.threadId)!;
    thread.hasFirstTurn = false;
    thread.view = { ...thread.view, turn: null };

    await f.clock.advance(THREAD_READ_LOST_AFTER_MS - 30_000);
    expect(f.run("origin")?.state).toBe("running");

    await f.clock.advance(60_000);
    await eventually(() => expect(f.run("origin")).toMatchObject({
      state: "needsUser",
      hold: true,
      noteCode: "batonUnreadable",
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: OLD_TURN_ID, outcome: "lost" }),
      ],
    }));
  });

  it.each([
    ["null turn ID", null],
    ["invalid overlong turn ID", "x".repeat(MAX_PERSISTED_ID_CHARS + 1)],
  ] as const)("still counts toward batonUnreadable when turn 1 has a %s", async (_label, badTurnId) => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });
    const thread = f.host.threads.get(baton.threadId)!;
    thread.view = { ...thread.view, turn: null };
    f.host.onMessages = (id) => {
      const view = f.host.messages(id);
      if (id !== baton.threadId) return view;
      return {
        ...view,
        totalTurns: 1,
        from: 1,
        to: 1,
        turns: [{
          turnId: badTurnId,
          turnNumber: 1,
          status: "running",
          messages: [{ id: "u1", role: "user", text: thread.task }],
        }],
      };
    };

    await f.clock.advance(THREAD_READ_LOST_AFTER_MS + 30_000);
    await eventually(() => expect(f.run("origin")).toMatchObject({
      state: "needsUser",
      hold: true,
      noteCode: "batonUnreadable",
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: OLD_TURN_ID, outcome: "lost" }),
      ],
    }));
  });

  it("handles interruption on a reanchored turn 1 normally", async () => {
    const f = h = await fixture({ settings: { readHostLog: true } });
    const baton = await startRunningBaton(f, { firstStep: "antigravity", initialTurnId: OLD_TURN_ID });

    f.host.threads.get(baton.threadId)!.view.turn!.turnId = NEW_TURN_ID;
    f.host.status(baton.threadId, "interrupted");

    await f.clock.advance(25_000);
    await eventually(() => expect(f.run("origin")?.state).toBe("stopped"));
    expect(f.run("origin")).toMatchObject({
      state: "stopped",
      noteCode: "batonInterrupted",
      hold: false,
      batons: [
        expect.objectContaining({ threadId: "origin" }),
        expect.objectContaining({ threadId: baton.threadId, watchedTurnId: NEW_TURN_ID, outcome: "interrupted" }),
      ],
    });
  });
});
