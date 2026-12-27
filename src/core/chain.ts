import { MAX_RELAY_CYCLES } from "./limits.js";
import type { Chain, RelayRun, Settings, Step } from "./model.js";
import { getPool, isPoolAvailable, markPool, modelPoolName, originHold, poolName } from "./pools.js";
import type { PoolTable } from "./pools.js";
import type { AskStepOption, CustomChoice, HarnessInfo, NextStepPreview, RunAsking, WatchedThread } from "./rpc.js";

type ChainSettings = Pick<Settings, "chainByThread" | "chainByHarness" | "defaultChainId">;
type StepSelection = Pick<RelayRun, "chain" | "usedSteps" | "deadSteps">;
/** Picking a step also needs the origin's harness, which fixes where the ring starts (§6.4). */
type RingSelection = StepSelection & { origin: Pick<RelayRun["origin"], "harnessId"> };
type Pools = Readonly<PoolTable["pools"]>;
/**
 * D27 (§6.4). The default model of each agent, as the host's catalog tells it (`HarnessInfo.defaultModelId`). A step that names no model runs
 * on it, so its model's pool is that one. An agent that is not here has none known, and only its own pool counts.
 */
export type DefaultModels = Readonly<Record<string, string>>;

export function defaultModelsOf(harnesses: readonly Pick<HarnessInfo, "id" | "defaultModelId">[]): DefaultModels {
  return Object.fromEntries(harnesses.flatMap(({ id, defaultModelId }) => defaultModelId === undefined ? [] : [[id, defaultModelId] as const]));
}

export function selectChain(
  chains: readonly Chain[],
  settings: ChainSettings,
  origin: Pick<WatchedThread, "threadId" | "harnessId">,
): { chain: Chain; source: WatchedThread["chainSource"] } | undefined {
  const threadChain = Object.hasOwn(settings.chainByThread, origin.threadId)
    ? settings.chainByThread[origin.threadId] : undefined;
  const harnessChain = Object.hasOwn(settings.chainByHarness, origin.harnessId)
    ? settings.chainByHarness[origin.harnessId] : undefined;
  const overrideId = threadChain ?? harnessChain;
  const override = chains.find((chain) => chain.id === overrideId);
  const chain = override ?? chains.find((candidate) => candidate.id === settings.defaultChainId);
  if (!chain) return undefined;

  return {
    chain: { ...chain, steps: chain.steps.map((step) => ({ ...step })) },
    source: override ? (threadChain === undefined ? "harness" : "thread") : "default",
  };
}

/**
 * D22 (§12.1). Drops the pins that choose nothing from the two tables:
 * - A pin that names a chain that is not there, however many chains there are. `selectChain` looks at the conversation's pin first and,
 *   when that finds no chain, goes to the default chain without looking at the agent's pin. So a dead pin on a conversation hides what
 *   its agent is pinned to, and it takes one of the places the tables have for nothing.
 * - With exactly one chain, every pin. Those that name it choose what no pin chooses, and the rest are dead.
 * With two or more chains a pin to a chain that is there is the user's choice and stays.
 *
 * It does nothing when it knows no chain. An empty list is what a state that was not read looks like, and then no pin can be told to be
 * dead: better to leave one that is dead than to drop one that is the user's choice.
 *
 * Returns the pins that are left and how many went, or `undefined` when there is nothing to remove.
 */
export function prunePins(
  settings: Pick<Settings, "chainByThread" | "chainByHarness">,
  chains: readonly Pick<Chain, "id">[],
): { chainByThread: Record<string, string>; chainByHarness: Record<string, string>; removed: number } | undefined {
  if (chains.length === 0) return undefined;
  const known = new Set(chains.map(({ id }) => id));
  const keep = (pins: Record<string, string>): Record<string, string> =>
    chains.length === 1 ? {} : Object.fromEntries(Object.entries(pins).filter(([, id]) => known.has(id)));
  const chainByThread = keep(settings.chainByThread);
  const chainByHarness = keep(settings.chainByHarness);
  const removed = Object.keys(settings.chainByThread).length - Object.keys(chainByThread).length
    + Object.keys(settings.chainByHarness).length - Object.keys(chainByHarness).length;
  return removed === 0 ? undefined : { chainByThread, chainByHarness, removed };
}

/**
 * D27 (§6.4). The names of the steps that the user's choice adds to a run's chain begin with this. A step of the user's own chain cannot
 * (`chains.save` refuses it), so the name tells the two apart, and the step needs no field of its own: the file stays as it was.
 */
