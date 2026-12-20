import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Chain, PersistedState } from "../../src/core/model.js";
import type { HostApi } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { fixture, NOW, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, MEMBER, memberFixture } from "./g2-fixture.js";
import { matchesTest7StateSchema } from "./state-schema.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  vi.restoreAllMocks();
});

const chain: Chain = {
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

/** What the host tells about the agents it lists: Claude Code has two models, Codex one, pi none. */
function describeAgents(f: Fixture): void {
  vi.spyOn(f.host as HostApi, "inspectHarness").mockImplementation(async (harnessId) => ({
    harnessId,
    inspection: {
      status: "ready",
      catalog: harnessId === "claude-code" ? {
        defaultModel: { id: "claude-opus-5-5" },
        defaultThinkingOptionId: "high",
        thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }, { id: "max", label: "Max" }],
        models: [
          { ref: { id: "claude-opus-5-5" }, label: "Opus 5.5", supportedThinkingOptionIds: ["high", "max"] },
          { ref: { id: "claude-sonnet-5-5" }, label: "Sonnet 5.5", supportedThinkingOptionIds: ["low", "high"] },
        ],
      } : harnessId === "codex" ? {
        defaultModel: { id: "gpt-6.2-sol" },
        thinkingOptions: [{ id: "ultra", label: "Ultra" }],
        models: [{ ref: { id: "gpt-6.2-sol" }, label: "GPT 6.2 Sol", supportedThinkingOptionIds: ["ultra"] }],
      } : { thinkingOptions: [], models: [] },
    },
  }));
}

async function asking(settings: { askBeforeRelay: boolean } = { askBeforeRelay: true }, pools: PersistedState["pools"] = {}) {
  const f = h = await fixture({ settings });
  await f.seed({ chains: [chain], pools, poolCounter: Object.keys(pools).length });
  describeAgents(f);
  await f.launch();
  f.host.add("origin", { harnessId: "codex", title: "Secret task alpha" });
  f.host.status("origin", "failed");
  await f.active.reportFailure(f.host.failure("origin"));
  expect(f.run("origin")?.state).toBe("asking");
  return { f, runId: f.run("origin")!.id };
}

