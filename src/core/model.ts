/** Relay data model (design §5). Persisted state contains no conversation bodies. */

export interface Step {
  id: string;
  harnessId: string;
  modelId?: string;
  thinkingOptionId?: string;
  pool?: string;
  enabled: boolean;
}

export interface Chain {
  id: string;
  name: string;
  steps: Step[];
  whenExhausted: "wait" | "stop";
}

export interface Settings {
  enabled: boolean;
  defaultChainId: string;
  chainByHarness: Record<string, string>;
  chainByThread: Record<string, string>;
  excludeThreads: string[];
  excludeFolders: string[];
  graceMs: number;
  /** Retired in W9 (§5): dropped when settings are read, rejected when written. Kept so the §5 contract still holds. */
  deadline?: string;
  maxHops: number;
  maxConcurrentStarts: 1;
  keepAwake: "off" | "runs" | "watching";
  readHostLog: boolean;
  relayChildren: boolean;
  /** G2 (§6.12). "relay": a group member out of quota is replaced and the group is told. "remind": only a reminder. */
  groupMembers: "relay" | "remind";
  /** D17 (§6.2). When true, ask the user before starting each new baton instead of auto-relaying after grace. */
  askBeforeRelay: boolean;
  accent: "cyan" | "blue" | "ink" | "amber";
  glass: boolean;
  threadLinksRevision: string;
}

export type FailureKind = "quota" | "rateLimit" | "other" | "unknown";

export interface FailureEvidence {
  threadId: string;
  turnId: string;
  harnessId: string;
  turnStatus: string;
  message?: string;
  logCode?: string;
  /**
   * W20 (D25, §7). Only for `deepseek-harness`: the balance read just after the failure was used up (not above 0). Memory only, like the
   * rest of the evidence: it is never written to `state.json`, and only the rule's name (`deepseek-balance`) goes on in a record.
   */
  balanceExhausted?: boolean;
  /**
   * W22 (D27, §7). Only for `claude-code`: the last reply of the failed turn, read from the conversation's history. The original text of the
   * error is there: the public read of the turn's result gives only general words for it. Memory only, like the rest of the evidence.
   */
  reply?: string;
  hostGeneration: string;
}

export interface Classification {
  kind: FailureKind;
  resetsAt?: number;
  noAutoRecovery?: boolean;
  /**
   * W22 (D27, §7, §12.2). The model that the failure names when it does (only a Claude Code rate limit, for now). Its own pool is marked, not
   * the agent's. Memory only: what is stored is the pool's name.
   */
  modelId?: string;
  rule: string;
}

export interface Attempt {
  n: number;
  stepId: string;
  harnessId: string;
  modelId?: string;
  thinkingOptionId?: string;
  pool: string;
  poolVersionSeen: number;
  packageHash: string;
  requestId: string;
  hostGeneration: string;
  sentAt?: number;
  outcome: "pending" | "notSent" | "accepted" | "rejected" | "unclear" | "emptySession";
  threadId?: string;
  errorCode?: string;
  /** The model in the accepted response's `configuration.effective`. */
  effectiveModelId?: string;
  /** The latest successful confirmation read that did not show a first turn. */
  confirmationRead?: "empty" | "missingTurnId";
}

export interface Baton {
  threadId: string;
  attemptN: number | null;
  harnessId: string;
  /** A successor: the model in effect. The origin: the model that its failure named, when it named one (W27, §12.2). */
  modelId?: string;
  pool: string;
  /** The origin's failed turn (reanchored if the host renumbers it, §6.4, §9.4), or the first turn of a confirmed successor (reanchored if the host renumbers turn 1, §9.4). */
  watchedTurnId: string;
  startedAt: number;
  endedAt?: number;
  outcome?: "quota" | "completed" | "interrupted" | "failed" | "lost";
  failureRule?: string;
}

export type RunState =
  | "grace" | "asking" | "packing" | "queued" | "starting" | "confirming" | "running"
  | "waitingReset" | "done" | "stopped" | "needsUser";

/** G2 (§6.12). The seat of a group-chat member that a relay run replaces. Written in the same commit as the claim. */
export interface RelayRunGroup {
  roomId: string;
  memberId: string;
  /** Redacted, at most 160 UTF-16 code units. Only for the page. */
  roomTitle: string;
  /** Redacted, at most 160 UTF-16 code units. Also used in the notice posted to the group. */
  displayName: string;
  /** The group message the next seat swap replays from. Absent: replay nothing. */
  redeliverFrom?: number;
  /** The conversation that sat on the seat after the latest successful swap. */
  seatedThreadId?: string;
  seatedAt?: number;
}

export interface RelayRun {
  id: string;
  parentThreadId?: string;
  group?: RelayRunGroup;
  origin: { threadId: string; title: string; harnessId: string; failedTurnId: string };
  /** Keep the original host value for requests. */
  cwd: string;
  cwdReal: string;
  cwdId: { dev: number; ino: number };
  chain: Chain;
  maxHops: number;
  batons: Baton[];
  attempts: Attempt[];
  cycle: number;
  usedSteps: string[];
  deadSteps: string[];
  /** Only the selected step and hash are persisted. The package stays in memory. */
  selected?: { stepId: string; packageHash: string };
  /** D17 (§6.2). Step chosen by the user while answering `asking`, carried through `packing` and `queued`. */
  chosenStepId?: string;
  sendRevoked: boolean;
  hold: boolean;
  state: RunState;
  stateSince: number;
  graceUntil?: number;
  /** D17 (§6.2, §6.6). Next scheduled reminder time while in `asking`. */
  askReminderAt?: number;
  retryAt?: number;
  deadlineAt?: number;
  note?: string;
  /** Stable reason code for note, so the page can show it in the user's language. */
  noteCode?: string;
  /** The origin's latest activity time, used to order the queue across restarts. */
  originActiveAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PoolState {
  version: number;
  exhaustedAt: number;
  retryAt: number;
  tries: number;
  noAutoRecovery?: boolean;
}

export interface Incident {
  id: string;
  threadId: string;
  title: string;
  harnessId: string;
  turnId: string;
  at: number;
  kind: "other" | "unknown" | "notRelayed";
  rule: string;
  group?: { room?: string; member?: string };
  /** W9 (§6.11). Only on rule `alreadyHandedOff`: the thread of the last baton that took the task over. */
  handedOffTo?: string;
}

export interface PersistedState {
  version: 1;
  revision: number;
  chains: Chain[];
  runs: RelayRun[];
  pools: Record<string, PoolState>;
  poolCounter: number;
  /** Keys are pairs of thread and turn IDs joined by a colon. */
  handled: Record<string, number>;
  incidents: Incident[];
}
