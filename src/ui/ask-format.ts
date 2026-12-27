import { stepBlock } from "../core/chain.js";
import { DEEPSEEK_HARNESS_ID, SIMULATED_RULE } from "../core/classify.js";
import { formatWhen } from "../core/format-when.js";
import type { PoolState } from "../core/model.js";
import { modelLimitOf } from "../core/pools.js";
import type { AskStepOption, CustomChoice, HarnessInfo, RunSummary } from "../core/rpc.js";
import { ruleLabel } from "./rule-labels.js";

export type UiLang = "zh" | "en";

export function trUi(lang: UiLang, zh: string, en: string): string {
  return lang === "zh" ? zh : en;
}

export function resolveAgent(
  harnesses: readonly HarnessInfo[],
  harnessId: string,
  modelId?: string,
): { name: string; model?: string } {
  const harness = harnesses.find(({ id }) => id === harnessId);
  const model = harness?.models.find(({ id }) => id === modelId)?.label ?? modelId;
  return { name: harness?.name ?? harnessId, ...(model === undefined ? {} : { model }) };
}

export function formatStepTitle(
  harnesses: readonly HarnessInfo[],
  option: Pick<AskStepOption, "harnessId" | "modelId" | "thinkingOptionId">,
): { agentName: string; detail: string; full: string } {
  const { name, model } = resolveAgent(harnesses, option.harnessId, option.modelId);
  const detail = [model, option.thinkingOptionId].filter(Boolean).join(" · ");
  return { agentName: name, detail, full: detail ? `${name} · ${detail}` : name };
}

export function formatGroupTitle(
  lang: UiLang,
  group: Pick<NonNullable<RunSummary["group"]>, "roomTitle" | "displayName">,
): string {
  const room = group.roomTitle.trim();
  const member = group.displayName.trim();
  if (lang === "zh") return `${room ? `群聊「${room}」的成员` : "群聊成员"}${member ? `「${member}」` : ""}`;
  if (!member) return room ? `Member of group chat “${room}”` : "Group chat member";
  return `Member “${member}” of ${room ? `group chat “${room}”` : "a group chat"}`;
}

/** D27. A model that is rate limited, and when it comes back: 「claude-sonnet-5-5 限流，约 14:19 恢复」. */
function formatModelLimit(modelId: string, retryAt: number, now: number, lang: UiLang): string {
  const when = formatWhen(retryAt, now, lang);
  return lang === "zh" ? `${modelId} 限流，约 ${when} 恢复` : `${modelId} rate limited, resets ~${when}`;
}

export function formatUnavailableReason(option: AskStepOption, now: number, lang: UiLang): string {
  if (option.rejected) return trUi(lang, "此前起跑被拒", "Rejected earlier");
  // W20 (D25, §12.2): a used-up DeepSeek balance is the one mark on this pool that the backend clears by itself.
  if (option.noAutoRecovery && option.pool === DEEPSEEK_HARNESS_ID) {
    return trUi(lang, "余额用完，充值后自动恢复", "Balance used up. Recovers after a top-up.");
  }
  if (option.noAutoRecovery) return trUi(lang, "只能手动清除", "Manual clear only");
  if (option.retryAt !== undefined) {
    // D27: the pool of a model holds the step back, not the agent's own.
    if (option.limitedModelId !== undefined) return formatModelLimit(option.limitedModelId, option.retryAt, now, lang);
    const when = formatWhen(option.retryAt, now, lang);
    return lang === "zh" ? `额度约 ${when} 恢复` : `Quota resets ~${when}`;
  }
  return trUi(lang, "暂不可用", "Unavailable");
}

/**
 * W27 (§14). The words on the button that asks the conversation to carry on in itself: what it does, and on the right, when: at the time
 * its quota is back, or at once when it is.
 */
export function formatResume(resume: { retryAt?: number }, now: number, lang: UiLang): { label: string; when: string } {
  const label = trUi(lang, "恢复后在原对话继续", "Continue here once quota is back");
  if (resume.retryAt === undefined) return { label, when: trUi(lang, "现在就继续", "now") };
  const when = formatWhen(resume.retryAt, now, lang);
  return { label, when: lang === "zh" ? `约 ${when}` : `~${when}` };
}

/**
 * D27. Whether this question is about a failure that was simulated (`dev.simulateFailure`: asked for, not judged). The question is about
 * the failure of the baton that failed last, which is the one the relay hands on from, so it is that baton's rule that says so: a run that
 * began as a simulation and was relayed, and then hit a real limit in a later baton, asks about a real failure.
 */
export function isSimulatedAsk(run: Pick<RunSummary, "batons">): boolean {
  return run.batons.at(-1)?.failureRule === SIMULATED_RULE;
}

/**
 * Who failed, and why the relay is asked (D27): "agent · model · the words for the rule that judged it", the same words as the
 * records page. When this failure marked the pool of one model (a rate limit of that model), the words are the model's: "claude-sonnet-5-5
 * rate limited, back at 14:19". Without a rule on record, or with one this page does not know, it is the sentence it was before: out of quota.
 */
export function formatQuotaSource(
  harnesses: readonly HarnessInfo[], run: RunSummary, lang: UiLang, pools?: Readonly<Record<string, PoolState>>, now = Date.now(),
): string {
  const last = run.batons.at(-1);
  if (!last) return trUi(lang, "额度用完", "Quota exhausted");
  const { name, model } = resolveAgent(harnesses, last.harnessId, last.modelId);
  const who = model ? `${name} · ${model}` : name;
  // A simulated failure marks no pool, whatever the table holds.
  const limit = pools === undefined || last.failureRule === SIMULATED_RULE ? undefined : modelLimitOf(last, pools, now);
  // W27: the limit's words name the model, so when it is the baton's own it is not written before them as well.
  if (limit) return `${limit.modelId === last.modelId ? name : who} · ${formatModelLimit(limit.modelId, limit.retryAt, now, lang)}`;
  const label = last.failureRule === undefined ? undefined : ruleLabel(last.failureRule);
  if (label) return `${who} · ${lang === "zh" ? label[0] : label[1]}`;
  return lang === "zh" ? `${who} 额度用完` : `${who} ran out of quota`;
}

/**
 * D27. The reminder beside a custom combination whose pool is out, or nothing when it is free to use. It is a reminder: the choice
 * stays open.
 */
export function formatCustomReminder(
  pools: Readonly<Record<string, PoolState>>, harnesses: readonly HarnessInfo[], choice: CustomChoice, now: number, lang: UiLang,
): string | undefined {
  // The same rule as the relay's: the model chosen, or the agent's default model when none is.
  const defaultModelId = harnesses.find(({ id }) => id === choice.harnessId)?.defaultModelId;
  const block = stepBlock(pools, { harnessId: choice.harnessId, ...(choice.modelId === undefined ? {} : { modelId: choice.modelId }) }, now, defaultModelId);
  if (!block) return undefined;
  const reason = formatUnavailableReason({
    stepId: "", harnessId: choice.harnessId, pool: block.pool, available: false,
    ...(block.retryAt === undefined ? {} : { retryAt: block.retryAt }),
    ...(block.noAutoRecovery === undefined ? {} : { noAutoRecovery: true }),
    ...(block.modelId === undefined ? {} : { limitedModelId: block.modelId }),
  }, now, lang);
  return lang === "zh" ? `${reason}。仍可以选用。` : `${reason}. You can still use it.`;
}
