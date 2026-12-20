import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Chain, PersistedState, PoolState } from "../../src/core/model.js";
import type { HostApi } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { fixture, NOW } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { matchesTest7StateSchema } from "./state-schema.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  vi.restoreAllMocks();
});

const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const SONNET_POOL = `claude-code:${SONNET}`;
const GENERIC = "External Harness execution failed";
// The history of a failed Claude Code turn really holds this (conversation of 2026-12-16, read with `thread read --view messages`).
const SAMPLE = "API Error: Request rejected (429) · All credentials for model claude-sonnet-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 2h13m42s)";
const SAMPLE_MS = ((2 * 60 + 13) * 60 + 42) * 1000;
const SHORT = "API Error: Request rejected (429) · All credentials for model claude-sonnet-5-5 are cooling down (reset after 5m)";

const chain: Chain = {
  id: "default", name: "Main", whenExhausted: "wait",
  steps: [
    { id: "opus-1", harnessId: "claude-code", modelId: OPUS, enabled: true },
    { id: "sonnet", harnessId: "claude-code", modelId: SONNET, enabled: true },
    { id: "codex", harnessId: "codex", enabled: true },
    { id: "opus-2", harnessId: "claude-code", modelId: OPUS, enabled: true },
  ],
};
const outPool = (retryAt: number, patch: Partial<PoolState> = {}): PoolState => ({ version: 1, exhaustedAt: NOW - 1_000, retryAt, tries: 1, ...patch });

/** The host tells that the default model of Claude Code is `defaultModel`, and lists the two models. */
function describeAgents(f: Fixture, defaultModel: string): void {
  vi.spyOn(f.host as HostApi, "inspectHarness").mockImplementation(async (harnessId) => ({
    harnessId,
    inspection: {
      status: "ready",
      catalog: harnessId === "claude-code" ? {
        defaultModel: { id: defaultModel },
        thinkingOptions: [{ id: "high", label: "High" }],
        models: [{ ref: { id: OPUS }, label: "Opus 5.5" }, { ref: { id: SONNET }, label: "Sonnet 5.5" }],
      } : { thinkingOptions: [], models: [] },
    },
  }));
}

/** A Claude Code conversation whose turn failed: the host says it in general words, its history holds the original text, its log says why. */
function failClaude(f: Fixture, id: string, reply: string | undefined, code: string | null = "rateLimited"): void {
  f.host.add(id, { harnessId: "claude-code", title: "Secret task alpha" });
  f.host.status(id, "failed", GENERIC);
  if (reply !== undefined) f.host.threads.get(id)!.reply = reply;
  if (code !== null) f.host.logEntries.set(id, { harnessId: "claude-code", threadId: id, turnId: `turn-${id}`, code });
}

async function launched(options: { askBeforeRelay?: boolean; pools?: Record<string, PoolState>; chain?: Chain; defaultModel?: string } = {}) {
  const f = h = await fixture({ settings: { readHostLog: true, askBeforeRelay: options.askBeforeRelay ?? false } });
  const pools = options.pools ?? {};
  await f.seed({ chains: [options.chain ?? chain], pools, poolCounter: Object.keys(pools).length });
  describeAgents(f, options.defaultModel ?? OPUS);
  await f.launch();
  return f;
}