describe("W22 part C: runs.answer with a custom choice (D27)", () => {
  it("starts the agent, model and thinking level that were chosen, as a step of this run only, used once", async () => {
    const { f, runId } = await asking();

    const answered = await f.ok(RPC.runsAnswer, {
      runId, choice: { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "low" },
    });
    expect(answered.state).toBe("packing");
    await f.clock.advance(15_000);

    expect(f.run("origin")?.state).toBe("running");
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "claude-code", model: { id: "claude-sonnet-5-5" }, thinkingOptionId: "low" });
    const run = f.run("origin")!;
    expect(run.chain.steps.at(-1)).toEqual({
      id: "custom-1", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "low", enabled: true,
    });
    expect(run.usedSteps).toEqual(["custom-1"]);
    expect(run.attempts.at(-1)).toMatchObject({ stepId: "custom-1", pool: "claude-code", outcome: "accepted" });
    // Not the user's chain: that one is as it was.
    expect(f.latest.chains).toEqual([chain]);
  });

  it("sends neither model nor thinking level when they are left at the default of the agent", async () => {
    const { f, runId } = await asking();
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "pi" } });
    await f.clock.advance(15_000);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "pi" });
    expect(f.host.requests[0]).not.toHaveProperty("model");
    expect(f.host.requests[0]).not.toHaveProperty("thinkingOptionId");
  });

  it("goes on by the chain after the custom one: the next baton is picked as before", async () => {
    const { f, runId } = await asking();
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5" } });
    await f.clock.advance(15_000);
    const hop = f.run("origin")!.batons[1]!.threadId;
    f.host.status(hop, "failed", "Claude Code usage limit reached");
    await f.clock.advance(25_000);

    expect(f.run("origin")?.state).toBe("asking");
    const snapshot = (await f.ok(RPC.stateGet)).runs.find((run) => run.id === runId)!;
    // The plan is a step of the chain, and the custom step is listed with the others, the claude pool being out now.
    expect(snapshot.asking?.plannedStepId).toBe("step-deepseek");
    expect(snapshot.asking?.options.map(({ stepId }) => stepId)).toEqual(["step-claude", "step-codex", "step-deepseek", "custom-1"]);
    expect(f.latest.chains).toEqual([chain]);
  });

  it.each<[string, unknown]>([
    ["an agent that the catalog does not have", { kind: "custom", harnessId: "nobody" }],
    ["a model the agent does not offer", { kind: "custom", harnessId: "claude-code", modelId: "claude-haiku-9" }],
    ["a thinking level the model does not offer", { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "max" }],
    ["a thinking level for an agent with no model list", { kind: "custom", harnessId: "pi", thinkingOptionId: "high" }],
    ["no agent", { kind: "custom" }],
    ["an agent that is not a string", { kind: "custom", harnessId: 5 }],
    ["an empty model", { kind: "custom", harnessId: "claude-code", modelId: "" }],
    ["a field that does not belong", { kind: "custom", harnessId: "claude-code", extra: true }],
    ["a step id with it", { kind: "custom", harnessId: "claude-code", stepId: "step-claude" }],
    ["a model that looks like a credential", { kind: "custom", harnessId: "pi", modelId: ["ch", "c_", "Q".repeat(43)].join("") }],
  ])("answers INVALID for %s, and the run goes on asking", async (_name, choice) => {
    const { f, runId } = await asking();
    expect(await f.rpc(RPC.runsAnswer, { runId, choice: choice as never })).toMatchObject({ error: { code: "INVALID" } });
    expect(f.run("origin")?.state).toBe("asking");
    expect(f.run("origin")!.chain.steps).toHaveLength(4);
    expect(f.host.requests).toHaveLength(0);
  });

  it("still answers CONFLICT when the run is not asking, and NOT_FOUND for a run that is not there", async () => {
    const { f, runId } = await asking();
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "decline" } });
    expect(await f.rpc(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "pi" } })).toMatchObject({ error: { code: "CONFLICT" } });
    expect(await f.rpc(RPC.runsAnswer, { runId: "missing", choice: { kind: "custom", harnessId: "pi" } })).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("starts a step of the chain whose pool is out, and one the host refused, when the user chooses it", async () => {
    const out = { codex: { version: 1, exhaustedAt: NOW - 1_000, retryAt: NOW + 3_600_000, tries: 1 } };
    const { f, runId } = await asking({ askBeforeRelay: true }, out);
    const options = (await f.ok(RPC.stateGet)).runs.find((run) => run.id === runId)!.asking!.options;
    expect(options.find(({ stepId }) => stepId === "step-codex")).toMatchObject({ available: false, retryAt: NOW + 3_600_000 });

    // The pool is out and the user takes the step all the same: it is started.
    expect((await f.ok(RPC.runsAnswer, { runId, choice: { kind: "step", stepId: "step-codex" } })).state).toBe("packing");
    await f.clock.advance(15_000);
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "codex", model: { id: "gpt-6.2-sol" } });
    expect(f.run("origin")?.state).toBe("running");
  });

  it("asks again when the host refuses the custom step, lists it as refused, and lets the user try it once more", async () => {
    const { f, runId } = await asking();
    f.host.onStart = async () => ({ outcome: "rejected", errorCode: "INVALID_ARGUMENT" });
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "pi" } });
    await f.clock.advance(15_000);

    expect(f.run("origin")).toMatchObject({ state: "asking", deadSteps: ["custom-1"] });
    expect(f.host.requests).toHaveLength(1);
    const listed = (await f.ok(RPC.stateGet)).runs.find((run) => run.id === runId)!.asking!.options;
    expect(listed.at(-1)).toMatchObject({ stepId: "custom-1", harnessId: "pi", available: false, rejected: true });

    f.host.onStart = async (request) => f.host.accept(request);
    expect((await f.ok(RPC.runsAnswer, { runId, choice: { kind: "step", stepId: "custom-1" } })).state).toBe("packing");
    await f.clock.advance(15_000);
    expect(f.host.requests).toHaveLength(2);
    expect(f.run("origin")).toMatchObject({ state: "running", deadSteps: [] });
  });

  it("keeps the custom step across a restart while the run is packing, and starts it", async () => {
    const { f, runId } = await asking();
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "high" } });
    expect(f.run("origin")).toMatchObject({ state: "packing", chosenStepId: "custom-1" });

    await f.launch();
    await f.clock.advance(15_000);
    expect(f.run("origin")?.state).toBe("running");
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "claude-code", model: { id: "claude-sonnet-5-5" }, thinkingOptionId: "high" });
  });

  it("replaces the seat of a group member with the custom choice like it does with a chosen step", async () => {
    const f = h = await memberFixture({ settings: { askBeforeRelay: true } }, {}, { chains: [chain] });
    // The fixture has started already: the host's description of the agents is read again.
    describeAgents(f);
    await f.ok(RPC.harnessesRefresh);
    await f.clock.advance(1_000);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    const run = f.run(MEMBER.thread)!;
    expect(run.state).toBe("asking");

    await f.ok(RPC.runsAnswer, { runId: run.id, choice: { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5" } });
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    expect(f.host.requests[0]).toMatchObject({ harnessId: "claude-code", model: { id: "claude-sonnet-5-5" } });
    expect(f.host.rebinds).toHaveLength(1);
  });

  // §16: the user may go back to 0.2.4-test.2 (c8ebfc5). Its `src/node/store.ts` has not changed since 26b3f87, and it refuses a
  // state file with a field it does not know. A custom step is a step like any other, so the file is made of the same fields.
  it("writes a state.json that the store of the version before still reads, with the custom step in it", async () => {
    const { f, runId } = await asking();
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "low" } });
    await f.clock.advance(15_000);
    const hop = f.run("origin")!.batons[1]!.threadId;
    f.host.status(hop, "failed", "Claude Code usage limit reached");
    await f.clock.advance(25_000);
    expect(f.run("origin")?.state).toBe("asking");

    const written = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8")) as PersistedState;
    expect(written.runs[0]!.chain.steps.map(({ id }) => id)).toContain("custom-1");
    expect(written.chains.flatMap((saved) => saved.steps.map(({ id }) => id))).not.toContain("custom-1");
    expect(matchesTest7StateSchema(written)).toBe(true);
    // Every step of the run has only the fields a step may have, the custom one included.
    for (const step of written.runs[0]!.chain.steps) {
      expect(Object.keys(step).every((key) => ["id", "harnessId", "modelId", "thinkingOptionId", "pool", "enabled"].includes(key))).toBe(true);
    }
  });
});

