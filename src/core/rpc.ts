import type { AgentIcon } from "./agent-icon.js";
import type { RelayThreadLinksV1 } from "./links.js";
import type { Attempt, Baton, Chain, Incident, PoolState, RunState, Settings } from "./model.js";

/** Backend calls used by the settings page and frontend entries (design §13). */
export const RPC_METHODS = {
  stateGet: "state.get",
  healthGet: "health.get",
  settingsUpdate: "settings.update",
  chainsSave: "chains.save",
  chainsDelete: "chains.delete",
  threadsExclude: "threads.exclude",
  threadsSetChain: "threads.setChain",
  runsCancel: "runs.cancel",
  runsRelease: "runs.release",
  runsAnswer: "runs.answer",
  poolsClear: "pools.clear",
  harnessesRefresh: "harnesses.refresh",
  harnessesIcons: "harnesses.icons",
  dryRunStart: "dryRun.start",
  dryRunGet: "dryRun.get",
  threadLinksGet: "threadLinks.get",
  devSimulateFailure: "dev.simulateFailure",
  /** W28: an interface entry says which language it is in. */
  uiLanguage: "ui.language",
} as const;

export type RpcMethod = (typeof RPC_METHODS)[keyof typeof RPC_METHODS];

export type RpcError = {
  error: {
    code: "LOADING" | "TIMEOUT" | "INVALID" | "NOT_FOUND" | "CONFLICT" | "STALE" | "TOO_LARGE" | "FROZEN" | "PERSIST_FAILED" | "GROUP_TURN" | "GROUP_SEAT";
    message: string;
  };
};

export type RpcResult<T> = { ok: T } | RpcError;

export type Health =
  | "ok" | "loading" | "faulted" | "stateUnreadable"
  | "noCredentials" | "credentialsRejected" | "hostUnreachable" | "unsupportedDataDir";

export interface NextStepPreview {
  kind: "step" | "wait" | "none";
  harnessId?: string;
  modelId?: string;
  retryAt?: number;
}

export interface WatchedThread {
  threadId: string;
  title: string;
  harnessId: string;
  cwd: string;
  excluded: boolean;
  topLevel: boolean | "unknown";
  /** W9: true while the monitor is watching it running; false for a conversation that was recently active but is idle now. */
  running: boolean;
  /** W9: the last time its directory row showed an update. Absent for an excluded conversation the monitor never listed. */
  lastActiveAt?: number;
  chainId: string;
  chainSource: "thread" | "harness" | "default";
  next: NextStepPreview;
}

export interface HarnessInfo {
  id: string;
  name: string;
  available: boolean;
  /**
   * Why `available` is false. When the host answered, its own status: `notInstalled`, `unavailable` or `error`. `unreachable` is
   * not an answer: the host has said nothing about this agent yet in this host generation, so its models are not known (not none).
   */
  unavailableReason?: string;
  models: { id: string; label: string; thinking: string[] }[];
  defaultModelId?: string;
  defaultThinkingOptionId?: string;
  permissionNote: "fullAccess" | "auto" | "native" | "unverified";
  quotaDetectable: boolean | "unverified";
  /**
   * W18 (§13). Only on an entry that is what the host said at an earlier refresh, because it did not answer at this one (not even to
   * the second try): the time (ms) it said it. `available`, `unavailableReason`, `models` and the defaults are from that answer.
   */
  keptFrom?: number;
  /**
   * W20 (D25, §13). Only on `deepseek-harness`, and only while the backend holds a reading from this host generation: the last balance
   * it read from the host. The relay judges this agent's quota by it, so the page shows it instead of "quota exhaustion goes
   * unrecognized". Memory only; never written to `state.json`. Absent when the balance cannot be read.
   */
  balance?: HarnessBalanceReading;
}

/** W20 (§13). A balance the backend read from the host, and when (ms). `amount` is not below 0; `amount <= 0` means used up. */
export interface HarnessBalanceReading {
  amount: number;
  currency: string;
  at: number;
}