describe("W22 part B: a rate limit of one Claude model blocks only that model (D27)", () => {
  it("marks the pool of the model the original text names, with the time it names, and the Opus steps are still taken", async () => {
    const out = { codex: outPool(NOW + 36_000_000) };
    const f = await launched({ pools: out });
    failClaude(f, "origin", SAMPLE);
    const observedAt = f.clock.now();
    await f.active.reportFailure(f.host.failure("origin"));

    expect(Object.keys(f.latest.pools).sort()).toEqual(["claude-code:claude-sonnet-5-5", "codex"]);
    expect(f.latest.pools[SONNET_POOL]).toMatchObject({ exhaustedAt: observedAt, retryAt: observedAt + SAMPLE_MS, tries: 1 });
    expect(f.run("origin")).toMatchObject({ state: "grace", batons: [{ outcome: "quota", failureRule: "external-log-rate" }] });

    // The ring after the Claude Code origin: sonnet (out), codex (out), then Opus: the step that the whole pool used to hide.
    await f.clock.advance(15_000);
    expect(f.run("origin")?.state).toBe("running");
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "claude-code", model: { id: OPUS } });
    expect(f.run("origin")?.usedSteps).toEqual(["opus-2"]);
  });

  it("takes the original text alone for a rate limit when the host log has nothing on the failure, by its own rule", async () => {
    const f = await launched({ pools: { codex: outPool(NOW + 36_000_000) } });
    failClaude(f, "origin", SAMPLE, null);
    const observedAt = f.clock.now();
    await f.active.reportFailure(f.host.failure("origin"));
    expect(f.run("origin")).toMatchObject({ batons: [{ outcome: "quota", failureRule: "claude-cooling-down" }] });
    expect(f.latest.pools[SONNET_POOL]).toMatchObject({ exhaustedAt: observedAt, retryAt: observedAt + SAMPLE_MS });
    expect(f.latest.pools["claude-code"]).toBeUndefined();
  });

  it("does not clear the pool of the other model when an Opus baton has run on, and keeps what it is told in memory", async () => {
    const f = await launched({ pools: { codex: outPool(NOW + 36_000_000) } });
    failClaude(f, "origin", SAMPLE);
    await f.active.reportFailure(f.host.failure("origin"));
    await f.clock.advance(15_000);
    await f.clock.advance(150_000);
    expect(f.run("origin")?.state).toBe("running");
    expect(f.latest.pools[SONNET_POOL]).toBeDefined();
    expect(f.latest.pools.codex).toBeDefined();
    expect(f.latest.pools["claude-code"]).toBeUndefined();
  });

  it("marks the whole agent, as it did, when the text names no model or cannot be read", async () => {
    let f = await launched();
    failClaude(f, "origin", undefined);
    await f.active.reportFailure(f.host.failure("origin"));
    expect(Object.keys(f.latest.pools)).toEqual(["claude-code"]);
    await f.cleanup();

    f = await launched();
    failClaude(f, "origin", SAMPLE);
    // The first read of the history fails; the group check that follows it succeeds. The pool is the agent's.
    const first = f.host.messages.bind(f.host);
    let reads = 0;
    f.host.onMessages = async (id) => {
      if (++reads === 1) throw Object.assign(new Error("Synthetic read timeout"), { code: "TIMEOUT" });
      return first(id);
    };
    await f.active.reportFailure(f.host.failure("origin"));
    expect(Object.keys(f.latest.pools)).toEqual(["claude-code"]);
  });

  it("reads the history for a failure of Claude Code only, and takes nothing from it for another agent", async () => {
    const f = await launched();
    f.host.add("origin", { harnessId: "pi" });
    f.host.status("origin", "failed", GENERIC);
    f.host.threads.get("origin")!.reply = SAMPLE;
    f.host.logEntries.set("origin", { harnessId: "pi", threadId: "origin", turnId: "turn-origin", code: "rateLimited" });
    await f.active.reportFailure(f.host.failure("origin"));
    expect(Object.keys(f.latest.pools)).toEqual(["pi"]);
    expect(f.run("origin")?.batons[0]).toMatchObject({ failureRule: "external-log-rate" });
  });

  it("marks the model of a baton that failed, and goes on to the next step of the chain", async () => {
    const f = await launched({ chain: { ...chain, steps: [chain.steps[1]!, chain.steps[3]!] } });
    f.host.add("origin", { harnessId: "codex", title: "Secret task alpha" });
    f.host.status("origin", "failed");
    await f.active.reportFailure(f.host.failure("origin"));
    await f.clock.advance(15_000);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "claude-code", model: { id: SONNET } });

    const hop = f.run("origin")!.batons[1]!.threadId;
    f.host.status(hop, "failed", GENERIC);
    f.host.threads.get(hop)!.reply = SAMPLE;
    f.host.logEntries.set(hop, { harnessId: "claude-code", threadId: hop, turnId: `turn-${hop}`, code: "rateLimited" });
    await f.clock.advance(25_000);

    expect(f.latest.pools[SONNET_POOL]).toBeDefined();
    expect(f.latest.pools["claude-code"]).toBeUndefined();
    expect(f.run("origin")?.batons[1]).toMatchObject({ outcome: "quota", failureRule: "external-log-rate" });
    await f.clock.advance(15_000);
    expect(f.host.requests).toHaveLength(2);
    expect(f.host.requests[1]).toMatchObject({ harnessId: "claude-code", model: { id: OPUS } });
  });

  it("says in the options which model holds a step back and when, and offers the step again when its time has come", async () => {
    const f = await launched({ askBeforeRelay: true });
    failClaude(f, "origin", SHORT);
    await f.active.reportFailure(f.host.failure("origin"));
    const observedAt = f.clock.now();
    const runId = f.run("origin")!.id;

    const options = async () => (await f.ok(RPC.stateGet)).runs.find((run) => run.id === runId)!.asking!.options;
    expect((await options()).find(({ stepId }) => stepId === "sonnet")).toMatchObject({
      available: false, retryAt: observedAt + 300_000, limitedModelId: SONNET, pool: "claude-code",
    });
    expect((await options()).filter(({ available }) => available).map(({ stepId }) => stepId)).toEqual(["opus-1", "codex", "opus-2"]);

    await f.clock.advance(300_000);
    expect(f.run("origin")?.state).toBe("asking");
    expect((await options()).find(({ stepId }) => stepId === "sonnet")).toMatchObject({ available: true });
  });

  it.each<[string, string, boolean]>([
    ["is the default model of the agent: the step is held back", SONNET, false],
    ["is another model: the step is free", OPUS, true],
  ])("treats a step with no model by the catalog's default model, which %s", async (_name, defaultModel, free) => {
    const plain: Chain = { ...chain, steps: [{ id: "plain", harnessId: "claude-code", enabled: true }, { id: "codex", harnessId: "codex", enabled: true }] };
    const f = await launched({ askBeforeRelay: true, chain: plain, defaultModel, pools: { [SONNET_POOL]: outPool(NOW + 3_600_000) } });
    f.host.add("origin", { harnessId: "pi" });
    f.host.status("origin", "failed", GENERIC);
    f.host.logEntries.set("origin", { harnessId: "pi", threadId: "origin", turnId: "turn-origin", code: "quotaExhausted" });
    await f.active.reportFailure(f.host.failure("origin"));
    const run = (await f.ok(RPC.stateGet)).runs.find((item) => item.originThreadId === "origin")!;
    expect(run.asking?.options.find(({ stepId }) => stepId === "plain")?.available).toBe(free);
    expect(run.asking?.plannedStepId).toBe(free ? "plain" : "codex");
  });

  // §16: 0.2.4-test.2 (c8ebfc5) reads the file that holds a pool with a name like `claude-code:claude-sonnet-5-5`: a pool name is any
  // stored id there, and nothing else in the file is new.
  it("writes a state.json that the store of the version before still reads", async () => {
    const f = await launched({ pools: { codex: outPool(NOW + 36_000_000) } });
    failClaude(f, "origin", SAMPLE);
    await f.active.reportFailure(f.host.failure("origin"));
    const written = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8")) as PersistedState;
    expect(Object.keys(written.pools)).toContain(SONNET_POOL);
    expect(matchesTest7StateSchema(written)).toBe(true);
    // The text of the failure is not in the file: only the model's name is, in the name of the pool.
    expect(JSON.stringify(written)).not.toContain("cooling down");
    expect(JSON.stringify(written)).not.toContain("rate_limit_error");
  });
});