// The review of part C (fix 1): a custom step is used once. The relay does not go round to it by itself, whether it asks or not.
describe("W22 review fix 1: the relay's own choosing leaves the custom step out", () => {
  const oneStep: Chain = { id: "default", name: "Main Chain", whenExhausted: "wait", steps: [{ id: "step-codex", harnessId: "codex", enabled: true }] };

  /** A `pi` conversation fails, and the relay asks (or not, as `askBeforeRelay` says). Its chain has the codex step alone. */
  async function piFails(askBeforeRelay: boolean) {
    const f = h = await fixture({ settings: { askBeforeRelay, readHostLog: true } });
    await f.seed({ chains: [oneStep] });
    describeAgents(f);
    await f.launch();
    f.host.add("origin", { harnessId: "pi", title: "Secret task alpha" });
    f.host.status("origin", "failed");
    f.host.logEntries.set("origin", { harnessId: "pi", threadId: "origin", turnId: "turn-origin", code: "quotaExhausted" });
    await f.active.reportFailure(f.host.failure("origin"));
    return f;
  }

  it("does not go round to the custom step by itself when the wait is over, with the question turned off", async () => {
    const f = await piFails(true);
    const runId = f.run("origin")!.id;
    expect(f.run("origin")?.state).toBe("asking");

    // By hand: Claude Code. Then the question is turned off, so that what follows is the relay's own choosing.
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "claude-code" } });
    const settings = await f.ok(RPC.stateGet);
    await f.ok(RPC.settingsUpdate, { patch: { askBeforeRelay: false }, expectSettingsRevision: settings.settingsRevision });
    await f.clock.advance(15_000);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["claude-code"]);

    // It fails for quota; the relay takes the next step of the chain, codex, and that fails too.
    f.host.status(f.run("origin")!.batons[1]!.threadId, "failed", "Claude Code usage limit reached");
    await f.clock.advance(40_000);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["claude-code", "codex"]);
    f.host.status(f.run("origin")!.batons[2]!.threadId, "failed", QUOTA);
    await f.clock.advance(40_000);

    // Every step of the chain is used. The relay waits for the pool of the step that is in the chain, and not for the pool of the custom
    // step, which recovers sooner; and when that sooner time comes it does not go round to the custom step.
    const waiting = f.run("origin")!;
    expect(waiting.state).toBe("waitingReset");
    const claudeBack = f.latest.pools["claude-code"]!.retryAt;
    expect(claudeBack).toBeLessThan(f.latest.pools.codex!.retryAt);
    expect(waiting.retryAt).toBe(f.latest.pools.codex!.retryAt);
    await f.clock.advance(claudeBack - f.clock.now() + 1_000);
    expect(f.host.requests).toHaveLength(2);
    expect(f.run("origin")?.state).toBe("waitingReset");

    // When the step of the chain is back, it is that step that goes round.
    await f.clock.advance(waiting.retryAt! - f.clock.now() + 15_000);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["claude-code", "codex", "codex"]);
    expect(f.run("origin")).toMatchObject({ state: "running", cycle: 1 });
  });

  it("lists the custom step again in the next question, and takes it again when the user chooses it by hand", async () => {
    const f = await piFails(true);
    const runId = f.run("origin")!.id;
    await f.ok(RPC.runsAnswer, { runId, choice: { kind: "custom", harnessId: "claude-code" } });
    await f.clock.advance(15_000);
    f.host.status(f.run("origin")!.batons[1]!.threadId, "failed", "Claude Code usage limit reached");
    await f.clock.advance(40_000);
    expect(f.run("origin")?.state).toBe("asking");

    const asking = (await f.ok(RPC.stateGet)).runs.find((run) => run.id === runId)!.asking!;
    expect(asking.options.map(({ stepId }) => stepId)).toEqual(["step-codex", "custom-1"]);
    // The plan is the step of the chain, never the custom one.
    expect(asking.plannedStepId).toBe("step-codex");

    // By hand it is taken again, though its pool is out.
    expect((await f.ok(RPC.runsAnswer, { runId, choice: { kind: "step", stepId: "custom-1" } })).state).toBe("packing");
    await f.clock.advance(15_000);
    expect(f.host.requests.map(({ harnessId }) => harnessId)).toEqual(["claude-code", "claude-code"]);
    expect(f.run("origin")?.usedSteps).toContain("custom-1");
  });

  it("does not let the user's own chain hold a step named like a custom one, so the name tells them apart", async () => {
    const f = h = await fixture();
    await f.seed();
    await f.launch();
    const snapshot = await f.ok(RPC.stateGet);
    const chain = snapshot.chains[0]!;
    for (const id of ["custom-1", "custom-"]) {
      expect(await f.rpc(RPC.chainsSave, { expectRevision: snapshot.revision, chain: { ...chain, steps: [{ id, harnessId: "pi", enabled: true }] } }))
        .toMatchObject({ error: { code: "INVALID" } });
    }
    // Names that only look like it are the user's to use.
    expect(await f.rpc(RPC.chainsSave, { expectRevision: snapshot.revision, chain: { ...chain, steps: [{ id: "custom", harnessId: "pi", enabled: true }] } }))
      .toMatchObject({ ok: expect.anything() });
  });
});
