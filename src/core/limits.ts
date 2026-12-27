const KIB = 1_024;
const MIB = KIB * KIB;
const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;

// Process and resource budgets (design §4).
export const HOST_RPC_TIMEOUT_MS = 10 * SECOND_MS;
export const HOST_ACTIVATION_TIMEOUT_MS = 5 * SECOND_MS;
export const HOST_HEAP_LIMIT_MB = 128;
export const RPC_HANDLER_TIMEOUT_MS = 3 * SECOND_MS;
export const MAX_CONCURRENT_READS = 2;
export const MAX_CONCURRENT_STARTS = 1;
export const HOST_READ_TIMEOUT_MS = 8 * SECOND_MS;
export const HOST_START_TIMEOUT_MS = 120 * SECOND_MS;
export const MAX_HOST_RESPONSE_BYTES = 8 * MIB;
export const MAX_QUEUED_REQUESTS = 500;
export const MAX_WATCHED_THREADS = 200;
/** W9 (§13). The settings list also shows conversations that were updated within this long ago. */
export const RECENT_THREADS_WINDOW_MS = 12 * 60 * MINUTE_MS;
/** W9. Directory rows from the recent scan the monitor remembers for that list, oldest listed dropped first. */
export const MAX_RECENT_ROWS = 2 * MAX_WATCHED_THREADS;
export const MAX_ACTIVE_OR_HELD_RUNS = 20;
export const MAX_CHAINS = 20;
export const MAX_STEPS_PER_CHAIN = 12;
export const MAX_CHAIN_NAME_CODE_UNITS = 80;
export const MAX_CHAIN_ID_LENGTH = 64;
export const MAX_ATTEMPTS_PER_RUN = 40;
export const MAX_POOLS = 100;
export const MAX_PROGRESS_BYTES = 64_000;
export const MAX_HANDLED_ENTRIES = 2_000;
export const MAX_HANDLED_AGE_MS = 30 * 24 * 60 * MINUTE_MS;
export const MAX_PACKAGE_BYTES = 200_000;
export const MAX_SETTINGS_BYTES = 256 * KIB;
export const MAX_EXCLUDED_THREADS = 500;
export const MAX_EXCLUDED_FOLDERS = 100;
export const MAX_THREAD_CHAIN_OVERRIDES = 200;
export const MAX_HARNESS_CHAIN_OVERRIDES = 50;
export const MAX_STATE_BYTES = 2 * MIB;
export const MAX_RPC_RETURN_BYTES = MIB;
/** W17 (§13, §14). The host's cap on one agent icon, measured on the decoded image. */
export const MAX_AGENT_ICON_BYTES = 128 * KIB;
export const MAX_PERSISTED_TITLE_CODE_UNITS = 200;
export const MAX_GROUP_LABEL_CODE_UNITS = 160;
export const MAX_PERSISTED_CWD_BYTES = 4_096;
export const MAX_PERSISTED_ID_CHARS = 128;
export const MAX_PERSISTED_NOTE_CHARS = 500;
export const MAX_PERSISTED_RULE_OR_CODE_CHARS = 64;
export const GUARD_RETRY_BACKOFF_MS = [
  5 * SECOND_MS,
  15 * SECOND_MS,
  60 * SECOND_MS,
  300 * SECOND_MS,
] as const;

// Relay settings and timing (design §§5, 6, 8, 12).
export const DEFAULT_GRACE_MS = 90 * SECOND_MS;
export const MIN_GRACE_MS = 10 * SECOND_MS;
export const MAX_GRACE_MS = 10 * MINUTE_MS;
export const DEFAULT_MAX_HOPS = 6;
export const MIN_HOPS = 1;
export const MAX_HOPS = 12;
export const MAX_RELAY_CYCLES = 24;
/** §6.11. After a hand-over the origin's own later failures are not relayed again for this long. */
export const HANDOFF_WINDOW_MS = 24 * 60 * MINUTE_MS;
/** §6.11 (W10). How long the host keeps the subscription that tells a new baton when a child conversation ends or asks. */
export const CHILD_WATCH_TIMEOUT_MS = 24 * 60 * MINUTE_MS;
/** §6.12. A seat swap that got no answer is tried again after this long, and at most this many times. */
export const GROUP_REBIND_RETRY_MS = 30 * SECOND_MS;
export const MAX_GROUP_REBIND_TRIES = 3;
/**
 * W27 (§6.4). A message that asks a conversation to carry on and did not go through is tried again after this long (the origin is
 * reviewed first), and at most this many times in a row.
 */
