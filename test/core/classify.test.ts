import { expect, test } from "vitest";
import { ANTIGRAVITY_QUOTA_RULE, classify, isFailureEvidence, isQuotaFailure } from "../../src/core/classify.js";
import type { FailureEvidence } from "../../src/core/model.js";
import samples from "../fixtures/failure-samples.json";

const evidence: FailureEvidence = {
  threadId: "thread",
  turnId: "turn",
  harnessId: "claude-code",
  turnStatus: "failed",
  hostGeneration: "generation",
};
const billing = "Claude Code billing or credit limit reached";
const usage = "Claude Code usage limit reached";
const rate = "Claude Code rate limit reached";
const codexUsage = "You've hit your usage limit.";
const agyQuota = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 42m31s.";
const observedAt = Date.UTC(2026, 11, 2, 10, 0, 0);

test.each(samples)("classifies the S3 fixture $harnessId $status $message", (sample) => {
  const result = classify({
    ...evidence,
    harnessId: sample.harnessId,
    turnStatus: sample.status,
    message: sample.message,
  });
  expect(result.kind).toBe(sample.expectedKind);
  expect(result.resetsAt ?? null).toBe(
    sample.expectedResetsAt === null ? null : Date.parse(sample.expectedResetsAt),
  );
  expect(result.noAutoRecovery ?? false).toBe(sample.message === billing);
});

test.each([
  ["authenticationRequired", "other", "external-log-auth"],
  ["quotaExhausted", "quota", "external-log-quota"],
  ["rateLimited", "rateLimit", "external-log-rate"],
  ["anotherCode", "other", "external-log-other"],
])("uses the external log code %s", (logCode, kind, rule) => {
  expect(classify({ ...evidence, harnessId: "pi", logCode })).toEqual({ kind, rule });
});

test("keeps the log classification while supplementing only quota-like Claude Code rules", () => {
  const message = `${usage} (resets at 2026-12-02T09:00:00+08:00)`;
  expect(classify({ ...evidence, logCode: "rateLimited", message })).toEqual({
    kind: "rateLimit",
    rule: "external-log-rate",
    resetsAt: Date.parse("2026-12-02T01:00:00Z"),
  });
  expect(classify({ ...evidence, logCode: "quotaExhausted", message: billing })).toEqual({
    kind: "quota",
    rule: "external-log-quota",
    noAutoRecovery: true,
  });
  expect(classify({ ...evidence, logCode: "authenticationRequired", message: billing })).toEqual({
    kind: "other",
    rule: "external-log-auth",
  });
  expect(classify({ ...evidence, logCode: "anotherCode", message })).toEqual({
    kind: "other",
    rule: "external-log-other",
  });
  expect(classify({ ...evidence, harnessId: "pi", logCode: "quotaExhausted", message })).toEqual({
    kind: "quota",
    rule: "external-log-quota",
  });
});

test.each([
  "2026-12-02T01:00:00",
  "2026-12-02",
  "2026-02-29T01:00:00.000Z",
  "2026-12-02T01:00:00-24:00",
  "2026-12-02T01:00:00Z extra",
  "Dec 2, 2026 at 01:00 UTC",
  "",
])("preserves the Claude rule and ignores an invalid reset time %s", (invalid) => {
  expect(classify({ ...evidence, message: `${rate} (resets at ${invalid})` })).toEqual({
    kind: "rateLimit",
    rule: "claude-rate",
  });
});

test("accepts a zoned ISO timestamp on the rate message independently of the local time zone", () => {
  expect(classify({ ...evidence, message: `${rate} (resets at 2028-02-29T09:15:30.250-05:30)` })).toEqual({
    kind: "rateLimit",
    rule: "claude-rate",
    resetsAt: Date.parse("2028-02-29T14:45:30.250Z"),
  });
});

