import { describe, expect, it } from "vitest";
import {
  defaultThinkingOf, describeAsking, explicitChoice, isCustomStep, isStepSelectable, nextRetryAt, plannedStep, selectStep, thinkingChoices, validCustomChoice,
} from "../../src/core/chain.js";
import { ASK_REMINDER_INTERVAL_MS } from "../../src/core/limits.js";
import { effectTag, step } from "../../src/core/machine.js";
import type { MachineContext, MachineEvent } from "../../src/core/machine.js";
import type { Baton, PoolState, RelayRun, RunState } from "../../src/core/model.js";
import type { HarnessInfo } from "../../src/core/rpc.js";

const NOW = 1_000_000;
const pool = (retryAt: number, patch: Partial<PoolState> = {}): PoolState => ({
  version: 1, exhaustedAt: NOW - 10_000, retryAt, tries: 1, ...patch,
});

function makeRun(state: RunState, patch: Partial<RelayRun> = {}): RelayRun {
  const originBaton: Baton = {
    threadId: "origin", watchedTurnId: "turn-0", attemptN: null,
    harnessId: "codex", pool: "codex", startedAt: 100, endedAt: 200, outcome: "quota", failureRule: "codex-usage",
  };
  return {
    id: "run-custom",
    origin: { threadId: "origin", title: "Fix tests", harnessId: "codex", failedTurnId: "turn-0" },
    cwd: "/work", cwdReal: "/work", cwdId: { dev: 1, ino: 2 },
    chain: {
      id: "default", name: "Default", whenExhausted: "wait",
      steps: [
        { id: "step-claude", harnessId: "claude-code", modelId: "claude-opus-5-5", thinkingOptionId: "max", enabled: true },
        { id: "step-codex", harnessId: "codex", modelId: "gpt-6.2-sol", thinkingOptionId: "ultra", enabled: true },
        { id: "step-deepseek", harnessId: "deepseek-harness", modelId: "deepseek-v4-pro", enabled: true },
        { id: "step-disabled", harnessId: "pi", enabled: false },
      ],
    },
    maxHops: 6, batons: [originBaton], attempts: [], cycle: 0, usedSteps: [], deadSteps: [],
    sendRevoked: false, hold: false, state, stateSince: NOW - 10_000, createdAt: 200, updatedAt: NOW - 10_000,
    ...(state === "asking" ? { askReminderAt: NOW + ASK_REMINDER_INTERVAL_MS } : {}),
    ...patch,
  };
}

function makeCtx(patch: Partial<MachineContext> = {}): MachineContext {
  return {
    now: NOW,
    settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: true },
    pools: { codex: pool(NOW + 1_800_000) },
    hostGeneration: "gen-1", reconciled: true, canDequeue: true,
    ...patch,
  };
}

const answer = (run: RelayRun, choice: Extract<MachineEvent, { type: "runs.answer" }>["choice"], ctx = makeCtx()) =>
  step(run, { type: "runs.answer", choice }, ctx);