export const RESUME_RETRY_MS = 60 * SECOND_MS;
export const MAX_RESUME_FAILURES = 10;
export const CONFIRMATION_TIMEOUT_MS = 10 * MINUTE_MS;
export const THREAD_READ_LOST_AFTER_MS = 10 * MINUTE_MS;
export const FAST_FAILURE_WINDOW_MS = 120 * SECOND_MS;
export const POOL_CLEAR_AFTER_MS = 120 * SECOND_MS;
export const RECOVERY_GRACE_MS = 30 * SECOND_MS;
/** D17 (§6.2, §15). While waiting for the user to confirm a relay target, remind at this cadence. */
export const ASK_REMINDER_INTERVAL_MS = 10 * MINUTE_MS;
export const GAP_CHECK_INTERVAL_MS = 5 * SECOND_MS;
export const GAP_THRESHOLD_MS = 60 * SECOND_MS;
export const POOL_RETRY_BACKOFF_MS = [
  30 * MINUTE_MS,
  60 * MINUTE_MS,
  120 * MINUTE_MS,
  300 * MINUTE_MS,
] as const;

// Log evidence and context packaging (design §§7–8).
export const MAX_HOST_LOG_TAIL_BYTES = 512_000;
export const HOST_LOG_READ_ATTEMPTS = 3;
export const HOST_LOG_RETRY_MS = 2 * SECOND_MS;
export const MAX_START_REQUEST_BYTES = Math.floor(1.9 * MIB);
export const MAX_HISTORY_TURNS_PER_READ = 50;
export const PACKAGE_SECTION_BYTES = {
  template: 4_000,
  relayHistory: 6_000,
  missing: 2_000,
  originalTask: 16_000,
  latestRequest: 16_000,
  progress: 48_000,
  workspace: 12_000,
  // W9 (§6.11). Last on purpose: the budgets roll forward in this order, so the older sections keep theirs.
  children: 8_000,
} as const;
export const MAX_PACKAGE_CHILDREN = 20;
/** §6.11 (W10). The most child conversations one hand-over subscribes the new baton to. */
export const MAX_CHILD_WATCHES = 20;
export const MAX_PACKAGE_CHILD_TITLE_CODE_UNITS = 80;
export const WORKSPACE_GIT_TIMEOUT_MS = 5 * SECOND_MS;
export const MAX_WORKSPACE_GIT_OUTPUT_BYTES = 64_000;
export const WORKSPACE_SCAN_TIMEOUT_MS = 3 * SECOND_MS;
export const MAX_WORKSPACE_SCAN_DEPTH = 2;
export const MAX_WORKSPACE_SCAN_ENTRIES = 2_000;
export const MAX_WORKSPACE_RECENT_FILES = 20;

// Host polling and monitoring (design §9).
export const MAX_HOST_CREDENTIALS_BYTES = 4_096;
export const HOST_CREDENTIALS_RETRY_MS = 30 * SECOND_MS;
export const READ_PRIORITY_LEVELS = 7;
export const READ_FAIRNESS_BATCH = 4;
export const RECENT_SCAN_INTERVAL_MS = 20 * SECOND_MS;
export const RECENT_SCAN_PAGE_SIZE = 50;
export const MAX_RECENT_RESULT_CHECKS = 20;
export const MAX_RECENT_SCAN_PAGES = 10;
export const MAX_PENDING_FAILURES = 200;
/** W22 (D27, §7). How many failed Claude Code turns' original texts the backend keeps in memory, so that a failure that is reported again is not read again. */
export const MAX_REPLY_CACHE = 50;
export const PENDING_FAILURE_TTL_MS = 30 * MINUTE_MS;
export const CATALOG_SWEEP_INTERVAL_MS = 10 * MINUTE_MS;
export const CATALOG_SWEEP_PAGE_SIZE = 100;
export const WATCHED_THREAD_READ_INTERVAL_MS = 20 * SECOND_MS;
export const ORIGIN_READ_INTERVAL_MS = 20 * SECOND_MS;
export const CONFIRMATION_READ_INTERVAL_MS = 5 * SECOND_MS;
export const BATON_READ_INTERVAL_MS = 20 * SECOND_MS;
export const MAX_PARENT_SWEEP_THREADS = 1_000;
export const PARENT_RECHECK_TIMEOUT_MS = 10 * MINUTE_MS;
export const GROUP_TURN_READ_TIMEOUT_MS = 2 * MINUTE_MS;
export const ACTIVITY_POLL_INTERVAL_MS = 20 * SECOND_MS;
export const WAITING_NOTIFICATION_AFTER_MS = 10 * MINUTE_MS;
export const KEEP_AWAKE_RELEASE_DELAY_MS = 60 * SECOND_MS;

