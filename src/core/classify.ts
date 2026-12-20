import type { Classification, FailureEvidence, FailureKind } from "./model.js";
import { modelPoolName } from "./pools.js";
import { maskSecrets } from "./redact.js";

export const ANTIGRAVITY_QUOTA_RULE = "antigravity-quota";
/** W20 (D25, §7). The one agent whose quota failures are recognized by its balance, and the rule that does it. */
export const DEEPSEEK_HARNESS_ID = "deepseek-harness";
export const DEEPSEEK_BALANCE_RULE = "deepseek-balance";
/** D27 (§7). The rule `dev.simulateFailure` records: a failure that was asked for, not judged. It has no row in the table below. */
export const SIMULATED_RULE = "simulated";
/** W22 (D27, §7). The rule that takes a Claude Code failure for a rate limit by its original text alone, when no log code says what it was. */
export const CLAUDE_COOLING_RULE = "claude-cooling-down";

const ANTIGRAVITY_QUOTA = /^\s*(?:\u26a0[\ufe0e\ufe0f]?\s*)?RESOURCE_EXHAUSTED \(code 429\)/;
const ANTIGRAVITY_RESETS_IN = /\b[Rr]esets in\s+(?=\d)(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?=$|\s|[.,;!?)\]](?=$|\s))/;
const CLAUDE_BILLING = "Claude Code billing or credit limit reached";
const CLAUDE_LIMIT = /^Claude Code (usage|rate) limit reached(?: \(resets at (.*)\))?$/s;
const EXTERNAL_AUTH = "External Harness authentication required during execution; sign in and retry";
// D27. What the original text of a Claude Code rate limit says: which model has no credential to use now, and for how long. Each part may
// be there without the other. (Seen on 2026-12-16: `… All credentials for model claude-sonnet-5-5 are cooling down (…) (reset after 2h13m42s)`.)
const COOLING_DOWN = /All credentials for model (\S+) are cooling down/;
const RESET_AFTER = /\(reset after (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\)/;
const ZONED_ISO_TIME = /^((?:[+-]\d{6}|\d{4})-\d{2}-(\d{2}))T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

type Rule = readonly [
  rule: string,
  kind: FailureKind,
  matches: (evidence: FailureEvidence, claudeLimit: RegExpExecArray | null) => boolean,
];

function isAntigravityQuota(evidence: Pick<FailureEvidence, "harnessId" | "turnStatus" | "message">): boolean {
  return evidence.harnessId === "antigravity"
    && (evidence.turnStatus === "failed" || evidence.turnStatus === "completed")
    && ANTIGRAVITY_QUOTA.test(evidence.message ?? "");
}

/** The model that the original text names, when a pool can be named for it and it does not look like a credential. */
function coolingModel(evidence: Pick<FailureEvidence, "reply" | "message">): string | undefined {
  for (const text of [evidence.reply, evidence.message]) {
    const model = text === undefined ? undefined : COOLING_DOWN.exec(text)?.[1];
    if (model !== undefined && modelPoolName("claude-code", model) !== undefined && maskSecrets(model) === model) return model;
  }
}

/** The time the original text says it comes back, counted from when the failure was seen. */
function coolingResetsAt(evidence: Pick<FailureEvidence, "reply" | "message">, observedAt: number | undefined): number | undefined {
  if (observedAt === undefined || !Number.isFinite(observedAt)) return;
  for (const text of [evidence.reply, evidence.message]) {
    const [, hours, minutes, seconds] = (text === undefined ? null : RESET_AFTER.exec(text)) ?? [];
    const durationMs = (Number(hours ?? 0) * 3_600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1_000;
    const resetsAt = observedAt + durationMs;
    if (durationMs > 0 && Number.isSafeInteger(resetsAt)) return resetsAt;
  }
}

const RULES: readonly Rule[] = [
  [ANTIGRAVITY_QUOTA_RULE, "quota", (evidence) => isAntigravityQuota(evidence)],
  ["not-failed", "unknown", (evidence) => evidence.turnStatus !== "failed"],
  // W20 (D25): the adapter reports every failed DeepSeek turn the same way, so only the balance read after the failure can tell.
  // It is ahead of the log-code rules because the code the host logs for these failures says nothing about the cause.
  [DEEPSEEK_BALANCE_RULE, "quota", (evidence) =>
    evidence.harnessId === DEEPSEEK_HARNESS_ID && evidence.turnStatus === "failed" && evidence.balanceExhausted === true],
  ["codex-usage", "quota", (evidence) =>
    evidence.harnessId === "codex" && /^You['’]ve hit your usage limit\./.test(evidence.message ?? "")],
  ["codex-message", "other", (evidence) => evidence.harnessId === "codex" && Boolean(evidence.message)],
  ["codex-no-message", "unknown", (evidence) => evidence.harnessId === "codex"],
  ["external-log-auth", "other", (evidence) => evidence.logCode === "authenticationRequired"],
  ["external-log-quota", "quota", (evidence) => evidence.logCode === "quotaExhausted"],
  ["external-log-rate", "rateLimit", (evidence) => evidence.logCode === "rateLimited"],
  ["external-log-other", "other", (evidence) => Boolean(evidence.logCode)],
  ["claude-billing", "quota", (evidence) => evidence.harnessId === "claude-code" && evidence.message === CLAUDE_BILLING],
  ["claude-usage", "quota", (_evidence, claudeLimit) => claudeLimit?.[1] === "usage"],
  ["claude-rate", "rateLimit", (_evidence, claudeLimit) => claudeLimit?.[1] === "rate"],
  [CLAUDE_COOLING_RULE, "rateLimit", (evidence) => evidence.harnessId === "claude-code" && coolingModel(evidence) !== undefined],
  ["external-auth", "other", (evidence) => evidence.message === EXTERNAL_AUTH],
  ["antigravity-refused", "other", (evidence) =>
    evidence.harnessId === "antigravity" && evidence.message === "Antigravity refused the prompt"],
  ["deepseek-invalid-outcome", "other", (evidence) =>
    evidence.harnessId === "deepseek-harness" && evidence.message === "DeepSeek Harness returned an invalid Turn outcome"],
];
const FALLBACK: Classification = { rule: "unrecognized", kind: "unknown" };

/** D27. Every rule name that judging can give (the rows of the table, and the one for no row), so that a page can check it has words for each. */
export const RULE_NAMES: readonly string[] = [...RULES.map(([name]) => name), FALLBACK.rule];

/** D27 (§15). The kind a rule's row gives. `undefined` for a name that is no row of the table: the simulation, or a rule of another version. */
export function ruleKind(rule: string): FailureKind | undefined {
  return RULES.find(([name]) => name === rule)?.[1];
}

export function isFailureEvidence(evidence: Pick<FailureEvidence, "harnessId" | "turnStatus" | "message">): boolean {
  return evidence.turnStatus === "failed" || isAntigravityQuota(evidence);
}

export function isQuotaFailure({ kind }: Pick<Classification, "kind">): boolean {
  return kind === "quota" || kind === "rateLimit";
}

function parseAntigravityResetsAt(message: string | undefined, observedAt: number | undefined): number | undefined {
  if (!message || observedAt === undefined || !Number.isFinite(observedAt)) return;

  const match = ANTIGRAVITY_RESETS_IN.exec(message);
  if (!match) return;
  const [, days, hours, minutes, seconds] = match;
  if (days === undefined && hours === undefined && minutes === undefined && seconds === undefined) return;

  const durationMs = ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60_000 + Number(seconds ?? 0) * 1_000;
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) return;

  const resetsAt = observedAt + durationMs;
  return Number.isFinite(resetsAt) && Math.abs(resetsAt) <= Number.MAX_SAFE_INTEGER ? resetsAt : undefined;
}

function parseResetsAt(value: string | undefined): number | undefined {
  if (!value) return;

  const [, date, day] = ZONED_ISO_TIME.exec(value) ?? [];
  if (date === undefined) return;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return;

  // Date.parse normalizes invalid calendar dates, such as February 30.
  if (new Date(`${date}T00:00:00Z`).getUTCDate() !== Number(day)) return;
  return timestamp;
}

export function classify(evidence: FailureEvidence, observedAt?: number): Classification {
  const match = evidence.harnessId === "claude-code" ? CLAUDE_LIMIT.exec(evidence.message ?? "") : null;
  const claudeLimit = match?.[0] === evidence.message ? match : null;
  const matchedRule = RULES.find(([, , matches]) => matches(evidence, claudeLimit));
  if (!matchedRule) return { ...FALLBACK };

  const [rule, kind] = matchedRule;
  const result = { rule, kind };
  if (rule === ANTIGRAVITY_QUOTA_RULE) {
    const resetsAt = parseAntigravityResetsAt(evidence.message, observedAt);
    return resetsAt === undefined ? result : { ...result, resetsAt };
  }
  // A balance does not come back by itself: the pool is cleared when the backend reads a balance above 0 again (§12.2).
  if (rule === DEEPSEEK_BALANCE_RULE) return { ...result, noAutoRecovery: true };
  if (evidence.harnessId !== "claude-code" || !isQuotaFailure(result)) return result;
  if (evidence.message === CLAUDE_BILLING) return { ...result, noAutoRecovery: true };

  // D27: the original text of a rate limit names the model whose credentials are cooling down, and for how long. Whatever rule judged it,
  // the model and the time go with it, so that the pool of that model is marked until then, not the agent's.
  const modelId = coolingModel(evidence);
  const resetsAt = parseResetsAt(claudeLimit?.[2]) ?? coolingResetsAt(evidence, observedAt);
  return { ...result, ...(modelId === undefined ? {} : { modelId }), ...(resetsAt === undefined ? {} : { resetsAt }) };
}
