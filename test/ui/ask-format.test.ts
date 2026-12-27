import { describe, expect, it } from "vitest";
import { RULE_NAMES } from "../../src/core/classify.js";
import type { HarnessInfo, RunSummary } from "../../src/core/rpc.js";
import { formatCustomReminder, formatQuotaSource, formatUnavailableReason, isSimulatedAsk } from "../../src/ui/ask-format.js";
import { ruleLabel } from "../../src/ui/rule-labels.js";

const harnesses: HarnessInfo[] = [
  {
    id: "claude-code", name: "Claude Code", available: true, permissionNote: "auto", quotaDetectable: true,
    models: [{ id: "claude-opus-5-5", label: "claude-opus-5-5", thinking: ["high"] }],
  },
  { id: "codex", name: "Codex", available: true, permissionNote: "fullAccess", quotaDetectable: true, models: [] },
];

function runOf(harnessId: string, failureRule?: string, modelId?: string): RunSummary {
  return {
    id: "run-1", state: "asking", stateSince: 0, hold: false, sendRevoked: false,
    originThreadId: "origin", originTitle: "Task", cwd: "~/work", chainName: "", chainId: "default",
    batons: [{
      threadId: "origin", harnessId, startedAt: 0, outcome: "quota",
      ...(modelId === undefined ? {} : { modelId }),
      ...(failureRule === undefined ? {} : { failureRule }),
    }],
    attempts: [],
  };
}

describe("W22 part A: why the relay is asked (D27)", () => {
  // The line says who failed and why, by the rule that judged it: the same words as the records page (design §14).
  it.each<[string, string | undefined, string | undefined, string, string]>([
    ["claude-code", "simulated", undefined, "Claude Code · 模拟的额度失败", "Claude Code · Simulated quota failure"],
    ["claude-code", "external-log-rate", undefined, "Claude Code · 请求太频繁", "Claude Code · Rate limited"],
    ["claude-code", "claude-rate", undefined, "Claude Code · 请求太频繁", "Claude Code · Rate limited"],
    ["codex", "codex-usage", undefined, "Codex · Codex 用量到上限", "Codex · Codex usage limit reached"],
    ["claude-code", "claude-usage", undefined, "Claude Code · Claude 用量到上限", "Claude Code · Claude usage limit reached"],
    ["claude-code", "external-log-quota", undefined, "Claude Code · 宿主日志：额度用完", "Claude Code · Host log: quota exhausted"],
    ["claude-code", "external-log-rate", "claude-opus-5-5", "Claude Code · claude-opus-5-5 · 请求太频繁", "Claude Code · claude-opus-5-5 · Rate limited"],
    // No rule on record, or one this page does not know: the sentence it always had.
    ["claude-code", undefined, undefined, "Claude Code 额度用完", "Claude Code ran out of quota"],
    ["claude-code", "some-future-rule", undefined, "Claude Code 额度用完", "Claude Code ran out of quota"],
    ["claude-code", undefined, "claude-opus-5-5", "Claude Code · claude-opus-5-5 额度用完", "Claude Code · claude-opus-5-5 ran out of quota"],
  ])("writes %s / %s / %s as the cause", (harnessId, rule, modelId, zh, en) => {
    const run = runOf(harnessId, rule, modelId);
    expect(formatQuotaSource(harnesses, run, "zh")).toBe(zh);
    expect(formatQuotaSource(harnesses, run, "en")).toBe(en);
  });

  it("has one table of rule names: the records page and the card read the same words", () => {
    expect(ruleLabel("simulated")).toEqual(["模拟的额度失败", "Simulated quota failure"]);
    expect(ruleLabel("external-log-rate")).toEqual(["请求太频繁", "Rate limited"]);
    expect(ruleLabel("codex-usage")).toEqual(["Codex 用量到上限", "Codex usage limit reached"]);
    expect(ruleLabel("not-a-rule")).toBeUndefined();
  });

  it("has words for every rule that the judging can give, so no failure is written as 「其他原因」", () => {
    for (const rule of RULE_NAMES) expect(ruleLabel(rule), `the words for ${rule}`).toBeDefined();
    expect(RULE_NAMES).toContain("claude-cooling-down");
    expect(ruleLabel("claude-cooling-down")).toEqual(["请求太频繁", "Rate limited"]);
  });

  // W22, the review: the tag goes with this question, not with how the run began. The question is about the failure of the last baton.
  it("knows that the question is about a simulation by the rule of the baton that failed last", () => {
    expect(isSimulatedAsk(runOf("codex", "simulated"))).toBe(true);
    expect(isSimulatedAsk(runOf("codex", "codex-usage"))).toBe(false);
    expect(isSimulatedAsk(runOf("codex"))).toBe(false);
    // The run began as a simulation, was relayed, and the baton that took over failed for real: the question now is not about a simulation.
    const relayed = runOf("codex", "simulated");
    relayed.batons.push({ threadId: "next", harnessId: "claude-code", startedAt: 1, endedAt: 2, outcome: "quota", failureRule: "external-log-rate" });
    expect(isSimulatedAsk(relayed)).toBe(false);
    // And with no rule on record for that baton it is not one either, whatever the origin's was.
    const unknown = runOf("codex", "simulated");
    unknown.batons.push({ threadId: "next", harnessId: "claude-code", startedAt: 1 });
    expect(isSimulatedAsk(unknown)).toBe(false);
  });
});