test("matches only the designated harness and the specified text shape", () => {
  expect(classify({ ...evidence, harnessId: "codex", message: codexUsage, logCode: "authenticationRequired" }))
    .toEqual({ kind: "quota", rule: "codex-usage" });
  expect(classify({ ...evidence, harnessId: "codex", message: "request failed", logCode: "quotaExhausted" }))
    .toEqual({ kind: "other", rule: "codex-message" });
  expect(classify({ ...evidence, harnessId: "codex", logCode: "quotaExhausted" }))
    .toEqual({ kind: "unknown", rule: "codex-no-message" });
  expect(classify({ ...evidence, harnessId: "pi", message: usage }))
    .toEqual({ kind: "unknown", rule: "unrecognized" });
  expect(classify({ ...evidence, message: `${usage} with a different ending` }))
    .toEqual({ kind: "unknown", rule: "unrecognized" });
});

test("rule 0 classifies Antigravity 429 RESOURCE_EXHAUSTED replies on completed and failed turns with reset duration", () => {
  const expected = {
    kind: "quota",
    rule: ANTIGRAVITY_QUOTA_RULE,
    resetsAt: observedAt + (42 * 60 + 31) * 1_000,
  };
  expect(classify({ ...evidence, harnessId: "antigravity", turnStatus: "completed", message: agyQuota }, observedAt))
    .toEqual(expected);
  expect(classify({ ...evidence, harnessId: "antigravity", turnStatus: "failed", message: agyQuota }, observedAt))
    .toEqual(expected);
  expect(classify({
    ...evidence, harnessId: "antigravity", turnStatus: "completed",
    message: agyQuota.replace(/^⚠\s*/, ""),
  }, observedAt)).toEqual(expected);
  expect(classify({
    ...evidence, harnessId: "antigravity", turnStatus: "completed",
    message: `  ⚠️  ${agyQuota.replace(/^⚠\s*/, "")}`,
  }, observedAt)).toEqual(expected);
  expect(classify({
    ...evidence, harnessId: "antigravity", turnStatus: "completed",
    message: "RESOURCE_EXHAUSTED (code 429): Quota exceeded. Resets in 1h5m.",
  }, observedAt)).toEqual({
    kind: "quota",
    rule: ANTIGRAVITY_QUOTA_RULE,
    resetsAt: observedAt + 65 * 60_000,
  });
  expect(classify({
    ...evidence, harnessId: "antigravity", turnStatus: "completed",
    message: "RESOURCE_EXHAUSTED (code 429): Quota exceeded. Resets in 30s",
  }, observedAt)).toEqual({
    kind: "quota",
    rule: ANTIGRAVITY_QUOTA_RULE,
    resetsAt: observedAt + 30_000,
  });
  expect(classify({
    ...evidence, harnessId: "antigravity", turnStatus: "completed",
    message: "RESOURCE_EXHAUSTED (code 429): Quota exceeded. Resets in 1d2h3m4s.",
  }, observedAt)).toEqual({
    kind: "quota",
    rule: ANTIGRAVITY_QUOTA_RULE,
    resetsAt: observedAt + (((24 + 2) * 60 + 3) * 60 + 4) * 1_000,
  });
});

test.each([
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached.",
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in soon.",
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 0s.",
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in -5m.",
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 42m31x.",
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 10m10m.",
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 30s5m.",
  "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 30s.5",
])("omits resetsAt when Antigravity reset duration cannot be parsed (%s)", (message) => {
  expect(classify({ ...evidence, harnessId: "antigravity", turnStatus: "completed", message }, observedAt))
    .toEqual({ kind: "quota", rule: ANTIGRAVITY_QUOTA_RULE });
});

test("omits resetsAt for Antigravity rule 0 when observedAt is missing or non-finite", () => {
  expect(classify({ ...evidence, harnessId: "antigravity", turnStatus: "completed", message: agyQuota }))
    .toEqual({ kind: "quota", rule: ANTIGRAVITY_QUOTA_RULE });
  expect(classify({ ...evidence, harnessId: "antigravity", turnStatus: "completed", message: agyQuota }, Number.NaN))
    .toEqual({ kind: "quota", rule: ANTIGRAVITY_QUOTA_RULE });
});

