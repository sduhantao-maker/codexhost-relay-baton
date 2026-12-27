import { isRunningInPlace, isWaitingInPlace, originTurnId, selectChain } from "../core/chain.js";
import type { DefaultModels } from "../core/chain.js";
import {
  ANTIGRAVITY_QUOTA_RULE, classify, DEEPSEEK_BALANCE_RULE, DEEPSEEK_HARNESS_ID, isFailureEvidence, isQuotaFailure, SIMULATED_RULE,
} from "../core/classify.js";
import { isConversationExcluded } from "../core/exclusion.js";
import { validId, validThreadId } from "../core/host-id.js";
import {
  GROUP_MEMBER_RULE, GROUP_SEAT_UNKNOWN_RULE, groupNoticeText, heldSeatLabels, heldSeats, minimumMessageSeq,
  normalizeRoleSlug, parseGroupTurn, resolveFollowSeat, resolveGroupSeat, seatRoleSlug,
} from "../core/group.js";
import type { FoundGroupSeat, ParsedGroupTurn } from "../core/group.js";
import { ALREADY_HANDED_OFF_RULE, alreadyHandedOff, handedBackTo, taskMovedAway } from "../core/handoff.js";
import {
  ASK_REMINDER_INTERVAL_MS,
  BATON_READ_INTERVAL_MS, CATALOG_SWEEP_PAGE_SIZE, CONFIRMATION_READ_INTERVAL_MS, CONFIRMATION_TIMEOUT_MS, FAST_FAILURE_WINDOW_MS, GAP_THRESHOLD_MS,
  GROUP_REBIND_RETRY_MS, GROUP_TURN_READ_TIMEOUT_MS, HOST_READ_TIMEOUT_MS, MAX_ACTIVE_OR_HELD_RUNS, MAX_ATTEMPTS_PER_RUN,
  MAX_GROUP_REBIND_TRIES, MAX_HANDLED_ENTRIES,
  MAX_HISTORY_TURNS_PER_READ, MAX_PENDING_FAILURES, MAX_RESUME_FAILURES, RESUME_RETRY_MS, MAX_PERSISTED_CWD_BYTES, MAX_PERSISTED_ID_CHARS, MAX_REPLY_CACHE,
  MAX_PERSISTED_RULE_OR_CODE_CHARS, MAX_PERSISTED_TITLE_CODE_UNITS, MAX_POOLS, MAX_PROGRESS_BYTES, MAX_RECENT_SCAN_PAGES,
  ORIGIN_READ_INTERVAL_MS, PARENT_RECHECK_TIMEOUT_MS, POOL_CLEAR_AFTER_MS, RECOVERY_GRACE_MS, RPC_HANDLER_TIMEOUT_MS,
  THREAD_READ_LOST_AFTER_MS,
} from "../core/limits.js";
import { begin, effectTag, isTerminal, recover, step } from "../core/machine.js";
import type { EffectTag, MachineContext, MachineEffect, MachineEvent, StepResult } from "../core/machine.js";
import type { Classification, Incident, PersistedState, RelayRun, Settings } from "../core/model.js";
import { fitsStartRequest } from "../core/package.js";
import type { PackageChild, PackageInput, PackageLanguage } from "../core/package.js";
import { clearPoolAfterSuccess, clearPoolManually, failurePool, getPool, markPool, ownPoolVersion } from "../core/pools.js";
import type {
  Clock, DelegateStartResult, FailureObservation, FailureObservationSink, GroupSeat, HandoffChain, HostApi, HostConnection,
  HostIdentity, HostLogReader, ListedThread, Notifier, RelayNotification, SendTurnResult, ThreadMessagesView, ThreadMessageTurn,
  ThreadProgress, ThreadResultView, WorkspaceProbe,
} from "../core/ports.js";
import { canDequeue, nextQueuedRun, sameFolder } from "../core/queue.js";
import { maskSecrets } from "../core/redact.js";
import { resumeLanguage, resumeMessage } from "../core/resume-message.js";
import { handledKey, route } from "../core/route.js";
import type { RunAnswerChoice } from "../core/rpc.js";
import { displayTitle } from "../core/title.js";
import { guard } from "../node/guard.js";
import type { GuardLogEntry } from "../node/guard.js";
import { packageHash } from "../node/hash.js";
import { withTimeout, WorkspaceResolver, type WorkspaceResolution } from "./background.js";
import type { Gap } from "./gap.js";
import type { WatchedTurn } from "./monitor.js";
import { appendIncident, claimHandled } from "./persistence.js";
import { captureProgress, type Progress, RelayPackages } from "./relay-effects.js";
import { RpcFailure } from "./rpc.js";
import { ReadPriority } from "./scheduler.js";
import type { Scheduler } from "./scheduler.js";

interface Options {
  clock: Clock;
  api: HostApi;
  scheduler: Scheduler;
  workspace: WorkspaceProbe;
  workspaceResolver?: WorkspaceResolver;
  hostLog: HostLogReader;
  notifier: Notifier;
  language(): PackageLanguage;
  id(): string;
  getState(): PersistedState;
  getSettings(): Settings;
  getConnection(): HostConnection;
  sendBlocked?(run: RelayRun): boolean;
  transact(update: (state: PersistedState) => PersistedState): Promise<PersistedState>;
  parentMissing(parentId: string): Promise<boolean>;
  parentOf(threadId: string, generation: string): string | undefined;
  knownTopLevel?(threadId: string, hostGeneration?: string): boolean | "unknown";
  resolveTopLevel?(threadId: string, hostGeneration?: string): Promise<boolean | "unknown">;
  recheckParents?(threadId: string): Promise<boolean | "unknown">;
  /** §6.11. The given conversations' direct children, merged, newest first, minus `except`; from the relation table, no request. */
  childrenOf?(threadIds: readonly string[], except?: ReadonlySet<string>): readonly PackageChild[];
  /**
   * §6.11. Lets the relation table take the one page of a baton's children that packing has just read, so a child
   * delegated since the last sweep is in the package and in the hand-over note. `hostGeneration` is the host run the
   * read was made under.
   */
  mergeChildren?(parentId: string, rows: readonly ListedThread[], hostGeneration: string): void;
  /**
   * §6.4 (contract C4). Where the host holds the task: the chain a conversation belongs to. `undefined` when the host does
   * not have the route (the review then goes on as it did before); a failure to answer is thrown. Without this option
   * the review does not ask.
   */
  readHandoffChain?(threadId: string): Promise<HandoffChain | undefined>;
  /**
   * W20 (D25, §7, §9.2). A turn of `deepseek-harness` failed: is its balance used up? Reads it afresh (and marks the pool, as the
   * background read does). A balance above 0, or one that cannot be read, is `false`, and the failure is judged as it was without it.
   * Without this option nothing is read.
   */
  balanceSpent?(): Promise<boolean>;
  /**
   * W21 (D26, §10). The conversation's own role slug as this process has read it: the slug, `null` when it was read and has none,
   * `undefined` when it was not read (or the host changed since). Without this option every start reads the conversation.
   */
  threadRole?(threadId: string): string | null | undefined;
  /**
   * W22 (D27, §6.4). The default model of each agent, from the host's catalog, as the backend has it now: a step with no model runs on it, so
   * its model's pool is that one. Without this option only the agent's own pool counts for such a step.
   */
  defaultModels?(): DefaultModels;
  onBatonRead?(turn: WatchedTurn, view: ThreadResultView): void;
  onLinksChanged?(): void;
  harnessName?(id: string): string;
  log?(entry: string | {
    taskName: string; errorCategory?: string; threadPrefix?: string; oldTurnPrefix?: string; newTurnPrefix?: string;
  }): void;
  guardLog?(entry: GuardLogEntry): void | Promise<void>;
}

type OriginAnchor = { turnNumber: number; totalTurns: number };
type Change = {
  state: PersistedState;
  plans?: StepResult[];
  incident?: { harnessId: string; kind: "incident" | "groupMember" };
  capture?: { runId: string; threadId: string; turnId: string; progress: ThreadProgress[]; isOrigin: boolean };
  originAnchor?: { runId: string; anchor: OriginAnchor };
  groupSeatRole?: { runId: string; roleSlug?: string };
};
type RelayOrigin = Pick<FailureObservation, "cwd" | "title" | "progress" | "observedAt"> & {
  evidence: Pick<FailureObservation["evidence"], "threadId" | "turnId" | "harnessId">;
};
type OriginWorkspace = Awaited<ReturnType<WorkspaceProbe["resolve"]>>;
const SIMULATE_PARENT_WAIT_MS = 2_000;
const SIMULATE_RPC_MARGIN_MS = 200;
type ReadKind = "origin" | "confirmation" | "baton";
type GapState = { generation: number; origin: boolean; successor?: string };
type PointRead<T> = { view: T; gap: GapState | undefined; reconcileGeneration: number; connection: HostConnection };
type DequeueSlot = { runId: string; scope: Scope; reconcileGeneration: number; active: boolean };
type Scope = {
  tag: EffectTag;
  tasks: Map<string, object>;
  timers: Map<string, () => void>;
  nextRead: Partial<Record<ReadKind, number>>;
  nextReviewAt: number;
  dequeueReview?: Promise<void>;
  dequeueSlot?: DequeueSlot;
  capture?: Promise<void>;
  /** §6.11. The children of the failed baton were read for this packing; a retry of the same packing does not read again. */
  childrenRead?: true;
};
type Captured = NonNullable<Awaited<ReturnType<RelayPackages["capture"]>>>;
type CapturedProgress = { threadId: string; turnId: string; items: Progress; fallbackChecked?: boolean };
/** W27 (§10). What the relay knows of the messages to a conversation that carries on in itself: in memory only. */
type ResumeMemory = {
  /** The message that is out, if one is: one at a time, and a read of the origin that overlaps it tells nothing. */
  sending?: object;
  /** Counts the times a message went out or was answered, so that a read begun before either is known. */
  sends: number;
  /** How many in a row did not go through. */
  failures: number;
  /** A message that did not go through is not sent again before this, whatever wakes the run. */
  notBefore?: number;
  /** The host generation that the last passed review was made under: the message goes to that host only. */
  generation?: string;
  /** Where the turn that the message started stands in the history, to follow it when the host renumbers it. */
  turn?: { turnId: string; turnNumber: number };
};
type Live = {
  scope: Scope;
  reconcileGeneration: number;
  resume: ResumeMemory;
  originUnreadableAt?: number;
  workspaceUnreadableAt?: number;
  batonUnreadableAt?: number;
  gap?: GapState;
  originProgress?: CapturedProgress;
  batonProgress?: CapturedProgress;
  content?: Captured;
  prepared?: { hash: string; text: string };
  sent?: { n: number; at: number; poolVersion: number };
  deniedUntil?: number;
  poolCounterSeen?: number;
  /**
   * §6.12. The seat swap of a run that is still in `confirming`: how many rounds it has used, and whether a request
   * may already have landed (after a restart, or after a reply that never came), in which case a refusal from the host
   * is looked at once more before it is believed. Kept apart from the scope so that a task that stops early cannot
   * start over with three fresh tries.
   */
  groupSeat?: { rounds: number; uncertain: boolean };
  /**
   * W16 (§6.4, §9.4, D20). Turn position of the origin's failed turn at run creation. Kept in memory only so `state.json`
   * stays compatible with 0.2.3-test.4 on rollback (§16).
   */
  originAnchor?: OriginAnchor;
  /** W16 (§7, §9.4). Pre-reanchor turn IDs of the current running baton, used to match external host log entries. */
  reanchoredBatonTurns?: { threadId: string; oldTurnIds: string[] };
  /**
   * W19 (D24, §6.12, §16). The group seat's role slug observed in this backend process. Present once the seat entry has
   * been read (`roleSlug` absent when the seat carries no role); kept in memory only so `state.json` stays compatible
   * with 0.2.3-test.7 on rollback.
   */
  groupSeatRole?: { roleSlug?: string };
};

function watchesOrigin(run: RelayRun): boolean {
  return run.state === "grace" || run.state === "asking" || run.state === "packing" || run.state === "queued" || run.state === "waitingReset";
}

function hasEndedTurn(view: ThreadResultView): boolean {
  const status = view.turn?.status;
  return view.status !== "running" && (status === "completed" || status === "failed" || status === "interrupted");
}

function lastTurnReply(view: ThreadMessagesView, turnId: string): string | undefined {
  const turn = view.turns.find((item) => item.turnId === turnId);
  const reply = turn ? [...turn.messages].reverse().find((message) => message.role === "agent")?.text : undefined;
  if (reply !== undefined) return reply;
  return view.turn?.turnId === turnId && view.result.availability === "available" ? view.result.text : undefined;
}

/**
 * W22 (D27). The last reply of a failed turn in a history. The turn is found by the id seen when it failed; when the history holds no turn
 * of that id (the host may give a failed turn of an external agent another id once it has written the history, D19 and D20), it is found
 * by its place: a baton's watched turn is its first, and the turn an origin failed on is its latest. A turn at that place that did not fail
 * is not the one.
 */
function failedTurnReply(view: ThreadMessagesView, turnId: string, first: boolean): string | undefined {
  if (view.turns.some((turn) => turn.turnId === turnId)) return lastTurnReply(view, turnId);
  const turn = first ? view.turns.find(({ turnNumber }) => turnNumber === 1) : view.turns.at(-1);
  if (!turn || turn.status !== "failed" || (!first && turn.turnNumber !== view.totalTurns)) return undefined;
  return [...turn.messages].reverse().find((message) => message.role === "agent")?.text;
}

function atRunCapacity(state: PersistedState): boolean {
  return state.runs.filter((run) => !isTerminal(run.state) || run.hold).length >= MAX_ACTIVE_OR_HELD_RUNS;
}

function unrecordableKey(threadId: string, turnId: string): string {
  return packageHash(JSON.stringify([threadId, turnId]));
}

function validHarnessId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_PERSISTED_ID_CHARS * 2
    && [...id].length <= MAX_PERSISTED_ID_CHARS && maskSecrets(id) === id;
}

function safeErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && code.length <= MAX_PERSISTED_RULE_OR_CODE_CHARS && /^[a-z0-9._-]+$/iu.test(code) && maskSecrets(code) === code
    ? code : undefined;
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function notificationName(id: string): string {
  switch (id) {
    case "codex": return "Codex";
    case "claude-code": return "Claude Code";
    case "antigravity": return "Antigravity";
    case "deepseek-harness": return "DeepSeek Harness";
    case "workbuddy": return "WorkBuddy";
    case "pi": return "pi";
    default: return "External harness";
  }
}

export class Orchestrator implements FailureObservationSink {
  readonly #packages: RelayPackages;
  readonly #workspaceResolver: WorkspaceResolver;
  readonly #ownsWorkspaceResolver: boolean;
  readonly #live = new Map<string, Live>();
  readonly #hosts = new Map<string, HostIdentity>();
  readonly #unrecordable = new Set<string>();
  readonly #groupReadSince = new Map<string, number>();
  /** W22 (D27). The original text of a failed Claude Code turn, by host run, conversation and turn; "" for a turn that has none. */
  readonly #replies = new Map<string, string>();
  readonly #timers = new Set<() => void>();
  #lastLogStatus: "ok" | "unavailable" = "ok";
  #active = false;
  #stopped = false;
  #lastTick: number;
  #lastClaimAt = -Infinity;
  #dequeueReview: DequeueSlot | undefined;

  constructor(private readonly opts: Options) {
    this.#packages = new RelayPackages(opts);
    this.#ownsWorkspaceResolver = opts.workspaceResolver === undefined;
    this.#workspaceResolver = opts.workspaceResolver ?? new WorkspaceResolver(opts.clock, opts.workspace);
    this.#lastTick = opts.clock.now();
  }

  get hostLogStatus(): "ok" | "unavailable" | "off" {
    return this.opts.getSettings().readHostLog ? this.#lastLogStatus : "off";
  }