// W22 part B (D27): a model that is rate limited is named, with the time it comes back.
describe("W22 part B: the words for a model that is rate limited", () => {
  const NOW = new Date(2026, 11, 16, 12, 0, 0).valueOf();
  const at = (hours: number, minutes: number) => new Date(2026, 11, 16, hours, minutes, 0).valueOf();
  const pools = (retryAt: number, exhaustedAt = NOW - 60_000) => ({
    "claude-code:claude-sonnet-5-5": { version: 3, exhaustedAt, retryAt, tries: 1 },
  });
  const failedRun = (patch: Partial<RunSummary["batons"][number]> = {}): RunSummary => {
    const run = runOf("claude-code", "external-log-rate");
    run.batons[0] = { ...run.batons[0]!, endedAt: NOW - 60_000, pool: "claude-code", ...patch };
    return run;
  };

  it("writes a step that a model pool holds back as 「model 限流，约 HH:MM 恢复」", () => {
    const option = { stepId: "s", harnessId: "claude-code", modelId: "claude-sonnet-5-5", pool: "claude-code", available: false, retryAt: at(14, 19), limitedModelId: "claude-sonnet-5-5" };
    expect(formatUnavailableReason(option, NOW, "zh")).toBe("claude-sonnet-5-5 限流，约 14:19 恢复");
    expect(formatUnavailableReason(option, NOW, "en")).toBe("claude-sonnet-5-5 rate limited, resets ~14:19");
    // A step that the agent's own pool holds back is worded as before.
    const { limitedModelId: _model, ...agentWide } = option;
    expect(formatUnavailableReason(agentWide, NOW, "zh")).toBe("额度约 14:19 恢复");
  });

  it("names the model and the time in the line that says why the relay is asked, when this failure marked that model's pool", () => {
    expect(formatQuotaSource(harnesses, failedRun(), "zh", pools(at(14, 19)), NOW)).toBe("Claude Code · claude-sonnet-5-5 限流，约 14:19 恢复");
    expect(formatQuotaSource(harnesses, failedRun(), "en", pools(at(14, 19)), NOW)).toBe("Claude Code · claude-sonnet-5-5 rate limited, resets ~14:19");
  });

  it("writes a model once: the one the limit names is the baton's own", () => {
    const own = failedRun({ modelId: "claude-sonnet-5-5" });
    expect(formatQuotaSource(harnesses, own, "zh", pools(at(14, 19)), NOW)).toBe("Claude Code · claude-sonnet-5-5 限流，约 14:19 恢复");
    expect(formatQuotaSource(harnesses, own, "en", pools(at(14, 19)), NOW)).toBe("Claude Code · claude-sonnet-5-5 rate limited, resets ~14:19");
    // Also when the catalog gives the model another name: the limit's words carry it.
    const named = [{ ...harnesses[0]!, models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5", thinking: [] }] }];
    expect(formatQuotaSource(named, own, "zh", pools(at(14, 19)), NOW)).toBe("Claude Code · claude-sonnet-5-5 限流，约 14:19 恢复");
    // Without a limit on show, the model is written with the agent as before.
    expect(formatQuotaSource(named, own, "zh", {}, NOW)).toBe("Claude Code · Sonnet 5.5 · 请求太频繁");
    // Another model than the baton's is not the same one twice.
    expect(formatQuotaSource(harnesses, failedRun({ modelId: "claude-opus-5-5" }), "zh", pools(at(14, 19)), NOW))
      .toBe("Claude Code · claude-opus-5-5 · claude-sonnet-5-5 限流，约 14:19 恢复");
  });

  it("writes the rule's own words when no pool was marked by this failure, or the time has come", () => {
    // The mark is older than the failure (another failure marked it, or this one did not).
    expect(formatQuotaSource(harnesses, failedRun(), "zh", pools(at(14, 19), NOW - 3_600_000), NOW)).toBe("Claude Code · 请求太频繁");
    expect(formatQuotaSource(harnesses, failedRun(), "zh", {}, NOW)).toBe("Claude Code · 请求太频繁");
    expect(formatQuotaSource(harnesses, failedRun(), "zh")).toBe("Claude Code · 请求太频繁");
    // The pool of another agent, or one that does not begin with this baton's pool and a colon, is not this failure's.
    expect(formatQuotaSource(harnesses, failedRun({ pool: "other" }), "zh", pools(at(14, 19)), NOW)).toBe("Claude Code · 请求太频繁");
    // Its time has come: nothing is held back any more, and the line says what happened, not what is still on.
    expect(formatQuotaSource(harnesses, failedRun(), "zh", pools(NOW - 1), NOW)).toBe("Claude Code · 请求太频繁");
  });

  it("does not take the model's pool for the mark of a simulated failure, which marks none", () => {
    expect(formatQuotaSource(harnesses, failedRun({ failureRule: "simulated" }), "zh", pools(at(14, 19)), NOW)).toBe("Claude Code · 模拟的额度失败");
  });

  it("reminds of the model's pool beside a custom combination of that model, or of the default model of the agent", () => {
    const claude = { ...harnesses[0]!, defaultModelId: "claude-sonnet-5-5" };
    const both = [claude, harnesses[1]!];
    const choice = (modelId?: string) => ({ kind: "custom" as const, harnessId: "claude-code", ...(modelId === undefined ? {} : { modelId }) });
    expect(formatCustomReminder(pools(at(14, 19)), both, choice("claude-sonnet-5-5"), NOW, "zh")).toBe("claude-sonnet-5-5 限流，约 14:19 恢复。仍可以选用。");
    expect(formatCustomReminder(pools(at(14, 19)), both, choice(), NOW, "en")).toBe("claude-sonnet-5-5 rate limited, resets ~14:19. You can still use it.");
    expect(formatCustomReminder(pools(at(14, 19)), both, choice("claude-opus-5-5"), NOW, "zh")).toBeUndefined();
    expect(formatCustomReminder(pools(at(14, 19)), harnesses, choice(), NOW, "zh")).toBeUndefined();
  });
});
