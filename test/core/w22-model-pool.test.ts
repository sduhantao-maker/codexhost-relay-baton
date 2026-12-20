import { describe, expect, it, test } from "vitest";
import { describeAsking, isStepSelectable, nextRetryAt, previewNextStep, selectStep, stepBlock } from "../../src/core/chain.js";
import { classify } from "../../src/core/classify.js";
import { effectTag, step } from "../../src/core/machine.js";
import type { MachineContext, MachineEvent } from "../../src/core/machine.js";
import type { Baton, Classification, FailureEvidence, PoolState, RelayRun, Step } from "../../src/core/model.js";
import { failurePool, modelPoolName } from "../../src/core/pools.js";

const NOW = Date.UTC(2026, 11, 16, 4, 6, 0);
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const SONNET_POOL = `claude-code:${SONNET}`;
// What the history of a failed Claude Code turn really holds (a conversation of 2026-12-16; ids and paths there are none).
const SAMPLE = "API Error: Request rejected (429) · All credentials for model claude-sonnet-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 2h13m42s)";
const SAMPLE_MS = ((2 * 60 + 13) * 60 + 42) * 1000;

const evidence: FailureEvidence = { threadId: "thread", turnId: "turn", harnessId: "claude-code", turnStatus: "failed", hostGeneration: "generation" };
const pool = (retryAt: number, patch: Partial<PoolState> = {}): PoolState => ({ version: 3, exhaustedAt: NOW - 1_000, retryAt, tries: 1, ...patch });

describe("W22 part B: reading the model and the time off a Claude Code rate limit (D27)", () => {
  it("takes the model and the reset time off the original text, and judges it a rate limit when nothing else says what it was", () => {
    const expected = { kind: "rateLimit", rule: "claude-cooling-down", modelId: SONNET, resetsAt: NOW + SAMPLE_MS };
    expect(classify({ ...evidence, reply: SAMPLE }, NOW)).toEqual(expected);
    // The original text may as well be in `message`.
    expect(classify({ ...evidence, message: SAMPLE }, NOW)).toEqual(expected);
  });

  it("lets the host log code say what it was, and adds the model and the time to it", () => {
    expect(classify({ ...evidence, logCode: "rateLimited", reply: SAMPLE }, NOW))
      .toEqual({ kind: "rateLimit", rule: "external-log-rate", modelId: SONNET, resetsAt: NOW + SAMPLE_MS });
    expect(classify({ ...evidence, logCode: "quotaExhausted", reply: SAMPLE }, NOW))
      .toEqual({ kind: "quota", rule: "external-log-quota", modelId: SONNET, resetsAt: NOW + SAMPLE_MS });
    // A failure that is not about quota is left as the log says, with nothing added.
    expect(classify({ ...evidence, logCode: "authenticationRequired", reply: SAMPLE }, NOW)).toEqual({ kind: "other", rule: "external-log-auth" });
    expect(classify({ ...evidence, logCode: "anotherCode", reply: SAMPLE }, NOW)).toEqual({ kind: "other", rule: "external-log-other" });
  });

  it.each<[string, string, { modelId?: string; resetsAt?: number }]>([
    ["no time", "API Error: Request rejected (429) · All credentials for model claude-sonnet-5-5 are cooling down (last error: rate_limit_error)", { modelId: SONNET }],
    ["only hours", "All credentials for model claude-sonnet-5-5 are cooling down (reset after 3h)", { modelId: SONNET, resetsAt: NOW + 3 * 3_600_000 }],
    ["only minutes", "All credentials for model claude-sonnet-5-5 are cooling down (reset after 45m)", { modelId: SONNET, resetsAt: NOW + 45 * 60_000 }],
    ["only seconds", "All credentials for model claude-sonnet-5-5 are cooling down (reset after 30s)", { modelId: SONNET, resetsAt: NOW + 30_000 }],
    ["hours and seconds", "All credentials for model claude-sonnet-5-5 are cooling down (reset after 1h5s)", { modelId: SONNET, resetsAt: NOW + 3_600_000 + 5_000 }],
    ["an empty time", "All credentials for model claude-sonnet-5-5 are cooling down (reset after )", { modelId: SONNET }],
    ["a time of zero", "All credentials for model claude-sonnet-5-5 are cooling down (reset after 0s)", { modelId: SONNET }],
  ])("takes what there is when the text has %s", (_name, reply, expected) => {
    expect(classify({ ...evidence, reply }, NOW)).toEqual({ kind: "rateLimit", rule: "claude-cooling-down", ...expected });
  });

  it("takes the time alone when the log code says it was a rate limit and the text names no model", () => {
    expect(classify({ ...evidence, logCode: "rateLimited", reply: "Request rejected (429) (reset after 20m)" }, NOW))
      .toEqual({ kind: "rateLimit", rule: "external-log-rate", resetsAt: NOW + 20 * 60_000 });
  });

  it("does nothing with the text for another agent, a turn that did not fail, or text that is not this one", () => {
    expect(classify({ ...evidence, harnessId: "pi", logCode: "rateLimited", reply: SAMPLE }, NOW)).toEqual({ kind: "rateLimit", rule: "external-log-rate" });
    expect(classify({ ...evidence, harnessId: "pi", reply: SAMPLE }, NOW)).toEqual({ kind: "unknown", rule: "unrecognized" });
    expect(classify({ ...evidence, turnStatus: "completed", reply: SAMPLE }, NOW)).toEqual({ kind: "unknown", rule: "not-failed" });
    expect(classify({ ...evidence, reply: "Something else went wrong" }, NOW)).toEqual({ kind: "unknown", rule: "unrecognized" });
    expect(classify({ ...evidence, reply: "All credentials for model are cooling down" }, NOW)).toEqual({ kind: "unknown", rule: "unrecognized" });
  });

  it("leaves out a model that could not be kept in a pool name: it looks like a credential, or is too long", () => {
    const secret = ["ch", "c_", "Q".repeat(43)].join("");
    expect(classify({ ...evidence, reply: `All credentials for model ${secret} are cooling down (reset after 5m)` }, NOW))
      .toEqual({ kind: "unknown", rule: "unrecognized" });
    expect(classify({ ...evidence, reply: `All credentials for model ${"m".repeat(300)} are cooling down` }, NOW))
      .toEqual({ kind: "unknown", rule: "unrecognized" });
  });

  it("keeps the rules that were there: the adapter's own texts, and the log codes, as before", () => {
    expect(classify({ ...evidence, message: "Claude Code rate limit reached" }, NOW)).toEqual({ kind: "rateLimit", rule: "claude-rate" });
    expect(classify({ ...evidence, message: "Claude Code billing or credit limit reached" }, NOW))
      .toEqual({ kind: "quota", rule: "claude-billing", noAutoRecovery: true });
    expect(classify({ ...evidence, logCode: "rateLimited" }, NOW)).toEqual({ kind: "rateLimit", rule: "external-log-rate" });
  });
});

