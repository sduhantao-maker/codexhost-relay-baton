import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { prunePins } from "../core/chain.js";
import { isConversationExcluded } from "../core/exclusion.js";
import { environmentLanguage } from "../core/language.js";
import {
  DEFAULT_GRACE_MS, DEFAULT_MAX_HOPS, DRY_RUN_TTL_MS, GAP_CHECK_INTERVAL_MS, HEALTH_POLL_INTERVAL_MS,
  HOST_CREDENTIALS_RETRY_MS, HOST_READ_TIMEOUT_MS, KEEP_AWAKE_RELEASE_DELAY_MS, MAX_DRY_RUN_JOBS,
  MAX_WATCHED_THREADS, RECENT_SCAN_INTERVAL_MS, RPC_HANDLER_TIMEOUT_MS,
} from "../core/limits.js";
import { isTerminal } from "../core/machine.js";
import type { PersistedState, Settings } from "../core/model.js";
import type { PackageLanguage } from "../core/package.js";
import { defaultModelsOf } from "../core/chain.js";
import { getPool } from "../core/pools.js";
import type {
  Clock, FailureObservation, HostApi, HostConnection, HostLogReader, KeepAwake,
  Notifier, StateStore, ThreadListPage, ThreadResultView, WorkspaceProbe,
} from "../core/ports.js";
import { maskSecrets } from "../core/redact.js";
import type { Health, RpcReturns } from "../core/rpc.js";
import type { BackendContext } from "../host/types.js";
import { createCredentialsReader } from "../node/credentials.js";
import { createHostApi } from "../node/external-api.js";
import { guard, registerProcessGuards } from "../node/guard.js";
import { createHostLogReader } from "../node/host-log.js";
import { createKeepAwake } from "../node/keep-awake.js";
import { createLinksStore, type LinksStore } from "../node/links-store.js";
import { createNotifier, type NotifierOptions } from "../node/notify.js";
import { createStore, StoreError } from "../node/store.js";
import { createUiLanguageStore, type UiLanguageStore } from "../node/ui-language-store.js";
import { createWorkspaceProbe } from "../node/workspace.js";
import { BalanceWatch, withBalance } from "./balance.js";
import { createBackendLog, repeat, TimeoutError, withTimeout, WorkspaceResolver, type BackendLog } from "./background.js";
import { createHarnessCatalog } from "./catalog.js";
import { ChildWatch } from "./child-watch.js";
import { watchGaps, type Gap } from "./gap.js";
import { HostHandoff } from "./host-handoff.js";
import { LinkService } from "./link-service.js";
import { HandoverNotice } from "./handover-notice.js";
import { Monitor } from "./monitor.js";
import { ParentRelay } from "./parent-relay.js";
import { Orchestrator } from "./orchestrator.js";
import { ThreadRoles } from "./thread-roles.js";
import { fitState } from "./persistence.js";
import {
  parseSettings, registerRpc, rpcError, RpcFailure, SETTINGS_REVISION_FIELD, settingsForStorage, summarizeRun,
  withoutRetiredSettings,
} from "./rpc.js";
import { ReadPriority, Scheduler } from "./scheduler.js";

export interface BackendOptions {
  clock?: Clock;
  api?: HostApi;
  store?: StateStore;
  linksStore?: LinksStore;
  uiLanguageStore?: UiLanguageStore;
  workspace?: WorkspaceProbe;
  hostLog?: HostLogReader;
  notifier?: Notifier;
  /** W28: how the backend's own notifier reaches the system, when none is passed. */
  notifications?: Omit<NotifierOptions, "language">;
  keepAwake?: KeepAwake;
  homeDir?: string;
  registerGuards?: boolean;
  /** A test's fixed language: it comes before what an interface reports and before the environment. */
  language?: PackageLanguage;
  /** W21 (D26). The backend's memory of conversations' own roles; a test passes one that forgets or one that records. */
  threadRoles?: ThreadRoles;
}

const wallClock: Clock = {
  now: Date.now,
  setTimeout(task, delay) {
    const timer = setTimeout(task, Math.min(Math.max(0, delay), 2_147_483_647));
    return () => clearTimeout(timer);
  },
};
const defaults: Settings = {
  enabled: false, defaultChainId: "default", chainByHarness: {}, chainByThread: {},
  excludeThreads: [], excludeFolders: [], graceMs: DEFAULT_GRACE_MS, maxHops: DEFAULT_MAX_HOPS,
  maxConcurrentStarts: 1, keepAwake: "watching", readHostLog: true, relayChildren: true, groupMembers: "relay",
  askBeforeRelay: false, accent: "ink", glass: true, threadLinksRevision: "",
};
const noConnection: HostConnection = { health: "noCredentials" };