export const CUSTOM_STEP_PREFIX = "custom-";

/**
 * W27 (D30). The `chosenStepId` of a `waitingReset` run whose conversation carries on in itself once its quota is back. No step of a
 * chain has this name, and no other field says it, so the file stays as it was.
 */
export const IN_PLACE_STEP_ID = "in-place";

/** W27. Waiting for the quota of the conversation that started the run, to send it the message. */
export function isWaitingInPlace(run: Pick<RelayRun, "state" | "chosenStepId">): boolean {
  return run.state === "waitingReset" && run.chosenStepId === IN_PLACE_STEP_ID;
}

/** W27. That conversation carries on: a run that relays has a successor by the time it is running, so it has two batons. */
export function isRunningInPlace(run: Partial<Pick<RelayRun, "batons">> & Pick<RelayRun, "state">): boolean {
  return run.state === "running" && run.batons?.length === 1;
}

/**
 * W27 (§6.4). The turn that the origin's latest turn has to be while the run watches its origin: the turn it failed on. Waiting in place,
 * it is the turn that failed last, which `batons[0]` watches; `origin.failedTurnId` stays the first.
 */
export function originTurnId(run: Pick<RelayRun, "state" | "chosenStepId" | "batons" | "origin">): string {
  return (isWaitingInPlace(run) ? run.batons[0]?.watchedTurnId : undefined) ?? run.origin.failedTurnId;
}

/**
 * W27 (§6.2). Whether the conversation that started the run can be asked to carry on in itself, and until when it would have to wait.
 * Not once a successor has taken the task, not for a turn that a group delivered (the group would have to wake the member), and not
 * when its pool has a mark that does not recover by itself.
 */
export function resumeOffer(
  run: Partial<Pick<RelayRun, "batons" | "group">>, pools: Pools, now: number,
): { retryAt?: number } | undefined {
  const origin = run.batons?.length === 1 ? run.batons[0] : undefined;
  if (!origin || run.group?.redeliverFrom !== undefined) return undefined;
  const hold = originHold(origin, pools, now);
  if (hold?.noAutoRecovery) return undefined;
  return hold?.retryAt === undefined ? {} : { retryAt: hold.retryAt };
}

/** D27. A step that a custom choice added to this run's chain. It is used once, and only by hand: no automatic choosing takes it. */
export function isCustomStep(step: Pick<Step, "id">): boolean {
  return step.id.startsWith(CUSTOM_STEP_PREFIX);
}

/**
 * Whether the relay itself may pick the step. A custom step never is: the user chose it once, for one baton. When the relay goes round
 * once more (`usedSteps` is cleared), it would be the first to be picked again, which is not what was chosen. The user can still choose it
 * again in the question (`isStepSelectable` is not what a choice by hand asks).
 */
export function isStepSelectable(run: StepSelection, step: Step, pools: Pools, now: number, defaults?: DefaultModels): boolean {
  return step.enabled && !isCustomStep(step) && !run.usedSteps.includes(step.id) && !run.deadSteps.includes(step.id)
    && stepBlock(pools, step, now, defaults?.[step.harnessId]) === undefined;
}

/**
 * D27 (§6.4). What holds a step back, when something does, and the reminder that goes with a choice of it. A step is held back by its own
 * pool, and by the pool of its model (`pool:model`): the step's model, or the agent's default model when it names none and the catalog
 * says one. It is free again only when both have recovered, so the time is the later of the two, and a mark that does not recover by
 * itself holds it for good. It is a reminder to the user, not a bar: the user may choose the step all the same.
 */
export interface StepBlock {
  /** The pool that holds the step back: for two, the one that holds it longest. */
  pool: string;
  retryAt?: number;
  noAutoRecovery?: true;
  /** Set when that pool is the pool of a model. */
  modelId?: string;
}

export function stepBlock(
  pools: Pools,
  step: Pick<Step, "harnessId" | "pool" | "modelId">,
  now: number,
  defaultModelId?: string,
): StepBlock | undefined {
  const name = poolName(step);
  const modelId = step.modelId ?? defaultModelId;
  const modelPool = modelId === undefined ? undefined : modelPoolName(name, modelId);
  const held: StepBlock[] = [];
  const check = (key: string, model?: string) => {
    const pool = getPool(pools, key);
    if (!pool || isPoolAvailable(pool, now)) return;
    held.push({ pool: key, ...(pool.noAutoRecovery ? { noAutoRecovery: true as const } : { retryAt: pool.retryAt }), ...(model === undefined ? {} : { modelId: model }) });
  };
  check(name);
  if (modelPool !== undefined) check(modelPool, modelId);
  return held.find((block) => block.noAutoRecovery) ?? held.reduce<StepBlock | undefined>((latest, block) => (
    latest === undefined || block.retryAt! > latest.retryAt! ? block : latest
  ), undefined);
}

