import type { FailureEvidence, PersistedState, RelayRun } from "./model.js";

/** §9.1 and §9.5. Identity of the local host verified against the CLI credentials. */
export interface HostIdentity {
  /** Opaque identity derived from pid and startedAt. */
  hostGeneration: string;
  pid: number;
  startedAt: string;
}

export type HostConnection =
  | { health: "ok"; host: HostIdentity }
  | { health: "noCredentials" | "credentialsRejected" | "hostUnreachable" };

/** §9.1 and §9.4. Safe details of a failed read. THREAD_NOT_FOUND is explicit absence. */
export interface HostReadError extends Error {
  status?: number;
  code?: string;
}

export type ThreadStatus = "running" | "completed" | "failed" | "interrupted";

/** §9.3 and §9.6 (S4). Cursor and sort refer to a particular directory query. */
export interface ThreadListQuery {
  cursor?: string;
  limit?: number;
  sort?: "created-asc" | "created-desc" | "updated-asc" | "updated-desc" | "recency-asc" | "recency-desc";
}

/** §9.3 and §9.6 (S4). A directory row only provides discovery evidence. */
export interface ListedThread {
  threadId: string;
  harnessId: string;
  deepLink: string;
  status: ThreadStatus | "creating";
  cwd?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  recencyAt?: string;
  refs?: string[];
  /** W21 (D26, §10). The conversation's own role slug, from host 0.49.0 on; absent when the host gives none or an unusable one. */
  roleSlug?: string;
}

/** §9.3 and §9.6. An exhausted list has a null cursor. */
export interface ThreadListPage {
  threads: ListedThread[];
  nextCursor: string | null;
}

/** §8 and §9.3 (S4). Progress belongs to the latest turn. */
export interface ThreadProgress {
  id: string;
  turnId: string;
  text: string;
}

/** §9.7 (S4). Only the question's turn identity is used to infer waiting. */
export interface PendingQuestion {
  interactionId: string;
  kind: "requestUserInput" | "requestUserInputAsync";
  turnId: string;
  request: unknown;
  expiresAt?: string;
}

/** §8 and §9.3–9.4 (S4). The message and progress are in-memory only. */
export interface ThreadResultView {
  threadId: string;
  harnessId: string;
  cwd?: string;
  title?: string;
  refs?: string[];
  /** W21 (D26, §10). Same as `ListedThread.roleSlug`. */
  roleSlug?: string;
  status: ThreadStatus;
  turn: { turnId: string; status: ThreadStatus } | null;
  progress: ThreadProgress[];
  result:
    | { availability: "pending" }
    | { availability: "available"; text: string }
    | { availability: "unavailable"; message?: string };
  pendingQuestions: PendingQuestion[];
}

export type ThreadMessage =
  | { id: string; role: "user"; text: string }
  | { id: string; role: "agent"; phase: "final"; text: string };

/** §8 and §9.4 (S4). A projected turn can have no id and is not confirmation evidence. */
export interface ThreadMessageTurn {
  turnId: string | null;
  turnNumber: number;
  status: ThreadStatus;
  messages: ThreadMessage[];
}

/** §8 and §9.4 (S4). One-based, inclusive indexes, with null bounds for an empty range. */
export interface ThreadMessagesView extends ThreadResultView {
  totalTurns: number;
  from: number | null;
  to: number | null;
  turns: ThreadMessageTurn[];
}

/** §13 (S1/S4). HTTP model references can include a service tier. */
export interface HostModelRef {
  id: string;
  serviceTier?: "priority" | "ultrafast";
}

/** §13 (S1/S4). Relevant fields of the HTTP catalog, before building HarnessInfo. */
export interface HostModelCatalog {
  models: {
    ref: HostModelRef;
    label: string;
    fastModel?: HostModelRef;
    supportedThinkingOptionIds?: string[];
  }[];
  defaultModel?: HostModelRef;
  thinkingOptions: { id: string; label: string }[];
  defaultThinkingOptionId?: string;
  thinkingOptionsScope?: "catalog" | "activeModel";
}

