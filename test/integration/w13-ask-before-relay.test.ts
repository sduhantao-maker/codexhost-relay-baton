import { afterEach, describe, expect, it } from "vitest";
import { ASK_REMINDER_INTERVAL_MS } from "../../src/core/limits.js";
import type { Chain } from "../../src/core/model.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { fixture, NOW } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, MEMBER, memberFixture } from "./g2-fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const threeStepChain: Chain = {
  id: "default",
  name: "Main Chain",
  whenExhausted: "wait",
  steps: [
    { id: "step-claude", harnessId: "claude-code", modelId: "claude-opus-5-5", thinkingOptionId: "max", enabled: true },
    { id: "step-codex", harnessId: "codex", modelId: "gpt-6.2-sol", thinkingOptionId: "ultra", enabled: true },
    { id: "step-deepseek", harnessId: "deepseek-harness", modelId: "deepseek-v4-pro", enabled: true },
    { id: "step-off", harnessId: "pi", enabled: false },
  ],
};

async function failThread(f: Fixture, id = "origin", harnessId = "codex", title = "Secret task alpha") {
  f.host.add(id, { harnessId, title });
  f.host.status(id, "failed");
  await f.active.reportFailure(f.host.failure(id));
}

describe("W13 askBeforeRelay integration", () => {
  it("defaults askBeforeRelay to false, validates updates, and persists across restart", async () => {
    const f = h = await fixture();
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    const first = await f.ok(RPC.stateGet);
    expect(first.settings.askBeforeRelay).toBe(false);

    expect(await f.rpc(RPC.settingsUpdate, { patch: { askBeforeRelay: "yes" as never }, expectSettingsRevision: first.settingsRevision }))
      .toMatchObject({ error: { code: "INVALID" } });

    const updated = await f.ok(RPC.settingsUpdate, { patch: { askBeforeRelay: true }, expectSettingsRevision: first.settingsRevision });
    expect(updated.settings.askBeforeRelay).toBe(true);

    await f.launch();
    expect((await f.ok(RPC.stateGet)).settings.askBeforeRelay).toBe(true);
  });

  it("keeps existing automatic grace behavior when askBeforeRelay is off", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: false } });
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    await failThread(f);
    expect(f.run("origin")?.state).toBe("grace");
    await f.clock.advance(15_000);
    expect(f.run("origin")?.state).toBe("running");
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]?.harnessId).toBe("deepseek-harness");
  });

  it("enters asking, sends initial + 10-minute reminders without title, survives restart, and relays on chosen step", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    await failThread(f, "origin", "codex", "Top secret title xyz");

    const snap = await f.ok(RPC.stateGet);
    const runSummary = snap.runs.find((r) => r.originThreadId === "origin")!;
    expect(runSummary.state).toBe("asking");
    expect(runSummary.asking).toMatchObject({
      plannedStepId: "step-deepseek",
      options: [
        { stepId: "step-claude", harnessId: "claude-code", modelId: "claude-opus-5-5", thinkingOptionId: "max", available: true },
        { stepId: "step-codex", harnessId: "codex", available: false },
        { stepId: "step-deepseek", harnessId: "deepseek-harness", modelId: "deepseek-v4-pro", available: true },
      ],
    });
    expect(runSummary.asking?.options.find((o) => o.stepId === "step-codex")?.retryAt).toBeGreaterThan(NOW);
    expect(runSummary.asking?.options.some((o) => o.stepId === "step-off")).toBe(false);
    expect(f.host.requests).toHaveLength(0);

    // Initial notification has no conversation title (I17).
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toMatchObject({ kind: "asking", harnessName: "codex", nextHarnessName: "DeepSeek Harness" });
    expect(JSON.stringify(f.notices)).not.toContain("Top secret title xyz");

    // 9m59s: no reminder yet; 10m00s: first reminder fires.
    await f.clock.advance(ASK_REMINDER_INTERVAL_MS - 1);
    expect(f.notices).toHaveLength(1);
    await f.clock.advance(1);
    expect(f.notices).toHaveLength(2);
    expect(f.host.requests).toHaveLength(0);

    // Restart after 4 minutes: stays in asking, no immediate duplicate notification, next reminder at +6 min.
    await f.clock.advance(4 * 60_000);
    await f.launch();
    expect(f.run("origin")?.state).toBe("asking");
    expect(f.notices).toHaveLength(2);
    await f.clock.advance(6 * 60_000 - 1);
    expect(f.notices).toHaveLength(2);
    await f.clock.advance(1);
    expect(f.notices).toHaveLength(3);

    // Turning askBeforeRelay off does NOT auto-start the already-asking run.
    const beforeOff = await f.ok(RPC.stateGet);
    await f.ok(RPC.settingsUpdate, { patch: { askBeforeRelay: false }, expectSettingsRevision: beforeOff.settingsRevision });
    await f.clock.advance(30_000);
    expect(f.run("origin")?.state).toBe("asking");
    expect(f.host.requests).toHaveLength(0);

    // Turn askBeforeRelay back on, then choose Claude instead of planned DeepSeek.
    const beforeOn = await f.ok(RPC.stateGet);
    await f.ok(RPC.settingsUpdate, { patch: { askBeforeRelay: true }, expectSettingsRevision: beforeOn.settingsRevision });
    const answered = await f.ok(RPC.runsAnswer, { runId: runSummary.id, choice: { kind: "step", stepId: "step-claude" } });
    expect(answered.state).toBe("packing");

    await f.clock.advance(15_000);
    expect(f.run("origin")?.state).toBe("running");
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "claude-code", model: { id: "claude-opus-5-5" }, thinkingOptionId: "max" });
    expect(f.run("origin")?.usedSteps).toEqual(["step-claude"]);

    // Second hop: Claude runs out of quota -> asks again before starting DeepSeek!
    const hop1Thread = f.run("origin")!.batons[1]!.threadId;
    f.host.status(hop1Thread, "failed", "Claude Code usage limit reached");
    await f.clock.advance(25_000);
    expect(f.run("origin")?.state).toBe("asking");
    expect(f.host.requests).toHaveLength(1);

    const hop2Snap = (await f.ok(RPC.stateGet)).runs.find((r) => r.id === runSummary.id)!;
    expect(hop2Snap.asking?.plannedStepId).toBe("step-deepseek");
    expect(hop2Snap.asking?.options.find((o) => o.stepId === "step-claude")?.available).toBe(false);

    // Confirm plan for hop 2 -> starts DeepSeek!
    await f.ok(RPC.runsAnswer, { runId: runSummary.id, choice: { kind: "plan" } });
    await f.clock.advance(15_000);
    expect(f.run("origin")?.state).toBe("running");
    expect(f.host.requests).toHaveLength(2);
    expect(f.host.requests[1]?.harnessId).toBe("deepseek-harness");
  });

  it("validates runs.answer parameters and returns CONFLICT when the step is gone or the run is not asking", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    await failThread(f);
    const runId = f.run("origin")!.id;

    // Invalid params
    expect(await f.rpc(RPC.runsAnswer, { runId: "", choice: { kind: "plan" } })).toMatchObject({ error: { code: "INVALID" } });
    expect(await f.rpc(RPC.runsAnswer, { runId, choice: { kind: "step" } as never })).toMatchObject({ error: { code: "INVALID" } });
    expect(await f.rpc(RPC.runsAnswer, { runId, choice: { kind: "plan", extra: 1 } as never })).toMatchObject({ error: { code: "INVALID" } });
    expect(await f.rpc(RPC.runsAnswer, { runId: "missing", choice: { kind: "plan" } })).toMatchObject({ error: { code: "NOT_FOUND" } });

    // A disabled step and a nonexistent step -> CONFLICT. (W22 part C, D27: a step whose pool is out is a choice with a reminder now.)
    expect(await f.rpc(RPC.runsAnswer, { runId, choice: { kind: "step", stepId: "step-off" } })).toMatchObject({ error: { code: "CONFLICT" } });
    expect(await f.rpc(RPC.runsAnswer, { runId, choice: { kind: "step", stepId: "step-gone" } })).toMatchObject({ error: { code: "CONFLICT" } });

    // Decline stops the run cleanly with noteCode declined, and answering again returns CONFLICT
    const declined = await f.ok(RPC.runsAnswer, { runId, choice: { kind: "decline" } });
    expect(declined).toMatchObject({ state: "stopped", noteCode: "declined", note: "You chose not to relay." });
    expect(await f.rpc(RPC.runsAnswer, { runId, choice: { kind: "plan" } })).toMatchObject({ error: { code: "CONFLICT" } });
    expect(f.host.requests).toHaveLength(0);
  });

  it("handles group chat members with askBeforeRelay: asks first, swaps seat to chosen step", async () => {
    const f = h = await memberFixture({ settings: { askBeforeRelay: true } }, {}, { chains: [threeStepChain] });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));

    const run = f.run(MEMBER.thread)!;
    expect(run.state).toBe("asking");
    expect(run.group).toMatchObject({ roomTitle: "Design", displayName: "Frontend" });
    expect(f.host.requests).toHaveLength(0);
    expect(f.host.rebinds).toHaveLength(0);

    // User picks Claude instead of planned DeepSeek
    await f.ok(RPC.runsAnswer, { runId: run.id, choice: { kind: "step", stepId: "step-claude" } });
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]?.harnessId).toBe("claude-code");
    expect(f.host.rebinds).toHaveLength(1);
    expect(f.host.groupNotices).toHaveLength(1);
  });

  it("handles child conversations with askBeforeRelay: notifies parent once on entry and again on decline or completion", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true, relayChildren: true } });
    await f.seed({ chains: [threeStepChain] });
    f.host.add("parent", { harnessId: "claude-code" });
    f.host.add("child", { harnessId: "codex" });
    f.host.children.set("parent", ["child"]);
    await f.launch();
    await f.clock.advance(25_000);

    f.host.status("child", "failed");
    const childFailure = f.host.failure("child");
    if (childFailure.source !== "ordinary") throw new Error("Expected ordinary failure");
    await f.active.reportFailure({ ...childFailure, topLevel: false });
    await f.clock.advance(1_000);

    const run = f.run("child")!;
    expect(run.state).toBe("asking");
    expect(run.parentThreadId).toBe("parent");
    expect(f.host.mailbox).toHaveLength(1);
    expect(f.host.mailbox[0]?.threadId).toBe("parent");

    // Pick Claude -> delegate start carries parentThreadId
    await f.ok(RPC.runsAnswer, { runId: run.id, choice: { kind: "step", stepId: "step-claude" } });
    await f.clock.advance(15_000);
    expect(f.run("child")?.state).toBe("running");
    expect(f.host.requests[0]?.parentThreadId).toBe("parent");

    // Hop 1 fails quota -> enters asking again -> parent does NOT get a duplicate start message!
    const hop1 = f.run("child")!.batons[1]!.threadId;
    f.host.status(hop1, "failed", "Claude Code usage limit reached");
    await f.clock.advance(25_000);
    expect(f.run("child")?.state).toBe("asking");
    expect(f.host.mailbox).toHaveLength(1);

    // Decline on hop 2 -> parent gets the stop message with declined reason
    await f.ok(RPC.runsAnswer, { runId: run.id, choice: { kind: "decline" } });
    await f.clock.advance(1_000);
    expect(f.host.mailbox).toHaveLength(2);
    expect(f.host.mailbox[1]?.message).toContain("You chose not to relay.");
  });

  it("supports dev.simulateFailure entering asking and declining without starting a session", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [threeStepChain] });
    f.host.add("sim-origin", { harnessId: "codex" });
    f.host.complete("sim-origin", "Done turn 1");
    await f.launch();
    await f.clock.advance(25_000);

    const { runId } = await f.ok(RPC.devSimulateFailure, { threadId: "sim-origin" });
    expect(f.run("sim-origin")?.state).toBe("asking");
    expect(f.host.requests).toHaveLength(0);

    const declined = await f.ok(RPC.runsAnswer, { runId, choice: { kind: "decline" } });
    expect(declined).toMatchObject({ state: "stopped", noteCode: "declined" });
    expect(f.host.requests).toHaveLength(0);
  });

  it("stops an asking run when origin continues, master switch turns off, or origin is excluded, and needsUser when unreadable", async () => {
    // 1. Origin continues
    let f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    await failThread(f, "origin-cont");
    expect(f.run("origin-cont")?.state).toBe("asking");
    f.host.threads.get("origin-cont")!.view.turn = { turnId: "turn-new", status: "running" };
    f.host.threads.get("origin-cont")!.view.status = "running";
    await f.clock.advance(25_000);
    expect(f.run("origin-cont")).toMatchObject({ state: "stopped", noteCode: "originContinued" });
    await f.cleanup();

    // 2. Master switch turned off
    f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    await failThread(f, "origin-off");
    expect(f.run("origin-off")?.state).toBe("asking");
    const snapOff = await f.ok(RPC.stateGet);
    await f.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: snapOff.settingsRevision });
    expect(f.run("origin-off")).toMatchObject({ state: "stopped", noteCode: "disabled", sendRevoked: true });
    await f.cleanup();

    // 3. Excluded
    f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    await failThread(f, "origin-ex");
    expect(f.run("origin-ex")?.state).toBe("asking");
    const snapEx = await f.ok(RPC.stateGet);
    await f.ok(RPC.threadsExclude, { threadId: "origin-ex", excluded: true, expectSettingsRevision: snapEx.settingsRevision });
    expect(f.run("origin-ex")).toMatchObject({ state: "stopped", noteCode: "excluded", sendRevoked: true });
    await f.cleanup();

    // 4. Origin unreadable for 10 minutes
    f = h = await fixture({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [threeStepChain] });
    await f.launch();
    await failThread(f, "origin-lost");
    expect(f.run("origin-lost")?.state).toBe("asking");
    f.host.quarantined.add("origin-lost");
    await f.clock.advance(11 * 60_000);
    expect(f.run("origin-lost")).toMatchObject({ state: "needsUser", noteCode: "originUnreadable" });
  });
});