  get reconciling(): boolean {
    return [...this.#live.values()].some(({ gap }) => gap !== undefined);
  }

  isHandled(threadId: string, turnId: string): boolean {
    if (!validThreadId(threadId) || !validId(turnId)) {
      return this.#unrecordable.size > 0 && this.#unrecordable.has(unrecordableKey(threadId, turnId));
    }
    return Object.hasOwn(this.opts.getState().handled, handledKey(threadId, turnId));
  }

  currentBatons(): WatchedTurn[] {
    return this.opts.getState().runs.flatMap((run) => {
      const baton = run.state === "running" ? run.batons.at(-1) : undefined;
      return baton ? [{ threadId: baton.threadId, turnId: baton.watchedTurnId }] : [];
    });
  }

  onWaiting(turn: WatchedTurn): void {
    if (!this.#active) return;
    const baton = this.opts.getState().runs.find((run) => run.state === "running" && run.batons.at(-1)?.threadId === turn.threadId
      && run.batons.at(-1)?.watchedTurnId === turn.turnId)?.batons.at(-1);
    if (!baton) return;
    this.opts.log?.("waitingForInput");
    this.#notify({ kind: "waitingForInput", harnessName: baton.harnessId });
  }

  applySettings(state: PersistedState, settings: Settings): PersistedState {
    let changed = false;
    const runs = state.runs.map((run) => {
      if (isTerminal(run.state)) return run;
      const reason = !settings.enabled ? "disabled"
        : isConversationExcluded(settings, run.origin.threadId, run.cwdReal) ? "excluded" : undefined;
      if (!reason) return run;
      const next = step(run, { type: "sendRevoked", reason }, this.#context(run, state, settings)).run;
      changed ||= next !== run;
      return next;
    });
    return changed ? { ...state, runs } : state;
  }

  /**
   * W20 (D25, §12.2). The DeepSeek balance is used up: the pool gets the mark that the rule `deepseek-balance` gives, one that does not
   * recover by itself. A pool that already has such a mark is left as it is. Resolves true when the pool table changed.
   */
  async markPoolSpent(pool: string, failedAt: number): Promise<boolean> {
    let changed = false;
    await this.opts.transact((state) => {
      if (!this.#active || getPool(state.pools, pool)?.noAutoRecovery) return state;
      const next = this.#markPool(state, pool, { kind: "quota", noAutoRecovery: true, rule: DEEPSEEK_BALANCE_RULE }, failedAt);
      changed = next !== state;
      return next;
    });
    if (changed) this.stateChanged();
    return changed;
  }

  /**
   * W20 (D25, §12.2). The DeepSeek balance is above 0 again: a pool that holds a mark that does not recover by itself is removed, so
   * the chain uses its steps again. A pool that is only waiting for its retry time is not touched. Resolves true when it was removed.
   */
  async clearPoolRecovered(pool: string): Promise<boolean> {
    let changed = false;
    await this.opts.transact((state) => {
      const held = getPool(state.pools, pool);
      if (!this.#active || !held?.noAutoRecovery) return state;
      changed = true;
      return { ...state, ...clearPoolManually(state, pool, held.version).state };
    });
    if (changed) this.stateChanged();
    return changed;
  }

  runAction(state: PersistedState, id: string, type: "runs.cancel" | "runs.release"): PersistedState {
    const run = state.runs.find((candidate) => candidate.id === id);
    if (!run) return state;
    return this.#reduce(state, run, { type }).state;
  }

  answerRun(state: PersistedState, id: string, choice: RunAnswerChoice): { state: PersistedState; plan?: StepResult } {
    const run = state.runs.find((candidate) => candidate.id === id);
    if (!run || run.state !== "asking") return { state };
    const change = this.#reduce(state, run, { type: "runs.answer", choice });
    if (change.state === state) return { state };
    return { state: change.state, ...(change.plans?.[0] && { plan: change.plans[0] }) };
  }

  commitPlan(plan: StepResult): void {
    if (!this.#active) return;
    this.#afterCommit(plan);
    this.stateChanged();
  }

  async recover(): Promise<void> {
    if (this.#active || this.#stopped) return;
    let plans: StepResult[] = [];
    await this.opts.transact((state) => {
      if (this.#stopped) return state;
      const now = this.opts.clock.now();
      plans = state.runs.filter((run) => !isTerminal(run.state)).map((run) => recover(run, now));
      const byId = new Map(plans.map((plan) => [plan.run.id, plan.run]));
      const runs = state.runs.map((run) => byId.get(run.id) ?? run);
      return runs.some((run, index) => run !== state.runs[index]) ? { ...state, runs } : state;
    });
    if (this.#stopped) return;
    this.#active = true;
    this.#lastTick = this.opts.clock.now();
    this.#lastClaimAt = Object.values(this.opts.getState().handled).reduce((latest, at) => Math.max(latest, at), -Infinity);
    for (const { run } of plans) {
      // §6.12: a group seat may have been moved just before the restart without the answer being recorded. Every round
      // looks at the seat first anyway; this also has a refusal from the host looked at once more before it is believed.
      if (run.group !== undefined && run.state === "confirming") this.#phase(run).groupSeat = { rounds: 0, uncertain: true };
    }
    for (const plan of plans) this.#afterCommit(plan);
    this.stateChanged();
  }

  stop(): void {
    this.#active = false;
    this.#stopped = true;
    for (const cancel of this.#timers) cancel();
    this.#timers.clear();
    if (this.#ownsWorkspaceResolver) this.#workspaceResolver.stop();
    if (this.#dequeueReview) this.#releaseDequeueSlot(this.#dequeueReview);
    for (const live of this.#live.values()) this.#cancel(live.scope);
    this.#live.clear();
    this.#groupReadSince.clear();
    this.#replies.clear();
  }

  noteGap(gap: Gap): void {
    if (!this.#active) return;
    this.#lastTick = gap.to;
    const delta = Math.min(gap.to - gap.from, 0);
    if (delta < 0) {
      for (const [key, since] of this.#groupReadSince) this.#groupReadSince.set(key, since + delta);
    }
    for (const run of this.opts.getState().runs) {
      if (isTerminal(run.state)) continue;
      const live = this.#phase(run);
      live.reconcileGeneration += 1;
      live.gap = { generation: live.reconcileGeneration, origin: false };
      live.scope.nextRead = {};
      live.scope.nextReviewAt = 0;
      for (const key of ["origin", "confirmation", "baton", "reviewOrigin"]) live.scope.tasks.delete(key);
      if (this.#dequeueReview?.runId === run.id) this.#releaseDequeueSlot(this.#dequeueReview);
      if (live.originUnreadableAt !== undefined) live.originUnreadableAt += delta;
      if (live.workspaceUnreadableAt !== undefined) live.workspaceUnreadableAt += delta;
      if (live.batonUnreadableAt !== undefined) live.batonUnreadableAt += delta;
      if (live.deniedUntil !== undefined) live.deniedUntil += delta;
    }
    this.#background("gapReconcile", async () => {
      await this.#change((state) => {
        const plans: StepResult[] = [];
        const runs = state.runs.map((run) => {
          if (run.state !== "grace") return run;
          const graceUntil = Math.max(run.graceUntil ?? 0, gap.to + RECOVERY_GRACE_MS);
          if (graceUntil === run.graceUntil) return run;
          const plan = recover(run, gap.to);
          plans.push(plan);
          return plan.run;
        });
        return { state: plans.length ? { ...state, runs } : state, plans };
      });
    });
  }

  stateChanged(): void {
    if (!this.#active) return;
    const runs = this.opts.getState().runs;
    for (const [id, live] of this.#live) {
      const run = runs.find((candidate) => candidate.id === id);
      if (run && !isTerminal(run.state)) this.#phase(run);
      else {
        this.#cancel(live.scope);
        this.#live.delete(id);
      }
    }
    this.tick();
  }

  tick(): void {
    if (!this.#active) return;
    const now = this.opts.clock.now();
    const delta = now - this.#lastTick;
    if (Math.abs(delta) > GAP_THRESHOLD_MS) {
      this.noteGap({ from: this.#lastTick, to: now });
      return;
    }
    this.#lastTick = now;
    const state = this.opts.getState();
    const connected = this.#connection().health === "ok";
    const queued = new Map<string, { reconciled: boolean; originActiveAt: number }>();
    for (const run of state.runs) {
      if (isTerminal(run.state)) continue;
      const live = this.#phase(run);
      const { scope } = live;
      if (run.state === "confirming" && now >= run.stateSince + CONFIRMATION_TIMEOUT_MS) {
        this.#eventTask(run, scope, { type: "confirmationExpired", tag: scope.tag });
        continue;
      }
      if ((run.state === "packing" || run.state === "queued" || run.state === "waitingReset") && run.deadlineAt !== undefined && now >= run.deadlineAt) {
        this.#eventTask(run, scope, { type: "deadlineReached" });
        continue;
      }
      if (run.state === "queued" && run.attempts.length >= MAX_ATTEMPTS_PER_RUN && live.gap === undefined) {
        this.#eventTask(run, scope, { type: "startLimitReached" });
        continue;
      }
      // §6.7: running and confirming reconcile via their current baton or confirming session, not the origin.
      if (watchesOrigin(run) || (live.gap && run.state !== "running" && run.state !== "confirming")) {
        this.#watch(run, scope, "origin", now, ORIGIN_READ_INTERVAL_MS);
      }
      if (run.state === "confirming") this.#watch(run, scope, "confirmation", now, CONFIRMATION_READ_INTERVAL_MS);
      if (run.state === "running") this.#watch(run, scope, "baton", now, BATON_READ_INTERVAL_MS);
      if (live.gap || !connected) continue;
      if (run.state === "grace" && now >= (run.graceUntil ?? Infinity) && now >= scope.nextReviewAt) {
        this.#eventTask(run, scope, { type: "graceReached" });
      } else if (run.state === "asking" && now >= (run.askReminderAt ?? Infinity)) {
        this.#eventTask(run, scope, { type: "askReminderDue" });
      } else if (run.state === "waitingReset") {
        if (live.poolCounterSeen !== state.poolCounter) {
          if (!scope.tasks.has("poolsChanged")) {
            live.poolCounterSeen = state.poolCounter;
            this.#eventTask(run, scope, { type: "poolsChanged" });
          }
        } else if (now >= (run.retryAt ?? Infinity) && (!isWaitingInPlace(run) || now >= scope.nextReviewAt)) {
          // W27: a run that waits in place stays at its time until the review has passed, so it is not reviewed at every tick.
          this.#eventTask(run, scope, { type: "retryReached" });
        }
      } else if (run.state === "queued" && now >= Math.max(live.deniedUntil ?? 0, scope.nextReviewAt) && !scope.tasks.has("reviewOrigin")) {
        queued.set(run.id, { reconciled: true, originActiveAt: run.originActiveAt ?? run.createdAt });
      }
    }
    const next = nextQueuedRun(state.runs, queued);
    if (next && !this.#dequeueReview) this.#reviewNextQueuedRun(next);
  }

  async reportFailure(observation: FailureObservation): Promise<void> {
    await guard("relayReportFailure", () => this.#reportFailure(observation), { log: this.opts.guardLog ?? (() => {}) })();
  }

  async simulateFailure(threadId: string, signal?: AbortSignal): Promise<string> {
    const aborted = () => Boolean(signal?.aborted);
    if (!this.#active) throw new RpcFailure("FROZEN");
    if (aborted()) throw new RpcFailure("TIMEOUT");
    if (!this.opts.getSettings().enabled || !validThreadId(threadId)) throw new RpcFailure("INVALID");
    const startedAt = this.opts.clock.now();
    const deadlineAt = startedAt + RPC_HANDLER_TIMEOUT_MS;
    const read = await this.opts.scheduler.read(ReadPriority.Relay, async () => {
      if (!this.#active || aborted()) return;
      const connection = await this.opts.api.getConnection();
      if (!this.#active || aborted() || connection.health !== "ok") return;
      const view = await this.opts.api.readThreadResult(threadId);
      return { view, generation: connection.host.hostGeneration };
    }).catch(() => undefined);
    if (aborted()) throw new RpcFailure("TIMEOUT");
    if (!this.#active) throw new RpcFailure("FROZEN");
    if (!read || read.view.threadId !== threadId) throw new RpcFailure("NOT_FOUND");
    const { view, generation } = read;
    const turnId = view.turn?.turnId;
    if (!hasEndedTurn(view) || !validId(turnId)) throw new RpcFailure("INVALID");
    const observedAt = this.opts.clock.now();
    const knownTopLevel = this.opts.knownTopLevel?.(threadId, generation) ?? "unknown";
    const workspaceTimeoutMs = Math.max(1, deadlineAt - observedAt);
    const resolveParent = async (): Promise<boolean> => {
      if (knownTopLevel !== "unknown") return knownTopLevel;
      const check = this.opts.resolveTopLevel
        ? this.opts.resolveTopLevel(threadId, generation)
        : this.opts.recheckParents?.(threadId);
      if (!check) throw new RpcFailure("INVALID", "parentsUnknown");
      const waitMs = Math.min(SIMULATE_PARENT_WAIT_MS, Math.max(0, deadlineAt - SIMULATE_RPC_MARGIN_MS - observedAt));
      if (waitMs <= 0) {
        void check.catch(() => undefined);
        throw new RpcFailure("INVALID", "parentsUnknown");
      }
      const resolved = await withTimeout(this.opts.clock, waitMs, check, this.#timers).catch(() => "unknown" as const);
      if (aborted()) throw new RpcFailure("TIMEOUT");
      if (resolved === "unknown") throw new RpcFailure("INVALID", "parentsUnknown");
      return resolved;
    };
    const [workspaceRes, topLevel] = await Promise.all([
      this.#resolveOriginWorkspace(view.cwd, workspaceTimeoutMs),
      resolveParent(),
    ]);
    if (aborted()) throw new RpcFailure("TIMEOUT");
    if (!this.#active) throw new RpcFailure("FROZEN");
    if (workspaceRes.status === "timeout") throw new RpcFailure("TIMEOUT");
    const workspace = workspaceRes.status === "ok" ? workspaceRes.workspace : undefined;
    const preSettings = this.opts.getSettings();
    if (!preSettings.enabled || (!topLevel && !preSettings.relayChildren) || !workspace || isConversationExcluded(preSettings, threadId, workspace.cwdReal)) {
      throw new RpcFailure("INVALID");
    }
    const turnRead = await this.#readTurnFirstUserMessage(threadId, turnId, generation, signal);
    if (turnRead.status === "aborted") {
      if (aborted()) throw new RpcFailure("TIMEOUT");
      if (!this.#active) throw new RpcFailure("FROZEN");
      throw new RpcFailure("INVALID");
    }
    if (turnRead.status === "unreadable") throw new RpcFailure("INVALID", "turnUnreadable");
    if (turnRead.text !== undefined && parseGroupTurn(turnRead.text) !== undefined) throw new RpcFailure("GROUP_TURN");
    // W14 (D18): a conversation that sits on a seat is relayed with the seat, so a rehearsal on it would replace a real
    // member. Refused for whichever turn failed. When the seats cannot be read in the time that is left, the rehearsal
    // goes on as for any conversation: it carries no seat and so cannot move one.
    const seatBudgetMs = Math.max(1, deadlineAt - SIMULATE_RPC_MARGIN_MS - this.opts.clock.now());
    const seats = await withTimeout(this.opts.clock, seatBudgetMs, this.#readSeats(threadId, generation, signal), this.#timers)
      .catch(() => undefined);
    if (aborted()) throw new RpcFailure("TIMEOUT");
    if (!this.#active) throw new RpcFailure("FROZEN");
    if (seats !== undefined && heldSeats(seats, threadId).length > 0) throw new RpcFailure("GROUP_SEAT");

    const key = handledKey(threadId, turnId);
    let runId: string | undefined;
    await this.#change((state) => {
      if (aborted()) throw new RpcFailure("TIMEOUT");
      const settings = this.opts.getSettings();
      const current = this.opts.getConnection();
      const level = this.opts.knownTopLevel?.(threadId, generation) ?? topLevel;
      if (level === "unknown") throw new RpcFailure("INVALID", "parentsUnknown");
      const parent = this.opts.parentOf(threadId, generation);
      if (!settings.enabled || (!level && (!settings.relayChildren || !validThreadId(parent))) || !workspace ||
        isConversationExcluded(settings, threadId, workspace.cwdReal) ||
        Object.hasOwn(state.handled, key) || current.health !== "ok" ||
        current.host.hostGeneration !== generation) throw new RpcFailure("INVALID");
      if (atRunCapacity(state) || state.runs.some((run) => !isTerminal(run.state) && (
        run.origin.threadId === threadId || run.batons.some((baton) => baton.threadId === threadId) ||
        run.attempts.some((attempt) => attempt.threadId === threadId)
      ))) throw new RpcFailure("CONFLICT");

      const origin = { ...view, evidence: { threadId, turnId, harnessId: view.harnessId }, observedAt };
      const change = this.#createRun(this.#claim(state, key), origin, workspace,
        { kind: "quota", rule: SIMULATED_RULE }, observedAt, observedAt, parent, undefined, turnRead.anchor);
      if (!change) throw new RpcFailure("INVALID");
      runId = change.plans[0].run.id;
      return change;
    });
    if (runId === undefined) throw new RpcFailure("FROZEN");
    return runId;
  }

  buildDryRun(threadId: string): Promise<{ text: string; bytes: number; missing: string[] }> {
    return this.#packages.dryRun(threadId, () => this.#active);
  }

  dispatch(effect: MachineEffect): void {
    const run = this.opts.getState().runs.find(({ id }) => id === effect.tag.runId);
    if (!this.#active || !run || !this.#tagMatches(run, effect.tag)) return;
    const live = this.#phase(run);
    const { scope } = live;
    switch (effect.type) {
      case "watchOrigin":
        delete scope.nextRead.origin;
        break;
      case "watchConfirmation":
        delete scope.nextRead.confirmation;
        break;
      case "watchBaton":
        delete scope.nextRead.baton;
        break;
      case "reviewOrigin":
        if (run.state === "queued") {
          const slot = this.#dequeueReview;
          if (slot?.active && slot.scope === scope && scope.dequeueSlot !== slot) {
            scope.dequeueSlot = slot;
            scope.dequeueReview = guard("relayDequeueReview", () => this.#reviewOrigin(run, scope, slot), { log: this.opts.guardLog ?? (() => {}) })();
          }
        } else this.#task(run, scope, effect.type, () => this.#reviewOrigin(run, scope));
        break;
      case "sendResume":
        this.#task(run, scope, "resume", () => this.#sendResume(run, scope));
        break;
      case "preparePacking":
        this.#eventTask(run, scope, { type: "packingReady", reuseCaptured: effect.reuseCaptured && live.content !== undefined, tag: scope.tag });
        break;
      case "captureProgress":
        scope.capture = this.#capturePriorBaton(run, scope, effect.threadId, effect.turnId);
        break;
      case "pack":
        this.#task(run, scope, effect.type, () => this.#pack(run, scope, effect.stepId, effect.reuseCaptured), true);
        break;
      case "start":
        if (!scope.tasks.has("start")) {
          // A start action is consumed even if transport or persistence fails.
          scope.tasks.set("start", {});
          this.#background("relayStart", () => this.#start(run, scope, effect.attemptN));
        }
        break;
      case "seatGroupMember":
        // One swap at a time: the confirmation reads that go on meanwhile can ask for it again.
        this.#task(run, scope, "groupSeat", () => this.#seatGroupMember(run, scope, effect.threadId, effect.turnId));
        break;
      case "postGroupNotice":
        this.#postGroupNotice(run);
        break;
      case "publishLink":
        this.opts.onLinksChanged?.();
        break;
      case "notify":
        this.#notify(effect.notification);
        break;
      case "timer":
        this.#timer(scope, effect.timer, effect.at, () => this.tick());
        break;
      case "markPool":
      case "clearPool":
        // These effects are folded into the transaction before dispatch.
        break;
    }
  }

  #tagMatches(run: RelayRun, tag: EffectTag): boolean {
    const current = effectTag(run);
    return current.runId === tag.runId && current.state === tag.state && current.stateSince === tag.stateSince
      && current.attemptN === tag.attemptN;
  }

  #releaseDequeueSlot(slot: DequeueSlot): void {
    slot.active = false;
    if (this.#dequeueReview === slot) this.#dequeueReview = undefined;
  }

  #phase(run: RelayRun): Live {
    const live = this.#live.get(run.id);
    if (live && this.#tagMatches(run, live.scope.tag)) return live;
    const scope: Scope = { tag: effectTag(run), tasks: new Map(), timers: new Map(), nextRead: {}, nextReviewAt: 0 };
    if (live) {
      this.#cancel(live.scope);
      if (run.state !== "starting") delete live.sent;
      if (run.state !== "queued" && run.state !== "starting") delete live.prepared;
      // §8: Keep failed baton progress in memory until the next baton is confirmed.
      if (run.state === "running") delete live.batonProgress;
      else delete live.reanchoredBatonTurns;
      live.scope = scope;
      return live;
    }
    const created: Live = { scope, reconcileGeneration: 0, resume: { sends: 0, failures: 0 } };
    this.#live.set(run.id, created);
    return created;
  }

  #cancel(scope: Scope): void {
    if (this.#dequeueReview?.scope === scope) this.#releaseDequeueSlot(this.#dequeueReview);
    for (const cancel of scope.timers.values()) cancel();
    scope.timers.clear();
  }

  #current(runId: string, scope: Scope): RelayRun | undefined {
    if (!this.#active || this.#live.get(runId)?.scope !== scope) return;
    const run = this.opts.getState().runs.find(({ id }) => id === runId);
    return run && this.#tagMatches(run, scope.tag) ? run : undefined;
  }

  #connection(): HostConnection {
    const connection = this.opts.getConnection();
    if (connection.health === "ok") {
      this.#hosts.set(connection.host.hostGeneration, connection.host);
      if (this.#hosts.size > 4) this.#hosts.delete(this.#hosts.keys().next().value!);
    }
    return connection;
  }

  #context(run: RelayRun, state: PersistedState, settings = this.opts.getSettings()): MachineContext {
    const connection = this.opts.getConnection();
    const reconciled = this.#live.get(run.id)?.gap === undefined;
    const defaultModels = this.opts.defaultModels?.();
    return {
      now: this.opts.clock.now(), settings, pools: state.pools,
      hostGeneration: connection.health === "ok" ? connection.host.hostGeneration : "",
      reconciled, canDequeue: canDequeue(run, state.runs, reconciled),
      ...(defaultModels === undefined ? {} : { defaultModels }),
    };
  }

  #markPool(state: PersistedState, name: string, classification: Classification, failedAt: number): PersistedState {
    // W20 (D25, §12.2): a used-up balance marks the pool once. The check at the failure has marked it by the time the relay's own mark
    // comes, and a second mark would count one failure twice.
    if (classification.rule === DEEPSEEK_BALANCE_RULE && getPool(state.pools, name)?.noAutoRecovery) return state;
    const now = this.opts.clock.now();
    if (!getPool(state.pools, name) && Object.keys(state.pools).length >= MAX_POOLS) {
      const oldest = Object.entries(state.pools).filter(([, pool]) => !pool.noAutoRecovery && pool.retryAt <= now)
        .sort(([, a], [, b]) => a.retryAt - b.retryAt)[0];
      if (!oldest) {
        this.opts.log?.("relayPoolLimit");
        return state;
      }
      const pools = { ...state.pools };
      delete pools[oldest[0]];
      state = { ...state, pools };
    }
    const table = markPool(state, name, classification, failedAt, now);
    return table === state ? state : { ...state, ...table };
  }

  #reduce(state: PersistedState, run: RelayRun, event: MachineEvent): Change {
    const context = this.#context(run, state);
    let plan = step(run, event, context);
    const packing = run.state === "queued" && event.type === "originReviewed"
      ? plan.effects.find((effect) => effect.type === "preparePacking") : undefined;
    if (packing) {
      // Re-select against the same time and pool snapshot that invalidated the queued step.
      const reuseCaptured = packing.reuseCaptured && this.#live.get(run.id)?.content !== undefined;
      const prepared = step(plan.run, { type: "packingReady", reuseCaptured, tag: effectTag(plan.run) }, context);
      plan = { run: prepared.run, effects: [...plan.effects.filter((effect) => effect.type !== "preparePacking"), ...prepared.effects] };
    }
    let next = plan.run === run ? state : { ...state, runs: state.runs.map((other) => other.id === run.id ? plan.run : other) };
    for (const effect of plan.effects) {
      if (effect.type === "markPool") next = this.#markPool(next, effect.pool, effect.classification, effect.failedAt);
      if (effect.type === "clearPool") {
        const table = clearPoolAfterSuccess(next, effect.pool, effect.versionSeen);
        if (table !== next) next = { ...next, ...table };
      }
    }
    return { state: next, plans: [plan] };
  }

  async #change(update: (state: PersistedState) => Change): Promise<void> {
    let change: Change | undefined;
    await this.opts.transact((state) => {
      if (!this.#active) return state;
      change = update(state);
      return change.state;
    });
    if (!this.#active || !change) return;
    const capture = change.capture;
    if (capture) {
      const run = this.opts.getState().runs.find(({ id }) => id === capture.runId);
      if (run && !isTerminal(run.state)) {
        const live = this.#phase(run);
        if (capture.isOrigin) {
          live.originProgress = {
            threadId: capture.threadId,
            turnId: capture.turnId,
            items: captureProgress(capture.progress, capture.turnId, "origin"),
          };
        } else {
          live.batonProgress = {
            threadId: capture.threadId,
            turnId: capture.turnId,
            items: captureProgress(capture.progress, capture.turnId, "previous"),
          };
        }
      }
    }
    const originAnchor = change.originAnchor;
    if (originAnchor) {
      const run = this.opts.getState().runs.find(({ id }) => id === originAnchor.runId);
      if (run && !isTerminal(run.state)) this.#phase(run).originAnchor = originAnchor.anchor;
    }
    const groupSeatRole = change.groupSeatRole;
    if (groupSeatRole) {
      const run = this.opts.getState().runs.find(({ id }) => id === groupSeatRole.runId);
      if (run && !isTerminal(run.state)) {
        this.#phase(run).groupSeatRole = groupSeatRole.roleSlug === undefined ? {} : { roleSlug: groupSeatRole.roleSlug };
      }
    }
    for (const plan of change.plans ?? []) this.#afterCommit(plan);
    if (change.incident) this.#notify({ kind: change.incident.kind, harnessName: change.incident.harnessId });
    this.stateChanged();
  }

  #afterCommit(plan: StepResult): void {
    const current = this.opts.getState().runs.find(({ id }) => id === plan.run.id);
    if (!current || !this.#tagMatches(current, effectTag(plan.run))) return;
    this.#phase(current);
    for (const effect of plan.effects) this.dispatch(effect);
  }

  #notify(notification: RelayNotification): void {
    if (!this.#active) return;
    const name = (id: string) => this.#harnessName(id);
    if (notification.kind === "faulted") this.opts.notifier.notify(notification);
    else if (notification.kind === "grace" || notification.kind === "asking") this.opts.notifier.notify({
      ...notification, harnessName: name(notification.harnessName),
      ...(notification.nextHarnessName && { nextHarnessName: name(notification.nextHarnessName) }),
    });
    else this.opts.notifier.notify({ ...notification, harnessName: name(notification.harnessName) });
  }

  #timer(scope: Scope, key: string, at: number, task: () => void): void {
    scope.timers.get(key)?.();
    const schedule = () => {
      if (!this.#current(scope.tag.runId, scope)) return;
      const remaining = at - this.opts.clock.now();
      if (remaining > 0) {
        scope.timers.set(key, this.opts.clock.setTimeout(schedule, Math.min(remaining, 2_147_483_647)));
        return;
      }
      scope.timers.delete(key);
      this.#background("relayTimer", task);
    };
    scope.timers.set(key, this.opts.clock.setTimeout(schedule, Math.max(0, Math.min(at - this.opts.clock.now(), 2_147_483_647))));
  }

  #background(name: string, task: () => void | Promise<void>): void {
    void guard(name, task, { log: this.opts.guardLog ?? (() => {}) })();
  }

  #task(run: RelayRun, scope: Scope, key: string, task: () => Promise<void>, retry = false): void {
    if (scope.tasks.has(key)) return;
    const token = {};
    scope.tasks.set(key, token);
    let waitingForRetry = false;
    const execute = guard(`relay-${key}`, task, {
      log: this.opts.guardLog ?? (() => {}),
      ...(retry && { retry: { schedule: (delayMs: number) => {
        waitingForRetry = true;
        this.#timer(scope, `retry-${key}`, this.opts.clock.now() + delayMs, launch);
      } } }),
    });
    const launch = () => {
      if (!this.#current(run.id, scope) || scope.tasks.get(key) !== token) return;
      waitingForRetry = false;
      void execute().finally(() => { if (!waitingForRetry && scope.tasks.get(key) === token) scope.tasks.delete(key); });
    };
    launch();
  }

  #eventTask(run: RelayRun, scope: Scope, event: MachineEvent): void {
    this.#task(run, scope, event.type, () => this.#event(run.id, scope, event), event.type === "packingReady" || event.type === "poolsChanged");
  }

  #reviewNextQueuedRun(run: RelayRun): void {
    const live = this.#phase(run);
    const { scope } = live;
    const slot: DequeueSlot = { runId: run.id, scope, reconcileGeneration: live.reconcileGeneration, active: true };
    this.#dequeueReview = slot;
    this.#background("relayDequeue", async () => {
      try {
        await this.#event(run.id, scope, { type: "dequeue" });
        if (!slot.active) return;
        await scope.dequeueReview;
      } catch (error) {
        if (slot.active) scope.nextReviewAt = this.opts.clock.now() + ORIGIN_READ_INTERVAL_MS;
        throw error;
      } finally {
        if (scope.dequeueSlot === slot) {
          delete scope.dequeueReview;
          delete scope.dequeueSlot;
        }
        if (this.#dequeueReview === slot) {
          this.#releaseDequeueSlot(slot);
          this.tick();
        }
      }
    });
  }

  #event(
    runId: string,
    scope: Scope,
    event: MachineEvent,
    expected?: { generation?: string; reconcileGeneration?: number },
  ): Promise<void> {
    return this.#change((state) => {
      const run = state.runs.find(({ id }) => id === runId);
      const live = this.#live.get(runId);
      if (!run || live?.scope !== scope || !this.#tagMatches(run, scope.tag)) return { state };
      if (expected?.generation !== undefined) {
        const connection = this.opts.getConnection();
        if (connection.health !== "ok" || connection.host.hostGeneration !== expected.generation) return { state };
      }
      if (expected?.reconcileGeneration !== undefined) {
        if (live.reconcileGeneration !== expected.reconcileGeneration || live.gap !== undefined) return { state };
      }
      return this.#reduce(state, run, event);
    });
  }

  #routed(
    observation: FailureObservation,
    state: PersistedState,
    workspace: Awaited<ReturnType<WorkspaceProbe["resolve"]>>,
    topLevel: boolean | "unknown",
    extra?: { turnNumber?: number; sameOriginTurn?: boolean },
  ) {
    const settings = this.opts.getSettings();
    const runs = state.runs.map((run) => {
      const sent = this.#live.get(run.id)?.sent;
      const attempt = run.attempts.at(-1);
      if (!sent || run.state !== "starting" || !attempt || sent.n !== attempt.n || attempt.sentAt !== undefined) return run;
      return { ...run, attempts: [...run.attempts.slice(0, -1), { ...attempt, sentAt: sent.at }] };
    });
    // Fail closed when folder exclusions are configured and the workspace could not be resolved.
    const excluded = isConversationExcluded(settings, observation.evidence.threadId, workspace?.cwdReal)
      || (observation.source === "ordinary" && settings.excludeFolders.length > 0 && !workspace);
    return route(observation, { ...state, runs }, {
      ...(workspace && { cwdId: workspace.cwdId }), topLevel, enabled: settings.enabled, relayChildren: settings.relayChildren, excluded,
      ...(extra?.turnNumber !== undefined && { turnNumber: extra.turnNumber }),
      ...(extra?.sameOriginTurn && { sameOriginTurn: true }),
    });
  }

  async #withLog(observation: FailureObservation): Promise<FailureObservation> {
    const { evidence } = observation;
    if (evidence.harnessId === "codex" || evidence.turnStatus !== "failed" || !this.opts.getSettings().readHostLog
      || classify(evidence).rule === ANTIGRAVITY_QUOTA_RULE) return observation;
    this.#connection();
    const host = this.#hosts.get(evidence.hostGeneration);
    if (!host) return observation;
    const { harnessId, threadId, turnId } = evidence;
    const tracked = observation.source === "baton" ? this.#live.get(observation.runId)?.reanchoredBatonTurns : undefined;
    const alternateTurnIds = tracked?.threadId === threadId ? tracked.oldTurnIds.filter((id) => id !== turnId) : [];
    const read = await this.opts.hostLog.findFailure(
      { harnessId, threadId, turnId, ...(alternateTurnIds.length > 0 && { alternateTurnIds }) },
      host,
    ).catch(() => ({ status: "unavailable" as const }));
    this.#lastLogStatus = read.status;
    if (read.status !== "ok" || !read.entry) return observation;
    const matchedTurn = read.entry.turnId === evidence.turnId || alternateTurnIds.includes(read.entry.turnId);
    return read.entry.threadId === evidence.threadId && matchedTurn && read.entry.harnessId === evidence.harnessId
      ? { ...observation, evidence: { ...evidence, logCode: read.entry.code } } : observation;
  }

  /**
   * W22 (D27, §7). The original text of a failed Claude Code turn. The public read of the turn's result gives only general words for the
   * error, and the original is the last reply in the conversation's history (read on 2026-12-16 from a conversation of this kind). It is
   * read once (the history, `view: "messages"`; a baton's failed turn is its first, so only that one is read), for a Claude Code failure
   * only, and put on the evidence as `reply`: it names the model whose credentials are cooling down, and for how long. A history that
   * cannot be read, or has no such reply, leaves the evidence as it is, and the failure is judged as before. Not kept past the failure.
   */
  async #withReply(observation: FailureObservation): Promise<FailureObservation> {
    const { evidence } = observation;
    if (evidence.harnessId !== "claude-code" || evidence.turnStatus !== "failed" || evidence.reply !== undefined) return observation;
    // The host log has said what it was, and it was not quota (it needs sign-in, or is another error): the text has nothing to add.
    if (evidence.logCode !== undefined && evidence.logCode !== "rateLimited" && evidence.logCode !== "quotaExhausted") return observation;
    const key = JSON.stringify([evidence.hostGeneration, evidence.threadId, evidence.turnId]);
    let reply = this.#replies.get(key);
    if (reply === undefined) {
      // A successor's failed turn is its first; a conversation that carries on in itself (W27) has many.
      const first = observation.source === "baton"
        && !this.opts.getState().runs.some((run) => run.id === observation.runId && isRunningInPlace(run));
      const view = await this.#readMessagePageForRouting(evidence.threadId, first ? { from: 1, to: 1 } : undefined, evidence.hostGeneration);
      if (!view) return observation;
      const text = failedTurnReply(view, evidence.turnId, first);
      // Kept in memory only, for the reports that follow of the same failure; a turn with no reply is remembered as none.
      reply = text !== undefined && Buffer.byteLength(text) <= MAX_PROGRESS_BYTES ? text : "";
      if (this.#replies.size >= MAX_REPLY_CACHE) this.#replies.delete(this.#replies.keys().next().value!);
      this.#replies.set(key, reply);
    }
    return reply === "" ? observation : { ...observation, evidence: { ...evidence, reply } };
  }

  /**
   * W20 (D25, §7, §9.2). Judges a failed DeepSeek turn by the balance. The adapter reports every failed turn of this agent the same way
   * (`nativeFailure` in the host log), so nothing in the failure says whether the balance is gone: it is read now. A balance that is used
   * up puts `balanceExhausted` on the evidence, and rule `deepseek-balance` takes the failure as quota. A balance above 0, or one that
   * cannot be read, leaves the evidence as it is and the failure is judged as it was before, by what the host log says.
   */
  async #withBalance(observation: FailureObservation): Promise<FailureObservation> {
    const { evidence } = observation;
    if (evidence.harnessId !== DEEPSEEK_HARNESS_ID || evidence.turnStatus !== "failed" || !this.opts.balanceSpent) return observation;
    const spent = await this.opts.balanceSpent().catch(() => false);
    return spent ? { ...observation, evidence: { ...evidence, balanceExhausted: true } } : observation;
  }

  #incident(
    state: PersistedState,
    observation: FailureObservation,
    kind: Incident["kind"],
    rule: string,
    id = this.opts.id(),
    group?: NonNullable<Incident["group"]>,
    handedOffTo?: string,
  ): Change {
    const { evidence, observedAt } = observation;
    const incident: Incident = {
      id, threadId: [...maskSecrets(evidence.threadId)].slice(0, MAX_PERSISTED_ID_CHARS).join(""),
      turnId: [...maskSecrets(evidence.turnId)].slice(0, MAX_PERSISTED_ID_CHARS).join(""),
      harnessId: [...maskSecrets(evidence.harnessId)].slice(0, MAX_PERSISTED_ID_CHARS).join(""),
      title: displayTitle(observation.title ?? "", MAX_PERSISTED_TITLE_CODE_UNITS),
      at: observedAt, kind, rule,
      ...(group !== undefined && { group }),
      ...(handedOffTo !== undefined && { handedOffTo: [...maskSecrets(handedOffTo)].slice(0, MAX_PERSISTED_ID_CHARS).join("") }),
    };
    // §15: a member whose seat could not be found is worded like one the user chose only to be reminded of.
    const notifyKind = rule === GROUP_MEMBER_RULE || rule === GROUP_SEAT_UNKNOWN_RULE ? "groupMember" : "incident";
    return {
      state: { ...state, incidents: appendIncident(state.incidents, incident) },
      incident: { harnessId: evidence.harnessId, kind: notifyKind },
    };
  }

  #groupReadKey(hostGeneration: string, threadId: string, turnId: string): string {
    return JSON.stringify([hostGeneration, threadId, turnId]);
  }

  #rememberGroupReadSince(hostGeneration: string, threadId: string, turnId: string, observedAt: number): number {
    const key = this.#groupReadKey(hostGeneration, threadId, turnId);
    const existing = this.#groupReadSince.get(key);
    const since = existing === undefined ? observedAt : Math.min(existing, observedAt);
    if (existing === undefined && this.#groupReadSince.size >= MAX_PENDING_FAILURES) {
      this.#groupReadSince.delete(this.#groupReadSince.keys().next().value!);
    }
    this.#groupReadSince.set(key, since);
    return since;
  }

  #clearGroupReadSince(hostGeneration: string, threadId: string, turnId: string): void {
    this.#groupReadSince.delete(this.#groupReadKey(hostGeneration, threadId, turnId));
  }

  async #readTurnFirstUserMessage(
    threadId: string,
    turnId: string,
    hostGeneration: string,
    signal?: AbortSignal,
  ): Promise<{ status: "ok"; text?: string; anchor?: OriginAnchor } | { status: "unreadable" } | { status: "aborted" }> {
    const invalidState = () => !this.#active || Boolean(signal?.aborted) || !this.#ordinaryGenerationMatches(hostGeneration);
    const readPage = async (range?: { from?: number; to?: number }): Promise<ThreadMessagesView | "aborted" | "unreadable"> => {
      if (invalidState()) return "aborted";
      let view: ThreadMessagesView | undefined;
      try {
        view = await this.opts.scheduler.read(ReadPriority.Relay, async () => {
          if (invalidState()) return undefined;
          return this.opts.api.readThreadMessages(threadId, range);
        });
      } catch {
        return invalidState() ? "aborted" : "unreadable";
      }
      if (invalidState()) return "aborted";
      if (!view || view.threadId !== threadId) return "unreadable";
      return view;
    };

    const first = await readPage();
    if (first === "aborted" || first === "unreadable") return { status: first };
    let page: ThreadMessagesView = first;
    let turn = first.turns.find((item) => item.turnId === turnId);
    let to = first.from === null ? 0 : first.from - 1;
    let pages = 0;
    while (!turn && to >= 1 && pages < MAX_RECENT_SCAN_PAGES) {
      pages++;
      const from = Math.max(1, to - MAX_HISTORY_TURNS_PER_READ + 1);
      const nextPage = await readPage({ from, to });
      if (nextPage === "aborted" || nextPage === "unreadable") return { status: nextPage };
      page = nextPage;
      turn = page.turns.find((item) => item.turnId === turnId);
      if (page.from === null || page.from > to) break;
      to = Math.min(from, page.from) - 1;
    }
    if (!turn) return { status: "unreadable" };
    const anchor: OriginAnchor | undefined = Number.isSafeInteger(turn.turnNumber) && turn.turnNumber >= 1
      && page.totalTurns === turn.turnNumber
      ? { turnNumber: turn.turnNumber, totalTurns: page.totalTurns }
      : undefined;
    const userMessage = turn.messages.find((message) => message.role === "user" && message.text.trim());
    return {
      status: "ok",
      ...(userMessage !== undefined && { text: userMessage.text }),
      ...(anchor !== undefined && { anchor }),
    };
  }

  async #readMessagePageForRouting(
    threadId: string,
    range: { from: number; to: number } | undefined,
    hostGeneration: string,
  ): Promise<ThreadMessagesView | undefined> {
    if (!this.#active || !this.#ordinaryGenerationMatches(hostGeneration)) return undefined;
    try {
      const view = await withTimeout(
        this.opts.clock,
        HOST_READ_TIMEOUT_MS,
        this.opts.scheduler.read(ReadPriority.Relay, () =>
          this.#active && this.#ordinaryGenerationMatches(hostGeneration)
            ? this.opts.api.readThreadMessages(threadId, range) : undefined),
        this.#timers,
      );
      if (!this.#active || !this.#ordinaryGenerationMatches(hostGeneration) || !view || view.threadId !== threadId) {
        return undefined;
      }
      return view;
    } catch {
      return undefined;
    }
  }

  async #resolveOriginWorkspace(cwd: string | undefined, timeoutMs?: number): Promise<WorkspaceResolution | { status: "none" }> {
    if (!cwd || Buffer.byteLength(cwd) > MAX_PERSISTED_CWD_BYTES) return { status: "none" };
    return this.#workspaceResolver.resolve(cwd, timeoutMs);
  }

  #claim(state: PersistedState, key: string): PersistedState {
    // A late report or clock rollback must not immediately evict the new claim.
    const now = this.opts.clock.now();
    this.#lastClaimAt = Math.max(this.#lastClaimAt, now);
    return { ...state, handled: claimHandled(state.handled, key, this.#lastClaimAt, now) };
  }

  #createRun(
    state: PersistedState, origin: RelayOrigin, workspace: OriginWorkspace, classification: Classification,
    startedAt: number, originActiveAt: number, parentThreadId?: string, seat?: FoundGroupSeat, originAnchor?: OriginAnchor,
  ): (Change & { plans: [StepResult] }) | undefined {
    const { cwd, evidence, observedAt } = origin;
    const { threadId, turnId, harnessId } = evidence;
    const settings = this.opts.getSettings();
    const selected = selectChain(state.chains, settings, evidence);
    if (!selected || !workspace || !cwd || !validHarnessId(harnessId) || (parentThreadId !== undefined && !validThreadId(parentThreadId)) ||
      Buffer.byteLength(workspace.cwdReal) > MAX_PERSISTED_CWD_BYTES ||
      maskSecrets(cwd) !== cwd || maskSecrets(workspace.cwdReal) !== workspace.cwdReal) return;

    const now = this.opts.clock.now();
    const activeAt = Number.isFinite(originActiveAt) ? originActiveAt : now;
    const asking = settings.askBeforeRelay;
    const run: RelayRun = {
      id: this.opts.id(), origin: { threadId, title: displayTitle(origin.title ?? "", MAX_PERSISTED_TITLE_CODE_UNITS),
        harnessId, failedTurnId: turnId },
      ...(parentThreadId !== undefined && { parentThreadId }),
      // §6.12: the seat is written with the claim, in the same commit as the run.
      ...(seat !== undefined && {
        group: {
          roomId: seat.roomId, memberId: seat.memberId, roomTitle: seat.roomTitle, displayName: seat.displayName,
          ...(seat.redeliverFrom !== undefined && { redeliverFrom: seat.redeliverFrom }),
        },
      }),
      cwd, ...workspace, chain: selected.chain, maxHops: settings.maxHops,
      batons: [{ threadId, watchedTurnId: turnId, attemptN: null, harnessId, pool: harnessId,
        startedAt, endedAt: observedAt, outcome: "quota", failureRule: classification.rule,
        // W27: a failure that names a model: the origin waits for that model's pool too, by name (§12.2).
        ...(classification.modelId !== undefined && { modelId: classification.modelId }) }],
      attempts: [], cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
      state: asking ? "asking" : "grace", stateSince: now,
      // W9: there is no deadline setting any more, so a new run never gets a deadlineAt (I23). Runs created
      // earlier keep theirs and the machine still honors it.
      ...(asking ? { askReminderAt: now + ASK_REMINDER_INTERVAL_MS } : { graceUntil: now + settings.graceMs }),
      originActiveAt: activeAt, createdAt: now, updatedAt: now,
    };
    // D27: a failure that names a model marks that model's pool, not the agent's.
    const next = classification.rule === SIMULATED_RULE ? state : this.#markPool(state, failurePool(harnessId, classification), classification, observedAt);
    const plan = begin(run, this.#context(run, next));
    return {
      state: { ...next, runs: [...next.runs, plan.run] },
      plans: [plan],
      capture: { runId: run.id, threadId, turnId, progress: origin.progress, isOrigin: true },
      ...(originAnchor !== undefined && { originAnchor: { runId: run.id, anchor: originAnchor } }),
      ...(seat !== undefined && {
        groupSeatRole: { runId: run.id, ...(seat.roleSlug !== undefined && { roleSlug: seat.roleSlug }) },
      }),
    };
  }

  #ordinaryGenerationMatches(hostGeneration: string): boolean {
    const current = this.opts.getConnection();
    return current.health === "ok" && current.host.hostGeneration === hostGeneration;
  }

  async #reportFailure(observation: FailureObservation, watched?: Scope): Promise<void> {
    if (!this.#active || this.isHandled(observation.evidence.threadId, observation.evidence.turnId)) return;
    if (watched && !this.#current(watched.tag.runId, watched)) return;
    const { evidence } = observation;
    if (observation.source === "ordinary" && !this.#ordinaryGenerationMatches(evidence.hostGeneration)) return;
    const workspaceRes = await this.#resolveOriginWorkspace(observation.cwd);
    if (observation.source === "ordinary") {
      if (workspaceRes.status === "timeout" || !this.#ordinaryGenerationMatches(evidence.hostGeneration)) return;
    }
    const workspace = workspaceRes.status === "ok" ? workspaceRes.workspace : undefined;
    const invalidHostIds = !validThreadId(evidence.threadId) || !validId(evidence.turnId);
    const fallbackKey = invalidHostIds ? unrecordableKey(evidence.threadId, evidence.turnId) : undefined;
    if (fallbackKey && this.#unrecordable.has(fallbackKey)) return;
    let topLevel = observation.source === "ordinary" ? observation.topLevel : true;
    const currentBaton = observation.source === "baton" && this.currentBatons()
      .some(({ threadId, turnId }) => threadId === evidence.threadId && turnId === evidence.turnId);
    let routeExtra: { turnNumber?: number; sameOriginTurn?: boolean } | undefined;
    if (observation.source === "ordinary" && !fallbackKey) {
      const snapshot = this.opts.getState();
      const batonRun = snapshot.runs.find((run) => {
        const baton = run.batons.at(-1);
        return run.state === "running" && baton?.attemptN !== null && baton?.threadId === evidence.threadId
          && baton.watchedTurnId !== evidence.turnId;
      });
      if (batonRun) {
        const check = await this.#readMessagePageForRouting(evidence.threadId, { from: 1, to: 1 }, evidence.hostGeneration);
        if (!check) return;
        if (check.turns.find(({ turnNumber }) => turnNumber === 1)?.turnId === evidence.turnId) {
          routeExtra = { turnNumber: 1 };
        }
      } else {
        const originRun = snapshot.runs.find((run) =>
          watchesOrigin(run) && run.origin.threadId === evidence.threadId && originTurnId(run) !== evidence.turnId,
        );
        const anchor = originRun ? this.#live.get(originRun.id)?.originAnchor : undefined;
        if (originRun && anchor) {
          const check = await this.#readMessagePageForRouting(
            evidence.threadId,
            { from: anchor.turnNumber, to: anchor.turnNumber },
            evidence.hostGeneration,
          );
          if (!check) return;
          const target = check.turns.find(({ turnNumber }) => turnNumber === anchor.turnNumber);
          if (check.totalTurns === anchor.totalTurns && target?.turnId === evidence.turnId) {
            routeExtra = { sameOriginTurn: true };
          }
        }
      }
    }
    let extended = currentBaton ? await this.#withReply(await this.#withBalance(await this.#withLog(observation))) : observation;
    const routeState = (state: PersistedState) => fallbackKey ? { ...state, handled: {} } : state;
    const initial = this.#routed(extended, routeState(this.opts.getState()), workspace, topLevel, routeExtra);
    if (initial.kind === "defer" || initial.kind === "discard") return;
    let unknownParents = false;
    if (initial.kind === "ordinary" && initial.action !== "handledOnly" && observation.source === "ordinary") {
      topLevel = await (this.opts.recheckParents?.(evidence.threadId) ?? topLevel);
      if (!this.#ordinaryGenerationMatches(evidence.hostGeneration)) return;
      unknownParents = topLevel === "unknown";
      if (unknownParents && this.opts.clock.now() - observation.observedAt < PARENT_RECHECK_TIMEOUT_MS) return;
      if (unknownParents) topLevel = true;
    }
    if (!this.#active || (watched && !this.#current(watched.tag.runId, watched))) return;
    const eligible = !unknownParents && initial.kind === "ordinary" && initial.action !== "handledOnly"
      && (topLevel === true || (topLevel === false && this.opts.getSettings().relayChildren));
    const parent = topLevel === false ? this.opts.parentOf(evidence.threadId, evidence.hostGeneration) : undefined;
    if (eligible && topLevel === false && parent === undefined) return;
    const checkedLog = currentBaton || initial.kind === "run" || eligible;
    if (checkedLog && !currentBaton) extended = await this.#withReply(await this.#withBalance(await this.#withLog(observation)));
    if (observation.source === "ordinary" && !this.#ordinaryGenerationMatches(evidence.hostGeneration)) return;
    let checkedGroup = false;
    let groupTurn: ParsedGroupTurn | undefined;
    let originAnchor: OriginAnchor | undefined;
    // §6.12, D18: the seat the run takes over, found before the claim. For a turn the group delivered, absent means that
    // the user is only reminded; for any other failure it means that the conversation sits on no seat that can follow.
    let seat: FoundGroupSeat | undefined;
    // D18: the seats a conversation holds when the turn that failed was not the group's. Only `remind` and the choice
    // among several seats look at it.
    let held: ReturnType<typeof heldSeats> = [];
    const groupMode = this.opts.getSettings().groupMembers;
    if (
      observation.source === "ordinary" && !fallbackKey && eligible
      && isQuotaFailure(classify(extended.evidence, observation.observedAt))
    ) {
      const firstObservedAt = this.#rememberGroupReadSince(
        evidence.hostGeneration, evidence.threadId, evidence.turnId, observation.observedAt,
      );
      const turnRead = await this.#readTurnFirstUserMessage(evidence.threadId, evidence.turnId, evidence.hostGeneration);
      if (turnRead.status === "aborted") return;
      if (turnRead.status === "unreadable") {
        if (this.opts.clock.now() - firstObservedAt < GROUP_TURN_READ_TIMEOUT_MS) return;
      } else {
        originAnchor = turnRead.anchor;
        if (turnRead.text !== undefined) {
          groupTurn = parseGroupTurn(turnRead.text);
          if (groupTurn !== undefined && groupMode === "relay") {
            seat = await this.#findGroupSeat(evidence.threadId, turnRead.text, evidence.hostGeneration);
            if (!this.#ordinaryGenerationMatches(evidence.hostGeneration)) return;
          }
        }
      }
      if (groupTurn === undefined) {
        // D18: not delivered by a group (or not readable for two minutes): does the conversation sit on a seat? The host is
        // asked once and not waited for. A conversation whose seats cannot be read goes on as an ordinary one.
        const seats = await this.#readSeats(evidence.threadId, evidence.hostGeneration);
        if (!this.#ordinaryGenerationMatches(evidence.hostGeneration)) return;
        held = seats === undefined ? [] : heldSeats(seats, evidence.threadId);
        if (groupMode === "relay" && held.length > 0) {
          const follow = resolveFollowSeat(held);
          if (follow.found) seat = follow.seat;
          // Task name only. Which of several seats is meant cannot be told, and a muted member is not woken by the group.
          else this.opts.log?.(follow.reason === "ambiguous" ? "relayGroupSeatAmbiguous" : "relayGroupSeatSkipped");
        }
      }
      checkedGroup = true;
    }
    // D18: the room a turn that the group delivered belongs to. A failure of any other turn belongs to no room.
    const deliveredRoomId = groupTurn !== undefined ? seat?.roomId : undefined;
    // §6.12: a run that replaces a group member reads the turn that failed, to know where the next seat swap replays
    // from. Like the read above, a turn that cannot be read is tried again on the next report, for two minutes.
    let batonGroup: { redeliverFrom?: number } | undefined;
    if (observation.source === "baton" && initial.kind === "run" && isQuotaFailure(initial.event.classification)) {
      const runId = initial.runId;
      if (this.opts.getState().runs.some(({ id, group }) => id === runId && group !== undefined)) {
        const firstObservedAt = this.#rememberGroupReadSince(
          evidence.hostGeneration, evidence.threadId, evidence.turnId, observation.observedAt,
        );
        const turnRead = await this.#readTurnFirstUserMessage(evidence.threadId, evidence.turnId, evidence.hostGeneration);
        if (turnRead.status === "aborted") return;
        if (turnRead.status === "unreadable" && this.opts.clock.now() - firstObservedAt < GROUP_TURN_READ_TIMEOUT_MS) return;
        const from = turnRead.status === "ok" && turnRead.text !== undefined && parseGroupTurn(turnRead.text) !== undefined
          ? minimumMessageSeq(turnRead.text) : undefined;
        batonGroup = from === undefined ? {} : { redeliverFrom: from };
      }
    }
    // §6.11 (work package R): the hand-over that would stop this failure may have been undone by a hand-back in the host.
    // The host is asked here, before the transaction, since it needs an answer; it is asked once, and only when the
    // hand-over would stop the failure. The transaction judges again with the state it commits against.
    let chainAnswer: HandoffChain | undefined;
    if (
      checkedGroup && (groupTurn === undefined || (groupMode === "relay" && seat !== undefined))
      && !(groupTurn === undefined && groupMode === "remind" && held.length > 0)
      && alreadyHandedOff(this.opts.getState().runs, evidence.threadId, observation.observedAt, deliveredRoomId) !== undefined
    ) {
      chainAnswer = await this.#readHandBack(evidence.threadId);
      if (!this.#ordinaryGenerationMatches(evidence.hostGeneration)) return;
    }
    const claim = (state: PersistedState, admit: boolean): Change => {
      if (watched && (!this.#current(watched.tag.runId, watched) || this.#live.get(watched.tag.runId)?.scope !== watched)) return { state };
      if (observation.source === "ordinary" && !this.#ordinaryGenerationMatches(evidence.hostGeneration)) return { state };
      if (observation.source === "ordinary" && this.#carriesOn(state.runs, evidence.threadId)) return { state };
      const routed = this.#routed(extended, routeState(state), workspace, topLevel, routeExtra);
      if (routed.kind === "discard" || routed.kind === "defer" || (routed.kind === "ordinary" && routed.action === "awaitParents")) return { state };
      if (fallbackKey) {
        const id = `invalid-${fallbackKey}`;
        return state.incidents.some((incident) => incident.id === id) ? { state } : this.#incident(state, observation, "notRelayed", "invalidMetadata", id);
      }
      const next = this.#claim(state, routed.handledKey);
      if (routed.kind === "run") {
        if (!checkedLog) return { state };
        const run = state.runs.find(({ id }) => id === routed.runId)!;
        const current = run.batons.at(-1)!;
        const willReuseContent = observation.observedAt < current.startedAt + FAST_FAILURE_WINDOW_MS
          && this.#live.get(run.id)?.content !== undefined;
        const capture = !willReuseContent
          ? { runId: run.id, threadId: current.threadId, turnId: evidence.turnId, progress: observation.progress, isOrigin: false }
          : undefined;
        const event = batonGroup === undefined ? routed.event : { ...routed.event, group: batonGroup };
        return { ...this.#reduce(next, run, event), ...(capture && { capture }) };
      }
      if (routed.action === "handledOnly") return { state: next };
      if (unknownParents) return this.#incident(next, observation, "notRelayed", "parentsUnverified");
      if (!eligible) return { state };
      const classification = classify(extended.evidence, observation.observedAt);
      if (!isQuotaFailure(classification)) return this.#incident(next, observation, classification.kind as "other" | "unknown", classification.rule);
      if (!checkedGroup) return { state };
      if (groupTurn !== undefined) {
        // §6.9 and §6.12: a group turn is relayed only when the user chose to and the member's seat was found.
        if (groupMode !== "relay") return this.#incident(next, observation, "notRelayed", GROUP_MEMBER_RULE, undefined, groupTurn.group);
        if (seat === undefined) {
          return this.#incident(next, observation, "notRelayed", GROUP_SEAT_UNKNOWN_RULE, undefined, groupTurn.group);
        }
      } else if (groupMode === "remind" && held.length > 0) {
        // D18: with `remind`, every conversation that sits on a seat is only reminded, whoever delivered the turn. The
        // names are given only when the seat is the one it holds.
        return this.#incident(next, observation, "notRelayed", GROUP_MEMBER_RULE, undefined,
          held.length === 1 ? heldSeatLabels(held[0]!) : undefined);
      }
      // §6.11: a conversation that already handed its task to the next baton (the origin or a middle baton) was woken
      // and ran out of quota again. Do not relay the same task a second time. §6.12: a group turn only counts the
      // hand-overs of its own room; D18: any other failure counts all of them, with a seat or without.
      // dev.simulateFailure does not come through here: it is an explicit request and goes straight to #createRun.
      // Work package R: unless the work was handed back to this conversation since, as the host's chain shows.
      const handedOff = alreadyHandedOff(state.runs, evidence.threadId, observation.observedAt, deliveredRoomId);
      if (handedOff && !handedBackTo(chainAnswer, evidence.threadId, handedOff.handedOffAt)) {
        return this.#incident(next, observation, "notRelayed", ALREADY_HANDED_OFF_RULE, undefined, undefined, handedOff.handedOffTo);
      }
      if (!admit || atRunCapacity(state)) {
        return this.#incident(next, observation, "notRelayed", "runCapacity");
      }
      const startedAt = observation.source === "ordinary" ? observation.running.observedAt : observation.observedAt;
      const originActiveAt = observation.source === "ordinary" ? observation.updatedAt ?? observation.observedAt : observation.observedAt;
      return this.#createRun(next, observation, workspace, classification, startedAt, originActiveAt, parent, seat, originAnchor)
        ?? this.#incident(next, observation, "notRelayed", "invalidMetadata");
    };
    try {
      await this.#change((state) => claim(state, true));
    } catch (error) {
      if (errorCode(error) !== "STATE_FULL") throw error;
      await this.#change((state) => claim(state, false));
    }
    if (this.isHandled(evidence.threadId, evidence.turnId)) {
      this.#clearGroupReadSince(evidence.hostGeneration, evidence.threadId, evidence.turnId);
    }
    if (fallbackKey) {
      this.#unrecordable.add(fallbackKey);
      if (this.#unrecordable.size > MAX_HANDLED_ENTRIES) this.#unrecordable.delete(this.#unrecordable.keys().next().value!);
    }
  }

  #watch(run: RelayRun, scope: Scope, kind: ReadKind, now: number, interval: number): void {
    if ((scope.nextRead[kind] ?? -Infinity) > now || scope.tasks.has(kind)) return;
    scope.nextRead[kind] = now + interval;
    this.#task(run, scope, kind, () => {
      if (kind === "origin") return this.#watchOrigin(run, scope);
      if (kind === "confirmation") return this.#watchConfirmation(run, scope);
      return this.#watchBaton(run, scope);
    });
  }

  #readPoint<T extends ThreadResultView>(run: RelayRun, scope: Scope, id: string, read: () => Promise<T>): Promise<PointRead<T>> {
    return this.opts.scheduler.read(ReadPriority.Relay, async () => {
      if (!this.#current(run.id, scope)) throw new Error("Watch changed before read");
      const live = this.#live.get(run.id);
      const gap = live?.gap;
      const reconcileGeneration = live?.reconcileGeneration ?? 0;
      const connection = this.#connection();
      const view = await read();
      if (view.threadId !== id) throw new Error("Mismatched watched thread");
      return { view, gap, reconcileGeneration, connection };
    });
  }

  #readThread(run: RelayRun, scope: Scope, id: string): Promise<PointRead<ThreadResultView>> {
    return this.#readPoint(run, scope, id, () => this.opts.api.readThreadResult(id));
  }

  #observed(run: RelayRun, scope: Scope, gap: Live["gap"], threadId?: string): void {
    const live = this.#live.get(run.id);
    const current = this.#current(run.id, scope);
    if (!gap || !live || live.gap !== gap || gap.generation !== live.reconcileGeneration || !current) return;
    if (threadId === undefined) gap.origin = true;
    else gap.successor = threadId;
    const needsSuccessor = current.state === "running" || current.state === "confirming";
    const successor = current.state === "running" ? current.batons.at(-1)?.threadId
      : current.state === "confirming" ? current.attempts.at(-1)?.threadId : undefined;
    if (needsSuccessor ? (Boolean(successor) && gap.successor === successor) : gap.origin) {
      delete live.gap;
      if (current.state === "waitingReset") delete live.poolCounterSeen;
    }
  }

  #originStatusMatches(run: RelayRun, view: ThreadResultView): boolean {
    if (run.batons[0]?.failureRule === SIMULATED_RULE) return hasEndedTurn(view);
    if (run.batons[0]?.failureRule === ANTIGRAVITY_QUOTA_RULE) {
      return (view.turn?.status === "failed" && view.status === "failed")
        || (view.turn?.status === "completed" && view.status === "completed");
    }
    return view.turn?.status === "failed" && view.status === "failed";
  }

  #originMatches(run: RelayRun, view: ThreadResultView): boolean {
    return view.turn?.turnId === originTurnId(run) && this.#originStatusMatches(run, view);
  }

  #originMessageTurnMatches(run: RelayRun, view: ThreadMessagesView, target: ThreadMessageTurn): boolean {
    if (!target.turnId || view.turn?.turnId !== target.turnId || view.turn.status !== target.status) return false;
    if (run.batons[0]?.failureRule === SIMULATED_RULE) return hasEndedTurn(view);
    if (target.status === "failed" && view.status === "failed") return true;
    if (
      run.batons[0]?.failureRule === ANTIGRAVITY_QUOTA_RULE
      && target.status === "completed"
      && view.status === "completed"
    ) {
      const reply = lastTurnReply(view, target.turnId);
      return reply !== undefined && Buffer.byteLength(reply) <= MAX_PROGRESS_BYTES
        && isFailureEvidence({ harnessId: run.origin.harnessId, turnStatus: "completed", message: reply });
    }
    return false;
  }

  async #reanchorOrigin(
    runId: string,
    scope: Scope,
    threadId: string,
    oldTurnId: string,
    newTurnId: string,
  ): Promise<RelayRun | undefined> {
    let committed = false;
    await this.#change((state) => {
      const current = state.runs.find(({ id }) => id === runId);
      const live = this.#live.get(runId);
      if (!current || live?.scope !== scope || !this.#tagMatches(current, scope.tag)) return { state };
      const next = this.#reduce(state, current, {
        type: "originTurnReanchored", tag: scope.tag, threadId, oldTurnId, newTurnId,
      });
      const updated = next.plans?.[0]?.run;
      const reanchored = updated !== undefined && updated.state === current.state && originTurnId(updated) === newTurnId;
      if (!reanchored) return next;
      committed = true;
      const newKey = handledKey(threadId, newTurnId);
      return {
        ...next,
        state: Object.hasOwn(next.state.handled, newKey) ? next.state : this.#claim(next.state, newKey),
      };
    });
    if (committed) {
      const live = this.#live.get(runId);
      if (live?.originProgress?.threadId === threadId && live.originProgress.turnId === oldTurnId) {
        live.originProgress = { ...live.originProgress, turnId: newTurnId };
      }
      this.opts.log?.({
        taskName: "originTurnReanchored",
        threadPrefix: threadId.slice(0, 8),
        oldTurnPrefix: oldTurnId.slice(0, 8),
        newTurnPrefix: newTurnId.slice(0, 8),
      });
    }
    const latest = this.#current(runId, scope);
    return latest?.origin.threadId === threadId && originTurnId(latest) === newTurnId ? latest : undefined;
  }

  async #verifyOrigin(
    run: RelayRun,
    scope: Scope,
    read: PointRead<ThreadResultView>,
    stillValid: (expectedGen: number) => boolean,
    requireOkConnection = false,
  ): Promise<
    | { outcome: "matched"; run: RelayRun; read: PointRead<ThreadResultView> }
    | { outcome: "continued"; read: PointRead<ThreadResultView> }
    | { outcome: "unreadable" }
    | { outcome: "stale" }
  > {
    const current = this.#current(run.id, scope);
    const live = this.#live.get(run.id);
    if (!current || !live || !stillValid(read.reconcileGeneration)) return { outcome: "stale" };
    if (requireOkConnection && read.connection.health !== "ok") return { outcome: "stale" };

    if (this.#originMatches(current, read.view)) {
      delete live.originUnreadableAt;
      this.#observed(current, scope, read.gap);
      return { outcome: "matched", run: current, read };
    }

    const anchor = live.originAnchor;
    if (
      read.view.turn?.turnId === originTurnId(current)
      || !this.#originStatusMatches(current, read.view)
      || !anchor
    ) {
      delete live.originUnreadableAt;
      this.#observed(current, scope, read.gap);
      return { outcome: "continued", read };
    }

    // §6.4, §9.4 (D20): status still matches the origin failure, but the turn ID changed. Read view:"messages" for
    // the anchored turn number before concluding that the origin continued.
    let fixed: PointRead<ThreadMessagesView>;
    try {
      fixed = await withTimeout(
        this.opts.clock,
        HOST_READ_TIMEOUT_MS,
        this.#readPoint(current, scope, current.origin.threadId, () =>
          this.opts.api.readThreadMessages(current.origin.threadId, { from: anchor.turnNumber, to: anchor.turnNumber })),
        this.#timers,
      );
    } catch {
      if (stillValid(read.reconcileGeneration)) await this.#originUnreadable(current, scope);
      return { outcome: "unreadable" };
    }
    const latest = this.#current(run.id, scope);
    if (!latest || !stillValid(fixed.reconcileGeneration)) return { outcome: "stale" };
    if (requireOkConnection && fixed.connection.health !== "ok") return { outcome: "stale" };

    if (fixed.view.totalTurns !== anchor.totalTurns) {
      delete live.originUnreadableAt;
      this.#observed(latest, scope, fixed.gap);
      return { outcome: "continued", read: fixed };
    }

    const target = fixed.view.turns.find(({ turnNumber }) => turnNumber === anchor.turnNumber);
    if (!target?.turnId || !validId(target.turnId) || fixed.view.turn?.turnId !== target.turnId) {
      await this.#originUnreadable(latest, scope);
      return { outcome: "unreadable" };
    }

    if (!this.#originMessageTurnMatches(latest, fixed.view, target)) {
      delete live.originUnreadableAt;
      this.#observed(latest, scope, fixed.gap);
      return { outcome: "continued", read: fixed };
    }

    delete live.originUnreadableAt;
    this.#observed(latest, scope, fixed.gap);

    if (target.turnId === originTurnId(latest)) {
      return { outcome: "matched", run: latest, read: fixed };
    }
    const reanchored = await this.#reanchorOrigin(latest.id, scope, latest.origin.threadId, originTurnId(latest), target.turnId);
    if (!reanchored || !stillValid(fixed.reconcileGeneration)) return { outcome: "stale" };
    return { outcome: "matched", run: reanchored, read: fixed };
  }

  async #watchOrigin(run: RelayRun, scope: Scope): Promise<void> {
    const live = this.#phase(run);
    const startedGeneration = live.reconcileGeneration;
    const { sends } = live.resume;
    let read: PointRead<ThreadResultView>;
    try {
      read = await this.#readThread(run, scope, run.origin.threadId);
    } catch {
      if (live.reconcileGeneration === startedGeneration) await this.#originUnreadable(run, scope);
      return;
    }
    const current = this.#current(run.id, scope);
    if (!current || live.reconcileGeneration !== read.reconcileGeneration || this.#overlapsSend(live, sends)) return;
    if (!watchesOrigin(current)) {
      delete live.originUnreadableAt;
      this.#observed(current, scope, read.gap);
      this.tick();
      return;
    }
    const verified = await this.#verifyOrigin(current, scope, read,
      (gen) => Boolean(this.#current(run.id, scope)) && live.reconcileGeneration === gen && !this.#overlapsSend(live, sends));
    if (verified.outcome === "continued") await this.#event(run.id, scope, { type: "originContinued" });
    else if (verified.outcome === "matched") this.tick();
  }

  async #originUnreadable(run: RelayRun, scope: Scope): Promise<void> {
    if (!this.#current(run.id, scope)) return;
    const live = this.#phase(run);
    const now = this.opts.clock.now();
    live.originUnreadableAt ??= now;
    if (watchesOrigin(run) && now - live.originUnreadableAt >= THREAD_READ_LOST_AFTER_MS) {
      await this.#event(run.id, scope, { type: "originUnreadable" });
    }
  }

  async #reviewOrigin(run: RelayRun, scope: Scope, slot?: DequeueSlot): Promise<void> {
    scope.nextReviewAt = this.opts.clock.now() + ORIGIN_READ_INTERVAL_MS;
    const live = this.#phase(run);
    const startedGeneration = live.reconcileGeneration;
    const { sends } = live.resume;
    const stillValid = (expectedGen: number) => Boolean(this.#current(run.id, scope))
      && (!slot || slot.active) && live.reconcileGeneration === expectedGen && !this.#overlapsSend(live, sends);
    let read: PointRead<ThreadResultView>;
    try {
      read = await withTimeout(this.opts.clock, HOST_READ_TIMEOUT_MS, this.#readThread(run, scope, run.origin.threadId), this.#timers);
    } catch {
      if (stillValid(startedGeneration)) await this.#originUnreadable(run, scope);
      return;
    }
    if (!stillValid(read.reconcileGeneration)) return;
    const verified = await this.#verifyOrigin(run, scope, read, stillValid, true);
    if (verified.outcome === "stale" || verified.outcome === "unreadable") return;
    const { view, reconcileGeneration, connection } = verified.read;
    if (connection.health !== "ok") return;
    let activeRun = verified.outcome === "matched" ? verified.run : run;
    let result: "passed" | "originContinued" | "workspaceChanged" | "handedBack";
    if (verified.outcome === "continued") {
      result = "originContinued";
    } else {
      const workspaceRes = await this.#workspaceResolver.resolve(activeRun.cwd);
      if (!stillValid(reconcileGeneration)) return;
      if (workspaceRes.status === "timeout") {
        const now = this.opts.clock.now();
        live.workspaceUnreadableAt ??= now;
        if (now - live.workspaceUnreadableAt >= THREAD_READ_LOST_AFTER_MS) {
          await this.#event(run.id, scope, { type: "originReviewed", tag: scope.tag, result: "workspaceChanged" },
            { generation: connection.host.hostGeneration, reconcileGeneration });
        }
        return;
      }
      delete live.workspaceUnreadableAt;
      const workspace = workspaceRes.status === "ok" ? workspaceRes.workspace : undefined;
      result = !workspace || workspace.cwdReal !== activeRun.cwdReal || !sameFolder(workspace.cwdId, activeRun.cwdId)
        ? "workspaceChanged" : "passed";
    }
    if (result === "passed") {
      // §6.4: the last question before a start. Without an answer nothing starts; the review comes round again.
      const moved = await this.#taskMoved(activeRun, scope, () => stillValid(reconcileGeneration));
      if (moved === undefined) return;
      if (moved) result = "handedBack";
    }
    activeRun = this.#current(run.id, scope) ?? activeRun;
    if (activeRun.state === "grace" && view.progress.length && !live.originProgress?.items.length) {
      live.originProgress = {
        threadId: activeRun.origin.threadId,
        turnId: activeRun.origin.failedTurnId,
        items: captureProgress(view.progress, activeRun.origin.failedTurnId, "origin"),
      };
    }
    // W27: the message that a passed review leads to goes only to the host that the review was made with.
    live.resume.generation = connection.host.hostGeneration;
    await this.#event(run.id, scope, { type: "originReviewed", tag: scope.tag, result },
      { generation: connection.host.hostGeneration, reconcileGeneration });
  }

  /**
   * §6.4 (contract C4). Does the host's chain say that the task has moved away from the baton the relay would hand it on
   * from? That is the last baton of the run: the origin before the first start, the baton that has failed before a later
   * one. This covers a run that comes back from `waitingReset` as well as one that packs again after a failure, since
   * both reach a start through this review.
   * - `true`: it has. The user handed the task back to an earlier conversation, or on to another, in the host.
   * - `false`: it has not, or the host does not have the route and cannot say, in which case nothing changes.
   * - `undefined`: no answer this time (an error, or none within the time a read is given). Nothing is started on a guess:
   *   the review makes no event, and is made again after the usual interval.
   */
  async #taskMoved(run: RelayRun, scope: Scope, stillValid: () => boolean): Promise<boolean | undefined> {
    const readChain = this.opts.readHandoffChain;
    const holder = run.batons.at(-1);
    if (!readChain || !holder) return false;
    let chain: HandoffChain | undefined;
    try {
      chain = await withTimeout(this.opts.clock, HOST_READ_TIMEOUT_MS, this.opts.scheduler.read(ReadPriority.Relay, () =>
        this.#current(run.id, scope) ? readChain(holder.threadId) : undefined), this.#timers);
    } catch {
      // Task name only: no thread id and nothing from the error.
      this.opts.log?.("relayChainReadFailed");
      return undefined;
    }
    if (!stillValid()) return undefined;
    return chain === undefined ? false : taskMovedAway(chain, holder);
  }

  /**
   * §6.11 (work package R). The host's chain of a conversation whose failure an earlier hand-over would stop, to see
   * whether the work was handed back to it since. `undefined` when the host cannot say: it has no such route, or does not
   * answer within the time a read is given, or the answer is no good. Then the hand-over stands, as it did before this
   * question existed, and one line in the log (the task name only) says the question could not be put. It is asked
   * once: the failure is claimed with whatever came back, and is not asked about again.
   */
  async #readHandBack(threadId: string): Promise<HandoffChain | undefined> {
    const readChain = this.opts.readHandoffChain;
    if (!readChain) return undefined;
    let chain: HandoffChain | undefined;
    try {
      chain = await withTimeout(this.opts.clock, HOST_READ_TIMEOUT_MS, this.opts.scheduler.read(ReadPriority.Relay, () =>
        this.#active ? readChain(threadId) : undefined), this.#timers);
    } catch {
      chain = undefined;
    }
    if (chain === undefined) this.opts.log?.("relayHandBackCheckSkipped");
    return chain;
  }

  async #watchConfirmation(run: RelayRun, scope: Scope): Promise<void> {
    const threadId = run.attempts.at(-1)?.threadId;
    if (!threadId) return;
    // §6.12: the first turn has been seen and the seat is being moved; nothing is left to confirm until that is done.
    if (run.group !== undefined && scope.tasks.has("groupSeat")) return;
    const live = this.#phase(run);
    const read = await this.#readPoint(run, scope, threadId,
      () => this.opts.api.readThreadMessages(threadId, { from: 1, to: 1 })).catch(() => undefined);
    if (!this.#current(run.id, scope) || !read || live.reconcileGeneration !== read.reconcileGeneration) return;
    const { view, gap } = read;
    this.#observed(run, scope, gap, threadId);
    const first = view.turns.find(({ turnNumber }) => turnNumber === 1);
    const result = first?.turnId && validId(first.turnId)
      ? { kind: "firstTurn" as const, turnId: first.turnId }
      : { kind: (view.totalTurns === 0 && !first ? "empty" : "missingTurnId") as "empty" | "missingTurnId" };
    await this.#event(run.id, scope, { type: "confirmationRead", tag: scope.tag, result });
  }

  async #reanchorBaton(
    runId: string,
    scope: Scope,
    threadId: string,
    oldTurnId: string,
    newTurnId: string,
  ): Promise<boolean> {
    let committed = false;
    await this.#change((state) => {
      const current = state.runs.find(({ id }) => id === runId);
      const live = this.#live.get(runId);
      if (!current || live?.scope !== scope || !this.#tagMatches(current, scope.tag)) return { state };
      const next = this.#reduce(state, current, {
        type: "batonTurnReanchored", tag: scope.tag, threadId, oldTurnId, newTurnId,
      });
      committed = next.state !== state;
      // W27: the old id of a turn that the relay started itself must not be taken for a failure of the conversation later.
      return committed && isRunningInPlace(current) ? { ...next, state: this.#claim(next.state, handledKey(threadId, oldTurnId)) } : next;
    });
    if (committed) {
      const turn = this.#live.get(runId)?.resume.turn;
      if (turn?.turnId === oldTurnId) turn.turnId = newTurnId;
      this.opts.log?.({
        taskName: "batonTurnReanchored",
        threadPrefix: threadId.slice(0, 8),
        oldTurnPrefix: oldTurnId.slice(0, 8),
        newTurnPrefix: newTurnId.slice(0, 8),
      });
    }
    const latest = this.#current(runId, scope);
    const currentBaton = latest?.batons.at(-1);
    return currentBaton?.threadId === threadId && currentBaton.watchedTurnId === newTurnId;
  }

  async #watchBaton(run: RelayRun, scope: Scope): Promise<void> {
    const current = this.#current(run.id, scope);
    const baton = current?.batons.at(-1);
    if (!current || !baton) return;
    let turn = { threadId: baton.threadId, turnId: baton.watchedTurnId };
    const inPlace = isRunningInPlace(current);
    const live = this.#phase(current);
    const startedGeneration = live.reconcileGeneration;
    let read: PointRead<ThreadResultView>;
    let status: ThreadResultView["status"];
    let completedReply: string | undefined;
    let reanchorTo: string | undefined;
    try {
      read = await this.#readThread(current, scope, turn.threadId);
      const { view } = read;
      if (!this.#current(current.id, scope) || live.reconcileGeneration !== read.reconcileGeneration) return;
      if (view.turn?.turnId === turn.turnId) {
        status = view.turn.status;
        if (status === "completed" && baton.harnessId === "antigravity") {
          if (view.result.availability === "available" && view.result.text.trim()) {
            completedReply = view.result.text;
          } else {
            const fixed = await this.#readPoint(current, scope, turn.threadId,
              () => this.opts.api.readThreadMessages(turn.threadId, inPlace ? undefined : { from: 1, to: 1 }));
            if (!this.#current(current.id, scope) || live.reconcileGeneration !== fixed.reconcileGeneration) return;
            read = { ...read, gap: fixed.gap, reconcileGeneration: fixed.reconcileGeneration, connection: fixed.connection };
            completedReply = lastTurnReply(fixed.view, turn.turnId);
          }
        }
      } else {
        // W27: a conversation that carries on in itself has many turns: the latest ten are read.
        const fixed = await this.#readPoint(current, scope, turn.threadId,
          () => this.opts.api.readThreadMessages(turn.threadId, inPlace ? undefined : { from: 1, to: 1 }));
        if (!this.#current(current.id, scope) || live.reconcileGeneration !== fixed.reconcileGeneration) return;
        const matching = fixed.view.turns.find(({ turnId }) => turnId === turn.turnId);
        let watched = matching;
        if (!watched) {
          // §9.4 (D19): a successor's baton always watches turn 1, so a renumbered turn is found there. W27: the turn that a message
          // started is found at the place where it was seen to stand, and not at all when that was not seen.
          const place = !inPlace ? 1 : live.resume.turn?.turnId === turn.turnId ? live.resume.turn.turnNumber : undefined;
          const moved = place === undefined ? undefined : fixed.view.turns.find(({ turnNumber }) => turnNumber === place);
          if (!moved?.turnId || !validId(moved.turnId)) throw new Error("Watched turn unavailable");
          watched = moved;
          reanchorTo = moved.turnId;
        }
        read = {
          view: reanchorTo === undefined ? read.view : fixed.view,
          gap: fixed.gap,
          reconcileGeneration: fixed.reconcileGeneration,
          connection: fixed.connection,
        };
        status = watched.status;
        const effectiveTurnId = reanchorTo ?? turn.turnId;
        if (status === "completed" && baton.harnessId === "antigravity") {
          completedReply = lastTurnReply(fixed.view, effectiveTurnId);
        }
      }
    } catch (error) {
      if (!this.#current(current.id, scope) || live.reconcileGeneration !== startedGeneration) return;
      if (errorCode(error) === "THREAD_NOT_FOUND") await this.#event(current.id, scope, { type: "batonMissing", ...turn });
      else {
        const now = this.opts.clock.now();
        live.batonUnreadableAt ??= now;
        if (now - live.batonUnreadableAt >= THREAD_READ_LOST_AFTER_MS) {
          await this.#event(current.id, scope, { type: "batonUnreadable", ...turn });
        }
      }
      return;
    }
    if (!this.#current(current.id, scope) || live.reconcileGeneration !== read.reconcileGeneration) return;
    const { view, gap, connection } = read;
    const connected = this.#connection();
    if (connected.health !== "ok" || (connection.health === "ok" && connected.host.hostGeneration !== connection.host.hostGeneration)) return;
    delete live.batonUnreadableAt;
    this.#observed(current, scope, gap, turn.threadId);
    if (reanchorTo !== undefined) {
      const previousTurnId = baton.watchedTurnId;
      const reanchored = await this.#reanchorBaton(current.id, scope, baton.threadId, previousTurnId, reanchorTo);
      if (!reanchored || live.reconcileGeneration !== read.reconcileGeneration) return;
      const tracked = live.reanchoredBatonTurns?.threadId === baton.threadId ? live.reanchoredBatonTurns.oldTurnIds : [];
      const oldTurnIds = tracked.includes(previousTurnId) ? tracked : [...tracked.slice(-7), previousTurnId];
      live.reanchoredBatonTurns = { threadId: baton.threadId, oldTurnIds };
      turn = { threadId: baton.threadId, turnId: reanchorTo };
    }
    this.opts.onBatonRead?.(turn, view);
    const completedMessage = status === "completed" && completedReply !== undefined && Buffer.byteLength(completedReply) <= MAX_PROGRESS_BYTES
      ? completedReply : undefined;
    const completedFailure = status === "completed" && isFailureEvidence({
      harnessId: baton.harnessId,
      turnStatus: status,
      ...(completedMessage !== undefined && { message: completedMessage }),
    });
    if (status === "completed" && !completedFailure) await this.#event(current.id, scope, { type: "batonCompleted", ...turn });
    else if (status === "interrupted") await this.#event(current.id, scope, { type: "batonInterrupted", ...turn });
    else if (status === "failed" || completedFailure) {
      const message = completedFailure
        ? completedMessage
        : view.turn?.turnId === turn.turnId && view.result.availability === "unavailable" ? view.result.message : undefined;
      const observation: FailureObservation = {
        source: "baton", runId: current.id, observedAt: this.opts.clock.now(), cwd: current.cwd,
        evidence: { ...turn, harnessId: baton.harnessId, turnStatus: status,
          hostGeneration: connected.host.hostGeneration,
          ...(message !== undefined && Buffer.byteLength(message) <= MAX_PROGRESS_BYTES && { message }) },
        progress: view.turn?.turnId === turn.turnId ? view.progress : [],
      };
      if (inPlace) {
        // W27: waiting in place again, a renumbered turn is found as the first failure was (D20): by its place, while it is the last.
        const place = live.resume.turn?.turnId === turn.turnId ? live.resume.turn.turnNumber : undefined;
        if (place === undefined) delete live.originAnchor;
        else live.originAnchor = { turnNumber: place, totalTurns: place };
      }
      await this.#reportFailure(observation, scope);
    } else if (view.turn?.turnId === turn.turnId && view.status === "running" && this.opts.clock.now() > baton.startedAt + POOL_CLEAR_AFTER_MS) {
      await this.#event(current.id, scope, { type: "batonStable", tag: scope.tag });
    } else this.tick();
  }

  /** W27. Whether a message is out, or one went out or was answered since `sends` was counted: a read of the origin made then tells nothing. */
  #overlapsSend(live: Live, sends: number): boolean {
    return live.resume.sending !== undefined || live.resume.sends !== sends;
  }

  /**
   * W27 (§6.1). A conversation that carries on in itself has turns of the relay's own. While the message is out, or the turn it started is
   * watched, what the monitor sees fail there is left to the run's own reads: claimed by another run, the task would be relayed twice. The
   * monitor reports it again until it is claimed, or the run has moved on.
   */
  #carriesOn(runs: readonly RelayRun[], threadId: string): boolean {
    return runs.some((run) => run.origin.threadId === threadId
      && (isRunningInPlace(run) || (isWaitingInPlace(run) && this.#live.get(run.id)?.resume.sending !== undefined)));
  }

  /**
   * W27 (§6.8, §10). Sends the message that asks the conversation that started the run to carry on, after a review has passed. The gate is
   * looked at right before the request goes out. Unless the host took it, the run goes on waiting: the next review finds out whether the
   * host took it all the same, so it is never sent twice.
   */
  async #sendResume(run: RelayRun, scope: Scope): Promise<void> {
    const live = this.#phase(run);
    const { resume } = live;
    const origin = run.batons[0];
    if (resume.sending || !origin) return;
    // §10: in the conversation's own language. It is read first, so the gate below is still looked at right before the request goes out.
    const language = await this.#conversationLanguage(run, scope, origin.threadId) ?? this.opts.language();
    const token = resume.sending = {};
    let sentAt: number | undefined;
    const permitSend = (generation: string): boolean => {
      const now = this.opts.clock.now();
      if (Math.abs(now - this.#lastTick) > GAP_THRESHOLD_MS) this.noteGap({ from: this.#lastTick, to: now });
      const current = this.#current(run.id, scope);
      const settings = this.opts.getSettings();
      const connection = this.opts.getConnection();
      if (!current || !isWaitingInPlace(current) || live.gap || sentAt !== undefined || !settings.enabled || current.sendRevoked
        || this.opts.sendBlocked?.(current) || isConversationExcluded(settings, current.origin.threadId, current.cwdReal)
        || generation !== resume.generation || connection.health !== "ok" || connection.host.hostGeneration !== generation
        || now < (resume.notBefore ?? 0) || now >= (current.deadlineAt ?? Infinity)) return false;
      sentAt = now;
      resume.sends += 1;
      return true;
    };
    let response: SendTurnResult;
    try {
      response = await this.opts.scheduler.start(() => this.#current(run.id, scope)
        ? this.opts.api.sendTurn(origin.threadId, resumeMessage(language), permitSend) : { outcome: "notSent" as const });
    } catch {
      response = sentAt === undefined ? { outcome: "notSent" } : { outcome: "failed", errorCode: "REQUEST_FAILED" };
    }
    resume.sends += 1;
    if (response.outcome === "notSent" || sentAt === undefined || !this.#current(run.id, scope)) {
      delete resume.sending;
      return;
    }
    let event: MachineEvent;
    if (response.outcome === "accepted") {
      resume.failures = 0;
      delete resume.notBefore;
      event = { type: "resumeAccepted", tag: scope.tag, turnId: response.turnId, sentAt };
    } else {
      resume.failures += 1;
      resume.notBefore = this.opts.clock.now() + RESUME_RETRY_MS;
      const errorCategory = response.outcome === "busy" ? "THREAD_BUSY" : safeErrorCode(response.errorCode);
      // Task name and kind of failure only: no id, no message.
      this.opts.log?.({ taskName: "resumeSendFailed", ...(errorCategory && { errorCategory }) });
      event = { type: resume.failures >= MAX_RESUME_FAILURES ? "resumeGaveUp" : "resumeRetry", tag: scope.tag };
    }
    // The message stays out until the answer is on file: until then, nothing else reads the turn that it started.
    this.#task(run, scope, "resumeResponse", async () => {
      await this.#event(run.id, scope, event);
      if (resume.sending === token) delete resume.sending;
      if (event.type === "resumeAccepted") await this.#readResumedTurn(run.id, event.turnId);
    }, true);
  }

  /** W27 (§10). The language of what the user wrote in the latest turns of the conversation, if a read tells. Used once, kept nowhere. */
  async #conversationLanguage(run: RelayRun, scope: Scope, threadId: string): Promise<PackageLanguage | undefined> {
    try {
      const { view } = await withTimeout(this.opts.clock, HOST_READ_TIMEOUT_MS,
        this.#readPoint(run, scope, threadId, () => this.opts.api.readThreadMessages(threadId)), this.#timers);
      return resumeLanguage(view.turns.flatMap(({ messages }) => messages.flatMap(({ role, text }) => role === "user" ? [text] : [])));
    } catch {
      return undefined;
    }
  }

  /** W27 (§9.4). Where the turn that the message started stands in the history, read once, right after it was taken. */
  async #readResumedTurn(runId: string, turnId: string): Promise<void> {
    const run = this.opts.getState().runs.find(({ id }) => id === runId);
    const live = this.#live.get(runId);
    if (!run || !live || !isRunningInPlace(run)) return;
    const { threadId } = run.batons[0]!;
    const read = await this.#readPoint(run, live.scope, threadId, () => this.opts.api.readThreadMessages(threadId)).catch(() => undefined);
    const turn = read?.view.turns.find((item) => item.turnId === turnId);
    // Without it, a renumbered turn reads as lost; nothing else depends on it.
    if (turn) live.resume.turn = { turnId, turnNumber: turn.turnNumber };
  }

  async #capturePriorBaton(run: RelayRun, scope: Scope, threadId: string, turnId: string): Promise<void> {
    const live = this.#phase(run);
    const isOrigin = threadId === run.origin.threadId && turnId === run.origin.failedTurnId;
    if (isOrigin) {
      if (live.originProgress?.turnId === turnId) return;
      try {
        const { view } = await this.#readThread(run, scope, threadId);
        if (!this.#current(run.id, scope)) return;
        live.originProgress = {
          threadId, turnId,
          items: captureProgress(view.progress, turnId, "origin"),
        };
      } catch { /* Missing progress is reported by the package builder. */ }
      return;
    }
    const existing = live.batonProgress?.threadId === threadId && live.batonProgress.turnId === turnId
      ? live.batonProgress : undefined;
    let items = existing?.items;
    if (items === undefined) {
      try {
        const { view } = await this.#readThread(run, scope, threadId);
        if (!this.#current(run.id, scope)) return;
        items = captureProgress(view.progress, turnId, "previous");
        live.batonProgress = { threadId, turnId, items };
      } catch {
        items = [];
      }
    }
    // §8: When the predecessor has no live progress, fall back to its failed turn's final message.
    if (items.length === 0 && !live.batonProgress?.fallbackChecked) {
      const fallback = await this.#packages.captureFailedTurnFallback(
        threadId, turnId, "previous", () => Boolean(this.#current(run.id, scope)),
      );
      if (!this.#current(run.id, scope)) return;
      live.batonProgress = { threadId, turnId, items: fallback, fallbackChecked: true };
    }
  }

  async #pack(run: RelayRun, scope: Scope, stepId: string, reuse: boolean): Promise<void> {
    await scope.capture;
    let current = this.#current(run.id, scope);
    if (!current) return;
    const selected = current.chain.steps.find(({ id }) => id === stepId);
    if (!selected) return;
    const live = this.#phase(current);
    if (!(reuse && live.content) && live.originProgress?.turnId !== current.origin.failedTurnId) {
      await this.#capturePriorBaton(current, scope, current.origin.threadId, current.origin.failedTurnId);
    }
    current = this.#current(run.id, scope);
    if (!current) return;
    const lastBaton = current.batons.at(-1);
    const batonItems = lastBaton && lastBaton.attemptN !== null &&
      live.batonProgress?.threadId === lastBaton.threadId && live.batonProgress.turnId === lastBaton.watchedTurnId
      ? live.batonProgress.items : [];
    const originItems = live.originProgress?.turnId === current.origin.failedTurnId ? live.originProgress.items : [];
    const reused = reuse ? live.content : undefined;
    const content = reused ?? await this.#packages.capture(
      current.origin.threadId, current.cwd,
      { origin: originItems, baton: batonItems },
      () => Boolean(this.#current(run.id, scope)), current.origin.failedTurnId,
    );
    current = this.#current(run.id, scope);
    if (!content || !current) return;
    live.content = content;
    // §6.11: a fast-failure repack that reuses the earlier content reads nothing; every other packing reads once.
    if (!reused) await this.#refreshChildren(current, scope);
    current = this.#current(run.id, scope);
    if (!current) return;
    const result = this.#packages.package(current, selected, content);
    if (!result.ok) {
      await this.#event(run.id, scope, { type: "packageFailed", tag: scope.tag, reason: result.reason === "packageTooLarge" ? "tooLarge" : "missingContext" });
      return;
    }
    const hash = packageHash(result.text);
    live.prepared = { hash, text: result.text };
    await this.#event(run.id, scope, { type: "packageReady", tag: scope.tag, stepId, packageHash: hash });
  }

  /**
   * §6.11. Read the direct children of the baton that just failed (the origin the first time), one page, and let the
   * relation table take them. The table is only updated by the ten-minute sweep and by the recheck before an ordinary
   * failure is classified, so without this a child delegated since then would be missing from the package and from
   * the note the hand-over sends. One read per packing: a retry of the same packing state does not read again. A read
   * that fails is dropped: no retry, and the package is made from what the table already has. A result read under a host
   * run that has since gone is dropped by the table, which knows which run it belongs to.
   */
  async #refreshChildren(run: RelayRun, scope: Scope): Promise<void> {
    if (scope.childrenRead) return;
    scope.childrenRead = true;
    const failed = run.batons.at(-1)?.threadId;
    const connection = this.#connection();
    if (!failed || connection.health !== "ok" || !this.opts.mergeChildren) return;
    try {
      const page = await this.opts.scheduler.read(ReadPriority.Relay, () =>
        this.#current(run.id, scope) ? this.opts.api.listChildren(failed, { limit: CATALOG_SWEEP_PAGE_SIZE }) : undefined);
      if (page) this.opts.mergeChildren(failed, page.threads, connection.host.hostGeneration);
    } catch {
      // Task name only: no thread id and nothing from the error.
      this.opts.log?.("relayChildrenReadFailed");
    }
  }

  async #start(run: RelayRun, scope: Scope, n: number): Promise<void> {
    const attempt = run.attempts.at(-1);
    const live = this.#phase(run);
    if (!attempt || attempt.n !== n || attempt.outcome !== "pending") return;
    const prepared = live.prepared;
    if (!prepared || prepared.hash !== attempt.packageHash || packageHash(prepared.text) !== attempt.packageHash) {
      await this.#event(run.id, scope, { type: "startUnclear", tag: scope.tag, errorCode: "PACKAGE_MISMATCH" });
      return;
    }
    // W21 (D26): the seat's role first (W19), then the role of the conversation this start takes over from.
    const seatRole = run.group === undefined ? null : await this.#seatRoleForStart(run, scope);
    if (!this.#current(run.id, scope)) return;
    const roleSlug = seatRole === null ? await this.#threadRoleForStart(run, scope) : seatRole;
    if (!this.#current(run.id, scope)) return;
    const request = this.#packages.request(run, attempt, prepared.text, attempt.requestId, roleSlug);
    if (request.roleSlug !== undefined && !fitsStartRequest(request)) delete request.roleSlug;
    if (request.parentThreadId && await this.opts.parentMissing(request.parentThreadId)) delete request.parentThreadId;
    let sent: Live["sent"];
    let journal: Promise<void> | undefined;
    const permitSend = (generation: string): boolean => {
      const current = this.#current(run.id, scope);
      const pending = current?.attempts.at(-1);
      const settings = this.opts.getSettings();
      const connection = this.opts.getConnection();
      const now = this.opts.clock.now();
      if (Math.abs(now - this.#lastTick) > GAP_THRESHOLD_MS) this.noteGap({ from: this.#lastTick, to: now });
      if (!current || !pending || live.gap || sent || live.sent || !settings.enabled || current.sendRevoked ||
        this.opts.sendBlocked?.(current) ||
        isConversationExcluded(settings, current.origin.threadId, current.cwdReal) || current.state !== "starting" || pending.n !== n ||
        pending.outcome !== "pending" || pending.sentAt !== undefined || generation !== pending.hostGeneration ||
        connection.health !== "ok" || connection.host.hostGeneration !== generation || now >= (current.deadlineAt ?? Infinity) ||
        current.attempts.length > MAX_ATTEMPTS_PER_RUN) return false;
      // D27: the highest version among the step's pool and its model's, the one a later mark is told from.
      const poolVersion = ownPoolVersion(this.opts.getState().pools, pending.pool, pending.modelId ?? this.opts.defaultModels?.()[pending.harnessId]);
      sent = live.sent = { n, at: now, poolVersion };
      journal = guard("relaySendJournal", () => this.#event(run.id, scope,
        { type: "startDispatched", tag: scope.tag, sentAt: now, poolVersionSeen: poolVersion }), { log: this.opts.guardLog ?? (() => {}) })();
      return true;
    };
    let response: DelegateStartResult | { outcome: "notSent" };
    try {
      response = await this.opts.scheduler.start(() => this.#current(run.id, scope)
        ? this.opts.api.startDelegation(request, permitSend) : { outcome: "notSent" as const });
    } catch {
      response = sent ? { outcome: "unclear", errorCode: "REQUEST_FAILED" } : { outcome: "notSent" };
    }
    await journal;
    if (sent && response.outcome !== "notSent" && response.roleDropped) {
      this.opts.log?.("relayStartRoleDropped");
    }
    const current = this.#current(run.id, scope);
    if (!current) return;
    let event: MachineEvent;
    if (!sent) {
      live.deniedUntil = this.opts.clock.now() + CONFIRMATION_READ_INTERVAL_MS;
      event = { type: "sendGateDenied", tag: scope.tag };
    } else if (response.outcome === "accepted" && validThreadId(response.threadId)) {
      const model = response.configuration?.effective?.effectiveModel?.id;
      event = { type: "startAccepted", tag: scope.tag, threadId: response.threadId,
        ...(validId(model) && { effectiveModelId: model }) };
    } else {
      const code = response.outcome === "rejected" || response.outcome === "unclear" ? safeErrorCode(response.errorCode) : undefined;
      event = { type: response.outcome === "rejected" ? "startRejected" : "startUnclear", tag: scope.tag, ...(code && { errorCode: code }) };
    }
    const dispatchResponse = async () => {
      await this.#change((state) => {
        const latest = state.runs.find(({ id }) => id === run.id);
        if (!latest || this.#live.get(run.id)?.scope !== scope || !this.#tagMatches(latest, scope.tag)) return { state };
        if (!sent || latest.attempts.at(-1)?.sentAt !== undefined) return this.#reduce(state, latest, event);
        const dispatched = this.#reduce(state, latest, { type: "startDispatched", tag: scope.tag, sentAt: sent.at, poolVersionSeen: sent.poolVersion });
        const current = dispatched.state.runs.find(({ id }) => id === run.id)!;
        return this.#reduce(dispatched.state, current, event);
      });
    };
    this.#task(run, scope, "startResponse", dispatchResponse, true);
  }

  /**
   * W19 (D24, §6.12). The role slug to pass on `/v1/delegate/start` for a group-seat run: taken from the seat entry
   * already read in this process, or read once from `/v1/group/list` for the current seat holder (`seatedThreadId ??
   * origin.threadId`) with no retry and no extra waiting. A read failure or absent role logs a tag and starts normally
   * without a role.
   *
   * W21 (D26): `null` says the seat was read and has no role, so the conversation's own role is looked at next
   * (`#threadRoleForStart`). `undefined` says the seat is unknown (not read, not found, or the run moved on): no role at all,
   * since a seat that could not be read may have a role of its own.
   */
  async #seatRoleForStart(run: RelayRun, scope: Scope): Promise<string | null | undefined> {
    const group = run.group;
    if (!group) return undefined;
    const live = this.#phase(run);
    if (live.groupSeatRole !== undefined) {
      if (live.groupSeatRole.roleSlug !== undefined) return live.groupSeatRole.roleSlug;
      this.opts.log?.("relaySeatRoleAbsent");
      return null;
    }
    const holder = group.seatedThreadId ?? run.origin.threadId;
    let seats: GroupSeat[] | undefined;
    try {
      seats = await withTimeout(
        this.opts.clock,
        HOST_READ_TIMEOUT_MS,
        this.opts.scheduler.read(ReadPriority.Relay, () =>
          this.#current(run.id, scope) ? this.opts.api.listGroupsForThread(holder) : undefined),
        this.#timers,
      );
    } catch {
      if (this.#current(run.id, scope)) this.opts.log?.("relaySeatRoleReadFailed");
      return undefined;
    }
    if (!this.#current(run.id, scope) || seats === undefined) return undefined;
    const match = seats.find(({ roomId, member }) =>
      roomId === group.roomId && member.memberId === group.memberId
      && member.threadId === holder && member.status !== "removed");
    const slug = seatRoleSlug(seats, group, holder);
    if (match) live.groupSeatRole = slug === undefined ? {} : { roleSlug: slug };
    if (slug === undefined) this.opts.log?.("relaySeatRoleAbsent");
    return slug ?? (match ? null : undefined);
  }

  /**
   * W21 (D26, §10). The role slug to pass for the conversation this start takes over from: the baton that failed
   * (`run.batons.at(-1)`: the origin for the first start, the failed successor for a later one). Taken from what this process has
   * read of it (a read view, a list row); when it has not, read once with `view: "result"` before the request is made: no retry, the
   * 8 second limit, no extra waiting. A conversation that has no role is the usual case and logs nothing; a read that fails, times
   * out or answers for another conversation logs a tag and starts without a role.
   */
  async #threadRoleForStart(run: RelayRun, scope: Scope): Promise<string | undefined> {
    const threadId = run.batons.at(-1)?.threadId;
    if (!threadId) return undefined;
    const known = this.opts.threadRole?.(threadId);
    if (known !== undefined) return known ?? undefined;
    let view: ThreadResultView | undefined;
    try {
      view = await withTimeout(
        this.opts.clock,
        HOST_READ_TIMEOUT_MS,
        this.opts.scheduler.read(ReadPriority.Relay, () =>
          this.#current(run.id, scope) ? this.opts.api.readThreadResult(threadId) : undefined),
        this.#timers,
      );
    } catch {
      if (this.#current(run.id, scope)) this.opts.log?.("relayThreadRoleReadFailed");
      return undefined;
    }
    if (!this.#current(run.id, scope) || view === undefined) return undefined;
    if (view.threadId !== threadId) {
      this.opts.log?.("relayThreadRoleReadFailed");
      return undefined;
    }
    return view.roleSlug;
  }

  /**
   * §6.12. Where the seat of a group member is: one read of the rooms the conversation sits in, no retry and no waiting.
   * Anything that goes wrong (the route does not exist, an error, no seat that fits, no sequence number, a muted
   * member) gives `undefined`, and the user is only reminded.
   */
  async #findGroupSeat(threadId: string, firstUserMessage: string, hostGeneration: string): Promise<FoundGroupSeat | undefined> {
    const seats = await this.#readSeats(threadId, hostGeneration);
    if (seats === undefined) return undefined;
    const lookup = resolveGroupSeat(seats, threadId, firstUserMessage);
    return lookup.found ? lookup.seat : undefined;
  }

  /**
   * The rooms a conversation sits in, as the host lists them: one read, no retry and no waiting. `undefined` when the read
   * did not give an answer (the route does not exist, an error, the backend or the host generation moved on).
   */
  async #readSeats(threadId: string, hostGeneration: string, signal?: AbortSignal): Promise<GroupSeat[] | undefined> {
    try {
      return await this.opts.scheduler.read(ReadPriority.Relay, () =>
        this.#active && !signal?.aborted && this.#ordinaryGenerationMatches(hostGeneration)
          ? this.opts.api.listGroupsForThread(threadId) : undefined);
    } catch {
      // Task name only: no thread id and nothing from the error.
      this.opts.log?.("relayGroupSeatReadFailed");
      return undefined;
    }
  }

  /**
   * §6.12. The new session has shown its first turn: move the group seat to it, then enter `running`. The run keeps
   * reading "confirming" meanwhile. Up to three rounds, thirty seconds apart, and every round begins with one look at
   * who sits on the seat (`#lookSeat`), the first round and the rounds after a swap that got no answer alike:
   * - the session that has to give the seat up still sits there: the swap is asked for;
   * - the new session sits there: done, whether a swap of ours landed late or the user put it there;
   * - someone else sits there, or the member was removed: the member was replaced in the group, so the run stops
   *   (`groupSeatChanged`) and the swap is never asked for;
   * - the look itself failed: the round is used up, and the swap is not asked for blind.
   * The host refuses a second swap to a session that already holds the seat, so a refusal that follows a swap that got
   * no answer (or a restart) is looked at once more before it is believed. After the last swap that got no answer there
   * is no next round, so one final look closes the matter. The host's refusal, or three rounds without a result, stop
   * the run (`groupRebindFailed`).
   */
  async #seatGroupMember(run: RelayRun, scope: Scope, threadId: string, turnId: string): Promise<void> {
    const live = this.#phase(run);
    const progress = live.groupSeat ??= { rounds: 0, uncertain: false };
    const stale = () => !this.#current(run.id, scope);
    const seated = () => this.#event(run.id, scope, { type: "groupSeated", tag: scope.tag, turnId });
    const changed = () => this.#event(run.id, scope, { type: "groupSeatChanged", tag: scope.tag });
    const failed = () => this.#event(run.id, scope, { type: "groupRebindFailed", tag: scope.tag });
    while (progress.rounds < MAX_GROUP_REBIND_TRIES) {
      if (progress.rounds > 0 && !await this.#wait(scope, "groupSeatRetry", GROUP_REBIND_RETRY_MS)) return;
      progress.rounds++;
      const look = await this.#lookSeat(run, scope, threadId);
      if (look === undefined) return;
      if (look === "new") return seated();
      if (look === "other") return changed();
      if (look === "unknown") continue;
      const group = this.#current(run.id, scope)?.group;
      if (!group) return;
      const result = await this.opts.api.rebindGroupMember({
        roomId: group.roomId, memberId: group.memberId, threadId,
        ...(group.redeliverFrom !== undefined && { redeliverFrom: group.redeliverFrom }),
      });
      if (stale()) return;
      if (result.outcome === "rebound") return seated();
      if (result.outcome === "rejected") {
        if (progress.uncertain) {
          const again = await this.#lookSeat(run, scope, threadId);
          if (again === undefined) return;
          if (again === "new") return seated();
          if (again === "other") return changed();
        }
        return failed();
      }
      // No answer: the swap may have landed all the same. The next round looks first; the last one has none.
      progress.uncertain = true;
      if (progress.rounds === MAX_GROUP_REBIND_TRIES) {
        const last = await this.#lookSeat(run, scope, threadId);
        if (last === undefined) return;
        if (last === "new") return seated();
        if (last === "other") return changed();
      }
    }
    return failed();
  }

  /**
   * §6.12. Who sits on the group seat now. The seat is the pair of `roomId` and `memberId`: a session that sits in the
   * same room at another seat (added by hand, say) does not hold this one. Answers:
   * - "holder": the session that has to give the seat up still sits there: the origin the first time, `seatedThreadId`
   *   after that;
   * - "new": the new session sits there;
   * - "other": neither does, so someone else sits there or the member was removed;
   * - "unknown": a read failed;
   * - `undefined`: the run moved on while it was asked.
   * The host lists the rooms of one conversation at a time. The holder is asked first and the new session only when the
   * holder no longer sits there, so the common case is a single read.
   */
  async #lookSeat(run: RelayRun, scope: Scope, newThread: string): Promise<"holder" | "new" | "other" | "unknown" | undefined> {
    const current = this.#current(run.id, scope);
    const group = current?.group;
    if (!current || !group) return undefined;
    const holder = group.seatedThreadId ?? current.origin.threadId;
    const sits = async (thread: string): Promise<boolean | undefined> => {
      const seats = await this.opts.scheduler.read(ReadPriority.Relay, () =>
        this.#current(run.id, scope) ? this.opts.api.listGroupsForThread(thread) : undefined);
      if (seats === undefined || !this.#current(run.id, scope)) return undefined;
      const match = seats.find(({ roomId, member }) => roomId === group.roomId && member.memberId === group.memberId &&
        member.threadId === thread && member.status !== "removed");
      if (match) {
        const live = this.#live.get(run.id);
        if (live) {
          const slug = normalizeRoleSlug(match.member.roleSlug);
          live.groupSeatRole = slug === undefined ? {} : { roleSlug: slug };
        }
      }
      return match !== undefined;
    };
    try {
      const held = await sits(holder);
      if (held === undefined) return undefined;
      if (held) return "holder";
      const taken = await sits(newThread);
      if (taken === undefined) return undefined;
      return taken ? "new" : "other";
    } catch {
      return this.#current(run.id, scope) ? "unknown" : undefined;
    }
  }

  /** Resolves true when the time is up and false when the run has moved on first (the scope's timers are cancelled). */
  #wait(scope: Scope, key: string, ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const cancel = this.opts.clock.setTimeout(() => {
        scope.timers.delete(key);
        resolve(true);
      }, ms);
      scope.timers.set(key, () => {
        cancel();
        resolve(false);
      });
    });
  }

  #harnessName(id: string): string {
    const named = this.opts.harnessName?.(id);
    return named && named.length <= 80 && maskSecrets(named) === named ? named : notificationName(id);
  }

  /**
   * §6.12. Tells the group that the seat has changed hands: a system notice, which wakes no member. Sent once, with the
   * commit that enters `running`. A failure is only logged, never retried.
   */
  #postGroupNotice(run: RelayRun): void {
    const { group } = run;
    const baton = run.batons.at(-1);
    if (!group || !baton) return;
    const text = groupNoticeText(this.opts.language(), {
      name: group.displayName, agent: this.#harnessName(baton.harnessId), ...(baton.modelId !== undefined && { model: baton.modelId }),
    });
    this.#background("relayGroupNotice", async () => {
      if (!this.#active) return;
      try {
        await this.opts.api.postGroupNotice(group.roomId, text);
      } catch {
        // Task name only: no ids and nothing from the error.
        this.opts.log?.("relayGroupNoticeFailed");
      }
    });
  }
}