/** §13 (S1/S4). The public inspect route returns the catalog inside an inspection. */
export interface HarnessInspection {
  harnessId: string;
  inspection:
    | { status: "ready"; catalog: HostModelCatalog }
    | { status: "notInstalled" | "unavailable" | "error"; error: { code: string } };
}

/**
 * W20 (D25, §13). What the host says one agent's account holds: an amount that is finite and not below 0, and a currency of one
 * to eight letters. Nothing else of the host's reply is kept (the account of another agent carries an email and a plan).
 */
export interface HarnessBalance {
  amount: number;
  currency: string;
}

/** §10 (S1). Local start of a sibling of the origin. The workspace path is passed through verbatim. */
export interface DelegateStartRequest {
  parentThreadId?: string;
  harnessId: string;
  /** D24 (§6.12, §10). Role slug of the group seat being taken over; omitted for ordinary runs or seats without a role. */
  roleSlug?: string;
  model?: { id: string };
  thinkingOptionId?: string;
  cwd: string;
  task: string;
  taskName: string;
  requestId: string;
  refs: string[];
}

/** §10 (S1). Only the thread id is guaranteed on an accepted response. */
export interface AcceptedDelegation {
  outcome: "accepted";
  threadId: string;
  /** D24 (§10). Set when the first attempt got HTTP 400 ROLE_NOT_FOUND and the request was resent once without roleSlug. */
  roleDropped?: true;
  delegationId?: string;
  turnId?: string;
  harnessId?: string;
  deepLink?: string;
  status?: ListedThread["status"];
  parentThreadId?: string;
  cwd?: string;
  title?: string;
  refs?: string[];
  configuration?: {
    requested?: { model?: HostModelRef; thinkingOptionId?: string };
    effective?: {
      effectiveModel?: HostModelRef;
      resolvedModelLabel?: string;
      effectiveThinkingOptionId?: string;
    };
  };
}

export type DelegateStartResult =
  | AcceptedDelegation
  | { outcome: "rejected"; errorCode: "INVALID_ARGUMENT" | "HARNESS_NOT_FOUND"; roleDropped?: true }
  /** The host supplied error.details.status for this rejection. */
  | { outcome: "rejected"; errorCode: "DELEGATION_FAILED"; status: string; roleDropped?: true }
  /** An HTTP 401 or 403 also changes the backend's credential health (§10). */
  | { outcome: "unclear"; httpStatus?: number; errorCode?: string; roleDropped?: true };

/**
 * §6.12 (host 0.34.0 and later). A group room that a conversation sits in as a non-removed member, with its seat. Only
 * the fields the relay uses are kept. `member.displayName` is the name shown in the group, not the `@handle`.
 * D24: `member.roleSlug` is kept when the host gives a non-empty string; absent or non-string values are ignored.
 */
export interface GroupSeat {
  roomId: string;
  title: string;
  member: {
    memberId: string;
    threadId: string;
    displayName: string;
    status: "active" | "muted" | "removed";
    harnessId: string;
    roleSlug?: string;
  };
}

/** §6.12. Moves a seat to another conversation. `redeliverFrom` replays the group's messages from that sequence number. */
export interface GroupRebindRequest {
  roomId: string;
  memberId: string;
  threadId: string;
  redeliverFrom?: number;
}

/**
 * §6.12. What came back from a seat swap:
 * - `rebound`: the host answered and the seat is now the requested conversation.
 * - `rejected`: the host answered that it did not move the seat (it refused, or does not know the route).
 * - `unclear`: no usable answer (timeout, broken connection, server error). The seat may or may not have moved.
 */
export type GroupRebindResult =
  | { outcome: "rebound" }
  | { outcome: "rejected"; errorCode: string }
  | { outcome: "unclear"; errorCode?: string; httpStatus?: number };