describe("W22 part B: what is read, and what is not", () => {
  it("reads nothing more for a Claude Code failure that the host log says was not about quota", async () => {
    const f = await launched();
    failClaude(f, "origin", SAMPLE, "authenticationRequired");
    await f.active.reportFailure(f.host.failure("origin"));
    // No history is read: it is not a quota failure, so neither the original text nor the group check has anything to look at.
    expect(f.host.messageReads).toEqual([]);
    expect(f.latest.pools).toEqual({});
    expect(f.latest.incidents).toHaveLength(1);
  });

  it("reads the history of a failed turn once, however often the same failure is reported before it is taken up", async () => {
    const f = await launched({ askBeforeRelay: true });
    failClaude(f, "origin", SAMPLE);
    // The first read (the original text) answers; every read after it fails, so the group check that follows holds the claim back (§6.9).
    let reads = 0;
    f.host.onMessages = async (id) => {
      if (++reads === 1) return f.host.messages(id);
      throw Object.assign(new Error("Synthetic read timeout"), { code: "TIMEOUT" });
    };
    const report = f.host.failure("origin");
    await f.active.reportFailure(report);
    expect(reads).toBe(2);
    expect(f.run("origin")).toBeUndefined();
    // Reported again: the original text is remembered, and only the group check reads.
    await f.active.reportFailure(report);
    expect(reads).toBe(3);
  });
});