describe("W22 part C: asking lets the user choose any step, and any agent, model and thinking level (D27)", () => {
  describe("a step of the chain whose pool is out, or that the host refused earlier, can be chosen", () => {
    it("takes a step whose pool is unavailable, and goes on to pack and start it although the pool is still out", () => {
      const asked = makeRun("asking");
      const answered = answer(asked, { kind: "step", stepId: "step-codex" });
      expect(answered.run).toMatchObject({ state: "packing", chosenStepId: "step-codex" });

      // Packing keeps the user's choice: it is not sent back to the question because the pool is out.
      const ready = step(answered.run, { type: "packingReady", reuseCaptured: false, tag: effectTag(answered.run) }, makeCtx());
      expect(ready.run.state).toBe("packing");
      expect(ready.effects.at(-1)).toMatchObject({ type: "pack", stepId: "step-codex" });
      const queued = step(ready.run, { type: "packageReady", stepId: "step-codex", packageHash: "hash-1", tag: effectTag(ready.run) }, makeCtx());
      expect(queued.run).toMatchObject({ state: "queued", selected: { stepId: "step-codex" } });

      // The review at the front of the queue keeps it too.
      const reviewed = step(queued.run, { type: "originReviewed", result: "passed", tag: effectTag(queued.run) }, makeCtx());
      expect(reviewed.run.state).toBe("starting");
      expect(reviewed.run.usedSteps).toEqual(["step-codex"]);
      expect(reviewed.run.attempts.at(-1)).toMatchObject({ stepId: "step-codex", harnessId: "codex", pool: "codex", outcome: "pending" });
      expect(reviewed.effects).toContainEqual({ type: "start", attemptN: 1, tag: effectTag(reviewed.run) });
    });

    it("takes a step the host refused to start earlier, and takes it out of the refused ones", () => {
      const asked = makeRun("asking", { deadSteps: ["step-deepseek", "step-claude"] });
      const answered = answer(asked, { kind: "step", stepId: "step-deepseek" });
      expect(answered.run).toMatchObject({ state: "packing", chosenStepId: "step-deepseek", deadSteps: ["step-claude"] });
      const ready = step(answered.run, { type: "packingReady", reuseCaptured: false, tag: effectTag(answered.run) }, makeCtx());
      expect(ready.effects.at(-1)).toMatchObject({ type: "pack", stepId: "step-deepseek" });
    });

    it("still refuses a step that is not in the run's chain, one that is switched off, and a plan when none is planned", () => {
      const asked = makeRun("asking");
      expect(answer(asked, { kind: "step", stepId: "step-gone" }).run).toBe(asked);
      expect(answer(asked, { kind: "step", stepId: "step-disabled" }).run).toBe(asked);
      const blocked = makeCtx({ pools: {
        codex: pool(NOW + 1_800_000), "claude-code": pool(NOW + 1_800_000), "deepseek-harness": pool(NOW + 1_800_000),
      } });
      expect(answer(asked, { kind: "plan" }, blocked).run).toBe(asked);
    });

    it("keeps asking when every step of the chain was refused: the user can still pick one again or choose another agent", () => {
      const refused = makeRun("running", {
        batons: [makeRun("running").batons[0]!, {
          threadId: "baton-1", watchedTurnId: "turn-1", attemptN: 1, harnessId: "claude-code", pool: "claude-code", startedAt: NOW - 300_000,
        }],
        deadSteps: ["step-claude", "step-codex", "step-deepseek"],
      });
      const failed: MachineEvent = {
        type: "batonFailed", threadId: "baton-1", turnId: "turn-1", observedAt: NOW,
        classification: { kind: "quota", rule: "codex-usage" },
      };
      expect(step(refused, failed, makeCtx()).run.state).toBe("asking");
    });

    it("lists a step that is out or refused as a choice, with the reminder that goes with it", () => {
      const asking = describeAsking(
        makeRun("asking", { deadSteps: ["step-deepseek"] }), { codex: pool(NOW + 1_800_000) }, NOW,
      );
      expect(asking.options.map(({ stepId, available }) => [stepId, available])).toEqual([
        ["step-claude", true], ["step-codex", false], ["step-deepseek", false],
      ]);
      expect(asking.options.find(({ stepId }) => stepId === "step-codex")).toMatchObject({ retryAt: NOW + 1_800_000 });
      expect(asking.options.find(({ stepId }) => stepId === "step-deepseek")).toMatchObject({ rejected: true });
    });
  });

  describe("a custom choice becomes a step of this run only", () => {
    it("appends one step to the run's own copy of the chain, selects it, and leaves the others as they were", () => {
      const asked = makeRun("asking");
      const answered = answer(asked, { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "high" });
      expect(answered.run.state).toBe("packing");
      expect(answered.run.chosenStepId).toBe("custom-1");
      expect(answered.run.chain.steps.slice(0, 4)).toEqual(asked.chain.steps);
      expect(answered.run.chain.steps).toHaveLength(5);
      const added = answered.run.chain.steps[4]!;
      expect(added).toEqual({ id: "custom-1", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "high", enabled: true });
      expect("pool" in added).toBe(false);
      expect(answered.run.usedSteps).toEqual([]);
      // The run that was given is not changed.
      expect(asked.chain.steps).toHaveLength(4);
    });

    it("leaves the model and the thinking level out when they are left at the default", () => {
      const answered = answer(makeRun("asking"), { kind: "custom", harnessId: "pi" });
      expect(answered.run.chain.steps.at(-1)).toEqual({ id: "custom-1", harnessId: "pi", enabled: true });
    });

    it("gives each one a new id, also when the chain already has a step of that name", () => {
      const asked = makeRun("asking");
      asked.chain.steps.push({ id: "custom-1", harnessId: "pi", enabled: true });
      const first = answer(asked, { kind: "custom", harnessId: "codex" });
      expect(first.run.chosenStepId).toBe("custom-2");
      const { chosenStepId: _chosen, ...rest } = first.run;
      const again = answer({ ...rest, state: "asking", stateSince: NOW, askReminderAt: NOW }, { kind: "custom", harnessId: "codex" });
      expect(again.run.chosenStepId).toBe("custom-3");
    });

    it("starts it through the same packing, queue and review, and records it as used", () => {
      const answered = answer(makeRun("asking"), { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "high" });
      const ready = step(answered.run, { type: "packingReady", reuseCaptured: false, tag: effectTag(answered.run) }, makeCtx());
      expect(ready.effects.at(-1)).toMatchObject({ type: "pack", stepId: "custom-1" });
      const queued = step(ready.run, { type: "packageReady", stepId: "custom-1", packageHash: "hash-1", tag: effectTag(ready.run) }, makeCtx());
      const started = step(queued.run, { type: "originReviewed", result: "passed", tag: effectTag(queued.run) }, makeCtx());
      expect(started.run.state).toBe("starting");
      expect(started.run.usedSteps).toEqual(["custom-1"]);
      expect(started.run.attempts.at(-1)).toMatchObject({
        stepId: "custom-1", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "high", pool: "claude-code",
      });
    });

    it("takes a combination whose pool is out all the same", () => {
      const answered = answer(makeRun("asking"), { kind: "custom", harnessId: "codex", modelId: "gpt-6.2-sol" });
      expect(answered.run).toMatchObject({ state: "packing", chosenStepId: "custom-1" });
      const ready = step(answered.run, { type: "packingReady", reuseCaptured: false, tag: effectTag(answered.run) }, makeCtx());
      expect(ready.effects.at(-1)).toMatchObject({ type: "pack", stepId: "custom-1" });
    });

    it("asks again when the host refuses it, with the refused custom step among the choices", () => {
      const answered = answer(makeRun("asking"), { kind: "custom", harnessId: "pi", modelId: "wren-mini" });
      const ready = step(answered.run, { type: "packingReady", reuseCaptured: false, tag: effectTag(answered.run) }, makeCtx());
      const queued = step(ready.run, { type: "packageReady", stepId: "custom-1", packageHash: "hash-1", tag: effectTag(ready.run) }, makeCtx());
      const started = step(queued.run, { type: "originReviewed", result: "passed", tag: effectTag(queued.run) }, makeCtx());
      const refused = step(started.run, { type: "startRejected", errorCode: "INVALID_ARGUMENT", tag: effectTag(started.run) }, makeCtx());
      expect(refused.run).toMatchObject({ state: "asking", deadSteps: ["custom-1"] });
      const options = describeAsking(refused.run, {}, NOW).options;
      expect(options.at(-1)).toMatchObject({ stepId: "custom-1", harnessId: "pi", modelId: "wren-mini", rejected: true });
      // And the user may try the very same one again.
      const retried = answer(refused.run, { kind: "step", stepId: "custom-1" });
      expect(retried.run).toMatchObject({ state: "packing", chosenStepId: "custom-1", deadSteps: [] });
    });

    it("stops at the start limit like any other answer", () => {
      const run = makeRun("asking", { maxHops: 0 });
      expect(answer(run, { kind: "custom", harnessId: "pi" }).run).toMatchObject({ state: "needsUser", noteCode: "hopLimit" });
    });
  });

  describe("what the catalog offers (the same rule for the backend and the page)", () => {
    const harness = (patch: Partial<HarnessInfo>): HarnessInfo => ({
      id: "claude-code", name: "Claude Code", available: true, permissionNote: "auto", quotaDetectable: true,
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", thinking: ["medium", "high"] },
        { id: "claude-sonnet-5-5", label: "Sonnet 5.5", thinking: ["low"] },
      ],
      defaultModelId: "claude-opus-5-5", defaultThinkingOptionId: "high",
      ...patch,
    });
    // An agent the host has not told the models of: no list, and no default model.
    const codex: HarnessInfo = {
      id: "codex", name: "Codex", available: true, permissionNote: "fullAccess", quotaDetectable: true, models: [],
    };
    const catalog = [harness({}), codex];

    it.each<[string, Parameters<typeof validCustomChoice>[1], boolean]>([
      ["an agent that is in the catalog, at its defaults", { kind: "custom", harnessId: "claude-code" }, true],
      ["a model that the list has", { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5" }, true],
      ["a thinking level of that model", { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "low" }, true],
      ["a thinking level of the default model, with the model at its default", { kind: "custom", harnessId: "claude-code", thinkingOptionId: "medium" }, true],
      ["an agent that the catalog does not have", { kind: "custom", harnessId: "nobody" }, false],
      ["a model that the list does not have", { kind: "custom", harnessId: "claude-code", modelId: "claude-haiku-9" }, false],
      ["a thinking level that the model does not have", { kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "high" }, false],
      ["a thinking level that only another model has, with the default model's list in force", { kind: "custom", harnessId: "claude-code", thinkingOptionId: "low" }, false],
      // No model list for the agent: any model is let through (it cannot be checked), and a thinking level has no list to be in.
      ["any model for an agent with no model list", { kind: "custom", harnessId: "codex", modelId: "gpt-x" }, true],
      ["a thinking level for an agent with no model list", { kind: "custom", harnessId: "codex", thinkingOptionId: "high" }, false],
    ])("%s", (_name, choice, valid) => {
      expect(validCustomChoice(catalog, choice)).toBe(valid);
    });

    it("lists the thinking levels of the chosen model, or of the default model when none is chosen", () => {
      const claude = catalog[0]!;
      expect(thinkingChoices(claude, "claude-sonnet-5-5")).toEqual(["low"]);
      expect(thinkingChoices(claude, undefined)).toEqual(["medium", "high"]);
      expect(thinkingChoices(claude, "claude-haiku-9")).toBeUndefined();
      expect(thinkingChoices(codex, undefined)).toBeUndefined();
    });
  });
});

// The review of part C (fix 1): a custom step is used once. `usedSteps` is cleared when the relay goes round once more, and a step of the
// run's chain that nobody has used is chosen again then. So no automatic choosing may pick a custom step: only the user, by hand.
describe("W22 review fix 1: the custom step is used once; the relay's own choosing leaves it out", () => {
  const roundTwo = (patch: Partial<RelayRun> = {}): RelayRun => makeRun("asking", {
    chain: {
      id: "default", name: "Default", whenExhausted: "wait",
      steps: [
        { id: "step-codex", harnessId: "codex", enabled: true },
        { id: "custom-1", harnessId: "claude-code", modelId: "claude-sonnet-5-5", enabled: true },
      ],
    },
    usedSteps: ["step-codex", "custom-1"], cycle: 1, ...patch,
  });
  const codexOut = { codex: pool(NOW + 1_800_000) };

  it("knows a custom step by its name, which a step of the user's chain cannot have", () => {
    expect(isCustomStep({ id: "custom-1" })).toBe(true);
    expect(isCustomStep({ id: "custom-12" })).toBe(true);
    expect(isCustomStep({ id: "step-codex" })).toBe(false);
    expect(isCustomStep({ id: "0f1e2d3c4b5a69788796a5b4c3d2e1f0" })).toBe(false);
    expect(isCustomStep({ id: "custom" })).toBe(false);
  });

  it("is never selectable by the relay, though it is on, unused, not refused and its pool is free", () => {
    const run = roundTwo({ usedSteps: [] });
    expect(isStepSelectable(run, run.chain.steps[1]!, {}, NOW)).toBe(false);
    expect(isStepSelectable(run, run.chain.steps[0]!, {}, NOW)).toBe(true);
  });

  it("is not picked when the round begins again with nothing used, and is not the plan", () => {
    const fresh = roundTwo({ usedSteps: [] });
    expect(selectStep(fresh, codexOut, NOW)).toBeUndefined();
    // Every step is used and another round is allowed: the plan starts a round, and the custom step is not what it starts with.
    expect(plannedStep(roundTwo(), codexOut, NOW)).toBeUndefined();
    expect(plannedStep(roundTwo(), {}, NOW)).toMatchObject({ step: { id: "step-codex" }, newCycle: true });
    const asking = describeAsking(roundTwo(), codexOut, NOW);
    expect(asking.plannedStepId).toBeUndefined();
  });

  it("is not waited for", () => {
    const only = { chain: { ...roundTwo().chain, steps: [roundTwo().chain.steps[1]!] }, usedSteps: [], deadSteps: [] };
    expect(nextRetryAt(only, { "claude-code": pool(NOW + 600_000) }, NOW)).toBeUndefined();
    // Waiting is for the user's own steps: the custom step's pool recovers sooner and is not counted.
    const both = { chain: roundTwo().chain, usedSteps: [], deadSteps: [] };
    expect(nextRetryAt(both, { codex: pool(NOW + 1_800_000), "claude-code": pool(NOW + 600_000) }, NOW)).toBe(NOW + 1_800_000);
  });

  it("is not taken when a wait ends, though its pool is free and the others are still out", () => {
    const waiting = roundTwo({ state: "waitingReset", retryAt: NOW - 1 });
    const woken = step(waiting, { type: "poolsChanged" }, makeCtx({ pools: codexOut }));
    expect(woken.run.state).toBe("waitingReset");
    expect(woken.run.cycle).toBe(1);
    expect(woken.run.retryAt).toBe(NOW + 1_800_000);
    // With the question off the same: the relay does not go round to the custom step by itself.
    const automatic = step(waiting, { type: "poolsChanged" }, makeCtx({
      pools: codexOut, settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: false },
    }));
    expect(automatic.run.state).toBe("waitingReset");
  });

  it("is not what 「按计划」 confirms when only it is left", () => {
    const asked = roundTwo();
    expect(answer(asked, { kind: "plan" }, makeCtx({ pools: codexOut })).run).toBe(asked);
  });

  it("is still a choice in the question, and the user may choose it again by hand", () => {
    const asked = roundTwo();
    const options = describeAsking(asked, codexOut, NOW).options;
    expect(options.map(({ stepId, available }) => [stepId, available])).toEqual([["step-codex", false], ["custom-1", true]]);
    const again = answer(asked, { kind: "step", stepId: "custom-1" }, makeCtx({ pools: codexOut }));
    expect(again.run).toMatchObject({ state: "packing", chosenStepId: "custom-1", usedSteps: ["step-codex"] });
    const ready = step(again.run, { type: "packingReady", reuseCaptured: false, tag: effectTag(again.run) }, makeCtx({ pools: codexOut }));
    expect(ready.effects.at(-1)).toMatchObject({ type: "pack", stepId: "custom-1" });
  });
});