/**
 * §6.11 (W10). What the host says about a watch it was asked for: `watching` is registered; `alreadyTerminal` and
 * `alreadyNeedsInput` mean the conversation already ended, or already holds an unanswered question, so nothing was
 * registered and no notice will come.
 */
export type ThreadWatchState = "watching" | "alreadyTerminal" | "alreadyNeedsInput";

/** §11.6 (contract C3). A hand-over to register with the host: `target` carries on what `source` was doing. */
export interface HandoffLinkRequest {
  sourceThreadId: string;
  targetThreadId: string;
  createdAtMs: number;
}

/**
 * §6.4 and §11.6 (contract C4). The chain of hand-overs and hand-backs a conversation belongs to, as the host holds it:
 * only what the relay reads. `headThreadId` is the conversation that received context last; `receivedAtMs` is when each
 * member did (the first of a chain has none, unless a hand-back later pointed at it).
 */
export interface HandoffChain {
  headThreadId: string;
  threads: { threadId: string; receivedAtMs?: number }[];
}

/**
 * W27 (§10, `/v1/thread/send`). What came of a message that asks a conversation to carry on: the host took it and started `turnId`; the
 * conversation is busy and nothing was sent; it did not go through (refused, timed out, cut off, or a reply that cannot be read); or it
 * was never dispatched.
 */
export type SendTurnResult =
  | { outcome: "accepted"; turnId: string }
  | { outcome: "busy" }
  | { outcome: "failed"; errorCode: string }
  | { outcome: "notSent" };