/**
 * D27 (§13). The thinking levels the host offers for a model: the chosen one's, or the agent's default model's when none is chosen.
 * `undefined` when the model is not one of the agent's listed models, or there is none to look at.
 */
export function thinkingChoices(harness: Pick<HarnessInfo, "models" | "defaultModelId">, modelId?: string): string[] | undefined {
  const id = modelId ?? harness.defaultModelId;
  return id === undefined ? undefined : harness.models.find((model) => model.id === id)?.thinking;
}

/**
 * D27 (§13). The default thinking level as the catalog names it, when the model in force (the chosen one, or the agent's default model)
 * offers it. A level that the model does not offer is no default of it, and none is named.
 */
export function defaultThinkingOf(
  harness: Pick<HarnessInfo, "models" | "defaultModelId" | "defaultThinkingOptionId">, modelId?: string,
): string | undefined {
  const level = harness.defaultThinkingOptionId;
  return level !== undefined && (thinkingChoices(harness, modelId)?.includes(level) ?? false) ? level : undefined;
}

/**
 * D27 (§13, the review of part C). What a custom choice sends. A model or thinking level left at "default" is sent by the name the catalog
 * gives the default, so that what the form shows ("default · X") is what starts: the host fills in what is not sent (with a role, the
 * role's model and level), and what is sent always wins. A default that the catalog names no value for is left out, and the host decides.
 * A chain step is not treated so: a step that names no model sends none (W21).
 */
export function explicitChoice(harness: HarnessInfo, draft: { modelId?: string; thinkingOptionId?: string }): CustomChoice {
  const defaultModelId = harness.models.some(({ id }) => id === harness.defaultModelId) ? harness.defaultModelId : undefined;
  const modelId = draft.modelId ?? defaultModelId;
  const thinkingOptionId = draft.thinkingOptionId ?? defaultThinkingOf(harness, modelId);
  return {
    kind: "custom",
    harnessId: harness.id,
    ...(modelId === undefined ? {} : { modelId }),
    ...(thinkingOptionId === undefined ? {} : { thinkingOptionId }),
  };
}

/**
 * D27 (§13). Whether the catalog offers a custom choice: the agent is in it; a model is in the agent's list when it has one; a thinking
 * level is one of that model's. An agent with no model list lets any model through, because it cannot be checked.
 */
export function validCustomChoice(harnesses: readonly HarnessInfo[], choice: CustomChoice): boolean {
  const harness = harnesses.find(({ id }) => id === choice.harnessId);
  if (!harness) return false;
  if (choice.modelId !== undefined && harness.models.length > 0 && !harness.models.some(({ id }) => id === choice.modelId)) return false;
  return choice.thinkingOptionId === undefined || (thinkingChoices(harness, choice.modelId)?.includes(choice.thinkingOptionId) ?? false);
}

/** D27 (§6.4). The step a custom choice makes: a new id in the run's own copy of the chain, the default pool, switched on. */
export function customStepOf(run: Pick<RelayRun, "chain">, choice: CustomChoice): Step {
  let n = 1;
  while (run.chain.steps.some(({ id }) => id === `${CUSTOM_STEP_PREFIX}${n}`)) n++;
  return {
    id: `${CUSTOM_STEP_PREFIX}${n}`,
    harnessId: choice.harnessId,
    ...(choice.modelId === undefined ? {} : { modelId: choice.modelId }),
    ...(choice.thinkingOptionId === undefined ? {} : { thinkingOptionId: choice.thinkingOptionId }),
    enabled: true,
  };
}

/**
 * §6.4 ring order after the origin. Let k be the first enabled step on the origin's harness (the first hop only
 * knows the harness, not the model). The order is k+1 .. last, then 1 .. k-1, and k itself goes last: the origin's
 * own pool was marked by the real failure, so its step is only worth trying again after all others.
 * Without such a step the order is plain chain order.
 */
export function stepOrder(steps: readonly Step[], originHarnessId: string): Step[] {
  const k = steps.findIndex((step) => step.enabled && step.harnessId === originHarnessId);
  return k === -1 ? [...steps] : [...steps.slice(k + 1), ...steps.slice(0, k + 1)];
}