// The review of part C (fix 2): the host fills in what is not sent (with a role, the role's model and thinking level), so what the form calls
// "default · X" is sent as X: what is seen is what starts. An explicit model and thinking level always win at the host.
describe("W22 review fix 2: a default that has a name is sent by its name", () => {
  const claude: HarnessInfo = {
    id: "claude-code", name: "Claude Code", available: true, permissionNote: "auto", quotaDetectable: true,
    models: [
      { id: "claude-opus-5-5", label: "Opus 5.5", thinking: ["medium", "high"] },
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5", thinking: ["low"] },
    ],
    defaultModelId: "claude-opus-5-5", defaultThinkingOptionId: "high",
  };
  const bare: HarnessInfo = { id: "codex", name: "Codex", available: true, permissionNote: "fullAccess", quotaDetectable: true, models: [] };

  it("sends the default model and the default thinking level by name when both are left at the default", () => {
    expect(explicitChoice(claude, {})).toEqual({ kind: "custom", harnessId: "claude-code", modelId: "claude-opus-5-5", thinkingOptionId: "high" });
  });

  it("sends what was chosen as it was chosen, and names only what was left", () => {
    expect(explicitChoice(claude, { modelId: "claude-sonnet-5-5", thinkingOptionId: "low" }))
      .toEqual({ kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5", thinkingOptionId: "low" });
    expect(explicitChoice(claude, { thinkingOptionId: "medium" }))
      .toEqual({ kind: "custom", harnessId: "claude-code", modelId: "claude-opus-5-5", thinkingOptionId: "medium" });
  });

  it("names the default thinking level only when the model in force offers it", () => {
    // The default level is "high"; Sonnet offers only "low": nothing is named for the level, and the host decides.
    expect(defaultThinkingOf(claude, "claude-sonnet-5-5")).toBeUndefined();
    expect(defaultThinkingOf(claude, undefined)).toBe("high");
    expect(explicitChoice(claude, { modelId: "claude-sonnet-5-5" })).toEqual({ kind: "custom", harnessId: "claude-code", modelId: "claude-sonnet-5-5" });
  });

  it("sends nothing for a model or level that the catalog names no default for", () => {
    expect(explicitChoice(bare, {})).toEqual({ kind: "custom", harnessId: "codex" });
    const noLevel = { ...claude, defaultThinkingOptionId: undefined } as unknown as HarnessInfo;
    delete (noLevel as { defaultThinkingOptionId?: string }).defaultThinkingOptionId;
    expect(explicitChoice(noLevel, {})).toEqual({ kind: "custom", harnessId: "claude-code", modelId: "claude-opus-5-5" });
    expect(defaultThinkingOf(bare, undefined)).toBeUndefined();
  });

  it("is a choice that the backend takes: the names are the catalog's own", () => {
    for (const draft of [{}, { modelId: "claude-sonnet-5-5" }, { thinkingOptionId: "medium" }]) {
      expect(validCustomChoice([claude, bare], explicitChoice(claude, draft))).toBe(true);
    }
  });
});
