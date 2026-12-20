import { describe, expect, it } from "vitest";
import { classify, DEEPSEEK_BALANCE_RULE, DEEPSEEK_HARNESS_ID, isFailureEvidence, isQuotaFailure } from "../../src/core/classify.js";
import type { FailureEvidence } from "../../src/core/model.js";

// W20 (design D25, §7): a failed DeepSeek turn whose balance, read just afterwards, was used up (not above 0) is a quota failure.
const evidence: FailureEvidence = {
  threadId: "thread", turnId: "turn", harnessId: DEEPSEEK_HARNESS_ID, turnStatus: "failed", hostGeneration: "generation",
};
const spent: FailureEvidence = { ...evidence, balanceExhausted: true };
const invalidOutcome = "DeepSeek Harness returned an invalid Turn outcome";

describe("W20 rule deepseek-balance (§7)", () => {
  it("names the harness and the rule as the design does", () => {
    expect(DEEPSEEK_HARNESS_ID).toBe("deepseek-harness");
    expect(DEEPSEEK_BALANCE_RULE).toBe("deepseek-balance");
  });

  it("classifies a failed DeepSeek turn with a used-up balance as quota that does not recover by itself", () => {
    const result = classify(spent);
    expect(result).toEqual({ kind: "quota", rule: "deepseek-balance", noAutoRecovery: true });
    expect(isQuotaFailure(result)).toBe(true);
    expect(isFailureEvidence(spent)).toBe(true);
  });

  it("is ahead of the host-log rules and of the message rules", () => {
    for (const logCode of ["nativeFailure", "authenticationRequired", "rateLimited", "quotaExhausted", "anotherCode"]) {
      expect(classify({ ...spent, logCode })).toEqual({ kind: "quota", rule: "deepseek-balance", noAutoRecovery: true });
    }
    expect(classify({ ...spent, message: invalidOutcome })).toEqual({ kind: "quota", rule: "deepseek-balance", noAutoRecovery: true });
    expect(classify({ ...spent, logCode: "nativeFailure", message: "anything the adapter said" }, 1_000))
      .toEqual({ kind: "quota", rule: "deepseek-balance", noAutoRecovery: true });
  });

  it("does not apply when the balance is above 0, when there is no evidence of it, or when the evidence says no", () => {
    // What the failure was judged as before W20, with the same inputs.
    expect(classify({ ...evidence, logCode: "nativeFailure" })).toEqual({ kind: "other", rule: "external-log-other" });
    expect(classify({ ...evidence, logCode: "nativeFailure", balanceExhausted: false })).toEqual({ kind: "other", rule: "external-log-other" });
    expect(classify({ ...evidence, message: invalidOutcome })).toEqual({ kind: "other", rule: "deepseek-invalid-outcome" });
    expect(classify({ ...evidence, message: invalidOutcome, balanceExhausted: false })).toEqual({ kind: "other", rule: "deepseek-invalid-outcome" });
    expect(classify(evidence)).toEqual({ kind: "unknown", rule: "unrecognized" });
    expect(classify({ ...evidence, logCode: "quotaExhausted" })).toEqual({ kind: "quota", rule: "external-log-quota" });
  });

  it.each([
    ["codex", "You've hit your usage limit.", undefined, { kind: "quota", rule: "codex-usage" }],
    ["codex", "request failed", undefined, { kind: "other", rule: "codex-message" }],
    ["codex", undefined, undefined, { kind: "unknown", rule: "codex-no-message" }],
    ["claude-code", "Claude Code billing or credit limit reached", undefined, { kind: "quota", rule: "claude-billing", noAutoRecovery: true }],
    ["claude-code", undefined, "authenticationRequired", { kind: "other", rule: "external-log-auth" }],
    ["pi", undefined, "nativeFailure", { kind: "other", rule: "external-log-other" }],
    ["pi", undefined, undefined, { kind: "unknown", rule: "unrecognized" }],
    ["workbuddy", undefined, "rateLimited", { kind: "rateLimit", rule: "external-log-rate" }],
    ["antigravity", "Antigravity refused the prompt", undefined, { kind: "other", rule: "antigravity-refused" }],
  ])("does not apply to another agent: %s %s %s", (harnessId, message, logCode, expected) => {
    expect(classify({
      ...evidence, harnessId, balanceExhausted: true,
      ...(message === undefined ? {} : { message }), ...(logCode === undefined ? {} : { logCode }),
    })).toEqual(expected);
  });

  it.each(["completed", "interrupted", "running", ""])("does not apply to a turn that is %s (I10)", (turnStatus) => {
    const result = classify({ ...spent, turnStatus });
    expect(result).toEqual({ kind: "unknown", rule: "not-failed" });
    expect(isQuotaFailure(result)).toBe(false);
    expect(isFailureEvidence({ ...spent, turnStatus })).toBe(false);
  });

  it("does not touch Antigravity's rule 0 or the evidence it is given", () => {
    const given = { ...spent };
    classify(given);
    expect(given).toEqual({ ...evidence, balanceExhausted: true });
    expect(classify({
      ...evidence, harnessId: "antigravity", turnStatus: "completed", balanceExhausted: true,
      message: "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 30s.",
    }, 5_000)).toEqual({ kind: "quota", rule: "antigravity-quota", resetsAt: 35_000 });
  });
});
