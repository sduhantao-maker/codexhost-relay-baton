import { validId, validThreadId } from "../core/host-id.js";
import { isFailureEvidence } from "../core/classify.js";
import {
  ACTIVITY_POLL_INTERVAL_MS,
  CATALOG_SWEEP_INTERVAL_MS,
  CATALOG_SWEEP_PAGE_SIZE,
  HOST_CREDENTIALS_RETRY_MS,
  MAX_PACKAGE_CHILDREN,
  MAX_PENDING_FAILURES,
  MAX_PERSISTED_CWD_BYTES,
  MAX_PERSISTED_ID_CHARS,
  MAX_PERSISTED_TITLE_CODE_UNITS,
  MAX_PROGRESS_BYTES,
  MAX_RECENT_RESULT_CHECKS,
  MAX_RECENT_ROWS,
  MAX_RECENT_SCAN_PAGES,
  MAX_WATCHED_THREADS,
  PARENT_RECHECK_TIMEOUT_MS,
  PENDING_FAILURE_TTL_MS,
  RECENT_SCAN_INTERVAL_MS,
  RECENT_SCAN_PAGE_SIZE,
  RECENT_THREADS_WINDOW_MS,
  THREAD_READ_LOST_AFTER_MS,
  WAITING_NOTIFICATION_AFTER_MS,
  WATCHED_THREAD_READ_INTERVAL_MS,
} from "../core/limits.js";
import type { PackageChild } from "../core/package.js";
import type {
  Clock,
  FailureObservation,
  FailureObservationSink,
  HostActivityReader,
  HostApi,
  ListedThread,
  RunningEvidence,
  ThreadListQuery,
  ThreadMessagesView,
  ThreadProgress,
  ThreadResultView,
} from "../core/ports.js";
import type { StateSnapshot, WatchedThread } from "../core/rpc.js";
import { guard } from "../node/guard.js";
import type { GuardLogEntry } from "../node/guard.js";
import type { Gap } from "./gap.js";
import { ParentTracker } from "./parents.js";
import { ReadPriority, SchedulerQueueError } from "./scheduler.js";
import type { Scheduler } from "./scheduler.js";

type OrdinaryFailure = Extract<FailureObservation, { source: "ordinary" }>;
type WatchingThread = Omit<WatchedThread, "chainId" | "chainSource" | "next">;
type Watching = Pick<StateSnapshot["watching"], "count" | "lastScanAt" | "lastSweepAt" | "lastGap" | "lagMs"> & {
  threads: WatchingThread[];
  atCapacity: boolean;
};

/**
 * W9 (§13). What the settings list shows besides the running conversations. `pinned` are the conversations the user
 * excluded by id: they are always listed, whatever their age, and when the list is full they are given up only after
 * every ordinary idle row (W11 round 2). `relayChildren` decides whether idle child conversations count as recently
 * active ones.
 */
export interface WatchList {
  pinned: readonly string[];
  relayChildren: boolean;
}

/** A directory row from the recent scan, kept so that an idle or excluded conversation stays on the list. */
interface RecentRow {
  row: Candidate["row"];
  seenAt: number;
}

/**
 * W11 (§13, I28). What one `thread/read` said about a conversation on the exclusion list that the monitor has no row
 * for. Bounded like the list's output: the title as long as it is shown, an agent id or folder that is too long as empty.
 */
interface ExcludedInfo {
  harnessId: string;
  title: string;
  cwd: string;
}

export interface WatchedTurn {
  threadId: string;
  turnId: string;
}

interface MonitorOptions {
  clock: Clock;
  api: Pick<HostApi, "getConnection" | "listThreads" | "listChildren" | "readThreadResult" | "readThreadMessages">;
  activity: HostActivityReader;
  scheduler: Scheduler;
  sink: FailureObservationSink;
  isExcluded(thread: { threadId: string; cwd?: string }): boolean;
  log?: (entry: GuardLogEntry | { taskName: "pendingFailureExpired"; threadPrefix: string }) => void | Promise<void>;
  currentBatons?: () => readonly WatchedTurn[];
  onWaiting?: (baton: WatchedTurn) => void | Promise<void>;
}

interface Candidate {
  row: Pick<ListedThread, "threadId" | "harnessId" | "cwd" | "title" | "createdAt" | "updatedAt">;
  firstSeenAt: number;
  nextReadAt: number;
  reading: boolean;
  failedSince?: number;
  running?: RunningEvidence;
}

type Discovery = Pick<Candidate, "row" | "firstSeenAt">;

interface PendingFailure {
  observation: OrdinaryFailure;
  expiresAt: number;
  reporting: boolean;
}

interface HostBaseline {
  generation: string;
  startedAt: number;
  lastTurns: Map<string, string>;
  parents: ParentTracker;
  catalogs: Set<string>[];
  sweeping?: Set<string>;
  parentWaiters: Set<() => void>;
}

interface BatonWait extends WatchedTurn {
  question: boolean;
  latestRunning: boolean;
  since?: number;
  reported: boolean;
}

class StaleHostError extends Error {}