describe("W22 part B: the pool of one model", () => {
  test("the name of a model's pool is the pool and the model, and is none when it would be too long to keep", () => {
    expect(modelPoolName("claude-code", SONNET)).toBe(SONNET_POOL);
    expect(modelPoolName("shared", SONNET)).toBe(`shared:${SONNET}`);
    expect(modelPoolName("claude-code", "m".repeat(120))).toBeUndefined();
    // The most that a pool name may be is a stored id: 128 characters.
    expect(modelPoolName("p".repeat(60), "m".repeat(67))).toBe(`${"p".repeat(60)}:${"m".repeat(67)}`);
  });

  test("a failure that names a model marks that model's pool; without one, the baton's pool", () => {
    expect(failurePool("claude-code", { modelId: SONNET })).toBe(SONNET_POOL);
    expect(failurePool("claude-code", {})).toBe("claude-code");
    expect(failurePool("claude-code", { modelId: "m".repeat(200) })).toBe("claude-code");
  });
});

const chain = (steps: Step[]) => ({ id: "default", name: "", whenExhausted: "wait" as const, steps });
const userChain: Step[] = [
  { id: "opus-1", harnessId: "claude-code", modelId: OPUS, enabled: true },
  { id: "sonnet", harnessId: "claude-code", modelId: SONNET, enabled: true },
  { id: "codex", harnessId: "codex", enabled: true },
  { id: "opus-2", harnessId: "claude-code", modelId: OPUS, enabled: true },
];
const originOf = (harnessId: string) => ({ threadId: "origin", title: "T", harnessId, failedTurnId: "turn-0" });
const relay = (origin: string, patch: Partial<Pick<RelayRun, "usedSteps" | "deadSteps">> = {}) => ({
  chain: chain(userChain), origin: originOf(origin), usedSteps: [], deadSteps: [], ...patch,
});
const SONNET_OUT = { [SONNET_POOL]: pool(NOW + SAMPLE_MS) };