// D19, D20: the host may give a failed turn of an external agent another id once it has written the history, so the turn in the history is
// not always found by the id that was seen when it failed. It is then the turn at the same place: the first of a baton, the latest of an origin.
describe("W22 part B: the failed turn is found by its place when the host has renumbered it", () => {
  /**
   * The history says the failed turn has another id. The group check that follows the original text (§6.9) would not find the turn either, and
   * would hold the claim back for two minutes; only the first read is changed here, which is the one for the original text.
   */
  const renumberedFirstRead = (f: Fixture, patch: { status?: "completed" } = {}) => {
    const plain = f.host.messages.bind(f.host);
    let reads = 0;
    f.host.onMessages = async (threadId) => {
      const view = plain(threadId);
      if (++reads > 1) return view;
      return { ...view, turns: view.turns.map((turn) => ({ ...turn, turnId: "turn-renumbered-by-the-host", ...patch })) };
    };
  };

  it("takes the reply of the latest turn of an origin whose failed turn has another id in its history", async () => {
    const f = await launched({ pools: { codex: outPool(NOW + 36_000_000) } });
    failClaude(f, "origin", SAMPLE);
    renumberedFirstRead(f);
    await f.active.reportFailure(f.host.failure("origin"));
    expect(Object.keys(f.latest.pools).sort()).toEqual([SONNET_POOL, "codex"]);
  });

  it("takes the reply of the first turn of a baton whose failed turn has another id in its history", async () => {
    const f = await launched({ chain: { ...chain, steps: [chain.steps[1]!, chain.steps[3]!] } });
    f.host.add("origin", { harnessId: "codex", title: "Secret task alpha" });
    f.host.status("origin", "failed");
    await f.active.reportFailure(f.host.failure("origin"));
    await f.clock.advance(15_000);
    const hop = f.run("origin")!.batons[1]!.threadId;
    f.host.status(hop, "failed", GENERIC);
    f.host.threads.get(hop)!.reply = SAMPLE;
    f.host.logEntries.set(hop, { harnessId: "claude-code", threadId: hop, turnId: `turn-${hop}`, code: "rateLimited" });
    const plain = f.host.messages.bind(f.host);
    f.host.onMessages = async (threadId) => {
      const view = plain(threadId);
      return { ...view, turns: view.turns.map((turn) => ({ ...turn, turnId: "turn-renumbered-by-the-host" })) };
    };
    await f.clock.advance(25_000);
    expect(f.latest.pools[SONNET_POOL]).toBeDefined();
    expect(f.latest.pools["claude-code"]).toBeUndefined();
  });

  it("does not take a reply from a latest turn that did not fail", async () => {
    const f = await launched();
    failClaude(f, "origin", SAMPLE);
    renumberedFirstRead(f, { status: "completed" });
    await f.active.reportFailure(f.host.failure("origin"));
    expect(Object.keys(f.latest.pools)).toEqual(["claude-code"]);
  });
});

// W22, the review (D27, §15): with "ask me before relaying" off, the notice that the relay goes ahead says what happened, and names the
// model and the time it comes back when the failure marked the pool of one model. It carries no title and none of the text.
describe("W22 review: the notice that the relay goes ahead says why", () => {
  it("tells the cause, the model and the time it comes back", async () => {
    const f = await launched({ pools: { codex: outPool(NOW + 36_000_000) } });
    failClaude(f, "origin", SAMPLE);
    const observedAt = f.clock.now();
    await f.active.reportFailure(f.host.failure("origin"));

    expect(f.run("origin")?.state).toBe("grace");
    expect(f.notices).toEqual([expect.objectContaining({
      kind: "grace", harnessName: "claude-code", cause: "rateLimit", modelLimit: { modelId: SONNET, retryAt: observedAt + SAMPLE_MS },
    })]);
    const outgoing = JSON.stringify(f.notices);
    expect(outgoing).not.toContain("Secret task alpha");
    expect(outgoing).not.toContain("cooling down");
  });

  it("tells the cause alone when the text names no model, and nothing of it when the log says a quota ran out", async () => {
    let f = await launched();
    failClaude(f, "origin", undefined);
    await f.active.reportFailure(f.host.failure("origin"));
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toMatchObject({ kind: "grace", cause: "rateLimit" });
    expect(f.notices[0]).not.toHaveProperty("modelLimit");
    await f.cleanup();

    f = await launched();
    failClaude(f, "origin", undefined, "quotaExhausted");
    await f.active.reportFailure(f.host.failure("origin"));
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toMatchObject({ kind: "grace" });
    expect(f.notices[0]).not.toHaveProperty("cause");
    expect(f.notices[0]).not.toHaveProperty("modelLimit");
  });

  it("leaves the model to the question when it asks: the notice that asks says the cause alone", async () => {
    const f = await launched({ askBeforeRelay: true, pools: { codex: outPool(NOW + 36_000_000) } });
    failClaude(f, "origin", SAMPLE);
    await f.active.reportFailure(f.host.failure("origin"));
    expect(f.run("origin")?.state).toBe("asking");
    expect(f.notices).toEqual([expect.objectContaining({ kind: "asking", cause: "rateLimit" })]);
    expect(f.notices[0]).not.toHaveProperty("modelLimit");
  });
});