/** The start is fixed by the origin for the whole run. `usedSteps` makes the first match the step after the current baton. */
export function selectStep(run: RingSelection, pools: Pools, now: number, defaults?: DefaultModels): Step | undefined {
  return stepOrder(run.chain.steps, run.origin.harnessId).find((step) => isStepSelectable(run, step, pools, now, defaults));
}

/**
 * D17 (§6.4). The planned next step when asking the user. Uses the same `selectStep` as the page preview; when every
 * step in the current cycle has been used and another cycle is still allowed, rolls over to a fresh cycle if one is available.
 */
export function plannedStep(
  run: RingSelection & { cycle: number },
  pools: Pools,
  now: number,
  defaults?: DefaultModels,
): { step: Step; newCycle: boolean } | undefined {
  const direct = selectStep(run, pools, now, defaults);
  if (direct) return { step: direct, newCycle: false };
  if (run.usedSteps.length > 0 && run.cycle < MAX_RELAY_CYCLES) {
    const recycled = selectStep({ ...run, usedSteps: [] }, pools, now, defaults);
    if (recycled) return { step: recycled, newCycle: true };
  }
  return undefined;
}

/** D17 (§13). Build the live asking options for a run currently waiting on the user's confirmation. */
export function describeAsking(
  run: Pick<RelayRun, "chain" | "origin" | "usedSteps" | "deadSteps" | "cycle" | "askReminderAt"> & Partial<Pick<RelayRun, "batons" | "group">>,
  pools: Pools,
  now: number,
  defaults?: DefaultModels,
): RunAsking {
  const planned = plannedStep(run, pools, now, defaults)?.step;
  const options: AskStepOption[] = [];
  for (const step of run.chain.steps) {
    if (!step.enabled) continue;
    const poolKey = poolName(step);
    const rejected = run.deadSteps.includes(step.id);
    // D27: an option that is out or was refused is still an option. `available` and the fields after it are the reminder beside it.
    const block = stepBlock(pools, step, now, defaults?.[step.harnessId]);
    options.push({
      stepId: step.id,
      harnessId: step.harnessId,
      ...(step.modelId === undefined ? {} : { modelId: step.modelId }),
      ...(step.thinkingOptionId === undefined ? {} : { thinkingOptionId: step.thinkingOptionId }),
      pool: poolKey,
      available: !rejected && block === undefined,
      ...(rejected ? { rejected: true } : block === undefined ? {} : (
        block.noAutoRecovery ? { noAutoRecovery: true } : {
          retryAt: block.retryAt!, ...(block.modelId === undefined ? {} : { limitedModelId: block.modelId }),
        }
      )),
    });
  }
  const resume = resumeOffer(run, pools, now);
  return {
    ...(planned === undefined ? {} : { plannedStepId: planned.id }),
    options,
    ...(run.askReminderAt === undefined ? {} : { askReminderAt: run.askReminderAt }),
    ...(resume === undefined ? {} : { resume }),
  };
}

export function nextRetryAt(run: StepSelection, pools: Pools, now: number, defaults?: DefaultModels): number | undefined {
  if (run.chain.whenExhausted !== "wait") return undefined;

  let retryAt: number | undefined;
  for (const step of run.chain.steps) {
    // D27: the relay does not wait for a custom step: it would not take it when the time comes (`isStepSelectable`).
    if (!step.enabled || isCustomStep(step) || run.deadSteps.includes(step.id)) continue;
    // D27: held back by its pool or its model's pool, for a time; a mark that does not recover by itself has no time (it is not waited for).
    const block = stepBlock(pools, step, now, defaults?.[step.harnessId]);
    if (block?.retryAt !== undefined) retryAt = Math.min(retryAt ?? Infinity, block.retryAt);
  }
  return retryAt;
}

export function previewNextStep(
  chain: Chain,
  state: PoolTable,
  originHarnessId: string,
  now: number,
  defaults?: DefaultModels,
): NextStepPreview {
  // Model the trigger with the default backoff until a real failure supplies recovery evidence.
  const { pools } = markPool(state, originHarnessId, {}, now, now);
  // The same function as the real selection, so the page preview cannot drift from what the run will pick.
  const run = { chain, origin: { harnessId: originHarnessId }, usedSteps: [], deadSteps: [] };
  const step = selectStep(run, pools, now, defaults);
  if (step) {
    return { kind: "step", harnessId: step.harnessId, ...(step.modelId === undefined ? {} : { modelId: step.modelId }) };
  }

  const retryAt = nextRetryAt(run, pools, now, defaults);
  return retryAt === undefined ? { kind: "none" } : { kind: "wait", retryAt };
}