function timestamp(value: string | undefined): number | undefined {
  const parsed = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function directoryMetadata(row: ListedThread): Candidate["row"] {
  const { threadId, harnessId, cwd, title, createdAt, updatedAt } = row;
  return {
    threadId, harnessId,
    ...(cwd !== undefined && { cwd }),
    ...(title !== undefined && { title: title.slice(0, MAX_PERSISTED_TITLE_CODE_UNITS) }),
    ...(createdAt !== undefined && { createdAt }),
    ...(updatedAt !== undefined && { updatedAt }),
  };
}

/**
 * W11 round 2 (§13). When the settings list has more rows than it can show, the row given up last has the lowest rank: a
 * running conversation, then one set not to relay (the user excluded it, by id or by folder), then an ordinary idle one.
 */
function keepRank(thread: Pick<WatchedThread, "running" | "excluded">): number {
  return thread.running ? 0 : thread.excluded ? 1 : 2;
}

function lastTurnReply(view: ThreadMessagesView, turnId: string): string | undefined {
  const turn = view.turns.find((item) => item.turnId === turnId);
  const reply = turn ? [...turn.messages].reverse().find((message) => message.role === "agent")?.text : undefined;
  if (reply !== undefined) return reply;
  return view.turn?.turnId === turnId && view.result.availability === "available" ? view.result.text : undefined;
}

function captureProgress(progress: ThreadProgress[], turnId: string): ThreadProgress[] {
  const captured: ThreadProgress[] = [];
  let remaining = MAX_PROGRESS_BYTES;
  for (let i = progress.length - 1; i >= 0 && remaining > 0; i--) {
    const item = progress[i];
    if (item?.turnId !== turnId || !item.text) continue;
    const size = Buffer.byteLength(item.text);
    if (size <= remaining) {
      captured.push({ ...item });
      remaining -= size;
    } else {
      const bytes = Buffer.from(item.text);
      let start = bytes.length - remaining;
      while ((bytes[start]! & 0xc0) === 0x80) start++;
      if (start < bytes.length) captured.push({ ...item, text: bytes.toString("utf8", start) });
      break;
    }
  }
  return captured.reverse();
}

/** A kick requests one extra round if the current round is still running. */
function poll(
  clock: Clock,
  log: (entry: GuardLogEntry) => void | Promise<void>,
  name: string,
  interval: () => number,
  task: () => void | Promise<void>,
) {
  let stopped = false;
  let running = false;
  let kicked = false;
  let cancel: (() => void) | undefined;
  let retryMs: number | undefined;
  const run = guard(name, task, { log, retry: { schedule: (delay) => { retryMs = delay; } } });

  function schedule(delay: number): void {
    cancel?.();
    cancel = clock.setTimeout(() => {
      running = true;
      retryMs = undefined;
      const startedAt = clock.now();
      void run().then(() => {
        running = false;
        if (stopped) return;
        const remaining = Math.max(0, interval() - Math.max(0, clock.now() - startedAt));
        const delay = kicked ? 0 : retryMs ?? remaining;
        kicked = false;
        schedule(delay);
      });
    }, delay);
  }

  return {
    kick() {
      if (stopped) return;
      if (running) kicked = true;
      else schedule(0);
    },
    stop() {
      stopped = true;
      cancel?.();
    },
  };
}

/** Ordinary observations only. W6 owns committed handling and active relay reads. */
export class Monitor {
  readonly #candidates = new Map<string, Candidate>();
  /** Insertion order is last-listed order, so the front is the stalest row. Filled by the recent scan only. */
  readonly #recent = new Map<string, RecentRow>();
  readonly #unreadable = new Map<string, number>();
  readonly #pending = new Map<string, PendingFailure>();
  readonly #waiting = new Map<string, BatonWait>();
  readonly #log: NonNullable<MonitorOptions["log"]>;
  readonly #lookback: (host: HostBaseline, entry: Discovery, previous: string | undefined) => Promise<void | undefined>;
  readonly #confirm: (host: HostBaseline, entry: Candidate) => Promise<void | undefined>;
  readonly #deliver: (entry: PendingFailure) => Promise<void | undefined>;
  readonly #reportWaiting: (baton: WatchedTurn) => Promise<void | undefined>;
  readonly #expire: (pending: PendingFailure) => Promise<void | undefined>;
  readonly #queueReadsTimer: () => Promise<void | undefined>;
  readonly #readExcluded: (host: HostBaseline, threadId: string) => Promise<void | undefined>;
  readonly #loadExcluded: () => Promise<void | undefined>;
  #polls: Record<"connection" | "recent" | "sweep" | "watch" | "activity", ReturnType<typeof poll>> | undefined;
  #baseline: HostBaseline | undefined;
  #ready = false;
  #enabled = true;
  #unavailableSince: number | undefined;
  #boundary: number | undefined;
  #connecting: Promise<void> | undefined;
  #recheck: Promise<boolean> | undefined;
  #lastScanAt = 0;
  #lastSweepAt = 0;
  #lastGap: Gap | undefined;
  #atCapacity = false;
  #cancelReadTimer: (() => void) | undefined;
  #activityPriority = new Set<string>();
  #activityWaiting = new Set<string>();
  /** Session states from the last activity read. Only §6.11 uses them, to tell a waiting child from a running one. */
  #activityStates = new Map<string, Awaited<ReturnType<HostActivityReader["read"]>>["sessions"][number]["state"]>();
  #activityAt: number | undefined;
  /** W11. The ids the user excluded, the newest MAX_WATCHED_THREADS of them. Set by `setExcludedThreads`. */
  #excluded = new Set<string>();
  /** W11. What was read for the ones the monitor has no row for. Kept for the host run, and while the id stays on the list. */
  readonly #excludedInfo = new Map<string, ExcludedInfo>();
  /** W11. Reads that failed. Tried again after the list changes or the host restarts, never on a timer. */
  readonly #excludedFailed = new Set<string>();
  #loadingExcluded = false;

  constructor(private readonly options: MonitorOptions) {
    this.#log = options.log ?? (() => {});
    this.#lookback = guard("monitorRecentResult", (host, entry, previous) => this.#checkRecentResult(host, entry, previous), { log: this.#log });
    this.#confirm = guard("monitorRead", (host, entry) => this.#confirmThread(host, entry), { log: this.#log });
    this.#deliver = guard("monitorReport", async (entry) => {
      const { observation } = entry;
      const { threadId, turnId, hostGeneration } = observation.evidence;
      if (this.#baseline?.generation !== hostGeneration || options.sink.isHandled(threadId, turnId)) {
        this.#pending.delete(JSON.stringify([threadId, turnId]));
      } else {
        await options.sink.reportFailure(observation);
      }
    }, { log: this.#log });
    this.#reportWaiting = guard("monitorWaiting", (baton) => options.onWaiting?.(baton), { log: this.#log });
    this.#expire = guard("monitorExpiryLog", (pending) => this.#log({
      taskName: "pendingFailureExpired",
      threadPrefix: pending.observation.evidence.threadId.slice(0, 8),
    }), { log: this.#log });
    this.#queueReadsTimer = guard("monitorReadQueue", () => this.#queueReads(), { log: this.#log });
    // One guard per read, so that a failed read is one log line with the task name and the next id is still read.
    this.#readExcluded = guard("monitorExcludedInfo", (host, threadId) => this.#readExcludedInfo(host, threadId), { log: this.#log });
    this.#loadExcluded = guard("monitorExcludedLoad", () => this.#loadExcludedInfo(), { log: this.#log });
  }

  start(): void {
    if (this.#polls) return;
    const { clock } = this.options;
    let lifecycle: object;
    const connection = poll(clock, this.#log, "monitorConnection",
      () => this.#ready ? RECENT_SCAN_INTERVAL_MS : HOST_CREDENTIALS_RETRY_MS,
      () => this.#ensureConnection(lifecycle));
    const recent = poll(clock, this.#log, "monitorRecent", () => RECENT_SCAN_INTERVAL_MS, () => this.#scanRecent());
    const sweep = poll(clock, this.#log, "monitorSweep", () => CATALOG_SWEEP_INTERVAL_MS, () => this.#sweep());
    const watch = poll(clock, this.#log, "monitorWatch", () => WATCHED_THREAD_READ_INTERVAL_MS, () => {
      this.#pollFailures();
      this.#queueReads();
      this.#checkWaiting();
    });
    const activity = poll(clock, this.#log, "monitorActivity", () => ACTIVITY_POLL_INTERVAL_MS, () => this.#readActivity());
    lifecycle = this.#polls = { connection, recent, sweep, watch, activity };
    connection.kick();
    watch.kick();
  }

  stop(): void {
    for (const job of Object.values(this.#polls ?? {})) job.stop();
    this.#polls = undefined;
    this.#connecting = undefined;
    this.#ready = false;
    this.#unavailableSince = undefined;
    this.#resetBaseline(undefined);
    this.#pending.clear();
  }

  /** Disable ordinary discovery without stopping active-baton waiting observations. */
  setEnabled(enabled: boolean): void {
    if (enabled === this.#enabled) return;
    this.#enabled = enabled;
    this.#resetOrdinary(this.#baseline?.generation);
    if (enabled) {
      this.#polls?.connection.kick();
      this.#polls?.recent.kick();
      this.#polls?.sweep.kick();
      this.#polls?.activity.kick();
    }
    // W11. With the switch off no scan will ever come, so reading that was waiting for the first scan starts now.
    this.#startExcludedLoad();
  }

  /**
   * W11 (§13, I28). The conversations the user set not to relay, by id. The ones the monitor has no row for (the recent
   * scan has not listed them for a long time, or never) are read once with `thread/read`, at level four, for the title,
   * agent and folder the settings list shows. This is done with the master switch off too, which is when a conversation
   * on the list is most likely to be one nobody has touched for a long time. The read is for display only: it makes no
   * candidate, no failure report and no relay. One that fails is logged and not tried again until the list changes or the
   * host restarts. At most MAX_WATCHED_THREADS ids count, the newest entries of the list.
   */
  setExcludedThreads(threadIds: readonly string[]): void {
    const wanted = [...new Set(threadIds)].slice(-MAX_WATCHED_THREADS);
    if (wanted.length === this.#excluded.size && wanted.every((id) => this.#excluded.has(id))) return;
    this.#excluded = new Set(wanted);
    for (const id of this.#excludedInfo.keys()) {
      if (!this.#excluded.has(id)) this.#excludedInfo.delete(id);
    }
    // A change of the list is the one occasion, besides a host restart, to try a failed read again.
    this.#excludedFailed.clear();
    if (this.#excluded.size === 0) return;
    // With the switch off the connection is only kept for this list, so a first entry has to ask for it.
    if (this.#isReady()) this.#startExcludedLoad();
    else this.#polls?.connection.kick();
  }

  /** Wire the independent gap timer to this and to W6 reconciliation. */
  noteGap(gap: Gap): void {
    this.#lastGap = { ...gap };
    if (gap.to < gap.from) {
      const delta = gap.to - gap.from;
      for (const entry of this.#candidates.values()) {
        entry.nextReadAt += delta;
        if (entry.failedSince !== undefined) entry.failedSince += delta;
      }
      for (const entry of this.#pending.values()) {
        entry.expiresAt += delta;
      }
      for (const wait of this.#waiting.values()) {
        if (wait.since !== undefined) wait.since += delta;
      }
      if (this.#unavailableSince !== undefined) this.#unavailableSince += delta;
      if (this.#activityAt !== undefined) this.#activityAt += delta;
    }
    this.#polls?.connection.kick();
    this.#polls?.recent.kick();
    this.#polls?.sweep.kick();
    this.#polls?.watch.kick();
    this.#polls?.activity.kick();
  }

  get lastScanAt(): number {
    return this.#lastScanAt;
  }

  /**
   * Without `list` the threads are the running ones the monitor is watching. With it (W9, §13) the list also holds the
   * conversations updated within the last 12 hours and the ones the user excluded, running ones first and the rest
   * newest first, at most MAX_WATCHED_THREADS. It is built from rows the recent scan already listed, and for an
   * excluded one the scan never listed (W11) from what `setExcludedThreads` had read, so it asks the host for nothing.
   * With more rows than that, the ordinary idle ones are given up first, then the ones set not to relay, and a running one
   * last (W11 round 2); what stays is shown in the order above. `count` stays the number of watched running
   * conversations that are not excluded.
   */
  snapshot(list?: WatchList): Watching {
    const candidates = Array.from(this.#candidates.values(), (entry): WatchingThread =>
      this.#thread(entry.row, true, entry.firstSeenAt));
    return {
      count: candidates.filter(({ running }) => running).length,
      lastScanAt: this.#lastScanAt,
      lastSweepAt: this.#lastSweepAt,
      ...(this.#lastGap && { lastGap: { ...this.#lastGap } }),
      atCapacity: this.#atCapacity,
      lagMs: this.options.scheduler.snapshotLagMs(),
      threads: list ? this.#watchList(candidates, list) : candidates,
    };
  }

  #thread(row: Candidate["row"], running: boolean, fallbackActiveAt: number): WatchingThread {
    const excluded = this.options.isExcluded(row);
    return {
      threadId: row.threadId,
      harnessId: row.harnessId,
      title: (row.title ?? "").slice(0, MAX_PERSISTED_TITLE_CODE_UNITS),
      cwd: row.cwd ?? "",
      excluded,
      topLevel: this.#baseline?.parents.topLevel(row.threadId) ?? "unknown",
      // §13: `running` means watched and running. An excluded conversation is not watched, even while it runs, and
      // this must hold in the moment after the exclusion is saved and before the read queue drops it from the candidates.
      running: running && !excluded,
      lastActiveAt: timestamp(row.updatedAt) ?? fallbackActiveAt,
    };
  }

  #watchList(candidates: WatchingThread[], list: WatchList): WatchingThread[] {
    const threads = new Map(candidates.map((thread) => [thread.threadId, thread]));
    const pinned = new Set(list.pinned);
    const cutoff = this.options.clock.now() - RECENT_THREADS_WINDOW_MS;
    for (const [threadId, { row, seenAt }] of this.#recent) {
      if (threads.has(threadId)) continue;
      const thread = this.#thread(row, false, seenAt);
      if (pinned.has(threadId)) {
        threads.set(threadId, thread);
      } else if (
        // Idle conversations only count while the monitor is actually scanning; top-level ones always, children
        // only when child relay is on, and "unknown" until the parent table has coverage.
        this.#enabled && this.#isReady() && (thread.lastActiveAt ?? seenAt) >= cutoff
        && (thread.topLevel !== false || list.relayChildren)
      ) {
        threads.set(threadId, thread);
      }
    }
    // An excluded conversation the monitor has no row for still has to be on the list, or it could not be restored. W11:
    // it carries the title, agent and folder `thread/read` gave once it has been read, and empty ones until then.
    for (const threadId of pinned) {
      if (threads.has(threadId)) continue;
      const read = this.#excludedInfo.get(threadId);
      threads.set(threadId, {
        threadId, harnessId: read?.harnessId ?? "", title: read?.title ?? "", cwd: read?.cwd ?? "",
        excluded: true, topLevel: "unknown", running: false,
      });
    }
    const ordered = [...threads.values()]
      .sort((a, b) => Number(b.running) - Number(a.running)
        || (b.lastActiveAt ?? -Infinity) - (a.lastActiveAt ?? -Infinity)
        || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0));
    if (ordered.length <= MAX_WATCHED_THREADS) return ordered;
    // W11 round 2 (§13). Over the limit, what goes first is not what shows last. An excluded conversation the scan never
    // listed has no activity time, so it sorts last, and cutting the list as it shows used to drop exactly the
    // conversations the user had set not to relay. So the rows to keep are chosen by what the list gives up last, and
    // then shown in the order above. The sort is stable: inside one kind the rows that show first are the ones kept.
    const kept = new Set([...ordered].sort((a, b) => keepRank(a) - keepRank(b)).slice(0, MAX_WATCHED_THREADS));
    return ordered.filter((thread) => kept.has(thread));
  }

  #isReady(): boolean {
    return this.#baseline !== undefined && this.#isCurrent(this.#baseline);
  }

  #remember(row: ListedThread): void {
    // Re-insert so the Map's front is always the row listed longest ago.
    this.#recent.delete(row.threadId);
    this.#recent.set(row.threadId, { row: directoryMetadata(row), seenAt: this.options.clock.now() });
    if (this.#recent.size > MAX_RECENT_ROWS) this.#recent.delete(this.#recent.keys().next().value!);
  }

  hasRunningThreads(): boolean {
    return [...this.#candidates.values()].some(({ row, running }) =>
      running !== undefined && !this.options.isExcluded(row));
  }

  parentOf(threadId: string, generation: string): string | undefined {
    const host = this.#baseline;
    return host?.generation === generation && this.#isCurrent(host) ? host.parents.parentOf(threadId) : undefined;
  }

  /**
   * §6.11, the read made at hand-over: the orchestrator lists a baton's children once and the table takes the result,
   * so a child delegated since the last sweep is in the table when the package and the note are made. A result read
   * under another host run is dropped, since that run's relations are gone with its baseline.
   */
  mergeChildren(parentId: string, rows: readonly ListedThread[], hostGeneration: string): void {
    const host = this.#baseline;
    if (!host || host.generation !== hostGeneration || !this.#isCurrent(host)) return;
    host.parents.merge(parentId, rows);
  }

  /**
   * §6.11. The direct children of the given conversations, from the relation table the sweeps and rechecks already
   * filled (no request is made here), except the threads in `except`. They are merged, each thread once, most recently
   * active first, at most MAX_PACKAGE_CHILDREN. "Waiting" comes from the activity summary, "running" from it or from
   * the listing row, everything else is idle.
   */
  childrenOf(parentIds: readonly string[], except: ReadonlySet<string> = new Set()): PackageChild[] {
    const host = this.#baseline;
    if (!host || !this.#isCurrent(host)) return [];
    const seen = new Set<string>();
    return host.parents.childrenOf(new Set(parentIds))
      .filter(({ threadId }) => !except.has(threadId) && !seen.has(threadId) && seen.add(threadId))
      .map(({ threadId: id, row }) => ({ id, row, at: timestamp(row.updatedAt) ?? -Infinity }))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, MAX_PACKAGE_CHILDREN)
      .map(({ id, row }): PackageChild => {
        const live = this.#activityStates.get(id);
        const state = live === "waiting" ? "waiting"
          : live === "running" || row.status === "running" || row.status === "creating" ? "running" : "idle";
        return { threadId: id, harnessId: row.harnessId, state, ...(row.title !== undefined && { title: row.title }) };
      });
  }

  absentFromSweeps(threadId: string, generation: string): boolean {
    const host = this.#baseline;
    return host?.generation === generation && host.catalogs.length === 2 && host.catalogs.every(ids => !ids.has(threadId));
  }

  /** Return the monitor's already-known top-level status without scanning. */
  knownTopLevel(threadId: string, hostGeneration?: string): boolean | "unknown" {
    const host = this.#baseline;
    if (!this.#enabled || !host || !this.#isCurrent(host)) return "unknown";
    if (hostGeneration !== undefined && host.generation !== hostGeneration) return "unknown";
    return host.parents.topLevel(threadId);
  }

  /** Return known top-level status immediately, or join a background parent check until resolved. */
  async resolveTopLevel(threadId: string, hostGeneration?: string): Promise<boolean | "unknown"> {
    const known = this.knownTopLevel(threadId, hostGeneration);
    if (known !== "unknown") return known;
    if (!this.#enabled) return "unknown";
    if (this.#polls && (!this.#baseline || !this.#isCurrent(this.#baseline)
      || (hostGeneration !== undefined && this.#baseline.generation !== hostGeneration))) {
      await this.#ensureConnection(this.#polls).catch(() => undefined);
    }
    const host = this.#baseline;
    if (!this.#enabled || !host || !this.#isCurrent(host)) return "unknown";
    if (hostGeneration !== undefined && host.generation !== hostGeneration) return "unknown";
    const afterConnect = host.parents.topLevel(threadId);
    if (afterConnect !== "unknown") return afterConnect;
    const recheck = this.#recheck ??= this.#recheckCatalog(host);
    return await new Promise<boolean | "unknown">((resolve) => {
      let settled = false;
      const finish = (value: boolean | "unknown") => {
        if (settled) return;
        settled = true;
        host.parentWaiters.delete(check);
        resolve(value);
      };
      const check = () => {
        if (!this.#enabled || !this.#isCurrent(host)) {
          finish("unknown");
          return;
        }
        const status = host.parents.topLevel(threadId);
        if (status !== "unknown") finish(status);
      };
      host.parentWaiters.add(check);
      void recheck.then(() => {
        finish(this.#enabled && this.#isCurrent(host) ? host.parents.topLevel(threadId) : "unknown");
      });
      check();
    });
  }

  /** W6 calls this after routing a failure, just before ordinary classification (§6.1, §9.6). */
  async recheckParents(threadId: string): Promise<boolean | "unknown"> {
    const host = this.#baseline;
    if (!this.#enabled || !host || !this.#isCurrent(host)) return "unknown";
    this.#recheck ??= this.#recheckCatalog(host);
    return await this.#recheck && this.#isCurrent(host) ? host.parents.topLevel(threadId) : "unknown";
  }

  /** Re-run recent discovery after a previously uncached folder path resolves. */
  refreshDiscovery(): void {
    if (this.#enabled && this.#ready) this.#polls?.recent.kick();
  }

  /** Supply W6's priority-1 result so even a baton outside the ordinary watch set can wait. */
  observeBatonResult(baton: WatchedTurn, view: ThreadResultView): void {
    const host = this.#baseline;
    if (!host || !this.#isCurrent(host) || view.threadId !== baton.threadId) return;
    if (view.turn?.turnId === baton.turnId) this.#rememberTurn(host, baton.threadId, baton.turnId);
    const wait = this.#getWait(baton);
    wait.question = view.pendingQuestions.some((question) => question.turnId === baton.turnId);
    wait.latestRunning = view.turn?.turnId === baton.turnId && view.turn.status === "running" && view.status === "running";
    this.#checkWaiting();
  }

  #isCurrent(host: HostBaseline): boolean {
    return this.#ready && this.#baseline === host;
  }

  #resetBaseline(generation: string | undefined): void {
    this.#resetOrdinary(generation);
    // The remembered rows belong to one host run. Turning monitoring off and on keeps them, a new host run does not.
    this.#recent.clear();
    this.#pending.clear();
    this.#waiting.clear();
    this.#activityPriority.clear();
    this.#activityWaiting.clear();
    this.#activityStates.clear();
    this.#activityAt = undefined;
    // W11. What was read about the excluded conversations belongs to one host run as well, and so does a failed read.
    this.#excludedInfo.clear();
    this.#excludedFailed.clear();
  }

  #resetOrdinary(generation: string | undefined): void {
    const previous = this.#baseline;
    this.#cancelReadTimer?.();
    this.#cancelReadTimer = undefined;
    this.#baseline = generation === undefined ? undefined : {
      generation, startedAt: this.options.clock.now(), lastTurns: new Map(), parents: new ParentTracker(), parentWaiters: new Set(),
      catalogs: previous?.generation === generation ? previous.catalogs : [],
    };
    this.#candidates.clear();
    this.#unreadable.clear();
    this.#boundary = undefined;
    this.#recheck = undefined;
    this.#lastScanAt = 0;
    this.#lastSweepAt = 0;
    this.#atCapacity = false;
    this.#notifyParents(previous);
  }

  #notifyParents(host: HostBaseline | undefined): void {
    if (!host || host.parentWaiters.size === 0) return;
    for (const waiter of [...host.parentWaiters]) waiter();
  }

  #ensureConnection(lifecycle: object): Promise<void> {
    if (!this.#connecting) {
      const pending = this.#refreshConnection(lifecycle).finally(() => {
        if (this.#connecting === pending) this.#connecting = undefined;
      });
      this.#connecting = pending;
    }
    return this.#connecting;
  }

  async #refreshConnection(lifecycle: object): Promise<void> {
    // W11. A list of excluded conversations also needs the connection with the switch off: to read them, and to see the
    // host restart, which is when what was read is dropped.
    if (!this.#enabled && !this.options.currentBatons?.().length && this.#excluded.size === 0) return;
    const connection = await this.options.scheduler.read(ReadPriority.Recent, () =>
      this.#polls === lifecycle ? this.options.api.getConnection() : undefined);
    if (!connection || this.#polls !== lifecycle) return;
    if (connection.health !== "ok") {
      this.#markUnavailable();
      return;
    }
    const wasReady = this.#ready;
    const changed = this.#baseline?.generation !== connection.host.hostGeneration;
    if (changed) {
      this.#resetBaseline(connection.host.hostGeneration);
    } else {
      this.#expireUnavailableCandidates();
    }
    this.#ready = true;
    this.#unavailableSince = undefined;
    if (changed || !wasReady) {
      this.#polls.recent.kick();
      this.#polls.sweep.kick();
      this.#polls.activity.kick();
      this.#queueReads();
      this.#startExcludedLoad();
    }
  }

  #markUnavailable(): void {
    if (!this.#ready) return;
    this.#ready = false;
    this.#unavailableSince = this.options.clock.now();
    this.#activityAt = undefined;
    for (const wait of this.#waiting.values()) {
      wait.question = false;
      wait.latestRunning = false;
      delete wait.since;
    }
    this.#notifyParents(this.#baseline);
  }

  #expireUnavailableCandidates(): void {
    if (this.#unavailableSince === undefined) return;
    const now = this.options.clock.now();
    for (const entry of this.#candidates.values()) {
      if (now - (entry.failedSince ?? this.#unavailableSince) >= THREAD_READ_LOST_AFTER_MS) this.#forgetUnreadable(entry);
    }
  }

  #read<T>(host: HostBaseline, priority: ReadPriority, request: () => Promise<T>): Promise<T> {
    return this.options.scheduler.read(priority, async () => {
      await this.#verifyHost(host);
      try {
        const result = await request();
        await this.#verifyHost(host);
        return result;
      } catch (error) {
        this.#polls?.connection.kick();
        throw error;
      }
    });
  }

  async #verifyHost(host: HostBaseline): Promise<void> {
    if (!this.#isCurrent(host)) throw new StaleHostError();
    const connection = await this.options.api.getConnection();
    if (!this.#isCurrent(host)) throw new StaleHostError();
    if (connection.health === "ok" && connection.host.hostGeneration === host.generation) return;
    this.#markUnavailable();
    this.#polls?.connection.kick();
    throw new StaleHostError();
  }

  async #scanRecent(): Promise<void> {
    const host = this.#baseline;
    if (!this.#enabled || !host || !this.#isCurrent(host)) return;
    const boundary = this.#boundary;
    const checks: { entry: Discovery; previous: string | undefined }[] = [];
    let newest = boundary;
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let pageIndex = 0; pageIndex < MAX_RECENT_SCAN_PAGES; pageIndex++) {
      const query: ThreadListQuery = { sort: "updated-desc", limit: RECENT_SCAN_PAGE_SIZE, ...(cursor === null ? {} : { cursor }) };
      const page = await this.#read(host, ReadPriority.Recent, () => this.options.api.listThreads(query));
      if (!this.#isCurrent(host)) return;
      let oldest: number | undefined;
      for (const row of page.threads) {
        const updated = timestamp(row.updatedAt);
        if (updated !== undefined) {
          oldest = Math.min(oldest ?? updated, updated);
          newest = Math.max(newest ?? updated, updated);
        }
        if (seen.has(row.threadId)) continue;
        seen.add(row.threadId);
        this.#listed(host, row.threadId);
        this.#remember(row);
        this.#discover(row);
        if (checks.length >= MAX_RECENT_RESULT_CHECKS || row.status === "running" || row.status === "creating"
          || updated === undefined || updated <= (boundary ?? host.startedAt)) continue;
        const previous = host.lastTurns.get(row.threadId);
        const createdAt = timestamp(row.createdAt);
        if (previous === undefined && !(createdAt !== undefined && createdAt > host.startedAt)) continue;
        const firstSeenAt = this.#candidates.get(row.threadId)?.firstSeenAt ?? this.options.clock.now();
        checks.push({ entry: { row: directoryMetadata(row), firstSeenAt }, previous });
      }
      this.#queueReads();
      cursor = page.nextCursor;
      if (cursor === null || boundary === undefined || (oldest !== undefined && oldest < boundary)) break;
    }
    await Promise.all(checks.map(({ entry, previous }) => this.#lookback(host, entry, previous)));
    if (!this.#isCurrent(host)) return;
    this.#boundary = newest;
    this.#lastScanAt = this.options.clock.now();
    // W11. The first scan of a host run is what the reading of excluded conversations waits for, and a later one may
    // have pushed an old row out of the monitor's memory.
    this.#startExcludedLoad();
  }

  #rememberTurn(host: HostBaseline, threadId: string, turnId: string): void {
    if (!validThreadId(threadId) || !validId(turnId)) return;
    host.lastTurns.delete(threadId);
    host.lastTurns.set(threadId, turnId);
    if (host.lastTurns.size > MAX_WATCHED_THREADS) host.lastTurns.delete(host.lastTurns.keys().next().value!);
  }

  async #checkRecentResult(host: HostBaseline, entry: Discovery, previous: string | undefined): Promise<void> {
    const id = entry.row.threadId;
    const result = await this.#read(host, ReadPriority.Recent, () => this.options.api.readThreadResult(id));
    if (!this.#isCurrent(host) || result.threadId !== id) return;
    const turn = result.turn;
    if (!turn?.turnId || turn.turnId === previous || result.status !== turn.status || turn.status === "running") return;
    const running = { threadId: id, turnId: turn.turnId, hostGeneration: host.generation, observedAt: this.options.clock.now() };
    if (turn.status === "failed") {
      this.#captureFailure(host, entry, running, result);
    } else if (turn.status === "completed" && result.harnessId === "antigravity") {
      const message = await this.#completedQuotaReply(host, result, turn.turnId, ReadPriority.Recent);
      if (!this.#isCurrent(host)) return;
      if (message !== undefined) this.#captureFailure(host, entry, running, result, "completed", message);
    }
    this.#rememberTurn(host, id, turn.turnId);
  }

  #listed(host: HostBaseline, threadId: string): void {
    // A fresh directory sighting supersedes an older absence, even during pagination.
    host.catalogs.at(-1)?.add(threadId);
    host.sweeping?.add(threadId);
  }

  async #catalog(host: HostBaseline, priority: ReadPriority, ids: Set<string>, deadline = Infinity): Promise<void> {
    const discover = priority === ReadPriority.Sweep;
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const query: ThreadListQuery = { sort: "created-desc", limit: CATALOG_SWEEP_PAGE_SIZE, ...(cursor === null ? {} : { cursor }) };
      const page = await this.#read(host, priority, () => {
        this.#requireRecheckTime(deadline);
        return this.options.api.listThreads(query);
      });
      if (!this.#isCurrent(host)) throw new StaleHostError();
      for (const row of page.threads) {
        this.#listed(host, row.threadId);
        ids.add(row.threadId);
        if (discover) this.#discover(row);
      }
      if (discover) this.#queueReads();
      cursor = page.nextCursor;
      if (cursor !== null) {
        if (cursors.has(cursor)) throw new Error("Repeated catalog cursor");
        cursors.add(cursor);
      }
    } while (cursor !== null);
  }

  async #sweep(): Promise<void> {
    const host = this.#baseline;
    if (!this.#enabled || !host || !this.#isCurrent(host)) return;
    const ids = host.sweeping = new Set<string>();
    try {
      await this.#catalog(host, ReadPriority.Sweep, ids);
      if (!this.#isCurrent(host)) return;
      if (host.catalogs.length === 2) host.catalogs.shift();
      host.catalogs.push(ids);
    } finally {
      delete host.sweeping;
    }
    const complete = await host.parents.sweep(ids, (parentId, query) => {
      this.#notifyParents(host);
      return this.#read(host, ReadPriority.Sweep, () => this.options.api.listChildren(parentId, query));
    });
    this.#notifyParents(host);
    if (complete && this.#isCurrent(host)) this.#lastSweepAt = this.options.clock.now();
  }

  async #recheckCatalog(host: HostBaseline): Promise<boolean> {
    const deadline = this.options.clock.now() + PARENT_RECHECK_TIMEOUT_MS;
    const run = guard("monitorParents", async () => {
      const ids = new Set<string>();
      await this.#catalog(host, ReadPriority.Parents, ids, deadline);
      const complete = await host.parents.recheck(ids, (parentId, query) => {
        this.#notifyParents(host);
        return this.#read(host, ReadPriority.Parents, () => {
          this.#requireRecheckTime(deadline);
          return this.options.api.listChildren(parentId, query);
        });
      });
      this.#notifyParents(host);
      return complete && this.options.clock.now() < deadline;
    }, { log: this.#log });
    try {
      return (await run()) ?? false;
    } finally {
      if (this.#baseline === host) this.#recheck = undefined;
    }
  }

  #requireRecheckTime(deadline: number): void {
    if (this.options.clock.now() >= deadline) throw new Error("Parent recheck deadline reached");
  }

  #discover(row: ListedThread): void {
    const metadata = directoryMetadata(row);
    const existing = this.#candidates.get(row.threadId);
    if (existing) {
      existing.row = { ...existing.row, ...metadata };
      return;
    }
    const lastUnreadable = this.#unreadable.get(row.threadId);
    if (row.status === "running" && lastUnreadable !== undefined && (timestamp(row.updatedAt) ?? -Infinity) <= lastUnreadable) return;
    this.#unreadable.delete(row.threadId);
    if (row.status !== "running" || this.options.isExcluded(row)) return;
    if (this.#candidates.size >= MAX_WATCHED_THREADS) {
      this.#atCapacity = true;
      return;
    }
    const now = this.options.clock.now();
    this.#candidates.set(row.threadId, {
      row: metadata,
      firstSeenAt: now,
      nextReadAt: now,
      reading: false,
    });
  }

  #queueReads(): void {
    this.#cancelReadTimer?.();
    this.#cancelReadTimer = undefined;
    const host = this.#baseline;
    if (!this.#enabled || !host) return;
    if (!this.#isCurrent(host)) {
      this.#expireUnavailableCandidates();
      return;
    }
    const now = this.options.clock.now();
    const due: Candidate[] = [];
    let next = Infinity;
    for (const [id, entry] of this.#candidates) {
      if (this.options.isExcluded(entry.row)) {
        this.#candidates.delete(id);
      } else if (!entry.reading && entry.nextReadAt <= now) {
        due.push(entry);
      } else if (!entry.reading) {
        next = Math.min(next, entry.nextReadAt);
      }
    }
    due.sort((a, b) => Number(this.#activityPriority.has(b.row.threadId)) - Number(this.#activityPriority.has(a.row.threadId)));
    for (const entry of due) {
      entry.reading = true;
      entry.nextReadAt = now + WATCHED_THREAD_READ_INTERVAL_MS;
      void this.#confirm(host, entry).then(() => {
        entry.reading = false;
        if (this.#isCurrent(host)) void this.#queueReadsTimer();
      });
    }
    if (Number.isFinite(next)) {
      this.#cancelReadTimer = this.options.clock.setTimeout(() => { void this.#queueReadsTimer(); }, next - now);
    }
    if (this.#candidates.size < MAX_WATCHED_THREADS) this.#atCapacity = false;
  }

  async #confirmThread(host: HostBaseline, entry: Candidate): Promise<void> {
    const id = entry.row.threadId;
    try {
      const result = await this.#read(host, ReadPriority.Watched, () => this.options.api.readThreadResult(id));
      if (!this.#isCurrent(host) || this.#candidates.get(id) !== entry) return;
      if (result.threadId !== id) throw new Error("Mismatched thread result");
      if (result.cwd !== undefined) entry.row.cwd = result.cwd;
      if (result.title !== undefined) entry.row.title = result.title.slice(0, MAX_PERSISTED_TITLE_CODE_UNITS);
      if (this.options.isExcluded(entry.row)) {
        this.#candidates.delete(id);
        return;
      }
      const turn = result.turn;
      if (turn?.turnId && turn.turnId !== entry.running?.turnId) delete entry.running;
      // A first terminal read of an old thread is a reference for its next turn, never a failure trigger.
      if (turn?.turnId && turn.status === result.status && turn.status !== "running" && !host.lastTurns.has(id)
        && (timestamp(entry.row.createdAt) ?? -Infinity) <= host.startedAt) this.#rememberTurn(host, id, turn.turnId);
      if (turn?.turnId && turn.status === "running" && result.status === "running") {
        delete entry.failedSince;
        this.#rememberTurn(host, id, turn.turnId);
        entry.running ??= { threadId: id, turnId: turn.turnId, hostGeneration: host.generation, observedAt: this.options.clock.now() };
        return;
      }
      if (turn?.turnId && turn.status === "failed" && result.status === "failed") {
        this.#candidates.delete(id);
        if (entry.running?.turnId === turn.turnId) {
          this.#captureFailure(host, entry, entry.running, result);
        }
      } else if (turn?.turnId && turn.status === "completed" && result.status === "completed") {
        const running = entry.running;
        if (result.harnessId === "antigravity" && running?.turnId === turn.turnId) {
          const message = await this.#completedQuotaReply(host, result, turn.turnId, ReadPriority.Watched);
          if (!this.#isCurrent(host) || this.#candidates.get(id) !== entry) return;
          this.#candidates.delete(id);
          if (message !== undefined) {
            this.#captureFailure(host, entry, running, result, "completed", message);
          }
        } else {
          this.#candidates.delete(id);
        }
      } else if (result.status === "completed" || result.status === "interrupted" ||
        turn?.status === "completed" || turn?.status === "interrupted") {
        this.#candidates.delete(id);
      } else {
        delete entry.failedSince;
      }
    } catch (error) {
      if (!this.#isCurrent(host) || error instanceof StaleHostError || error instanceof SchedulerQueueError) return;
      const now = this.options.clock.now();
      entry.failedSince ??= now;
      if (now - entry.failedSince >= THREAD_READ_LOST_AFTER_MS) this.#forgetUnreadable(entry);
      throw error;
    }
  }

  /** W11. The next excluded id that nothing has told the monitor about: no row, no answer yet, and no failed read. */
  #nextExcluded(): string | undefined {
    for (const id of this.#excluded) {
      if (!this.#excludedInfo.has(id) && !this.#excludedFailed.has(id) && !this.#recent.has(id) && !this.#candidates.has(id)) return id;
    }
    return undefined;
  }

  #startExcludedLoad(): void {
    void this.#loadExcluded();
  }

  /**
   * W11. Reads the excluded conversations nothing is known about, one at a time: a burst of up to 200 requests would sit
   * ahead of the parent rechecks that share level four. A trigger that comes while it runs does nothing; the loop looks
   * at the list again after every read, so it picks up what that trigger would have started.
   */
  async #loadExcludedInfo(): Promise<void> {
    if (this.#loadingExcluded) return;
    this.#loadingExcluded = true;
    try {
      for (;;) {
        const host = this.#baseline;
        // With the switch on, the first scan of this host run comes first: it lists many of these conversations, and one
        // it lists is not read. With the switch off nothing scans, so there is nothing to wait for.
        if (!host || !this.#isCurrent(host) || (this.#enabled && this.#lastScanAt === 0)) return;
        const id = this.#nextExcluded();
        if (id === undefined) return;
        await this.#readExcluded(host, id);
      }
    } finally {
      this.#loadingExcluded = false;
    }
  }

  async #readExcludedInfo(host: HostBaseline, id: string): Promise<void> {
    try {
      const result = await this.#read(host, ReadPriority.Parents, () => this.options.api.readThreadResult(id));
      if (!this.#isCurrent(host)) return;
      if (result.threadId !== id) throw new Error("Mismatched thread result");
      // Display only: nothing here reaches `#candidates`, `#pending` or the failure sink, whatever state the thread is in.
      if (this.#excluded.has(id)) {
        this.#excludedInfo.set(id, {
          harnessId: result.harnessId.length <= MAX_PERSISTED_ID_CHARS ? result.harnessId : "",
          title: (result.title ?? "").slice(0, MAX_PERSISTED_TITLE_CODE_UNITS),
          cwd: result.cwd !== undefined && Buffer.byteLength(result.cwd) <= MAX_PERSISTED_CWD_BYTES ? result.cwd : "",
        });
      }
    } catch (error) {
      // A host run that ended says nothing about this conversation. The loop stops, and the next run's starts over.
      if (!this.#isCurrent(host) || error instanceof StaleHostError) return;
      this.#excludedFailed.add(id);
      throw error;
    }
  }

  async #completedQuotaReply(host: HostBaseline, result: ThreadResultView, turnId: string, priority: ReadPriority): Promise<string | undefined> {
    let message = result.result.availability === "available" ? result.result.text : undefined;
    if (!message?.trim()) {
      const id = result.threadId;
      const messages = await this.#read(host, priority, () => this.options.api.readThreadMessages(id));
      if (messages.threadId !== id) throw new Error("Mismatched thread messages");
      message = lastTurnReply(messages, turnId);
    }
    if (message !== undefined && Buffer.byteLength(message) <= MAX_PROGRESS_BYTES &&
      isFailureEvidence({ harnessId: result.harnessId, turnStatus: "completed", message })) return message;
  }

  #forgetUnreadable(entry: Candidate): void {
    const { threadId, updatedAt } = entry.row;
    this.#candidates.delete(threadId);
    if (this.#unreadable.size >= MAX_WATCHED_THREADS) this.#unreadable.delete(this.#unreadable.keys().next().value!);
    this.#unreadable.set(threadId, timestamp(updatedAt) ?? -Infinity);
  }

  #captureFailure(
    host: HostBaseline,
    entry: Discovery,
    running: RunningEvidence,
    result: ThreadResultView,
    turnStatus: "failed" | "completed" = "failed",
    message = result.result.availability === "unavailable" ? result.result.message : undefined,
  ): void {
    const { threadId, turnId } = running;
    const key = JSON.stringify([threadId, turnId]);
    const now = this.options.clock.now();
    if (this.#pending.has(key) || this.options.sink.isHandled(threadId, turnId)) return;
    if (this.#pending.size >= MAX_PENDING_FAILURES) {
      this.#pending.delete(this.#pending.keys().next().value!);
    }
    const title = result.title ?? entry.row.title;
    const cwd = result.cwd ?? entry.row.cwd;
    const createdAt = timestamp(entry.row.createdAt);
    const updatedAt = timestamp(entry.row.updatedAt);
    const pending: PendingFailure = {
      observation: {
        source: "ordinary",
        evidence: {
          threadId, turnId, harnessId: result.harnessId, turnStatus, hostGeneration: host.generation,
          ...(message !== undefined && Buffer.byteLength(message) <= MAX_PROGRESS_BYTES && { message }),
        },
        running,
        observedAt: now,
        firstSeenAt: entry.firstSeenAt,
        ...(createdAt !== undefined && { createdAt }),
        ...(updatedAt !== undefined && { updatedAt }),
        ...(title !== undefined && { title: title.slice(0, MAX_PERSISTED_TITLE_CODE_UNITS) }),
        ...(cwd !== undefined && { cwd }),
        topLevel: host.parents.topLevel(threadId),
        progress: captureProgress(result.progress, turnId),
      },
      expiresAt: now + PENDING_FAILURE_TTL_MS,
      reporting: false,
    };
    this.#pending.set(key, pending);
    this.#report(pending);
  }

  #pollFailures(): void {
    const now = this.options.clock.now();
    for (const [key, pending] of this.#pending) {
      if (this.#baseline?.generation !== pending.observation.evidence.hostGeneration) {
        this.#pending.delete(key);
      } else if (now >= pending.expiresAt) {
        this.#pending.delete(key);
        const { threadId, turnId } = pending.observation.evidence;
        if (!this.options.sink.isHandled(threadId, turnId)) void this.#expire(pending);
      } else {
        this.#report(pending);
      }
    }
  }

  #report(pending: PendingFailure): void {
    if (pending.reporting) return;
    pending.reporting = true;
    void this.#deliver(pending).then(() => { pending.reporting = false; });
  }

  async #readActivity(): Promise<void> {
    const host = this.#baseline;
    if (!this.#enabled && !this.options.currentBatons?.().length) return;
    if (!host || !this.#isCurrent(host)) return;
    try {
      const value = await this.options.activity.read();
      if (!this.#isCurrent(host)) return;
      this.#activityPriority = new Set([
        ...value.sessions.filter(({ state }) => state === "running" || state === "waiting" || state === "failed").map(({ threadId }) => threadId),
        ...value.notifications.filter(({ kind }) => kind === "failed").map(({ threadId }) => threadId),
      ]);
      this.#activityWaiting = new Set(value.notifications
        .filter(({ kind }) => kind === "approval" || kind === "question").map(({ threadId }) => threadId));
      this.#activityStates = new Map(value.sessions.map(({ threadId, state }) => [threadId, state]));
      this.#activityAt = this.options.clock.now();
      this.#checkWaiting();
    } catch (error) {
      if (this.#isCurrent(host)) {
        this.#activityPriority.clear();
        this.#activityWaiting.clear();
        this.#activityStates.clear();
        this.#activityAt = undefined;
        this.#checkWaiting();
      }
      throw error;
    }
  }

  #getWait(baton: WatchedTurn): BatonWait {
    const existing = this.#waiting.get(baton.threadId);
    if (existing?.turnId === baton.turnId) return existing;
    const wait = { ...baton, question: false, latestRunning: false, reported: false };
    this.#waiting.set(baton.threadId, wait);
    return wait;
  }

  #checkWaiting(): void {
    const batons = this.options.currentBatons?.() ?? [];
    const current = new Set(batons.map(({ threadId }) => threadId));
    for (const id of this.#waiting.keys()) {
      if (!current.has(id)) this.#waiting.delete(id);
    }
    const now = this.options.clock.now();
    const activityFresh = this.#activityAt !== undefined && now - this.#activityAt <= 2 * ACTIVITY_POLL_INTERVAL_MS;
    for (const baton of batons) {
      const wait = this.#getWait(baton);
      if (!wait.question && !(wait.latestRunning && activityFresh && this.#activityWaiting.has(baton.threadId))) {
        delete wait.since;
        continue;
      }
      wait.since ??= now;
      if (!wait.reported && now - wait.since > WAITING_NOTIFICATION_AFTER_MS) {
        wait.reported = true;
        void this.#reportWaiting(baton);
      }
    }
  }
}