describe("W22 part B: a step is out when its pool is, or the pool of its model is", () => {
  it("blocks a step of the model and no step of another model of the same agent", () => {
    expect(stepBlock(SONNET_OUT, userChain[1]!, NOW)).toEqual({ pool: SONNET_POOL, modelId: SONNET, retryAt: NOW + SAMPLE_MS });
    expect(stepBlock(SONNET_OUT, userChain[0]!, NOW)).toBeUndefined();
    expect(stepBlock(SONNET_OUT, userChain[2]!, NOW)).toBeUndefined();
  });

  it("uses the catalog's default model for a step that names none, and only the agent's pool when the catalog does not know one", () => {
    const plain = { harnessId: "claude-code" };
    expect(stepBlock(SONNET_OUT, plain, NOW, SONNET)).toMatchObject({ pool: SONNET_POOL, modelId: SONNET });
    expect(stepBlock(SONNET_OUT, plain, NOW, OPUS)).toBeUndefined();
    expect(stepBlock(SONNET_OUT, plain, NOW)).toBeUndefined();
    // A pool of its own name: the model's pool is that name and the model.
    expect(stepBlock({ [`shared:${SONNET}`]: pool(NOW + 5) }, { harnessId: "claude-code", pool: "shared", modelId: SONNET }, NOW))
      .toMatchObject({ pool: `shared:${SONNET}` });
  });

  it("is free again when the time comes", () => {
    expect(stepBlock(SONNET_OUT, userChain[1]!, NOW + SAMPLE_MS - 1)).toBeDefined();
    expect(stepBlock(SONNET_OUT, userChain[1]!, NOW + SAMPLE_MS)).toBeUndefined();
  });

  it("is blocked until both have recovered, and by a mark that does not recover by itself above any time", () => {
    const both = { "claude-code": pool(NOW + 1_000), [SONNET_POOL]: pool(NOW + 9_000) };
    expect(stepBlock(both, userChain[1]!, NOW)).toEqual({ pool: SONNET_POOL, modelId: SONNET, retryAt: NOW + 9_000 });
    const agentLater = { "claude-code": pool(NOW + 20_000), [SONNET_POOL]: pool(NOW + 9_000) };
    expect(stepBlock(agentLater, userChain[1]!, NOW)).toEqual({ pool: "claude-code", retryAt: NOW + 20_000 });
    const manual = { "claude-code": pool(NOW + 1_000, { noAutoRecovery: true }), [SONNET_POOL]: pool(NOW + 9_000) };
    expect(stepBlock(manual, userChain[1]!, NOW)).toEqual({ pool: "claude-code", noAutoRecovery: true });
  });

  it("skips the Sonnet step and still picks an Opus step of the same agent", () => {
    const run = relay("codex");
    // Ring order from a Codex origin: opus-2, opus-1, sonnet, codex.
    expect(selectStep(run, SONNET_OUT, NOW)?.id).toBe("opus-2");
    expect(isStepSelectable(run, userChain[0]!, SONNET_OUT, NOW)).toBe(true);
    expect(isStepSelectable(run, userChain[1]!, SONNET_OUT, NOW)).toBe(false);
    // With the whole agent out, as it was marked before, there was no Opus step left to pick.
    expect(selectStep(run, { "claude-code": pool(NOW + SAMPLE_MS) }, NOW)?.id).toBe("codex");
    // From a Claude Code origin the ring starts after the first Claude Code step: sonnet is out, so codex is next, then the Opus.
    expect(selectStep(relay("claude-code"), SONNET_OUT, NOW)?.id).toBe("codex");
    expect(selectStep(relay("claude-code", { usedSteps: ["codex"] }), SONNET_OUT, NOW)?.id).toBe("opus-2");
  });

  it("selects the Sonnet step again when its time has come", () => {
    expect(selectStep(relay("claude-code", { usedSteps: ["codex", "opus-2", "opus-1"] }), SONNET_OUT, NOW + SAMPLE_MS)?.id).toBe("sonnet");
  });

  it("selects, previews and offers by the same rule, with the same defaults", () => {
    const steps: Step[] = [{ id: "plain", harnessId: "claude-code", enabled: true }, { id: "codex", harnessId: "codex", enabled: true }];
    const defaults = { "claude-code": SONNET };
    const run = { chain: chain(steps), origin: originOf("pi"), usedSteps: [], deadSteps: [], cycle: 0 };
    const table = { pools: SONNET_OUT, poolCounter: 3 };
    // The step names no model and the host's default one is the Sonnet: it is out.
    expect(selectStep(run, SONNET_OUT, NOW, defaults)?.id).toBe("codex");
    expect(previewNextStep(run.chain, table, "pi", NOW, defaults)).toEqual({ kind: "step", harnessId: "codex" });
    const options = describeAsking(run, SONNET_OUT, NOW, defaults).options;
    expect(options.find(({ stepId }) => stepId === "plain")).toMatchObject({ available: false, retryAt: NOW + SAMPLE_MS, limitedModelId: SONNET });
    // Without the defaults the catalog's model is not known, and only the agent's pool counts.
    expect(selectStep(run, SONNET_OUT, NOW)?.id).toBe("plain");
    expect(previewNextStep(run.chain, table, "pi", NOW)).toEqual({ kind: "step", harnessId: "claude-code" });
    expect(describeAsking(run, SONNET_OUT, NOW).options.find(({ stepId }) => stepId === "plain")?.available).toBe(true);
  });

  it("offers the steps of other models, says which model holds one back, and says when it comes back", () => {
    const run = { ...relay("codex"), cycle: 0 };
    const options = describeAsking(run, SONNET_OUT, NOW).options;
    expect(options.map(({ stepId, available }) => [stepId, available])).toEqual([["opus-1", true], ["sonnet", false], ["codex", true], ["opus-2", true]]);
    expect(options.find(({ stepId }) => stepId === "sonnet")).toMatchObject({ retryAt: NOW + SAMPLE_MS, limitedModelId: SONNET });
    expect(options.find(({ stepId }) => stepId === "opus-1")).not.toHaveProperty("limitedModelId");
  });

  it("can wait for the model's pool, so a chain with only that step left waits for it", () => {
    const only = { chain: chain([userChain[1]!]), usedSteps: [], deadSteps: [] };
    expect(nextRetryAt(only, SONNET_OUT, NOW)).toBe(NOW + SAMPLE_MS);
    expect(nextRetryAt({ chain: chain([{ id: "plain", harnessId: "claude-code", enabled: true }]), usedSteps: [], deadSteps: [] }, SONNET_OUT, NOW, { "claude-code": SONNET })).toBe(NOW + SAMPLE_MS);
    expect(nextRetryAt(only, { [SONNET_POOL]: pool(NOW + SAMPLE_MS, { noAutoRecovery: true }) }, NOW)).toBeUndefined();
  });
});