/** §9.1–9.6, §10 and §13. Local public HTTP routes with verified credentials. */
export interface HostApi {
  /** Identity and availability of the currently verified connection. */
  getConnection(): Promise<HostConnection>;
  listThreads(query?: ThreadListQuery): Promise<ThreadListPage>;
  readThreadResult(threadId: string): Promise<ThreadResultView>;
  readThreadMessages(threadId: string, range?: { from?: number; to?: number }): Promise<ThreadMessagesView>;
  sendMailbox(threadId: string, message: string): Promise<void>;
  /**
   * W27 (§10). `/v1/thread/send` with nothing but the conversation and the message: it starts a turn in an idle conversation. Call
   * permitSend once with the actual generation directly before dispatch, without awaiting. The host has to bring the agent up before it
   * answers, so the answer is given as long as a start's.
   */
  sendTurn(threadId: string, message: string, permitSend: (hostGeneration: string) => boolean): Promise<SendTurnResult>;
  /**
   * §6.11 (W10). `/v1/thread/watch`: when `threadId` ends or asks a question, the host notifies the conversation
   * `notifyThreadId`, for up to `timeoutMs`. Host 0.35.0 and later let an external client name any local conversation
   * there; the same pair is registered once, and a conversation that already holds an unanswered question is not
   * registered at all (`alreadyNeedsInput`). Resolves with the host's state and nothing else from the reply (an
   * `alreadyNeedsInput` reply carries the pending questions, which are conversation content). Throws when the host
   * refused, or when the reply gives no known state or echoes another pair (a missing echo is taken as it comes). The
   * failure's `code` says what kind of failure it is: `isSubscriptionRejection` tells a host that does not accept this
   * kind of subscription (an argument it does not take, no support, no permission, or `NOTIFY_MISMATCH`, an echo of
   * another conversation to notify, as a host that notifies the calling client instead would give, like the 0.32.0 host
   * measured in S4) from a failure that concerns one conversation or one call.
   */
  watchThread(threadId: string, notifyThreadId: string, timeoutMs: number): Promise<ThreadWatchState>;
  listChildren(parentThreadId: string, query?: ThreadListQuery): Promise<ThreadListPage>;
  listFolderThreads(cwd: string, query?: ThreadListQuery): Promise<ThreadListPage>;
  /**
   * §6.8. Call permitSend once with the actual generation directly before dispatch, without awaiting.
   * Use notSent only when no dispatch took place. Once dispatched, transport failure is unclear.
   */
  startDelegation(
    request: DelegateStartRequest,
    permitSend: (hostGeneration: string) => boolean,
  ): Promise<DelegateStartResult | { outcome: "notSent" }>;
  listHarnesses(): Promise<{ harnesses: string[] }>;
  inspectHarness(harnessId: string, options?: { cwd?: string; refresh?: boolean }): Promise<HarnessInspection>;
  /**
   * W20 (D25, §13). `/v1/harness/accounts` for this one agent (always asked with its `harnessId`: without it the reply lists every
   * agent's account, personal details included). Resolves with the agent's balance, or `undefined` when the host answered but has no
   * balance to give for it: no entry, no account, no balance, or an amount or currency that does not fit. Throws when the host did not
   * answer (timeout, refusal, a reply that is not understood), without changing the connection's health unless the failure is one that
   * changes it for every route (a 401 or 403, or a host that cannot be reached, §9.1). `refresh` has the host ask the provider afresh.
   */
  readHarnessBalance(harnessId: string, options?: { refresh?: boolean }): Promise<HarnessBalance | undefined>;
  /**
   * §6.12. The rooms this conversation sits in (`/v1/group/list`). A reply with a missing or mistyped field is a read
   * failure. A host that does not know the route fails with code `ROUTE_UNSUPPORTED`, apart from every other error.
   */
  listGroupsForThread(threadId: string): Promise<GroupSeat[]>;
  /** §6.12. `/v1/group/member/rebind`. Never throws for a host answer: the outcome says what the seat's state may be. */
  rebindGroupMember(request: GroupRebindRequest): Promise<GroupRebindResult>;
  /** §6.12. `/v1/group/post` with `notice: true`: a system notice that wakes no member. Throws when it was not posted. */
  postGroupNotice(roomId: string, content: string): Promise<void>;
  /**
   * §11.6 (C3). `/v1/thread/handoff/link`: records in the host that `target` carries on from `source`, as a hand-over of
   * the host's own would be, under the plugin's provider id. The same pair again is accepted; another source for the same
   * target is a conflict. Throws when the host did not accept it. A host that does not know the route fails with code
   * `ROUTE_UNSUPPORTED`, apart from every other error.
   */
  linkHandoff(request: HandoffLinkRequest): Promise<void>;
  /** §11.6 (C3). `/v1/thread/handoff/unlink`: withdraws the record of `target` that this provider made. Throws when refused. */
  unlinkHandoff(targetThreadId: string): Promise<void>;
  /**
   * §6.4 (C4). `/v1/thread/handoff/chain`: the chain the conversation belongs to, which is only itself when it is in none.
   * A reply with a missing or mistyped field is a read failure. `ROUTE_UNSUPPORTED` as above.
   */
  readHandoffChain(threadId: string): Promise<HandoffChain>;
}

/** §9.7 (S4). BackendContext activity provides scheduling and waiting hints. */
export interface HostActivityReader {
  read(): Promise<{
    sessions: { threadId: string; state: "waiting" | "running" | "failed" | "completed" | "idle" }[];
    notifications: { threadId: string; kind: "completed" | "failed" | "approval" | "question" }[];
  }>;
}

/** §7. Only the four fields allowed from a matched external turn failure. */
export interface HostLogFailure {
  harnessId: string;
  threadId: string;
  turnId: string;
  code: string;
}

/** §7 and §9.1. Look up a failure in the verified generation's current and rotated logs. */
export interface HostLogReader {
  /** The caller invokes this once. The reader owns up to three reads, spaced two seconds apart. */
  findFailure(
    query: Pick<FailureEvidence, "harnessId" | "threadId" | "turnId"> & { alternateTurnIds?: readonly string[] },
    host: HostIdentity,
  ): Promise<{ status: "ok"; entry?: HostLogFailure } | { status: "unavailable" }>;
}

/** §6.3, §6.7 and §20 (I14). Wall-clock time in milliseconds and cancellable scheduling. */
export interface Clock {
  now(): number;
  setTimeout(task: () => void, delayMs: number): () => void;
}