// Links, snapshots, and persistence (design §§11, 13–16).
export const MAX_THREAD_LINKS = 256;
export const MAX_THREAD_LINK_ENDPOINTS = 512;
export const MAX_LINK_THREAD_ID_CODE_UNITS = 256;
export const MAX_LINK_HARNESS_ID_CODE_UNITS = 128;
export const MAX_LINK_TITLE_CODE_UNITS = 160;
export const LINKS_ENDPOINT_CHECK_INTERVAL_MS = 2 * MINUTE_MS;
/**
 * §11.6. How often one hand-over is sent to the host for registration while the host keeps failing: the request made with
 * the commit, and one back-fill at a later scan pass. After that the link is left to the page list alone.
 */
export const MAX_HANDOFF_LINK_TRIES = 2;
/** §11.6. The most registrations one scan pass sends: a backend that has just started finds every link missing from its memory. */
export const MAX_HANDOFF_BACKFILLS_PER_PASS = 16;
export const LINKS_REVISION_RETRY_MS = 30 * SECOND_MS;
/** W26 (§11.2, §16). Maximum UTF-8 byte size of the persisted links.json snapshot. */
export const MAX_LINKS_BYTES = MIB;
/** W28 (§16). Maximum size of ui-language.json; a larger file is not read. */
export const MAX_UI_LANGUAGE_BYTES = KIB;
/** W26 (§11.3). Retry delays before an activation has read its first valid link snapshot. */
export const LINKS_INITIAL_RETRY_BACKOFF_MS = [
  1 * SECOND_MS,
  2 * SECOND_MS,
  4 * SECOND_MS,
  8 * SECOND_MS,
  16 * SECOND_MS,
  32 * SECOND_MS,
] as const;
export const WEB_LINKS_POLL_INTERVAL_MS = 60 * SECOND_MS;
export const DESKTOP_LINKS_POLL_INTERVAL_MS = 15 * SECOND_MS;
export const MAX_SNAPSHOT_TERMINAL_RUNS = 50;
export const MAX_SNAPSHOT_INCIDENTS = 50;
export const DRY_RUN_TTL_MS = 10 * MINUTE_MS;
export const MAX_DRY_RUN_JOBS = 3;
export const HARNESS_REFRESH_INTERVAL_MS = 10 * MINUTE_MS;
/** W20 (D25, §9.2). How often the backend reads DeepSeek's balance in the background. */
export const BALANCE_READ_INTERVAL_MS = 10 * MINUTE_MS;
/** W20 (D25, §7). When the read at a failure fails, a reading of "used up" this recent still counts for the failed turn. */
export const BALANCE_FALLBACK_MAX_AGE_MS = 10 * MINUTE_MS;
/**
 * W17 part 3 (§13). The host lets one extension backend have 16 `harness` calls (`ctx.harnesses.describe`) pending at once, and fails
 * every call beyond that at once (`HOST_CALL_LIMITS.harness`, host 0.48). The catalog describes its agents this many at a time, so a
 * catalog of any size, and a stalled call or two, stay far under the host's 16 and no call is turned away.
 */
export const MAX_CONCURRENT_HARNESS_DESCRIBES = 4;
export const HEALTH_POLL_INTERVAL_MS = 30 * SECOND_MS;
/** D17 (§14). How often the floating ask card polls the backend while the window is visible. */
export const ASK_POLL_INTERVAL_MS = 5 * SECOND_MS;
export const HEARTBEAT_STALE_AFTER_MS = 90 * SECOND_MS;
export const SCAN_STALE_AFTER_MS = 5 * MINUTE_MS;
export const NOTIFICATION_TIMEOUT_MS = 3 * SECOND_MS;
export const MAX_RETAINED_TERMINAL_RUNS = 200;
export const MAX_RETAINED_INCIDENTS = 200;
export const BACKEND_LOG_ROTATE_BYTES = MIB;
export const BACKEND_LOG_FILE_COUNT = 2;