/**
 * W17 (§13). The icons of the agents in `StateSnapshot.harnesses`, by agent ID, as the host described them and as they passed the
 * plugin's own checks. An agent whose icon is missing, failed a check or did not fit under the return limit is not listed.
 */
export interface HarnessIcons {
  /** Names this set. `StateSnapshot.harnessIconsVersion` shows the same value, so a page reads the icons again only when it changes. */
  version: string;
  icons: Record<string, AgentIcon>;
}

export type RunAnswerChoice =
  | { kind: "plan" }
  | { kind: "step"; stepId: string }
  /**
   * D27 (§13). Any agent the catalog lists, with a model and a thinking level it offers (left out: the agent's default). It becomes a
   * step of this run alone, at the end of the run's own copy of the chain, and is used once.
   */
  | { kind: "custom"; harnessId: string; modelId?: string; thinkingOptionId?: string }
  | { kind: "decline" }
  /**
   * W27 (§13). Wait for the quota of the conversation that started the run and ask it to carry on, instead of opening another. Only when
   * `asking.resume` is there.
   */
  | { kind: "resume" };

export type CustomChoice = Extract<RunAnswerChoice, { kind: "custom" }>;

export interface AskStepOption {
  stepId: string;
  harnessId: string;
  modelId?: string;
  thinkingOptionId?: string;
  pool: string;
  available: boolean;
  retryAt?: number;
  noAutoRecovery?: boolean;
  rejected?: boolean;
  /**
   * W22 (D27, §13). The model whose pool holds this step back, when it is that and not the step's own pool: the page writes "model rate
   * limited, back at HH:MM" for it. Absent when the agent's pool holds the step back, or nothing does.
   */
  limitedModelId?: string;
}

export interface RunAsking {
  plannedStepId?: string;
  options: AskStepOption[];
  askReminderAt?: number;
  /** W27 (§13). Present when the conversation can be asked to carry on. `retryAt` only when that is later than now. */
  resume?: { retryAt?: number };
}

export interface RunSummary {
  id: string;
  state: RunState;
  stateSince: number;
  note?: string;
  noteCode?: string;
  hold: boolean;
  sendRevoked: boolean;
  originThreadId: string;
  originTitle: string;
  cwd: string;
  chainName: string;
  /** Lets the page show the localized name of a chain whose stored name is empty. */
  chainId: string;
  /** G2 (§6.12). Only on a run that replaces a group-chat member. The page finds the baton that took the seat by `seatedThreadId`. */
  group?: { roomTitle: string; displayName: string; seatedAt?: number; seatedThreadId?: string };
  graceUntil?: number;
  retryAt?: number;
  deadlineAt?: number;
  /** D17 (§13). Present while `state === "asking"`: the planned step and selectable options with live pool availability. */
  asking?: RunAsking;
  /** W27 (§13). Present while the run waits to carry on in its own conversation, or does. */
  inPlace?: true;
  batons: {
    threadId: string;
    harnessId: string;
    modelId?: string;
    startedAt: number;
    endedAt?: number;
    outcome?: Baton["outcome"];
    failureRule?: string;
    /** W22 (D27). The pool the baton belongs to: the page finds the pool of a model that this baton's failure marked by it. */
    pool?: string;
  }[];
  attempts: {
    n: number;
    harnessId: string;
    modelId?: string;
    outcome: Attempt["outcome"];
    errorCode?: string;
    threadId?: string;
    sentAt?: number;
  }[];
}

export interface StateSnapshot {
  health: Health;
  heartbeatAt: number;
  revision: number;
  settings: Settings;
  settingsRevision: number;
  chains: Chain[];
  harnesses: HarnessInfo[];
  harnessesAt: number;
  /** W17 (§13). Only the version of the icon set: the icons themselves come from `harnesses.icons`, not with every snapshot. */
  harnessIconsVersion: string;
  watching: {
    count: number;
    lastScanAt: number;
    lastSweepAt: number;
    lastGap?: { from: number; to: number };
    /** True while more running threads exist than the monitor may watch (design §4). */
    atCapacity: boolean;
    reconciling: boolean;
    hostLog: "ok" | "unavailable" | "off";
    lagMs: number[];
    threads: WatchedThread[];
  };
  runs: RunSummary[];
  incidents: Incident[];
  pools: Record<string, PoolState>;
  threadLinksRevision: string;
}