/** §6.5, §13, §16 and §20 (I7). Writes resolve after the snapshot is committed. */
export interface StateStore {
  readState(): Promise<PersistedState>;
  /** Returns the committed snapshot, including its new revision. */
  writeState(state: PersistedState): Promise<PersistedState>;
}

/** §15. A run that replaces a group-chat member says "group chat member" where an ordinary run says the agent. */
type GroupRun = { group?: true };

/**
 * D27 (§15). Why the user hears of a failure, when it is not "reached a usage limit": the failure was a rate limit, or a simulation
 * (`dev.simulateFailure`).
 */
export type FailureCause = "simulated" | "rateLimit";

export type RelayNotification =
  /**
   * D27 (§15). The notice that the relay goes ahead in a while (when "ask me before relaying" is off) is the only place the user hears why,
   * so it says: `cause` as below, and, when the failure marked the pool of one model, which model and when it comes back. No title and no
   * text of the conversation (§17).
   */
  | ({
    kind: "grace"; harnessName: string; nextHarnessName?: string; graceMs: number;
    cause?: FailureCause; modelLimit?: { modelId: string; retryAt: number };
  } & GroupRun)
  /**
   * D27 (§15). `cause` is why the user is asked. Nothing else about the failure goes in (no title, §17): the question on the screen,
   * which the notice points to, names the model and the time.
   */
  | ({ kind: "asking"; harnessName: string; nextHarnessName?: string; cause?: FailureCause } & GroupRun)
  | ({
    kind: "startAccepted" | "startRejected" | "waitingReset" | "needsUser" | "done" | "waitingForInput" | "incident"
      | "groupMember" | "groupRebindFailed" | "groupSeatChanged" | "handedBack" | "resumed" | "resumedDone";
    harnessName: string;
  } & GroupRun)
  | { kind: "faulted" };

/** §15 and §20 (I17). System notifications are fire-and-forget, with no conversation content. */
export interface Notifier {
  notify(notification: RelayNotification): void;
}

/** §9.8. Acquire and release the idle sleep inhibitor. Calls may be repeated. */
export interface KeepAwake {
  acquire(): void;
  release(): void;
}

export type WorkspaceSnapshot =
  | { kind: "git"; branch?: string; head?: string; status?: string; diffStat?: string }
  | { kind: "notGit"; recentFiles: string[] };

/** §6.4 and §8. Resolve filesystem identity and obtain a read-only workspace snapshot. */
export interface WorkspaceProbe {
  resolve(cwd: string): Promise<Pick<RelayRun, "cwdReal" | "cwdId"> | undefined>;
  snapshot(cwd: string): Promise<WorkspaceSnapshot>;
}

/** §9.3 and §9.5. Same-turn running evidence or an eligible confirmed fast failure (§9.3). */
export interface RunningEvidence {
  threadId: string;
  turnId: string;
  hostGeneration: string;
  observedAt: number;
}

/** §6.1, §8 and §9.3–9.6. A failure and its transient packaging inputs. */
interface ObservedFailure {
  evidence: FailureEvidence;
  observedAt: number;
  cwd?: string;
  title?: string;
  progress: ThreadProgress[];
}

/** §6.1 and §9.3–9.4. Ordinary observations carry same-generation running or lookback evidence. */
export type FailureObservation = ObservedFailure & (
  | {
    source: "ordinary";
    running: RunningEvidence;
    /** First discovery time, used when the host does not supply a creation time. */
    firstSeenAt: number;
    createdAt?: number;
    updatedAt?: number;
    topLevel: boolean | "unknown";
  }
  | { source: "baton"; runId: string }
);

/** §6.1 and §9.3. The monitor can re-report a failure until its handling is committed. */
export interface FailureObservationSink {
  reportFailure(observation: FailureObservation): void | Promise<void>;
  /** True once the thread and turn are in the committed handled records. */
  isHandled(threadId: string, turnId: string): boolean;
}
