import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { activate, type BackendOptions } from "../../src/backend/index.js";
import type { ThreadRoles } from "../../src/backend/thread-roles.js";
import type { Chain, PersistedState, RelayRun, Settings } from "../../src/core/model.js";
import type {
  Clock, DelegateStartRequest, DelegateStartResult, FailureObservation, GroupRebindRequest, GroupRebindResult, GroupSeat,
  HandoffChain, HarnessBalance, HostApi, HostConnection, HostLogFailure,
  ListedThread, RelayNotification, SendTurnResult, StateStore, ThreadListQuery, ThreadMessagesView, ThreadResultView, ThreadStatus,
  ThreadWatchState, WorkspaceProbe,
} from "../../src/core/ports.js";
import type { RpcMethod, RpcParams, RpcReturns, RpcSuccess } from "../../src/core/rpc.js";
import type { BackendContext, HostActivity } from "../../src/host/types.js";
import { createLinksStore, type LinksStore } from "../../src/node/links-store.js";
import { createStore } from "../../src/node/store.js";
import { createUiLanguageStore, type UiLanguageStore } from "../../src/node/ui-language-store.js";

export const NOW = Date.UTC(2026, 0, 1);
export const QUOTA = "You've hit your usage limit.";
export const WORK = "/synthetic/work";
export const fixtureChain: Chain = {
  id: "default", name: "Fixture", whenExhausted: "wait",
  steps: [
    { id: "reject-first", harnessId: "pi", enabled: true },
    { id: "take-over", harnessId: "claude-code", enabled: true },
  ],
};

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function drain() {
  for (let turn = 0; turn < 10; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export async function eventually(assertion: () => void) {
  const end = performance.now() + 2_000;
  for (;;) {
    await drain();
    try { assertion(); return; } catch (error) {
      if (performance.now() >= end) throw error;
    }
  }
}

export class VirtualClock implements Clock {
  #time = NOW;
  #next = 0;
  #timers = new Map<number, { at: number; task: () => void }>();
  #disk = new Set<Promise<unknown>>();

  trackDisk<T>(query: Promise<T>): Promise<T> {
    this.#disk.add(query);
    const clear = () => { this.#disk.delete(query); };
    void query.then(clear, clear);
    return query;
  }

  async #settle() {
    await drain();
    while (this.#disk.size > 0) {
      await Promise.allSettled(this.#disk);
      await drain();
    }
  }

  now = () => this.#time;

  setTimeout(task: () => void, delayMs: number) {
    const index = this.#next++;
    this.#timers.set(index, { at: this.#time + Math.max(0, delayMs), task });
    return () => { this.#timers.delete(index); };
  }

  jump(ms: number) { this.#time += ms; }

  async advance(ms = 0) {
    const target = this.#time + ms;
    await this.#settle();
    for (let iterations = 0; ; iterations++) {
      if (iterations === 5_000) throw new Error("Virtual timer did not settle");
      const next = [...this.#timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) {
        if (this.#time === target) return;
        this.#time = target;
      } else {
        const [id, { at, task }] = next;
        this.#timers.delete(id);
        this.#time = Math.max(this.#time, at);
        task();
      }
      await this.#settle();
    }
  }
}

interface Thread {
  view: ThreadResultView;
  createdAt: number;
  updatedAt: number;
  task: string;
  reply?: string;
  hasFirstTurn: boolean;
  /** W27: the turns before the one in `view`, oldest first. Only a conversation that has been sent a message has any. */
  earlier?: Omit<ThreadMessagesView["turns"][number], "turnNumber">[];
}

export class FakeHost implements HostApi {
  generation = "synthetic-generation";
  health: HostConnection["health"] = "ok";
  connectionChecks: number[] = [];
  threads = new Map<string, Thread>();
  children = new Map<string, string[]>();
  requests: DelegateStartRequest[] = [];
  mailbox: { threadId: string; message: string }[] = [];
  resultReads: string[] = [];
  messageReads: string[] = [];
  catalogReads = 0;
  quarantined = new Set<string>();
  logEntries = new Map<string, HostLogFailure>();
  logReads: string[] = [];
  beforePermit: () => void | Promise<void> = () => {};
  callPermitTwice = false;
  onStart: (request: DelegateStartRequest) => DelegateStartResult | Promise<DelegateStartResult> = (request) => this.accept(request);
  onResult?: (id: string) => ThreadResultView | Promise<ThreadResultView>;
  onMessages?: (id: string, range?: { from?: number; to?: number }) => ThreadMessagesView | Promise<ThreadMessagesView>;
  onFolderList?: (cwd: string, query?: ThreadListQuery) => ReturnType<HostApi["listFolderThreads"]>;
  listError = false;

  /** G2 group rooms (design §6.12). Keyed by room id. */
  groups = new Map<string, FakeGroupRoom>();
  /** The group routes: all working, a host older than 0.34.0 that does not know them, or routes that fail. */
  groupApi: "ok" | "unsupported" | "error" = "ok";
  /** The thread ids `/v1/group/list` was asked about, in order. */
  groupListReads: string[] = [];
  /** Every call to a group route in the order the host got them: `list:<thread>`, `rebind:<thread>`, `notice:<room>`. */
  groupLog: string[] = [];
  /** Every seat swap that reached the host, in order. */
  rebinds: GroupRebindRequest[] = [];
  /** Every system notice the host accepted. */
  groupNotices: { roomId: string; content: string }[] = [];
  groupNoticeError = false;
  /** What the host does with a seat swap. The default behaves like the real host: it moves the seat or refuses. */
  onRebind: (request: GroupRebindRequest) => GroupRebindResult | Promise<GroupRebindResult> = (request) => this.applyRebind(request);
  onGroupList?: (threadId: string) => GroupSeat[] | Promise<GroupSeat[]>;

  /** W10 thread watches (design §6.11). Every call to `/v1/thread/watch` that reached the host, in order. */
  watchCalls: { threadId: string; notifyThreadId: string; timeoutMs: number }[] = [];
  /** The subscriptions the host holds, one per (conversation, notified conversation) pair, keyed `<thread>|<notified>`. */
  subscriptions = new Map<string, { threadId: string; notifyThreadId: string; timeoutMs: number }>();
  /** What the host does with a watch. The default behaves like the real host (see `applyWatch`). */
  onWatch: (threadId: string, notifyThreadId: string, timeoutMs: number) => ThreadWatchState | Promise<ThreadWatchState> =
    (threadId, notifyThreadId, timeoutMs) => this.applyWatch(threadId, notifyThreadId, timeoutMs);

  /** Handoff routes (design §11.6, contract C3 and C4): all working, a host that does not know them, or routes that fail. */
  handoffApi: "ok" | "unsupported" | "error" = "ok";
  /** Every request a handoff route got, in order: `link:<source>><target>`, `unlink:<target>`, `chain:<thread>`. */
  handoffLog: string[] = [];
  linkCalls: { sourceThreadId: string; targetThreadId: string; createdAtMs: number; provider: string }[] = [];
  unlinkCalls: { targetThreadId: string; provider: string }[] = [];
  chainReads: string[] = [];
  /** The handoffs the host holds, by target (contract C3). A native one is added by a test with another provider. */
  handoffs = new Map<string, { sourceThreadId: string; createdAtMs: number; provider: string }>();
  /** The hand-backs the user made in the host (contract C2), oldest first. */
  handBacks: { sourceThreadId: string; targetThreadId: string; createdAtMs: number }[] = [];
  /** Run before the host applies a registration or answers a chain read: a test makes the call fail or wait here. */
  onLink?: (request: { sourceThreadId: string; targetThreadId: string; createdAtMs: number }) => void | Promise<void>;
  onChain?: (threadId: string) => void | Promise<void>;

  constructor(readonly clock: VirtualClock) {}

  add(id: string, patch: {
    harnessId?: string; cwd?: string; title?: string; task?: string; createdAt?: number; hasFirstTurn?: boolean;
    /** W21 (D26): the conversation's own role, as a host from 0.49.0 on gives it on a read and on a list row. */
    roleSlug?: string;
  } = {}) {
    const thread: Thread = {
      view: {
        threadId: id, harnessId: patch.harnessId ?? "codex", cwd: patch.cwd ?? WORK,
        title: patch.title ?? `Fixture ${id}`, status: "running", turn: { turnId: `turn-${id}`, status: "running" },
        progress: [], result: { availability: "pending" }, pendingQuestions: [],
        ...(patch.roleSlug === undefined ? {} : { roleSlug: patch.roleSlug }),
      },
      createdAt: patch.createdAt ?? this.clock.now(), updatedAt: this.clock.now(),
      task: patch.task ?? "Continue the synthetic integration task.", hasFirstTurn: patch.hasFirstTurn ?? true,
    };
    this.threads.set(id, thread);
    return thread;
  }

  status(id: string, status: ThreadStatus, message = QUOTA, progress?: string) {
    const thread = this.threads.get(id)!;
    const turnId = thread.view.turn!.turnId;
    thread.updatedAt = this.clock.now();
    delete thread.reply;
    thread.view = {
      ...thread.view, status, turn: { turnId, status },
      result: status === "failed" ? { availability: "unavailable", message } : { availability: "pending" },
      progress: progress === undefined ? [] : [{ id: "fixture-progress", turnId, text: progress }],
    };
    return thread;
  }

  complete(id: string, reply?: string, options: { progress?: string; unavailableResult?: boolean } = {}) {
    const thread = this.threads.get(id)!;
    const turnId = thread.view.turn!.turnId;
    thread.updatedAt = this.clock.now();
    if (reply === undefined) delete thread.reply;
    else thread.reply = reply;
    thread.view = {
      ...thread.view, status: "completed", turn: { turnId, status: "completed" },
      result: reply !== undefined && !options.unavailableResult
        ? { availability: "available", text: reply }
        : { availability: "unavailable" },
      progress: options.progress === undefined ? [] : [{ id: "fixture-progress", turnId, text: options.progress }],
    };
    return thread;
  }

  failure(id: string, options: { firstSeenAt?: number; observedAt?: number } = {}): FailureObservation {
    const thread = this.threads.get(id)!;
    const { view } = thread;
    const turnId = view.turn!.turnId;
    const { threadId, harnessId } = view;
    const observedAt = options.observedAt ?? this.clock.now();
    return {
      source: "ordinary", observedAt, firstSeenAt: options.firstSeenAt ?? thread.createdAt, createdAt: thread.createdAt,
      updatedAt: thread.updatedAt, topLevel: true, progress: view.progress,
      ...(view.cwd === undefined ? {} : { cwd: view.cwd }), ...(view.title === undefined ? {} : { title: view.title }),
      running: { threadId, turnId, hostGeneration: this.generation, observedAt: observedAt - 1 },
      evidence: {
        threadId, turnId, harnessId, turnStatus: view.turn!.status, hostGeneration: this.generation,
        ...(view.result.availability === "unavailable" && view.result.message !== undefined ? { message: view.result.message } : {}),
      },
    };
  }

  async getConnection(): Promise<HostConnection> {
    this.connectionChecks.push(this.clock.now());
    return this.health === "ok"
      ? { health: "ok", host: { hostGeneration: this.generation, pid: 1, startedAt: new Date(NOW).toISOString() } }
      : { health: this.health };
  }

  rows(cwd?: string): ListedThread[] {
    return [...this.threads.values()].filter(({ view }) => cwd === undefined || view.cwd === cwd).map((thread) => ({
      threadId: thread.view.threadId, harnessId: thread.view.harnessId,
      ...(thread.view.cwd === undefined ? {} : { cwd: thread.view.cwd }),
      ...(thread.view.title === undefined ? {} : { title: thread.view.title }),
      ...(thread.view.roleSlug === undefined ? {} : { roleSlug: thread.view.roleSlug }),
      status: thread.view.status === "running" ? "running" as const : "completed" as const, deepLink: "https://example.invalid/synthetic",
      createdAt: new Date(thread.createdAt).toISOString(), updatedAt: new Date(thread.updatedAt).toISOString(),
    })).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async listThreads(query?: ThreadListQuery) {
    this.catalogReads++;
    if (this.listError) throw new Error("Synthetic catalog unavailable");
    const rows = this.rows();
    const start = Number(query?.cursor ?? 0);
    const end = start + (query?.limit ?? rows.length);
    return { threads: rows.slice(start, end), nextCursor: end < rows.length ? String(end) : null };
  }

  async listChildren(threadId: string) {
    const children = this.children.get(threadId);
    return { threads: children ? this.rows().filter((row) => children.includes(row.threadId)) : [], nextCursor: null };
  }

  async listFolderThreads(cwd: string, query?: ThreadListQuery) {
    return this.onFolderList ? this.onFolderList(cwd, query) : { threads: this.rows(cwd), nextCursor: null };
  }

  result(id: string): ThreadResultView {
    if (this.quarantined.has(id)) throw Object.assign(new Error("Synthetic read timeout"), { code: "TIMEOUT" });
    const thread = this.threads.get(id);
    if (!thread) throw Object.assign(new Error("Synthetic thread missing"), { code: "THREAD_NOT_FOUND", status: 404 });
    return structuredClone(thread.view);
  }

  async readThreadResult(id: string) {
    this.resultReads.push(id);
    return this.onResult ? this.onResult(id) : this.result(id);
  }

  #turnMessages(thread: Thread): ThreadMessagesView["turns"][number]["messages"] {
    return [
      { id: "fixture-message", role: "user", text: thread.task },
      ...(thread.reply === undefined ? [] : [{ id: "fixture-reply", role: "agent" as const, phase: "final" as const, text: thread.reply }]),
    ];
  }

  messages(id: string, range?: { from?: number; to?: number }): ThreadMessagesView {
    const result = this.result(id);
    const thread = this.threads.get(id)!;
    const current = thread.hasFirstTurn
      ? [{ turnId: result.turn!.turnId, status: result.turn!.status, messages: this.#turnMessages(thread) }] : [];
    const all = [...(thread.earlier ?? []), ...current].map((turn, index) => ({ ...turn, turnNumber: index + 1 }));
    // As the host does: without a range, the latest ten turns. A range only matters once there is more than one turn.
    const turns = thread.earlier === undefined ? all
      : range === undefined ? all.slice(-10)
        : all.filter(({ turnNumber }) => turnNumber >= (range.from ?? 1) && turnNumber <= (range.to ?? all.length));
    return { ...result, totalTurns: all.length, from: turns[0]?.turnNumber ?? null, to: turns.at(-1)?.turnNumber ?? null, turns };
  }

  async readThreadMessages(id: string, range?: { from?: number; to?: number }) {
    this.messageReads.push(id);
    return this.onMessages ? this.onMessages(id, range) : this.messages(id, range);
  }

  /** W27: every message sent to a conversation that reached the host, in order, with the virtual time it came. */
  sends: { threadId: string; message: string; at: number }[] = [];
  /** Run before the host takes a message, after the backend's send gate: a test makes something change here. */
  beforeSendPermit: () => void | Promise<void> = () => {};
  /** What the host does with a message. The default behaves like the real host: busy while a turn runs, else a new turn. */
  onSend: (threadId: string, message: string) => SendTurnResult | Promise<SendTurnResult> = (threadId, message) => this.applySend(threadId, message);

  /** A new turn in a conversation, as a message to it starts one. The turn before it stays in the history. */
  startTurn(id: string, text: string, turnId?: string): string {
    const thread = this.threads.get(id)!;
    const current = thread.view.turn!;
    thread.earlier = [...(thread.earlier ?? []), { turnId: current.turnId, status: current.status, messages: this.#turnMessages(thread) }];
    const next = turnId ?? `turn-${id}-${thread.earlier.length + 1}`;
    thread.task = text;
    delete thread.reply;
    thread.updatedAt = this.clock.now();
    thread.view = {
      ...thread.view, status: "running", turn: { turnId: next, status: "running" }, result: { availability: "pending" }, progress: [],
    };
    return next;
  }

  /** W27: the host gives the current turn another id, as it does for external agents when it writes their history. */
  renumberTurn(id: string, turnId: string): void {
    const thread = this.threads.get(id)!;
    thread.updatedAt = this.clock.now();
    thread.view = { ...thread.view, turn: { turnId, status: thread.view.turn!.status } };
  }

  applySend(id: string, message: string): SendTurnResult {
    const thread = this.threads.get(id);
    if (!thread) return { outcome: "failed", errorCode: "THREAD_NOT_FOUND" };
    if (thread.view.status === "running") return { outcome: "busy" };
    return { outcome: "accepted", turnId: this.startTurn(id, message) };
  }

  async sendTurn(threadId: string, message: string, permitSend: (generation: string) => boolean) {
    await this.beforeSendPermit();
    if (!permitSend(this.generation)) return { outcome: "notSent" as const };
    this.sends.push({ threadId, message, at: this.clock.now() });
    return this.onSend(threadId, message);
  }

  accept(request: DelegateStartRequest, id = `successor-${this.requests.length}`): DelegateStartResult {
    this.add(id, {
      cwd: request.cwd, harnessId: request.harnessId, task: request.task,
      ...(request.roleSlug === undefined ? {} : { roleSlug: request.roleSlug }),
    });
    return { outcome: "accepted", threadId: id, configuration: { effective: { effectiveModel: { id: "synthetic-model" } } } };
  }

  async sendMailbox(threadId: string, message: string): Promise<void> {
    this.mailbox.push({ threadId, message });
  }

  /**
   * The real host's rules for a watch (host 0.35.1, `DelegationWatchService.watch`): a missing conversation is refused,
   * an ended one or one that already holds an unanswered question registers nothing and says so, and any other is
   * registered once per pair, so a second request for the same pair keeps the first one's timeout.
   */
  applyWatch(threadId: string, notifyThreadId: string, timeoutMs: number): ThreadWatchState {
    const thread = this.threads.get(threadId);
    if (!thread) throw Object.assign(new Error("Synthetic thread missing"), { code: "THREAD_NOT_FOUND", status: 400 });
    if (thread.view.status !== "running") return "alreadyTerminal";
    if (thread.view.pendingQuestions.length > 0) return "alreadyNeedsInput";
    const key = `${threadId}|${notifyThreadId}`;
    if (!this.subscriptions.has(key)) this.subscriptions.set(key, { threadId, notifyThreadId, timeoutMs });
    return "watching";
  }

  async watchThread(threadId: string, notifyThreadId: string, timeoutMs: number): Promise<ThreadWatchState> {
    this.watchCalls.push({ threadId, notifyThreadId, timeoutMs });
    return this.onWatch(threadId, notifyThreadId, timeoutMs);
  }

  async startDelegation(request: DelegateStartRequest, permitSend: (generation: string) => boolean) {
    await this.beforePermit();
    let sent = false;
    for (let i = 0; i < (this.callPermitTwice ? 2 : 1); i++) {
      if (permitSend(this.generation)) {
        this.requests.push(structuredClone(request));
        sent = true;
      }
    }
    return sent ? this.onStart(request) : { outcome: "notSent" as const };
  }

  /** The agents the host lists, and so knows. W20: an agent that is not here is no agent to the balance route either. */
  harnessIds = ["codex", "claude-code", "pi"];

  async listHarnesses() { return { harnesses: [...this.harnessIds] }; }

  async inspectHarness(harnessId: string) {
    return { harnessId, inspection: { status: "ready" as const, catalog: { models: [], thinkingOptions: [] } } };
  }

  /**
   * W20 (D25, §13). What the host's `/v1/harness/accounts` gives per agent. An agent the host lists but that is not here has no balance to
   * give; one the host does not list is refused, as the real host does (HTTP 400 HARNESS_NOT_FOUND, checked on 2026-12-16).
   */
  balances = new Map<string, HarnessBalance>();
  /** Every call to the balance route that reached the host, in order, with the virtual time it came. */
  balanceReads: { harnessId: string; refresh: boolean | undefined; at: number }[] = [];
  /** Replaces the answer: a test makes the route fail (throw an error with a `code`) or wait here. */
  onBalance?: (harnessId: string, options?: { refresh?: boolean }) => HarnessBalance | undefined | Promise<HarnessBalance | undefined>;

  async readHarnessBalance(harnessId: string, options?: { refresh?: boolean }): Promise<HarnessBalance | undefined> {
    this.balanceReads.push({ harnessId, refresh: options?.refresh, at: this.clock.now() });
    if (this.onBalance) return this.onBalance(harnessId, options);
    if (!this.harnessIds.includes(harnessId)) {
      throw Object.assign(new Error("Synthetic unknown agent"), { code: "HARNESS_NOT_FOUND", status: 400 });
    }
    const balance = this.balances.get(harnessId);
    return balance && { ...balance };
  }

  addGroup(roomId: string, title: string, members: {
    threadId: string; displayName: string; memberId?: string; handle?: string; status?: FakeGroupMember["status"]; harnessId?: string;
    roleSlug?: string;
  }[]) {
    const room: FakeGroupRoom = {
      roomId, title,
      members: members.map((member, index) => ({
        memberId: member.memberId ?? `${roomId}-member-${index}`, threadId: member.threadId,
        handle: member.handle ?? `handle-${index}`, displayName: member.displayName, status: member.status ?? "active",
        harnessId: member.harnessId ?? this.threads.get(member.threadId)?.view.harnessId ?? "codex",
        ...(member.roleSlug !== undefined ? { roleSlug: member.roleSlug } : {}),
      })),
    };
    this.groups.set(roomId, room);
    return room;
  }

  /** The thread's seat in a room, or undefined. A removed member holds no seat. */
  seatOf(roomId: string, memberId: string): FakeGroupMember | undefined {
    return this.groups.get(roomId)?.members.find((member) => member.memberId === memberId && member.status !== "removed");
  }

  /** What the real `/v1/group/list` answers for a thread: the rooms it sits in as a non-removed member, with its seat. */
  seatsFor(threadId: string): GroupSeat[] {
    const seats: GroupSeat[] = [];
    for (const room of this.groups.values()) {
      const member = room.members.find((candidate) => candidate.threadId === threadId && candidate.status !== "removed");
      if (member) {
        seats.push({
          roomId: room.roomId, title: room.title,
          member: {
            memberId: member.memberId, threadId: member.threadId, displayName: member.displayName,
            status: member.status, harnessId: member.harnessId,
            ...(member.roleSlug !== undefined ? { roleSlug: member.roleSlug } : {}),
          },
        });
      }
    }
    return seats;
  }

  /** The real host's rules for a seat swap (group-room-host.ts): refuse a removed member or a thread already in the room. */
  applyRebind(request: GroupRebindRequest): GroupRebindResult {
    const room = this.groups.get(request.roomId);
    const member = room?.members.find((candidate) => candidate.memberId === request.memberId);
    if (!room || !member || member.status === "removed") return { outcome: "rejected", errorCode: "INVALID_ARGUMENT" };
    if (room.members.some((candidate) => candidate.status !== "removed" && candidate.threadId === request.threadId)) {
      return { outcome: "rejected", errorCode: "INVALID_ARGUMENT" };
    }
    const thread = this.threads.get(request.threadId);
    if (!thread) return { outcome: "rejected", errorCode: "THREAD_NOT_FOUND" };
    member.threadId = request.threadId;
    member.harnessId = thread.view.harnessId;
    return { outcome: "rebound" };
  }

  async listGroupsForThread(threadId: string): Promise<GroupSeat[]> {
    this.groupListReads.push(threadId);
    this.groupLog.push(`list:${threadId}`);
    if (this.groupApi === "unsupported") throw Object.assign(new Error("Synthetic unknown route"), { code: "ROUTE_UNSUPPORTED", status: 404 });
    if (this.groupApi === "error") throw Object.assign(new Error("Synthetic group list failure"), { code: "HTTP_ERROR", status: 500 });
    return this.onGroupList ? this.onGroupList(threadId) : this.seatsFor(threadId);
  }

  async rebindGroupMember(request: GroupRebindRequest): Promise<GroupRebindResult> {
    this.rebinds.push(structuredClone(request));
    this.groupLog.push(`rebind:${request.threadId}`);
    if (this.groupApi === "unsupported") return { outcome: "rejected", errorCode: "ROUTE_UNSUPPORTED" };
    if (this.groupApi === "error") return { outcome: "unclear", errorCode: "HTTP_ERROR", httpStatus: 500 };
    return this.onRebind(request);
  }

  async postGroupNotice(roomId: string, content: string): Promise<void> {
    this.groupLog.push(`notice:${roomId}`);
    if (this.groupNoticeError) throw Object.assign(new Error("Synthetic notice failure"), { code: "HTTP_ERROR", status: 500 });
    this.groupNotices.push({ roomId, content });
  }

  #handoffRoute(): void {
    if (this.handoffApi === "unsupported") throw Object.assign(new Error("Synthetic unknown route"), { code: "ROUTE_UNSUPPORTED", status: 404 });
    if (this.handoffApi === "error") throw Object.assign(new Error("Synthetic handoff failure"), { code: "HTTP_ERROR", status: 500 });
  }

  /** The real host's rules for a registration: both ends are local, the same pair again is fine, another source conflicts. */
  async linkHandoff(request: { sourceThreadId: string; targetThreadId: string; createdAtMs: number }): Promise<void> {
    this.linkCalls.push({ ...request, provider: "relay-baton" });
    this.handoffLog.push(`link:${request.sourceThreadId}>${request.targetThreadId}`);
    this.#handoffRoute();
    await this.onLink?.(request);
    for (const id of [request.sourceThreadId, request.targetThreadId]) {
      if (!this.threads.has(id)) throw Object.assign(new Error("Synthetic thread missing"), { code: "THREAD_NOT_FOUND", status: 400 });
    }
    const held = this.handoffs.get(request.targetThreadId);
    if (held && held.sourceThreadId !== request.sourceThreadId) {
      throw Object.assign(new Error("Synthetic handoff conflict"), { code: "HTTP_ERROR", status: 409 });
    }
    if (!held) {
      this.handoffs.set(request.targetThreadId, {
        sourceThreadId: request.sourceThreadId, createdAtMs: request.createdAtMs, provider: "relay-baton",
      });
    }
  }

  /** Only a handoff the same provider registered can be withdrawn. */
  async unlinkHandoff(targetThreadId: string): Promise<void> {
    this.unlinkCalls.push({ targetThreadId, provider: "relay-baton" });
    this.handoffLog.push(`unlink:${targetThreadId}`);
    this.#handoffRoute();
    const held = this.handoffs.get(targetThreadId);
    if (held?.provider !== "relay-baton") throw Object.assign(new Error("Synthetic unlink refused"), { code: "FORBIDDEN", status: 400 });
    this.handoffs.delete(targetThreadId);
  }

  async readHandoffChain(threadId: string): Promise<HandoffChain> {
    this.chainReads.push(threadId);
    this.handoffLog.push(`chain:${threadId}`);
    this.#handoffRoute();
    await this.onChain?.(threadId);
    return this.chainOf(threadId);
  }

  /** The user hands the task back (contract C2): `target` is given the context again and so becomes the head. */
  handBack(sourceThreadId: string, targetThreadId: string, createdAtMs = this.clock.now()) {
    this.handBacks.push({ sourceThreadId, targetThreadId, createdAtMs });
  }

  /** The chain `threadId` belongs to, with its head: the one that received context last (contract C4). */
  chainOf(threadId: string): HandoffChain {
    const links = [
      ...[...this.handoffs].map(([targetThreadId, { sourceThreadId, createdAtMs }]) => ({ sourceThreadId, targetThreadId, createdAtMs })),
      ...this.handBacks,
    ];
    const members = new Set([threadId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const { sourceThreadId, targetThreadId } of links) {
        if (members.has(sourceThreadId) === members.has(targetThreadId)) continue;
        members.add(sourceThreadId);
        members.add(targetThreadId);
        grew = true;
      }
    }
    const received = new Map<string, number>();
    let head = threadId;
    let latest = -Infinity;
    for (const { targetThreadId, createdAtMs } of links) {
      if (!members.has(targetThreadId)) continue;
      received.set(targetThreadId, Math.max(received.get(targetThreadId) ?? -Infinity, createdAtMs));
      if (createdAtMs >= latest) {
        head = targetThreadId;
        latest = createdAtMs;
      }
    }
    return {
      headThreadId: head,
      threads: [...members].map((id) => received.has(id) ? { threadId: id, receivedAtMs: received.get(id)! } : { threadId: id }),
    };
  }
}

export interface FakeGroupMember {
  memberId: string; threadId: string; handle: string; displayName: string;
  status: "active" | "muted" | "removed"; harnessId: string; roleSlug?: string;
}
export interface FakeGroupRoom { roomId: string; title: string; members: FakeGroupMember[] }

const xmlText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** The first user message of a group-delivered turn: the host's `<codexhost_group` tag with the pending messages. */
export function groupTurnText(options: { room: string; you: string; seqs?: number[] }): string {
  const seqs = options.seqs ?? [12];
  const messages = seqs.map((seq) => `<msg seq="${seq}" from="@backend" sender_type="agent">Synthetic group body ${seq}</msg>`);
  return `<codexhost_group room="${xmlText(options.room)}" you="@${xmlText(options.you)}">\n<roster version="3"></roster>\n`
    + `<messages>\n${messages.join("\n")}\n</messages>\n</codexhost_group>`;
}

interface FixtureOptions {
  settings?: Partial<Settings>;
  language?: "zh" | "en";
  alternateDataDir?: boolean;
  memoryStore?: boolean;
  registerGuards?: boolean;
  /** W21 (D26): the backend's memory of conversations' own roles; a test passes one that forgets everything, or one that records. */
  threadRoles?: ThreadRoles;
  /** W28: no language is fixed by the test, so the backend goes by what the interface reported and by the environment. */
  followUi?: boolean;
  /** W28: the backend's own notifier, with this in place of the process spawner. `notices` then stays empty. */
  notificationSpawn?: NonNullable<NonNullable<BackendOptions["notifications"]>["spawnProcess"]>;
}

export async function fixture(options: FixtureOptions = {}) {
  const homeDir = await mkdtemp(path.join(tmpdir(), "relay-w6-"));
  const dataDir = path.join(homeDir, options.alternateDataDir ? ".custom-host" : ".codexhost", "relay-baton");
  const clock = new VirtualClock();
  const host = new FakeHost(clock);
  const notices: RelayNotification[] = [];
  const wake: ("acquire" | "release")[] = [];
  const observedWrites: PersistedState[] = [];
  const handlers = new Map<string, (param: unknown) => unknown>();
  const activity: HostActivity = { epoch: "synthetic", revision: 0, running: 0, waiting: 0, sessions: [], notifications: [] };
  const paths = new Map<string, number>();
  const aliases = new Map<string, string>();
  const workspace: WorkspaceProbe = {
    async resolve(cwd) {
      const cwdReal = aliases.get(cwd) ?? cwd;
      if (!paths.has(cwdReal)) paths.set(cwdReal, paths.size + 1);
      return { cwdReal, cwdId: { dev: 1, ino: paths.get(cwdReal)! } };
    },
    async snapshot() { return { kind: "notGit", recentFiles: [] }; },
  };
  let settings: Record<string, unknown> = { enabled: true, graceMs: 10_000, readHostLog: false, ...options.settings };
  let latest: PersistedState | undefined;
  // Use the real atomic store for crash tests. The load-pressure test isolates state logic in memory.
  const disk = createStore(dataDir);
  const diskLinks = createLinksStore(dataDir);
  const linksStore: LinksStore = {
    readLinks: () => clock.trackDisk(diskLinks.readLinks()),
    writeLinks: (snapshot) => clock.trackDisk(diskLinks.writeLinks(snapshot)),
  };
  const diskLanguage = createUiLanguageStore(dataDir);
  const uiLanguageStore: UiLanguageStore = {
    read: () => clock.trackDisk(diskLanguage.read()),
    write: (language) => clock.trackDisk(diskLanguage.write(language)),
  };
  let memory: PersistedState = {
    version: 1, revision: 0, chains: [{ ...fixtureChain, steps: [] }], runs: [], pools: {}, poolCounter: 0, handled: {}, incidents: [],
  };
  const actual = options.memoryStore ? {
    async readState() { return memory; },
    async writeState(state: PersistedState) { memory = { ...state, revision: state.revision + 1 }; return memory; },
  } : disk;
  const hooks: {
    beforeWrite?: (next: PersistedState) => void | Promise<void>;
    afterWrite?: (next: PersistedState) => void | Promise<void>;
    beforeRead?: () => void | Promise<void>;
    beforeSettingsWrite?: (values: Record<string, unknown>) => void | Promise<void>;
  } = {};
  const store: StateStore = {
    async readState() {
      await hooks.beforeRead?.();
      latest = await clock.trackDisk(actual.readState());
      return latest;
    },
    async writeState(next) {
      await hooks.beforeWrite?.(next);
      latest = await clock.trackDisk(actual.writeState(next));
      if (!options.memoryStore) observedWrites.push(latest);
      await hooks.afterWrite?.(latest);
      return latest;
    },
  };
  const ctx: BackendContext = {
    extensionId: "relay-baton", extensionDir: homeDir, dataDir,
    async readSettings() { return structuredClone(settings); },
    async writeSettings(values) {
      await hooks.beforeSettingsWrite?.(values);
      settings = structuredClone(values);
      return structuredClone(settings);
    },
    handle(method, handler) { handlers.set(method, handler); },
    activity: { async read() { return structuredClone(activity); } },
    harnesses: { async describe(id) { return { id, name: id }; } },
  };
  let active: ReturnType<typeof activate> | undefined;
  const start = () => {
    active?.stop();
    handlers.clear();
    active = activate(ctx, {
      clock, api: host, store, linksStore, uiLanguageStore, workspace, homeDir, registerGuards: options.registerGuards ?? false,
      ...(options.followUi ? {} : { language: options.language ?? "en" }),
      ...(options.threadRoles === undefined ? {} : { threadRoles: options.threadRoles }),
      hostLog: {
        async findFailure(query) {
          host.logReads.push(query.threadId);
          const entry = host.logEntries.get(query.threadId);
          return entry === undefined ? { status: "ok" } : { status: "ok", entry };
        },
      },
      ...(options.notificationSpawn === undefined
        ? { notifier: { notify(event: RelayNotification) { notices.push(structuredClone(event)); } } }
        : { notifications: { platform: "darwin" as const, spawnProcess: options.notificationSpawn } }),
      keepAwake: { acquire() { wake.push("acquire"); }, release() { wake.push("release"); } },
    });
    return active;
  };
  const rpc = async <M extends RpcMethod>(method: M, params?: RpcParams[M]): Promise<RpcReturns[M]> => {
    return await handlers.get(method)!(params) as RpcReturns[M];
  };
  const ok = async <M extends RpcMethod>(method: M, params?: RpcParams[M]): Promise<RpcSuccess[M]> => {
    const result = await rpc(method, params);
    expect(result).toHaveProperty("ok");
    return (result as { ok: RpcSuccess[M] }).ok;
  };
  return {
    start, rpc, ok, ctx, clock, host, homeDir, dataDir, notices, wake, hooks, activity, observedWrites, aliases, workspace,
    get active() { return active!; },
    get latest() { return latest!; },
    get settings() { return settings; },
    run(origin: string): RelayRun | undefined { return latest?.runs.find((run) => run.origin.threadId === origin); },
    async seed(initial: Partial<PersistedState> = {}) {
      const state = await actual.readState();
      latest = await actual.writeState({ ...state, chains: [fixtureChain], ...initial });
    },
    async launch() {
      const backend = start();
      await backend.ready;
      await clock.advance();
      return backend;
    },
    async cleanup() {
      active?.stop();
      await drain();
      // A late backend write can race the removal (ENOTEMPTY); fs.rm retries those with a short linear backoff.
      await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    },
  };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

export function terminalRun(id: string, index: number): RelayRun {
  return {
    id, origin: { threadId: id, title: "Synthetic old relay", harnessId: "codex", failedTurnId: `turn-${id}` },
    cwd: WORK, cwdReal: WORK, cwdId: { dev: 1, ino: 1 }, chain: fixtureChain, maxHops: 6,
    batons: [], attempts: [], cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
    state: "stopped", stateSince: NOW - index, createdAt: NOW - index, updatedAt: NOW - index,
    noteCode: "cancelled", note: "Relay was cancelled.",
  };
}