test("does not match rule 0 for other harnesses or normal Antigravity replies", () => {
  for (const harnessId of ["codex", "claude-code", "pi", "deepseek-harness", "workbuddy"]) {
    expect(classify({ ...evidence, harnessId, turnStatus: "completed", message: agyQuota }, observedAt))
      .toEqual({ kind: "unknown", rule: "not-failed" });
    expect(isQuotaFailure(classify({ ...evidence, harnessId, turnStatus: "failed", message: agyQuota }, observedAt)))
      .toBe(false);
  }
  for (const message of [
    "Task completed cleanly.",
    `Quoted error: ${agyQuota}`,
    "⚠ RESOURCE_EXHAUSTED (code 500): Internal error.",
    "",
  ]) {
    expect(classify({ ...evidence, harnessId: "antigravity", turnStatus: "completed", message }, observedAt))
      .toEqual({ kind: "unknown", rule: "not-failed" });
  }
});

test("isFailureEvidence recognizes failed turns and Antigravity rule 0 completed turns only", () => {
  expect(isFailureEvidence({ harnessId: "codex", turnStatus: "failed" })).toBe(true);
  expect(isFailureEvidence({ harnessId: "antigravity", turnStatus: "completed", message: agyQuota })).toBe(true);
  expect(isFailureEvidence({ harnessId: "antigravity", turnStatus: "failed", message: agyQuota })).toBe(true);
  expect(isFailureEvidence({ harnessId: "antigravity", turnStatus: "completed", message: "All done." })).toBe(false);
  expect(isFailureEvidence({ harnessId: "antigravity", turnStatus: "interrupted", message: agyQuota })).toBe(false);
  expect(isFailureEvidence({ harnessId: "codex", turnStatus: "completed", message: agyQuota })).toBe(false);
});

test("I10: non-failed statuses never classify as quota or rateLimit except Antigravity rule 0", () => {
  const quotaEvidence = [
    { ...evidence, harnessId: "codex", message: codexUsage },
    { ...evidence, harnessId: "codex", message: "You’ve hit your usage limit." },
    { ...evidence, harnessId: "pi", logCode: "quotaExhausted" },
    { ...evidence, harnessId: "pi", logCode: "rateLimited" },
    { ...evidence, message: billing },
    { ...evidence, message: usage },
    { ...evidence, message: rate },
    { ...evidence, message: `${rate} (resets at 2026-12-02T01:00:00Z)`, logCode: "quotaExhausted" },
  ];
  for (const input of quotaEvidence) {
    expect(isQuotaFailure(classify(input, observedAt))).toBe(true);
    for (const turnStatus of ["running", "completed", "interrupted", "creating", "FAILED", "failed ", ""]) {
      expect(classify({ ...input, turnStatus }, observedAt)).toEqual({ kind: "unknown", rule: "not-failed" });
    }
  }
  const antigravityNonRule0Completed: FailureEvidence[] = [
    { ...evidence, harnessId: "antigravity", turnStatus: "completed", message: "Finished work." },
    { ...evidence, harnessId: "antigravity", turnStatus: "completed", message: `Note: ${agyQuota}` },
    { ...evidence, harnessId: "antigravity", turnStatus: "completed", message: "Antigravity refused the prompt" },
    { ...evidence, harnessId: "antigravity", turnStatus: "completed", logCode: "quotaExhausted" },
    { ...evidence, harnessId: "antigravity", turnStatus: "completed", logCode: "rateLimited" },
    { ...evidence, harnessId: "antigravity", turnStatus: "completed" },
  ];
  for (const input of antigravityNonRule0Completed) {
    expect(classify(input, observedAt)).toEqual({ kind: "unknown", rule: "not-failed" });
  }
  for (const turnStatus of ["running", "interrupted", "creating", "COMPLETED", ""]) {
    expect(classify({ ...evidence, harnessId: "antigravity", turnStatus, message: agyQuota }, observedAt))
      .toEqual({ kind: "unknown", rule: "not-failed" });
  }
});
