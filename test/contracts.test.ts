import { expect, expectTypeOf, test } from "vitest";
import type * as agentIcon from "../src/core/agent-icon.js";
import * as limits from "../src/core/limits.js";
import * as links from "../src/core/links.js";
import type * as model from "../src/core/model.js";
import * as rpc from "../src/core/rpc.js";

// Compare against the design v1.0 contract during `npm run typecheck`.
namespace Design {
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
    deadline?: string;
    maxHops: number;
    maxConcurrentStarts: 1;
    keepAwake: "off" | "runs" | "watching";
    readHostLog: boolean;
    relayChildren: boolean;
    groupMembers: "relay" | "remind";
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
    balanceExhausted?: boolean;
    reply?: string;
    hostGeneration: string;
  }

  export interface Classification {
    kind: FailureKind;
    resetsAt?: number;
    noAutoRecovery?: boolean;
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
    effectiveModelId?: string;
    confirmationRead?: "empty" | "missingTurnId";
  }

  export interface Baton {
    threadId: string;
    attemptN: number | null;
    harnessId: string;
    modelId?: string;
    pool: string;
    watchedTurnId: string;
    startedAt: number;
    endedAt?: number;
    outcome?: "quota" | "completed" | "interrupted" | "failed" | "lost";
    failureRule?: string;
  }

  export type RunState =
    | "grace" | "asking" | "packing" | "queued" | "starting" | "confirming" | "running"
    | "waitingReset" | "done" | "stopped" | "needsUser";

  export interface RelayRun {
    id: string;
    parentThreadId?: string;
    group?: {
      roomId: string;
      memberId: string;
      roomTitle: string;
      displayName: string;
      redeliverFrom?: number;
      seatedThreadId?: string;
      seatedAt?: number;
    };
    origin: { threadId: string; title: string; harnessId: string; failedTurnId: string };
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
    selected?: { stepId: string; packageHash: string };
    chosenStepId?: string;
    sendRevoked: boolean;
    hold: boolean;
    state: RunState;
    stateSince: number;
    graceUntil?: number;
    askReminderAt?: number;
    retryAt?: number;
    deadlineAt?: number;
    note?: string;
    noteCode?: string;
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
    handedOffTo?: string;
  }

  export interface PersistedState {
    version: 1;
    revision: number;
    chains: Chain[];
    runs: RelayRun[];
    pools: Record<string, PoolState>;
    poolCounter: number;
    handled: Record<string, number>;
    incidents: Incident[];
  }

  export type RelayThreadLinkEndpointV1 = {
    harnessId?: string;
    title?: string;
    updatedAtMs?: number;
    status: "running" | "waiting" | "idle" | "unknown";
  };

  export type RelayThreadLinksV1 = {
    version: 1;
    provider: "relay-baton";
    kind: "handoff";
    links: { target: string; source: string; createdAtMs: number }[];
    endpoints: Record<string, RelayThreadLinkEndpointV1>;
  };

  export type RelayThreadLinksRequestV1 = { version: 1; provider?: string };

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
    harnessId?: string; modelId?: string;
    retryAt?: number;
  }

  export interface WatchedThread {
    threadId: string; title: string; harnessId: string; cwd: string;
    excluded: boolean; topLevel: boolean | "unknown";
    running: boolean;
    lastActiveAt?: number;
    chainId: string;
    chainSource: "thread" | "harness" | "default";
    next: NextStepPreview;
  }

  export interface HarnessInfo {
    id: string; name: string; available: boolean; unavailableReason?: string;
    models: { id: string; label: string; thinking: string[] }[];
    defaultModelId?: string; defaultThinkingOptionId?: string;
    permissionNote: "fullAccess" | "auto" | "native" | "unverified";
    quotaDetectable: boolean | "unverified";
    keptFrom?: number;
    // W20 (§13): only on `deepseek-harness`, the last balance the backend read from the host.
    balance?: { amount: number; currency: string; at: number };
  }

  // W17 (§13): the icons come in a call of their own, and `state.get` carries only their version.
  export interface AgentIcon {
    icon?: string;
    iconStyle?: {
      background?: string;
      borderRadius?: number;
      paddingRatio?: number;
      vector?: { viewBox: string; color: string; paths: { d: string; fillRule?: "evenodd" | "nonzero"; fill?: string }[] };
    };
  }

  export interface HarnessIcons {
    version: string;
    icons: Record<string, AgentIcon>;
  }

  export type RunAnswerChoice =
    | { kind: "plan" }
    | { kind: "step"; stepId: string }
    | { kind: "custom"; harnessId: string; modelId?: string; thinkingOptionId?: string }
    | { kind: "decline" }
    | { kind: "resume" };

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
    limitedModelId?: string;
  }

  export interface RunAsking {
    plannedStepId?: string;
    options: AskStepOption[];
    askReminderAt?: number;
    resume?: { retryAt?: number };
  }

  export interface RunSummary {
    id: string; state: RunState; stateSince: number; note?: string; noteCode?: string; hold: boolean; sendRevoked: boolean;
    originThreadId: string; originTitle: string; cwd: string; chainName: string; chainId: string;
    group?: { roomTitle: string; displayName: string; seatedAt?: number; seatedThreadId?: string };
    graceUntil?: number; retryAt?: number; deadlineAt?: number;
    asking?: RunAsking;
    inPlace?: true;
    batons: { threadId: string; harnessId: string; modelId?: string; startedAt: number;
              endedAt?: number; outcome?: Baton["outcome"]; failureRule?: string; pool?: string }[];
    attempts: { n: number; harnessId: string; modelId?: string; outcome: Attempt["outcome"];
                errorCode?: string; threadId?: string; sentAt?: number }[];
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
    harnessIconsVersion: string;
    watching: {
      count: number; lastScanAt: number; lastSweepAt: number;
      lastGap?: { from: number; to: number };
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

  type SettingsPatch = Partial<Omit<Settings, "threadLinksRevision" | "deadline">> & {
    threadLinksRevision?: never;
  };
  type SettingsWrite = { settings: Settings; settingsRevision: number };
  type ChainsWrite = { chains: Chain[]; revision: number };

  export interface RpcParams {
    "state.get": undefined;
    "health.get": undefined;
    "settings.update": { patch: SettingsPatch; expectSettingsRevision: number };
    "chains.save": { chain: Chain; expectRevision: number };
    "chains.delete": { id: string; expectRevision: number };
    "threads.exclude": { threadId: string; excluded: boolean; expectSettingsRevision: number };
    "threads.setChain": { threadId: string; chainId: string | null; expectSettingsRevision: number };
    "runs.cancel": { runId: string };
    "runs.release": { runId: string };
    "runs.answer": { runId: string; choice: RunAnswerChoice };
    "pools.clear": { pool: string; expectVersion: number };
    "harnesses.refresh": undefined;
    "harnesses.icons": undefined;
    "dryRun.start": { threadId: string };
    "dryRun.get": { jobId: string };
    "threadLinks.get": undefined;
    "dev.simulateFailure": { threadId: string };
    "ui.language": { language: "zh" | "en" };
  }

  export interface RpcSuccess {
    "state.get": StateSnapshot;
    "health.get": { health: Health; heartbeatAt: number; lastScanAt: number; monitoring: boolean };
    "settings.update": SettingsWrite;
    "chains.save": ChainsWrite;
    "chains.delete": ChainsWrite;
    "threads.exclude": SettingsWrite;
    "threads.setChain": SettingsWrite;
    "runs.cancel": RunSummary;
    "runs.release": RunSummary;
    "runs.answer": RunSummary;
    "pools.clear": { pools: Record<string, PoolState> };
    "harnesses.refresh": { refreshing: true };
    "harnesses.icons": HarnessIcons;
    "dryRun.start": { jobId: string };
    "dryRun.get": { status: "running" | "done" | "failed" | "expired"; text?: string; bytes?: number; missing?: string[] };
    "threadLinks.get": RelayThreadLinksV1;
    "dev.simulateFailure": { runId: string };
    "ui.language": Record<string, never>;
  }

  export type RpcReturns = { [Name in keyof RpcSuccess]: RpcResult<RpcSuccess[Name]> };
  export type OpenThreadDetail = { threadId: string; handled?: boolean; result?: Promise<void> };
}

test("§5 data model typechecks against the design", () => {
  expectTypeOf<model.Step>().toEqualTypeOf<Design.Step>();
  expectTypeOf<model.Chain>().toEqualTypeOf<Design.Chain>();
  expectTypeOf<model.Settings>().toEqualTypeOf<Design.Settings>();
  expectTypeOf<model.FailureKind>().toEqualTypeOf<Design.FailureKind>();
  expectTypeOf<model.FailureEvidence>().toEqualTypeOf<Design.FailureEvidence>();
  expectTypeOf<model.Classification>().toEqualTypeOf<Design.Classification>();
  expectTypeOf<model.Attempt>().toEqualTypeOf<Design.Attempt>();
  expectTypeOf<model.Baton>().toEqualTypeOf<Design.Baton>();
  expectTypeOf<model.RunState>().toEqualTypeOf<Design.RunState>();
  expectTypeOf<model.RelayRun>().toEqualTypeOf<Design.RelayRun>();
  expectTypeOf<model.PoolState>().toEqualTypeOf<Design.PoolState>();
  expectTypeOf<model.Incident>().toEqualTypeOf<Design.Incident>();
  expectTypeOf<model.PersistedState>().toEqualTypeOf<Design.PersistedState>();
});

test("§11.1 link payloads typechecks against the design", () => {
  expectTypeOf<links.RelayThreadLinkEndpointV1>().toEqualTypeOf<Design.RelayThreadLinkEndpointV1>();
  expectTypeOf<links.RelayThreadLinksV1>().toEqualTypeOf<Design.RelayThreadLinksV1>();
  expectTypeOf<links.RelayThreadLinksRequestV1>().toEqualTypeOf<Design.RelayThreadLinksRequestV1>();
});

test("§13 RPC contract typechecks against the design", () => {
  expectTypeOf<rpc.RpcError>().toEqualTypeOf<Design.RpcError>();
  expectTypeOf<rpc.RpcResult<true>>().toEqualTypeOf<Design.RpcResult<true>>();
  expectTypeOf<rpc.Health>().toEqualTypeOf<Design.Health>();
  expectTypeOf<rpc.NextStepPreview>().toEqualTypeOf<Design.NextStepPreview>();
  expectTypeOf<rpc.WatchedThread>().toEqualTypeOf<Design.WatchedThread>();
  expectTypeOf<rpc.HarnessInfo>().toEqualTypeOf<Design.HarnessInfo>();
  expectTypeOf<rpc.HarnessIcons>().toEqualTypeOf<Design.HarnessIcons>();
  expectTypeOf<agentIcon.AgentIcon>().toEqualTypeOf<Design.AgentIcon>();
  expectTypeOf<rpc.RunSummary>().toEqualTypeOf<Design.RunSummary>();
  expectTypeOf<rpc.StateSnapshot>().toEqualTypeOf<Design.StateSnapshot>();
  expectTypeOf<rpc.RpcMethod>().toEqualTypeOf<keyof Design.RpcParams>();
  expectTypeOf<rpc.RpcParams>().toEqualTypeOf<Design.RpcParams>();
  expectTypeOf<rpc.RpcSuccess>().toEqualTypeOf<Design.RpcSuccess>();
  expectTypeOf<rpc.RpcReturns>().toEqualTypeOf<Design.RpcReturns>();
  expectTypeOf<rpc.OpenThreadDetail>().toEqualTypeOf<Design.OpenThreadDetail>();
});

test("event and method names match the design", () => {
  expect(links.THREAD_LINKS_EVENT).toBe("codexhost:thread-links");
  expect(links.THREAD_LINKS_REQUEST_EVENT).toBe("codexhost:thread-links:request");
  expect(rpc.OPEN_THREAD_EVENT).toBe("relay-baton:open-thread");
  expect(rpc.RPC_METHODS).toEqual({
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
    uiLanguage: "ui.language",
  });
});

test("resource ceilings match §4 and timing matches the design", () => {
  expect({ ...limits }).toEqual({
    HOST_RPC_TIMEOUT_MS: 10_000,
    HOST_ACTIVATION_TIMEOUT_MS: 5_000,
    HOST_HEAP_LIMIT_MB: 128,
    RPC_HANDLER_TIMEOUT_MS: 3_000,
    MAX_CONCURRENT_READS: 2,
    MAX_CONCURRENT_STARTS: 1,
    HOST_READ_TIMEOUT_MS: 8_000,
    HOST_START_TIMEOUT_MS: 120_000,
    MAX_HOST_RESPONSE_BYTES: 8_388_608,
    MAX_QUEUED_REQUESTS: 500,
    MAX_WATCHED_THREADS: 200,
    RECENT_THREADS_WINDOW_MS: 43_200_000,
    MAX_RECENT_ROWS: 400,
    MAX_ACTIVE_OR_HELD_RUNS: 20,
    MAX_CHAINS: 20,
    MAX_STEPS_PER_CHAIN: 12,
    MAX_CHAIN_NAME_CODE_UNITS: 80,
    MAX_CHAIN_ID_LENGTH: 64,
    MAX_ATTEMPTS_PER_RUN: 40,
    MAX_POOLS: 100,
    MAX_PROGRESS_BYTES: 64_000,
    MAX_HANDLED_ENTRIES: 2_000,
    MAX_HANDLED_AGE_MS: 2_592_000_000,
    MAX_PACKAGE_BYTES: 200_000,
    MAX_SETTINGS_BYTES: 262_144,
    MAX_EXCLUDED_THREADS: 500,
    MAX_EXCLUDED_FOLDERS: 100,
    MAX_THREAD_CHAIN_OVERRIDES: 200,
    MAX_HARNESS_CHAIN_OVERRIDES: 50,
    MAX_STATE_BYTES: 2_097_152,
    MAX_RPC_RETURN_BYTES: 1_048_576,
    // W17 (§13): the host's cap on one agent icon.
    MAX_AGENT_ICON_BYTES: 131_072,
    MAX_PERSISTED_TITLE_CODE_UNITS: 200,
    MAX_GROUP_LABEL_CODE_UNITS: 160,
    MAX_PERSISTED_CWD_BYTES: 4_096,
    MAX_PERSISTED_ID_CHARS: 128,
    MAX_PERSISTED_NOTE_CHARS: 500,
    MAX_PERSISTED_RULE_OR_CODE_CHARS: 64,
    GUARD_RETRY_BACKOFF_MS: [5_000, 15_000, 60_000, 300_000],

    DEFAULT_GRACE_MS: 90_000,
    MIN_GRACE_MS: 10_000,
    MAX_GRACE_MS: 600_000,
    DEFAULT_MAX_HOPS: 6,
    MIN_HOPS: 1,
    MAX_HOPS: 12,
    MAX_RELAY_CYCLES: 24,
    MAX_REPLY_CACHE: 50,
    HANDOFF_WINDOW_MS: 86_400_000,
    CHILD_WATCH_TIMEOUT_MS: 86_400_000,
    GROUP_REBIND_RETRY_MS: 30_000,
    MAX_GROUP_REBIND_TRIES: 3,
    RESUME_RETRY_MS: 60_000,
    MAX_RESUME_FAILURES: 10,
    CONFIRMATION_TIMEOUT_MS: 600_000,
    THREAD_READ_LOST_AFTER_MS: 600_000,
    FAST_FAILURE_WINDOW_MS: 120_000,
    POOL_CLEAR_AFTER_MS: 120_000,
    RECOVERY_GRACE_MS: 30_000,
    ASK_REMINDER_INTERVAL_MS: 600_000,
    GAP_CHECK_INTERVAL_MS: 5_000,
    GAP_THRESHOLD_MS: 60_000,
    POOL_RETRY_BACKOFF_MS: [1_800_000, 3_600_000, 7_200_000, 18_000_000],

    MAX_HOST_LOG_TAIL_BYTES: 512_000,
    HOST_LOG_READ_ATTEMPTS: 3,
    HOST_LOG_RETRY_MS: 2_000,
    MAX_START_REQUEST_BYTES: 1_992_294,
    MAX_HISTORY_TURNS_PER_READ: 50,
    PACKAGE_SECTION_BYTES: {
      template: 4_000,
      relayHistory: 6_000,
      missing: 2_000,
      originalTask: 16_000,
      latestRequest: 16_000,
      progress: 48_000,
      workspace: 12_000,
      // W9 (§6.11): the design's §8 budget table has no row for the child list yet.
      children: 8_000,
    },
    MAX_PACKAGE_CHILDREN: 20,
    MAX_CHILD_WATCHES: 20,
    MAX_PACKAGE_CHILD_TITLE_CODE_UNITS: 80,
    WORKSPACE_GIT_TIMEOUT_MS: 5_000,
    MAX_WORKSPACE_GIT_OUTPUT_BYTES: 64_000,
    WORKSPACE_SCAN_TIMEOUT_MS: 3_000,
    MAX_WORKSPACE_SCAN_DEPTH: 2,
    MAX_WORKSPACE_SCAN_ENTRIES: 2_000,
    MAX_WORKSPACE_RECENT_FILES: 20,

    MAX_HOST_CREDENTIALS_BYTES: 4_096,
    HOST_CREDENTIALS_RETRY_MS: 30_000,
    READ_PRIORITY_LEVELS: 7,
    READ_FAIRNESS_BATCH: 4,
    RECENT_SCAN_INTERVAL_MS: 20_000,
    RECENT_SCAN_PAGE_SIZE: 50,
    MAX_RECENT_SCAN_PAGES: 10,
    MAX_RECENT_RESULT_CHECKS: 20,
    MAX_PENDING_FAILURES: 200,
    PENDING_FAILURE_TTL_MS: 1_800_000,
    CATALOG_SWEEP_INTERVAL_MS: 600_000,
    CATALOG_SWEEP_PAGE_SIZE: 100,
    WATCHED_THREAD_READ_INTERVAL_MS: 20_000,
    ORIGIN_READ_INTERVAL_MS: 20_000,
    CONFIRMATION_READ_INTERVAL_MS: 5_000,
    BATON_READ_INTERVAL_MS: 20_000,
    MAX_PARENT_SWEEP_THREADS: 1_000,
    PARENT_RECHECK_TIMEOUT_MS: 600_000,
    GROUP_TURN_READ_TIMEOUT_MS: 120_000,
    ACTIVITY_POLL_INTERVAL_MS: 20_000,
    WAITING_NOTIFICATION_AFTER_MS: 600_000,
    KEEP_AWAKE_RELEASE_DELAY_MS: 60_000,

    MAX_THREAD_LINKS: 256,
    MAX_THREAD_LINK_ENDPOINTS: 512,
    MAX_LINK_THREAD_ID_CODE_UNITS: 256,
    MAX_LINK_HARNESS_ID_CODE_UNITS: 128,
    MAX_LINK_TITLE_CODE_UNITS: 160,
    LINKS_ENDPOINT_CHECK_INTERVAL_MS: 120_000,
    MAX_HANDOFF_LINK_TRIES: 2,
    MAX_HANDOFF_BACKFILLS_PER_PASS: 16,
    LINKS_REVISION_RETRY_MS: 30_000,
    MAX_LINKS_BYTES: 1_048_576,
    MAX_UI_LANGUAGE_BYTES: 1_024,
    LINKS_INITIAL_RETRY_BACKOFF_MS: [1_000, 2_000, 4_000, 8_000, 16_000, 32_000],
    WEB_LINKS_POLL_INTERVAL_MS: 60_000,
    DESKTOP_LINKS_POLL_INTERVAL_MS: 15_000,
    MAX_SNAPSHOT_TERMINAL_RUNS: 50,
    MAX_SNAPSHOT_INCIDENTS: 50,
    DRY_RUN_TTL_MS: 600_000,
    MAX_DRY_RUN_JOBS: 3,
    HARNESS_REFRESH_INTERVAL_MS: 600_000,
    // W20 (D25, §9.2, §7): DeepSeek's balance is read every ten minutes, and a reading of "used up" that recent stands in for a failed read.
    BALANCE_READ_INTERVAL_MS: 600_000,
    BALANCE_FALLBACK_MAX_AGE_MS: 600_000,
    // W17 part 3 (§13): the host lets a backend have 16 harness calls pending; the catalog keeps to a quarter of that.
    MAX_CONCURRENT_HARNESS_DESCRIBES: 4,
    HEALTH_POLL_INTERVAL_MS: 30_000,
    ASK_POLL_INTERVAL_MS: 5_000,
    HEARTBEAT_STALE_AFTER_MS: 90_000,
    SCAN_STALE_AFTER_MS: 300_000,
    NOTIFICATION_TIMEOUT_MS: 3_000,
    MAX_RETAINED_TERMINAL_RUNS: 200,
    MAX_RETAINED_INCIDENTS: 200,
    BACKEND_LOG_ROTATE_BYTES: 1_048_576,
    BACKEND_LOG_FILE_COUNT: 2,
  });
});