function isPermanentStateError(error: unknown): boolean {
  return error instanceof StoreError && (error.code === "CORRUPT_FILE" || error.code === "NEWER_VERSION" || error.code === "STATE_FULL");
}

function inside(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

async function resolveExistingPath(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    const parent = path.dirname(directory);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) throw error;
    return path.join(await resolveExistingPath(parent), path.basename(directory));
  }
}

async function supportsDataDir(home: string, directory: string): Promise<boolean> {
  const root = path.join(home, ".codexhost");
  if (!path.isAbsolute(directory) || !inside(root, directory)) return false;
  try {
    return inside(await resolveExistingPath(root), await resolveExistingPath(path.resolve(directory)));
  } catch {
    return false;
  }
}

const isMissing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "THREAD_NOT_FOUND";

/** What the log keeps of a failed file operation: its code, or else the name of the error. Never its message. */
function errorCategoryOf(error: unknown): string {
  const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9._-]{1,64}$/u.test(code)
    ? code
    : error instanceof Error && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/u.test(error.name) ? error.name : "UNKNOWN";
}

type DryResult = NonNullable<Awaited<ReturnType<Orchestrator["buildDryRun"]>>>;
type DryJob = { expiresAt: number; cancelled: () => void; status: "running" | "failed" | "done"; result?: DryResult };