/** The link revision is owned by the backend, even in a prebuilt patch object. */
type SettingsPatch = Partial<Omit<Settings, "threadLinksRevision" | "deadline">> & {
  threadLinksRevision?: never;
};

export interface RpcParams {
  [RPC_METHODS.stateGet]: undefined;
  [RPC_METHODS.healthGet]: undefined;
  [RPC_METHODS.settingsUpdate]: { patch: SettingsPatch; expectSettingsRevision: number };
  [RPC_METHODS.chainsSave]: { chain: Chain; expectRevision: number };
  [RPC_METHODS.chainsDelete]: { id: string; expectRevision: number };
  [RPC_METHODS.threadsExclude]: { threadId: string; excluded: boolean; expectSettingsRevision: number };
  [RPC_METHODS.threadsSetChain]: { threadId: string; chainId: string | null; expectSettingsRevision: number };
  [RPC_METHODS.runsCancel]: { runId: string };
  [RPC_METHODS.runsRelease]: { runId: string };
  [RPC_METHODS.runsAnswer]: { runId: string; choice: RunAnswerChoice };
  [RPC_METHODS.poolsClear]: { pool: string; expectVersion: number };
  [RPC_METHODS.harnessesRefresh]: undefined;
  [RPC_METHODS.harnessesIcons]: undefined;
  [RPC_METHODS.dryRunStart]: { threadId: string };
  [RPC_METHODS.dryRunGet]: { jobId: string };
  [RPC_METHODS.threadLinksGet]: undefined;
  [RPC_METHODS.devSimulateFailure]: { threadId: string };
  [RPC_METHODS.uiLanguage]: { language: "zh" | "en" };
}

type SettingsWriteResult = { settings: Settings; settingsRevision: number };
type ChainsWriteResult = { chains: Chain[]; revision: number };

export interface RpcSuccess {
  [RPC_METHODS.stateGet]: StateSnapshot;
  /** monitoring is true while the master switch is on, so a stale lastScanAt means monitoring has stopped. */
  [RPC_METHODS.healthGet]: { health: Health; heartbeatAt: number; lastScanAt: number; monitoring: boolean };
  [RPC_METHODS.settingsUpdate]: SettingsWriteResult;
  [RPC_METHODS.chainsSave]: ChainsWriteResult;
  [RPC_METHODS.chainsDelete]: ChainsWriteResult;
  [RPC_METHODS.threadsExclude]: SettingsWriteResult;
  [RPC_METHODS.threadsSetChain]: SettingsWriteResult;
  [RPC_METHODS.runsCancel]: RunSummary;
  [RPC_METHODS.runsRelease]: RunSummary;
  [RPC_METHODS.runsAnswer]: RunSummary;
  [RPC_METHODS.poolsClear]: { pools: Record<string, PoolState> };
  [RPC_METHODS.harnessesRefresh]: { refreshing: true };
  [RPC_METHODS.harnessesIcons]: HarnessIcons;
  [RPC_METHODS.dryRunStart]: { jobId: string };
  [RPC_METHODS.dryRunGet]: { status: "running" | "done" | "failed" | "expired"; text?: string; bytes?: number; missing?: string[] };
  [RPC_METHODS.threadLinksGet]: RelayThreadLinksV1;
  [RPC_METHODS.devSimulateFailure]: { runId: string };
  [RPC_METHODS.uiLanguage]: Record<string, never>;
}

export type RpcReturns = { [Method in RpcMethod]: RpcResult<RpcSuccess[Method]> };

/** Dispatched on the page's Window to hand navigation to its frontend entry. */
export const OPEN_THREAD_EVENT = "relay-baton:open-thread";
export type OpenThreadDetail = { threadId: string; handled?: boolean; result?: Promise<void> };