describe("W22 part B: the machine marks the model's pool, and clears only the pools the baton used", () => {
  function runningRun(batonPatch: Partial<Baton> = {}, attemptPatch: Partial<RelayRun["attempts"][number]> = {}): RelayRun {
    const origin: Baton = {
      threadId: "origin", watchedTurnId: "turn-0", attemptN: null, harnessId: "codex", pool: "codex", startedAt: 100, endedAt: 200, outcome: "quota",
    };
    const baton: Baton = {
      threadId: "baton-1", watchedTurnId: "turn-1", attemptN: 1, harnessId: "claude-code", modelId: OPUS, pool: "claude-code", startedAt: NOW - 300_000,
      ...batonPatch,
    };
    return {
      id: "run", origin: { threadId: "origin", title: "T", harnessId: "codex", failedTurnId: "turn-0" }, cwd: "/w", cwdReal: "/w", cwdId: { dev: 1, ino: 2 },
      chain: chain(userChain), maxHops: 6, batons: [origin, baton],
      attempts: [{
        n: 1, stepId: "opus-1", harnessId: "claude-code", modelId: OPUS, pool: "claude-code", poolVersionSeen: 4, packageHash: "h", requestId: "rb-run-1",
        hostGeneration: "g", sentAt: NOW - 300_000, outcome: "accepted", threadId: "baton-1", ...attemptPatch,
      }],
      cycle: 0, usedSteps: ["opus-1"], deadSteps: [], sendRevoked: false, hold: false, state: "running", stateSince: NOW - 300_000,
      createdAt: 0, updatedAt: 0,
    };
  }
  const ctx = (pools: Record<string, PoolState>, patch: Partial<MachineContext> = {}): MachineContext => ({
    now: NOW, settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: false }, pools,
    hostGeneration: "g", reconciled: true, canDequeue: true, ...patch,
  });
  const failed = (classification: Classification): MachineEvent => ({
    type: "batonFailed", threadId: "baton-1", turnId: "turn-1", observedAt: NOW, classification,
  });
  /** The run as it is when the step named no model: neither the attempt nor the baton knows one. */
  function withoutModel(run: RelayRun): RelayRun {
    const { modelId: _baton, ...baton } = run.batons[1]!;
    const { modelId: _attempt, ...attempt } = run.attempts[0]!;
    return { ...run, batons: [run.batons[0]!, baton], attempts: [attempt] };
  }

  it("marks the pool of the model that the failure names, and the baton's own pool when it names none", () => {
    const run = runningRun();
    const named = step(run, failed({ kind: "rateLimit", rule: "claude-cooling-down", modelId: SONNET, resetsAt: NOW + SAMPLE_MS }), ctx({}));
    expect(named.effects.find((effect) => effect.type === "markPool")).toMatchObject({
      pool: SONNET_POOL, failedAt: NOW, classification: { modelId: SONNET, resetsAt: NOW + SAMPLE_MS },
    });
    const plain = step(run, failed({ kind: "rateLimit", rule: "external-log-rate" }), ctx({}));
    expect(plain.effects.find((effect) => effect.type === "markPool")).toMatchObject({ pool: "claude-code" });
  });

  it("clears the pool the baton used, and its model's, once it has run long enough and nobody has marked them since", () => {
    const run = runningRun();
    const pools = { "claude-code": pool(NOW + 5_000, { version: 4 }), [`claude-code:${OPUS}`]: pool(NOW + 5_000, { version: 2 }) };
    const stable = step(run, { type: "batonStable", tag: effectTag(run) }, ctx(pools));
    const clears = stable.effects.filter((effect) => effect.type === "clearPool");
    expect(clears).toEqual([
      { type: "clearPool", pool: "claude-code", versionSeen: 4, tag: effectTag(run) },
      { type: "clearPool", pool: `claude-code:${OPUS}`, versionSeen: 2, tag: effectTag(run) },
    ]);
  });

  it("does not clear the pool of another model: an Opus baton that ran well says nothing about Sonnet", () => {
    const run = runningRun();
    const pools = { [SONNET_POOL]: pool(NOW + SAMPLE_MS, { version: 3 }) };
    expect(step(run, { type: "batonStable", tag: effectTag(run) }, ctx(pools)).effects.filter((effect) => effect.type === "clearPool")).toEqual([]);
  });

  it("clears the Sonnet pool when a Sonnet baton ran well, and not when the pool was marked after the baton started", () => {
    const run = runningRun({ modelId: SONNET }, { modelId: SONNET, stepId: "sonnet", poolVersionSeen: 3 });
    const clears = (pools: Record<string, PoolState>) => step(run, { type: "batonStable", tag: effectTag(run) }, ctx(pools)).effects.filter((effect) => effect.type === "clearPool");
    expect(clears({ [SONNET_POOL]: pool(NOW + SAMPLE_MS, { version: 3 }) })).toEqual([{ type: "clearPool", pool: SONNET_POOL, versionSeen: 3, tag: effectTag(run) }]);
    // Marked again by a later failure: its version is past what the baton saw.
    expect(clears({ [SONNET_POOL]: pool(NOW + SAMPLE_MS, { version: 9 }) })).toEqual([]);
  });

  it("uses the model the host says a step with no model runs on, to know which model pool is its own", () => {
    const run = withoutModel(runningRun({}, { stepId: "plain", poolVersionSeen: 3 }));
    const pools = { [SONNET_POOL]: pool(NOW + SAMPLE_MS, { version: 3 }) };
    expect(step(run, { type: "batonStable", tag: effectTag(run) }, ctx(pools, { defaultModels: { "claude-code": SONNET } })).effects.filter((effect) => effect.type === "clearPool"))
      .toEqual([{ type: "clearPool", pool: SONNET_POOL, versionSeen: 3, tag: effectTag(run) }]);
    expect(step(run, { type: "batonStable", tag: effectTag(run) }, ctx(pools)).effects.filter((effect) => effect.type === "clearPool")).toEqual([]);
  });

  it("starts an attempt with the highest version of the pools it will use, so that a later mark is told from them", () => {
    const queued = { ...runningRun(), state: "queued" as const, batons: [runningRun().batons[0]!], attempts: [], usedSteps: [], selected: { stepId: "sonnet", packageHash: "h" } };
    const pools = { "claude-code": pool(NOW - 5, { version: 4, retryAt: NOW - 1 }), [SONNET_POOL]: pool(NOW - 5, { version: 7, retryAt: NOW - 1 }) };
    const started = step(queued, { type: "originReviewed", result: "passed", tag: effectTag(queued) }, ctx(pools));
    expect(started.run.state).toBe("starting");
    expect(started.run.attempts.at(-1)).toMatchObject({ stepId: "sonnet", pool: "claude-code", poolVersionSeen: 7 });
  });
});