export function activate(ctx: BackendContext, options: BackendOptions = {}) {
  const clock = options.clock ?? wallClock;
  const homeDir = options.homeDir ?? homedir();
  const workspace = options.workspace ?? createWorkspaceProbe();
  const environment = environmentLanguage(process.env);
  // W28 (D31, §15): what an interface entry reported last. The file keeps it for the next start.
  let reported: PackageLanguage | undefined;
  /** Asked at every write, so that what is written follows the interface. */
  const language = (): PackageLanguage => options.language ?? reported ?? environment;
  const notifier = options.notifier ?? createNotifier({ ...options.notifications, language });
  const keepAwake = options.keepAwake ?? createKeepAwake();
  const hostLog = options.hostLog ?? createHostLogReader({ homeDir, clock });
  const store = options.store ?? createStore(ctx.dataDir);
  const uiLanguageStore = options.uiLanguageStore ?? createUiLanguageStore(ctx.dataDir);
  const scheduler = new Scheduler(clock);
  // W21 (D26, §10): what reads and list rows said of each conversation's own role. In memory only; a new host run starts over.
  const threadRoles = options.threadRoles ?? new ThreadRoles();
  let rolesGeneration: string | undefined;
  const workspaceResolver = new WorkspaceResolver(clock, workspace);
  const stopTimers: (() => void)[] = [];
  const settingsTimers = new Set<() => void>();
  const dryJobs = new Map<string, DryJob>();
  let logToFile: BackendLog | undefined;
  const log: BackendLog = (entry) => logToFile?.(entry);
  const rawApi = options.api ?? createHostApi({
    readCredentials: createCredentialsReader({ homeDir }),
    log: ({ route, elapsedMs, errorCategory }) => log({ taskName: `host:${route}`, elapsedMs, ...(errorCategory && { errorCategory }) }),
  });
  let phase: Health | undefined = "loading";
  let connection: HostConnection = noConnection;
  let probe: Promise<HostConnection> | undefined;
  let stopped = false;
  let heartbeatAt = 0;
  let settings = structuredClone(defaults);
  let pendingSettings: Settings | undefined;
  let settingsRevision = 0;
  let nextSettingsRevision = 0;
  let settingsWriteSeq = 0;
  let state: PersistedState = { version: 1, revision: 0, chains: [], runs: [], pools: {}, poolCounter: 0, handled: {}, incidents: [] };
  let writes = Promise.resolve();
  let settingsWrites = Promise.resolve();
  let awake = false;
  let cancelRelease: (() => void) | undefined;
  let cancelInitRetry: (() => void) | undefined;

  function transact<T>(task: () => Promise<T>): Promise<T> {
    const result = writes.then(task);
    writes = result.then(() => undefined, () => undefined);
    return result;
  }

  function transactSettings<T>(task: () => Promise<T>): Promise<T> {
    const result = settingsWrites.then(task);
    settingsWrites = result.then(() => undefined, () => undefined);
    return result;
  }

  const operational = () => !stopped && phase === undefined;
  const writable = () => !stopped && phase !== "faulted" && phase !== "stateUnreadable";

  function updateConnection(next: HostConnection): HostConnection {
    if (!operational()) return noConnection;
    if (next.health === "ok" && next.host.hostGeneration !== rolesGeneration) {
      rolesGeneration = next.host.hostGeneration;
      threadRoles.clear();
    }
    const changed = next.health !== connection.health || (next.health === "ok" && connection.health === "ok"
      && next.host.hostGeneration !== connection.host.hostGeneration);
    connection = next;
    if (changed) {
      orchestrator.stateChanged();
      if (connection.health === "ok") {
        catalog.refresh();
        void balance.refresh();
      }
    }
    return connection;
  }

  function getConnection(): Promise<HostConnection> {
    if (!operational()) return Promise.resolve(noConnection);
    probe ??= rawApi.getConnection().then(updateConnection, () => updateConnection({ health: "hostUnreachable" }))
      .finally(() => { probe = undefined; });
    return probe;
  }

  const directories = new Map<string, { cwdReal: string | undefined; at: number }>();
  const probes = new Map<string, Promise<void>>();
  function cacheRealPath(cwd: string | undefined): void {
    if (!cwd || settings.excludeFolders.length === 0) return;
    const now = clock.now();
    const cached = directories.get(cwd);
    if (cached && now >= cached.at && now - cached.at < RECENT_SCAN_INTERVAL_MS) return;
    if (probes.has(cwd)) return;
    const pending = workspaceResolver.resolve(cwd).then((resolved) => {
      const cwdReal = resolved.status === "ok" ? resolved.workspace?.cwdReal : undefined;
      const previous = directories.get(cwd);
      directories.delete(cwd);
      directories.set(cwd, { cwdReal, at: clock.now() });
      if (directories.size > 2 * MAX_WATCHED_THREADS) directories.delete(directories.keys().next().value!);
      if (cwdReal && !previous?.cwdReal && operational() && settings.enabled && !isConversationExcluded(settings, "", cwdReal)) {
        monitor.refreshDiscovery();
      }
    }).finally(() => { probes.delete(cwd); });
    probes.set(cwd, pending);
  }

  async function observeResult<T extends ThreadResultView>(threadId: string, read: () => Promise<T>): Promise<T> {
    const before = await getConnection();
    if (before.health !== "ok") throw new Error("Host connection is unavailable");
    const sameGeneration = (after: HostConnection) => after.health === "ok" && after.host.hostGeneration === before.host.hostGeneration;
    let raw: T;
    try {
      raw = await read();
    } catch (error) {
      if (!sameGeneration(await getConnection())) throw new Error("Host connection changed during read");
      if (isMissing(error)) links.noteMissing(threadId);
      throw error;
    }
    if (!sameGeneration(await getConnection())) throw new Error("Host connection changed during read");
    const view = {
      ...raw,
      ...(raw.title !== undefined && { title: maskSecrets(raw.title) }),
      progress: raw.progress.map((part) => ({ ...part, text: maskSecrets(part.text) })),
    };
    links.noteRead(view);
    threadRoles.note(view);
    cacheRealPath(view.cwd);
    return view;
  }
  function noteRoles(page: ThreadListPage): ThreadListPage {
    for (const row of page.threads) threadRoles.note(row);
    return page;
  }
  const api: HostApi = {
    getConnection,
    async listThreads(query) {
      const page = noteRoles(await rawApi.listThreads(query));
      for (const row of page.threads) if (row.status === "running") cacheRealPath(row.cwd);
      return { ...page, threads: page.threads.map((row) => row.title === undefined ? row : { ...row, title: maskSecrets(row.title) }) };
    },
    sendMailbox: (id, message) => rawApi.sendMailbox(id, message),
    async sendTurn(id, message, permit) {
      const result = await rawApi.sendTurn(id, message, permit);
      if (result.outcome === "failed" && result.errorCode === "CREDENTIALS_REJECTED") updateConnection({ health: "credentialsRejected" });
      return result;
    },
    watchThread: (id, notifyId, timeoutMs) => rawApi.watchThread(id, notifyId, timeoutMs),
    listChildren: async (id, query) => noteRoles(await rawApi.listChildren(id, query)),
    listFolderThreads: async (cwd, query) => noteRoles(await rawApi.listFolderThreads(cwd, query)),
    readThreadResult: (id) => observeResult(id, () => rawApi.readThreadResult(id)),
    readThreadMessages: (id, range) => observeResult(id, () => rawApi.readThreadMessages(id, range)),
    listHarnesses: () => rawApi.listHarnesses(),
    inspectHarness: (id, config) => rawApi.inspectHarness(id, config),
    readHarnessBalance: (id, config) => rawApi.readHarnessBalance(id, config),
    listGroupsForThread: (id) => rawApi.listGroupsForThread(id),
    rebindGroupMember: (request) => rawApi.rebindGroupMember(request),
    postGroupNotice: (roomId, content) => rawApi.postGroupNotice(roomId, content),
    linkHandoff: (request) => rawApi.linkHandoff(request),
    unlinkHandoff: (targetThreadId) => rawApi.unlinkHandoff(targetThreadId),
    readHandoffChain: (threadId) => rawApi.readHandoffChain(threadId),
    async startDelegation(request, permit) {
      const result = await rawApi.startDelegation(request, permit);
      if (result.outcome === "unclear" && (result.httpStatus === 401 || result.httpStatus === 403)) {
        updateConnection({ health: "credentialsRejected" });
      }
      return result;
    },
  };

  const catalog = createHarnessCatalog({
    clock, api, scheduler, describe: (id) => ctx.harnesses.describe(id), log,
    canRefresh: () => operational() && connection.health === "ok",
    generation: () => connection.health === "ok" ? connection.host.hostGeneration : undefined,
  });
  // W20 (D25, §9.2, §12.2): DeepSeek's balance, read every ten minutes and when one of its turns fails. A used-up balance marks the pool
  // `deepseek-harness`, a balance above 0 clears that mark again, both through the orchestrator's own pool writes.
  const balance: BalanceWatch = new BalanceWatch({
    clock, api, scheduler, log,
    generation: () => connection.health === "ok" ? connection.host.hostGeneration : undefined,
    canRead: () => operational() && connection.health === "ok",
    pool: (name) => getPool(state.pools, name),
    markPool: (name, failedAt) => orchestrator.markPoolSpent(name, failedAt),
    clearPool: (name) => orchestrator.clearPoolRecovered(name),
  });
  // §11.6: the hand-overs registered with the host follow the link list; the chain read is the review's question (§6.4).
  const hostHandoff = new HostHandoff({ api, connection: () => connection, operational, log });
  // W26 (§11.2, §16): persist the latest published link snapshot so restarts keep confirmed links without waiting for folder lists.
  const linksStore = options.linksStore ?? createLinksStore(ctx.dataDir);
  const links = new LinkService({
    clock, api, scheduler, log, language, connection: () => connection,
    onLinks: (threadLinks, pass) => hostHandoff.reconcile(threadLinks, pass),
    readRevision: () => settings.threadLinksRevision,
    writeRevision: (revision) => transactSettings(async () => {
      if (operational() && revision !== settings.threadLinksRevision) {
        await persistSettings({ ...settings, threadLinksRevision: revision }, { incrementRevision: false });
      }
    }),
    writeSnapshot: (snapshot) => linksStore.writeLinks(snapshot),
  });

  const parentRelay = new ParentRelay({
    api, scheduler, language, operational, log,
    absentFromSweeps: id => connection.health === "ok" && monitor.absentFromSweeps(id, connection.host.hostGeneration),
  });
  const handoverNotice = new HandoverNotice({
    api, language, operational, log, hasChildren: id => monitor.childrenOf([id]).length > 0,
  });
  const childWatch = new ChildWatch({
    api, operational, log, childrenOf: (ids, except) => monitor.childrenOf(ids, except),
  });
  const orchestrator: Orchestrator = new Orchestrator({
    parentMissing: id => parentRelay.isMissing(id),
    clock, api, scheduler, workspace, workspaceResolver, hostLog, notifier, language, id: randomUUID,
    getState: () => state, getSettings: () => settings, getConnection: () => connection,
    sendBlocked: (run) => pendingSettings !== undefined && (!pendingSettings.enabled
      || isConversationExcluded(pendingSettings, run.origin.threadId, run.cwdReal)),
    transact: (mutate) => transact(() => writeState(mutate(state))),
    onBatonRead: (turn, view) => monitor.observeBatonResult(turn, view),
    parentOf: (id, generation) => monitor.parentOf(id, generation),
    knownTopLevel: (id, generation) => monitor.knownTopLevel(id, generation),
    resolveTopLevel: (id, generation) => monitor.resolveTopLevel(id, generation),
    recheckParents: (id) => monitor.recheckParents(id),
    childrenOf: (ids, except) => monitor.childrenOf(ids, except),
    mergeChildren: (parentId, rows, generation) => monitor.mergeChildren(parentId, rows, generation),
    readHandoffChain: (threadId) => hostHandoff.readChain(threadId),
    balanceSpent: () => balance.spentNow(),
    threadRole: (id) => threadRoles.recall(id),
    // W22 (D27): a step that names no model is held back by the pool of the model the catalog says it runs on.
    defaultModels: () => defaultModelsOf(catalog.snapshot().harnesses),
    harnessName: catalog.name, log: (entry) => log(typeof entry === "string" ? { taskName: entry } : entry), guardLog: log,
  });
  const monitor: Monitor = new Monitor({
    clock, api, scheduler, activity: ctx.activity, sink: orchestrator,
    isExcluded: ({ threadId, cwd }) => {
      if (settings.excludeThreads.includes(threadId)) return true;
      if (settings.excludeFolders.length === 0) return false;
      if (!cwd) return true;
      const cached = directories.get(cwd);
      if (!cached?.cwdReal) {
        cacheRealPath(cwd);
        return true;
      }
      return isConversationExcluded(settings, threadId, cached.cwdReal);
    },
    currentBatons: () => orchestrator.currentBatons(), onWaiting: (baton) => orchestrator.onWaiting(baton), log,
  });

  function releaseAwake(): void {
    cancelRelease?.();
    cancelRelease = undefined;
    if (awake) keepAwake.release();
    awake = false;
  }

  function updateAwake(): void {
    if (!operational() || !settings.enabled || settings.keepAwake === "off") return releaseAwake();
    if (state.runs.some((run) => !isTerminal(run.state)) || (settings.keepAwake === "watching" && monitor.hasRunningThreads())) {
      cancelRelease?.();
      cancelRelease = undefined;
      keepAwake.acquire();
      awake = true;
    } else if (awake && !cancelRelease) {
      cancelRelease = clock.setTimeout(() => { void guardedRelease(); }, KEEP_AWAKE_RELEASE_DELAY_MS);
    }
  }
  const guardedRelease = guard("keepAwakeRelease", releaseAwake, { log });

  async function writeState(next: PersistedState): Promise<PersistedState> {
    if (next === state) return state;
    if (phase === "unsupportedDataDir") throw new RpcFailure("PERSIST_FAILED");
    if (!writable()) throw new RpcFailure("FROZEN");
    const previousRuns = state.runs;
    const reserving = next.chains !== state.chains
      || (next.runs !== previousRuns && next.runs.some((run) => !previousRuns.some((item) => item.id === run.id)));
    state = await store.writeState(fitState(next, clock.now(), reserving));
    if (!stopped && phase !== "faulted" && state.runs !== previousRuns) {
      links.setRuns(state.runs);
      updateAwake();
    }
    if (operational() && next.runs !== previousRuns) {
      parentRelay.committed(previousRuns, state.runs);
      handoverNotice.committed(previousRuns, state.runs);
      childWatch.committed(previousRuns, state.runs);
      hostHandoff.committed(previousRuns, state.runs);
    }
    return state;
  }

  function applyCommittedSettings(next: Settings, revision: number): void {
    settings = next;
    settingsRevision = revision;
    nextSettingsRevision = Math.max(nextSettingsRevision, revision);
    if (operational()) {
      monitor.setEnabled(settings.enabled);
      monitor.setExcludedThreads(settings.excludeThreads);
      updateAwake();
      orchestrator.stateChanged();
    }
  }

  async function persistSettings(next: Settings, options: { incrementRevision?: boolean } = {}): Promise<void> {
    if (phase === "unsupportedDataDir") throw new RpcFailure("PERSIST_FAILED");
    if (!writable()) throw new RpcFailure("FROZEN");
    const incrementRevision = options.incrementRevision ?? true;
    const revision = incrementRevision ? Math.max(settingsRevision, nextSettingsRevision) + 1 : settingsRevision;
    const payload = settingsForStorage(next, revision, !incrementRevision);
    const seq = ++settingsWriteSeq;
    let request: Promise<unknown>;
    try {
      request = Promise.resolve(ctx.writeSettings(payload));
    } catch (error) {
      request = Promise.reject(error);
    }
    try {
      await withTimeout(clock, RPC_HANDLER_TIMEOUT_MS, request, settingsTimers);
    } catch (error) {
      if (error instanceof TimeoutError) {
        nextSettingsRevision = Math.max(nextSettingsRevision, revision);
        void request.then(() => {
          if (seq !== settingsWriteSeq || !writable()) return;
          applyCommittedSettings(next, revision);
          if (!next.enabled || next.excludeThreads.length > 0 || next.excludeFolders.length > 0) {
            void transact(() => writeState(orchestrator.applySettings(state, next))).catch(() => undefined);
          }
        }, () => undefined);
        throw new RpcFailure("TIMEOUT");
      }
      throw error;
    }
    applyCommittedSettings(next, revision);
  }

  async function writeSettings(next: Settings): Promise<void> {
    const folders = await Promise.all(next.excludeFolders.map(async (cwd) => {
      if (settings.excludeFolders.includes(cwd)) return cwd;
      const resolved = await workspaceResolver.resolve(cwd, RPC_HANDLER_TIMEOUT_MS);
      if (resolved.status === "timeout") throw new RpcFailure("TIMEOUT");
      if (resolved.status !== "ok" || !resolved.workspace) throw new RpcFailure("INVALID");
      return resolved.workspace.cwdReal;
    }));
    const normalized = parseSettings({ ...next, excludeFolders: [...new Set(folders)] });
    // The send gate also sees a revocation while the atomic state write is settling.
    pendingSettings = normalized;
    try {
      await transact(() => writeState(orchestrator.applySettings(state, normalized)));
      orchestrator.stateChanged();
      await persistSettings(normalized);
    } finally {
      pendingSettings = undefined;
    }
  }

  /**
   * D22 (§12.1). Drops the pins that choose nothing: those that name a chain that is gone, and with one saved chain all of them (see
   * `prunePins`). Nothing is dropped when the state is not read or has no chain. This is a settings write like a page's, and it queues
   * in the same line (`transactSettings`), so it reads the settings as they are when its turn comes: it never writes over what a page
   * has just written, and a page whose write waited behind it finds a newer revision and gets STALE, as it does when another page
   * changes the settings (§13). It is asked for at start-up and after a deletion, not waited for, and a failure only costs a log line:
   * the next start-up or deletion asks again.
   */
  async function pruneChainPins(): Promise<void> {
    await transactSettings(async () => {
      if (!writable()) return;
      const pruned = prunePins(settings, state.chains);
      if (!pruned) return;
      await writeSettings({ ...settings, chainByThread: pruned.chainByThread, chainByHarness: pruned.chainByHarness });
      log({ taskName: "chainPinsPruned", removed: pruned.removed });
    });
  }
  const guardedPruneChainPins = guard("pruneChainPins", pruneChainPins, { log });

  function stopBackground(keepDryResults = false): void {
    cancelInitRetry?.();
    cancelInitRetry = undefined;
    for (const cancel of settingsTimers) cancel();
    settingsTimers.clear();
    workspaceResolver.stop();
    orchestrator.stop();
    for (const cancel of stopTimers.splice(0)) cancel();
    monitor.stop();
    catalog.stop();
    balance.stop();
    links.stop();
    releaseAwake();
    for (const [id, job] of dryJobs) {
      job.cancelled();
      if (!keepDryResults || job.status === "running") dryJobs.delete(id);
    }
  }

  const notifyFault = guard("notifyFault", () => notifier.notify({ kind: "faulted" }), { log });
  function freeze(): void {
    if (stopped || phase === "faulted") return;
    phase = "faulted";
    stopBackground(true);
    queueMicrotask(() => { void notifyFault(); });
  }
  const unregister = options.registerGuards === false ? () => {} : registerProcessGuards(freeze, log);
  function stop(): void {
    if (stopped) return;
    stopped = true;
    stopBackground();
    unregister();
  }

  function noteGap(gap: Gap): void {
    if (!operational()) return;
    directories.clear();
    orchestrator.noteGap(gap);
    monitor.noteGap(gap);
  }

  const runDry = guard("dryRun", async (id: string, threadId: string, job: DryJob) => {
    let result: DryResult | undefined;
    try {
      result = await orchestrator.buildDryRun(threadId);
    } catch {
      if (dryJobs.get(id) === job) job.status = "failed";
      return;
    }
    if (dryJobs.get(id) !== job) return;
    job.status = result ? "done" : "failed";
    if (result) job.result = result;
  }, { log });

  const fail = (code: Parameters<typeof rpcError>[0]) => rpcError(code, language());

  /** W28 (§16). Written only when it changes. A write that fails costs a log line, and the report is used all the same. */
  async function reportLanguage(next: PackageLanguage): Promise<void> {
    if (next === reported) return;
    reported = next;
    if (phase === "unsupportedDataDir" || !writable()) return;
    try {
      await uiLanguageStore.write(next);
    } catch (error) {
      log({ taskName: "uiLanguageWrite", errorCategory: errorCategoryOf(error) });
    }
  }

  function dryRunStart(threadId: string): RpcReturns["dryRun.start"] {
    if (!operational()) return fail("CONFLICT");
    for (const [id, job] of dryJobs) {
      if (clock.now() < job.expiresAt) continue;
      job.cancelled();
      dryJobs.delete(id);
    }
    if (dryJobs.size >= MAX_DRY_RUN_JOBS) return fail("CONFLICT");
    const jobId = randomUUID();
    const expiresAt = clock.now() + DRY_RUN_TTL_MS;
    const cancelled = clock.setTimeout(() => { dryJobs.delete(jobId); }, DRY_RUN_TTL_MS);
    const job: DryJob = { expiresAt, cancelled, status: "running" };
    dryJobs.set(jobId, job);
    void runDry(jobId, threadId, job);
    return { ok: { jobId } };
  }

  registerRpc(ctx, {
    clock, transact, transactSettings, getState: () => state, getSettings: () => settings, getSettingsRevision: () => settingsRevision,
    getHealth: () => ({ health: phase ?? connection.health, heartbeatAt, lastScanAt: monitor.lastScanAt, monitoring: phase === "loading" ? false : settings.enabled }),
    getWatching: () => ({
      ...monitor.snapshot({ pinned: settings.excludeThreads, relayChildren: settings.relayChildren }),
      reconciling: orchestrator.reconciling, hostLog: orchestrator.hostLogStatus,
    }),
    getHarnesses: () => withBalance(catalog.snapshot(), balance.reading()), getHarnessIcons: catalog.icons, getThreadLinks: () => links.links.snapshot,
    chainDeleted: () => { void guardedPruneChainPins(); },
    writeState, writeSettings, language, reportLanguage,
    async updateRun(id, action) {
      const run = state.runs.find((item) => item.id === id);
      if (!run) return fail("NOT_FOUND");
      if (action === "cancel") {
        if (run.state === "stopped") return { ok: summarizeRun(run, state.pools, clock.now(), defaultModelsOf(catalog.snapshot().harnesses)) };
        if (run.state !== "grace" && run.state !== "asking" && run.state !== "packing" && run.state !== "queued" && run.state !== "waitingReset") return fail("CONFLICT");
      } else if (!run.hold || !isTerminal(run.state)) {
        return fail("CONFLICT");
      }
      const next = orchestrator.runAction(state, id, action === "cancel" ? "runs.cancel" : "runs.release");
      if (next === state) return fail("CONFLICT");
      const summary = summarizeRun(next.runs.find((item) => item.id === id)!, next.pools, clock.now(), defaultModelsOf(catalog.snapshot().harnesses));
      await writeState(next);
      orchestrator.stateChanged();
      return { ok: summary };
    },
    async answerRun(id, choice) {
      const run = state.runs.find((item) => item.id === id);
      if (!run) return fail("NOT_FOUND");
      if (run.state !== "asking") return fail("CONFLICT");
      const { state: next, plan } = orchestrator.answerRun(state, id, choice);
      if (next === state || !plan) return fail("CONFLICT");
      await writeState(next);
      orchestrator.commitPlan(plan);
      const committed = state.runs.find((item) => item.id === id) ?? plan.run;
      return { ok: summarizeRun(committed, state.pools, clock.now(), defaultModelsOf(catalog.snapshot().harnesses)) };
    },
    poolsChanged: () => orchestrator.stateChanged(), refreshHarnesses: () => catalog.refresh(true), dryRunStart,
    async simulateFailure(threadId, signal) {
      return { ok: { runId: await orchestrator.simulateFailure(threadId, signal) } };
    },
    dryRunGet(id) {
      const job = dryJobs.get(id);
      return { ok: job && clock.now() < job.expiresAt ? { status: job.status, ...job.result } : { status: "expired" } };
    },
  });

  let dataDirSupported: boolean | undefined;
  async function initialize(): Promise<void> {
    if (stopped || phase !== "loading") return;
    dataDirSupported ??= await supportsDataDir(homeDir, ctx.dataDir);
    if (stopped || phase !== "loading") return;
    if (!dataDirSupported) {
      phase = "unsupportedDataDir";
      heartbeatAt = clock.now();
      return;
    }
    logToFile ??= createBackendLog(ctx.dataDir);
    // W28 (§16): read before anything is written, so that what the start-up writes is already in the language on file.
    try {
      reported = await uiLanguageStore.read();
    } catch (error) {
      log({ taskName: "uiLanguageRead", errorCategory: errorCategoryOf(error) });
    }
    if (stopped || phase !== "loading") return;
    const [stored, values] = await Promise.allSettled([
      store.readState(),
      withTimeout(clock, HOST_READ_TIMEOUT_MS, Promise.resolve().then(() => ctx.readSettings()), settingsTimers),
    ]);
    if (stopped || phase !== "loading") return;
    if (stored.status === "rejected") {
      if (isPermanentStateError(stored.reason)) {
        phase = "stateUnreadable";
        heartbeatAt = clock.now();
        return;
      }
      heartbeatAt = clock.now();
      throw stored.reason;
    }
    if (values.status === "rejected") {
      heartbeatAt = clock.now();
      throw values.reason;
    }
    let parsedSettings: Settings;
    let parsedRevision: number;
    try {
      // I23: a deadline written by an earlier version is discarded on read, not rejected.
      const stored = withoutRetiredSettings(values.value);
      const { [SETTINGS_REVISION_FIELD]: revision, ...saved } = stored;
      parsedSettings = parseSettings({ ...defaults, ...saved }, stored);
      parsedRevision = typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
    } catch {
      // Oversized or invalid host settings are distinct from a damaged state.json.
      heartbeatAt = clock.now();
      freeze();
      return;
    }
    settings = parsedSettings;
    settingsRevision = parsedRevision;
    nextSettingsRevision = parsedRevision;
    state = stored.value;
    try {
      const savedLinks = await linksStore.readLinks();
      if (stopped || phase !== "loading") return;
      if (savedLinks) links.restore(savedLinks);
    } catch (error) {
      if (stopped || phase !== "loading") return;
      log({ taskName: "linksSnapshotRead", errorCategory: errorCategoryOf(error) });
    }
    await transact(() => writeState(orchestrator.applySettings(state, settings)));
    if (stopped || phase !== "loading") return;
    await orchestrator.recover();
    if (stopped || phase !== "loading") return;
    links.setRuns(state.runs);
    phase = undefined;
    parentRelay.committed(stored.value.runs, state.runs);
    heartbeatAt = clock.now();
    monitor.setEnabled(settings.enabled);
    monitor.setExcludedThreads(settings.excludeThreads);
    monitor.start();
    catalog.start();
    balance.start();
    links.start();
    const onGap = guard("gap", noteGap, { log });
    stopTimers.push(watchGaps(clock, (gap) => { void onGap(gap); }));
    stopTimers.push(repeat(clock, HOST_CREDENTIALS_RETRY_MS, "connection", async () => {
      await scheduler.read(ReadPriority.Recent, getConnection);
    }, log));
    stopTimers.push(repeat(clock, HEALTH_POLL_INTERVAL_MS, "heartbeat", () => { heartbeatAt = clock.now(); }, log));
    stopTimers.push(repeat(clock, GAP_CHECK_INTERVAL_MS, "relayTick", () => orchestrator.tick(), log));
    stopTimers.push(repeat(clock, GAP_CHECK_INTERVAL_MS, "keepAwake", updateAwake, log));
    // D22: the settings and the chains are read, and the backend is up. The cleanup is not waited for, so it cannot hold up start-up.
    void guardedPruneChainPins();
  }

  const runInit = guard("initialize", initialize, {
    log,
    retry: {
      schedule: (delayMs) => {
        if (stopped || phase !== "loading") return;
        cancelInitRetry?.();
        cancelInitRetry = clock.setTimeout(() => {
          cancelInitRetry = undefined;
          void runInit();
        }, delayMs);
      },
    },
  });
  const ready = runInit().then(() => undefined);
  return { ready, stop, dispose: stop, freeze, orchestrator, noteGap, reportFailure: (observation: FailureObservation) => orchestrator.reportFailure(observation) };
}
