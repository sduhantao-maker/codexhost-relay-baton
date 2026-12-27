import {
  defaultModelsOf, describeAsking, isCustomStep, isRunningInPlace, isWaitingInPlace, previewNextStep, selectChain, validCustomChoice,
} from "../core/chain.js";
import type { DefaultModels } from "../core/chain.js";
import {
  MAX_CHAIN_ID_LENGTH, MAX_CHAIN_NAME_CODE_UNITS, MAX_CHAINS,
  MAX_EXCLUDED_FOLDERS, MAX_EXCLUDED_THREADS, MAX_GRACE_MS, MAX_HARNESS_CHAIN_OVERRIDES,
  MAX_HOPS, MAX_PERSISTED_CWD_BYTES, MAX_PERSISTED_ID_CHARS, MAX_PERSISTED_TITLE_CODE_UNITS,
  MAX_RPC_RETURN_BYTES, MAX_SETTINGS_BYTES, MAX_SNAPSHOT_INCIDENTS, MAX_SNAPSHOT_TERMINAL_RUNS,
  MAX_STEPS_PER_CHAIN, MAX_THREAD_CHAIN_OVERRIDES, MAX_WATCHED_THREADS,
  MIN_GRACE_MS, MIN_HOPS, RPC_HANDLER_TIMEOUT_MS,
} from "../core/limits.js";
import type { RelayThreadLinksV1 } from "../core/links.js";
import { isTerminal } from "../core/machine.js";
import type { Chain, PersistedState, PoolState, RelayRun, Settings, Step } from "../core/model.js";
import { clearPoolManually } from "../core/pools.js";
import type { Clock } from "../core/ports.js";
import { maskSecrets } from "../core/redact.js";
import type { PackageLanguage } from "../core/package.js";
import { RPC_METHODS } from "../core/rpc.js";
import type {
  CustomChoice, HarnessIcons, RpcError, RpcMethod, RpcResult, RpcReturns, RpcSuccess, RunAnswerChoice, RunSummary, StateSnapshot, WatchedThread,
} from "../core/rpc.js";
import { displayTitle } from "../core/title.js";
import type { BackendContext } from "../host/types.js";
import { StoreError } from "../node/store.js";

const methods = RPC_METHODS;
type ErrorCode = RpcError["error"]["code"];
type Watching = Omit<StateSnapshot["watching"], "threads"> & {
  threads: Omit<WatchedThread, "chainId" | "chainSource" | "next">[];
};

export interface RpcRuntime {
  clock: Clock;
  getState(): PersistedState;
  getSettings(): Settings;
  getSettingsRevision(): number;
  getHealth(): RpcSuccess["health.get"];
  getWatching(): Watching;
  getHarnesses(): Pick<StateSnapshot, "harnesses" | "harnessesAt">;
  /** W17 (§13). The agents' icons. `state.get` carries only their version. */
  getHarnessIcons(): HarnessIcons;
  /** D22 (§12.1). Called after a chain was deleted: the pins that named it are dead now and go, and with one chain left, all of them go. */
  chainDeleted(): void;
  getThreadLinks(): RelayThreadLinksV1;
  transact<T>(task: () => Promise<RpcResult<T>>): Promise<RpcResult<T>>;
  transactSettings?<T>(task: () => Promise<RpcResult<T>>): Promise<RpcResult<T>>;
  writeState(state: PersistedState): Promise<PersistedState>;
  writeSettings(settings: Settings): Promise<void>;
  updateRun(runId: string, action: "cancel" | "release"): Promise<RpcResult<RunSummary>>;
  answerRun(runId: string, choice: RunAnswerChoice): Promise<RpcResult<RunSummary>>;
  poolsChanged(): void;
  refreshHarnesses(): void;
  dryRunStart(threadId: string): RpcReturns["dryRun.start"];
  dryRunGet(jobId: string): RpcReturns["dryRun.get"];
  simulateFailure(threadId: string, signal?: AbortSignal): Promise<RpcReturns["dev.simulateFailure"]>;
  /** W28 (§15). The language to answer in, as it is now. */
  language(): PackageLanguage;
  /** W28 (§16). Takes the language an interface is in, and keeps it on file when it changes. */
  reportLanguage(language: PackageLanguage): Promise<void>;
}

const messages: Record<ErrorCode, [en: string, zh: string]> = {
  LOADING: ["Relay Baton is starting.", "接力棒正在启动。"],
  TIMEOUT: ["The operation timed out.", "操作超时。"],
  INVALID: ["The supplied parameters are invalid.", "参数无效。"],
  NOT_FOUND: ["The requested item was not found.", "找不到指定的项目。"],
  CONFLICT: ["The operation is unavailable in the current state.", "当前状态下无法执行此操作。"],
  STALE: ["The data has changed. Refresh and try again.", "数据已更新，请刷新后重试。"],
  TOO_LARGE: ["The data exceeds the size limit.", "数据超过大小上限。"],
  FROZEN: ["Relay Baton is frozen.", "接力棒已冻结。"],
  PERSIST_FAILED: ["The operation could not be saved.", "无法保存此操作。"],
  // §6.12: group members are relayed now; a rehearsal on one of their turns would really replace the member.
  GROUP_TURN: [
    "A turn delivered by a group chat can't be simulated, so a rehearsal never replaces a group member.",
    "群聊送来的一轮不能模拟，免得演练时换掉群成员。",
  ],
  // W14 (D18): a conversation that sits on a seat is relayed with the seat, so a rehearsal on it would replace the member.
  GROUP_SEAT: [
    "This conversation sits on a group chat seat, so a rehearsal never replaces a group member.",
    "这个会话坐着群座位，演练不换座位。",
  ],
};

export type RpcErrorReason = "enableWithoutSteps" | "parentsUnknown" | "turnUnreadable";

export class RpcFailure extends Error {
  constructor(readonly code: ErrorCode, readonly reason?: RpcErrorReason) {
    super(code);
  }
}

export function rpcError(code: ErrorCode, language: PackageLanguage, reason?: RpcErrorReason): RpcError {
  const at = language === "zh" ? 1 : 0;
  const message = reason === "enableWithoutSteps"
    ? ["Add an enabled step to a relay chain before enabling Relay Baton.", "请先在接力链中添加已启用的步骤。"][at]!
    : reason === "parentsUnknown"
      ? ["Parent-child relationships have not finished checking yet. Wait a few seconds and try again.", "父子关系还没查完，稍等几秒再试。"][at]!
      : reason === "turnUnreadable"
        ? ["Could not read this turn's content. Try again later.", "读不到这一轮的内容，稍后再试。"][at]!
        : messages[code][at];
  return { error: { code, message } };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new RpcFailure("INVALID");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new RpcFailure("INVALID");
  return value as Record<string, unknown>;
}

function namedFields(value: unknown, names: readonly string[]): Record<string, unknown> {
  const record = asRecord(value);
  if (Object.keys(record).some((key) => !names.includes(key))) throw new RpcFailure("INVALID");
  return record;
}

function assertValid(condition: unknown): asserts condition {
  if (!condition) throw new RpcFailure("INVALID");
}

function assertSize(condition: unknown): asserts condition {
  if (!condition) throw new RpcFailure("TOO_LARGE");
}

function assertId(value: unknown, max = MAX_PERSISTED_ID_CHARS): asserts value is string {
  assertValid(typeof value === "string" && value.length > 0 && value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value));
  assertSize(value.length <= max || (value.length <= 2 * max && [...value].length <= max));
}

function assertCount(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  assertValid(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
}

function assertUnmasked(value: string): void {
  assertValid(maskSecrets(value) === value);
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

export const SETTINGS_REVISION_FIELD = "relaySettingsRevision";
const MAX_LINK_REVISION_HEX = "f".repeat(64);

/** Settings added after the first release. A file that lacks one reads it back as the default, so leaving it out loses nothing. */
const LATER_SETTINGS = [["askBeforeRelay", false], ["groupMembers", "relay"], ["relayChildren", true]] as const;

export function settingsForStorage(settings: Settings, revision: number, revisionOnly: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...settings, [SETTINGS_REVISION_FIELD]: revision };
  // Keep an old, full-size configuration writable when only the link revision changes: it never stored the later fields.
  for (const [name, fallback] of LATER_SETTINGS) {
    if (jsonBytes(payload) <= MAX_SETTINGS_BYTES) break;
    assertSize(revisionOnly && settings[name] === fallback);
    delete payload[name];
  }
  assertSize(jsonBytes(payload) <= MAX_SETTINGS_BYTES);
  return payload;
}

// `deadline` was retired in W9 (§5, §6.3, I23). It is no longer a setting, so a patch or a full write that carries it is INVALID.
const settingFields = [
  "enabled", "defaultChainId", "chainByHarness", "chainByThread", "excludeThreads", "excludeFolders",
  "graceMs", "maxHops", "maxConcurrentStarts", "keepAwake", "readHostLog", "relayChildren", "groupMembers", "askBeforeRelay", "accent", "glass",
  "threadLinksRevision",
] as const satisfies readonly (keyof Settings)[];
const patchFields = settingFields.filter((name) => name !== "threadLinksRevision");
const RETIRED_SETTING_FIELDS = ["deadline"] as const;

/** Settings written by an older version are read without the fields that no longer exist (I23). */
export function withoutRetiredSettings(values: Record<string, unknown>): Record<string, unknown> {
  const kept = { ...values };
  for (const field of RETIRED_SETTING_FIELDS) delete kept[field];
  return kept;
}

function validateMappings(value: unknown, max: number): void {
  const entries = Object.entries(asRecord(value));
  assertSize(entries.length <= max);
  for (const [key, target] of entries) {
    assertId(key);
    assertId(target, MAX_CHAIN_ID_LENGTH);
  }
}

export function parseSettings(value: unknown, stored?: Record<string, unknown>): Settings {
  const settings = namedFields(value, settingFields);
  assertValid(typeof settings.enabled === "boolean" && typeof settings.readHostLog === "boolean" &&
    typeof settings.relayChildren === "boolean" && typeof settings.askBeforeRelay === "boolean" &&
    typeof settings.glass === "boolean" && typeof settings.threadLinksRevision === "string" &&
    settings.maxConcurrentStarts === 1);
  assertValid(settings.keepAwake === "off" || settings.keepAwake === "runs" || settings.keepAwake === "watching");
  assertValid(settings.groupMembers === "relay" || settings.groupMembers === "remind");
  assertValid(settings.accent === "cyan" || settings.accent === "blue" || settings.accent === "ink" || settings.accent === "amber");
  assertId(settings.defaultChainId, MAX_CHAIN_ID_LENGTH);
  assertCount(settings.graceMs, MIN_GRACE_MS, MAX_GRACE_MS);
  assertCount(settings.maxHops, MIN_HOPS, MAX_HOPS);
  validateMappings(settings.chainByHarness, MAX_HARNESS_CHAIN_OVERRIDES);
  validateMappings(settings.chainByThread, MAX_THREAD_CHAIN_OVERRIDES);
  assertValid(Array.isArray(settings.excludeThreads) && Array.isArray(settings.excludeFolders));
  assertSize(settings.excludeThreads.length <= MAX_EXCLUDED_THREADS && settings.excludeFolders.length <= MAX_EXCLUDED_FOLDERS);
  for (const id of settings.excludeThreads) assertId(id);
  for (const cwd of settings.excludeFolders) {
    assertValid(typeof cwd === "string" && cwd.startsWith("/") && !cwd.includes("\0"));
    assertSize(Buffer.byteLength(cwd) <= MAX_PERSISTED_CWD_BYTES);
  }
  const encoded = stored ?? {
    ...settings,
    threadLinksRevision: (settings.threadLinksRevision as string).length >= MAX_LINK_REVISION_HEX.length
      ? settings.threadLinksRevision
      : MAX_LINK_REVISION_HEX,
    [SETTINGS_REVISION_FIELD]: Number.MAX_SAFE_INTEGER,
  };
  assertSize(jsonBytes(encoded) <= MAX_SETTINGS_BYTES);
  return structuredClone(settings) as unknown as Settings;
}

function parseChain(value: unknown): Chain {
  const chain = namedFields(value, ["id", "name", "steps", "whenExhausted"]);
  assertId(chain.id, MAX_CHAIN_ID_LENGTH);
  assertUnmasked(chain.id);
  assertValid(typeof chain.name === "string" && Array.isArray(chain.steps) &&
    (chain.whenExhausted === "wait" || chain.whenExhausted === "stop"));
  assertUnmasked(chain.name);
  assertSize(chain.name.length <= MAX_CHAIN_NAME_CODE_UNITS && chain.steps.length <= MAX_STEPS_PER_CHAIN);
  const ids = new Set<string>();
  const steps = Array.from(chain.steps, (item: unknown): Step => {
    const step = namedFields(item, ["id", "harnessId", "modelId", "thinkingOptionId", "pool", "enabled"]);
    assertId(step.id);
    assertUnmasked(step.id);
    // D27: the name of a custom step (a user's choice added to one run) is not for the user's chain: it tells the two apart.
    assertValid(!isCustomStep({ id: step.id }));
    assertId(step.harnessId);
    assertUnmasked(step.harnessId);
    assertValid(typeof step.enabled === "boolean" && !ids.has(step.id));
    ids.add(step.id);
    const result: Step = { id: step.id, harnessId: step.harnessId, enabled: step.enabled };
    for (const field of ["modelId", "thinkingOptionId", "pool"] as const) {
      if (step[field] === undefined) continue;
      assertId(step[field]);
      assertUnmasked(step[field]);
      result[field] = step[field];
    }
    return result;
  });
  return { id: chain.id, name: chain.name, whenExhausted: chain.whenExhausted, steps };
}

function parseAnswerChoice(value: unknown): RunAnswerChoice {
  const record = asRecord(value);
  if (record.kind === "plan" || record.kind === "decline" || record.kind === "resume") {
    namedFields(record, ["kind"]);
    return { kind: record.kind };
  }
  if (record.kind === "step") {
    const { stepId } = namedFields(record, ["kind", "stepId"]);
    assertId(stepId);
    return { kind: "step", stepId };
  }
  if (record.kind === "custom") {
    // D27. The ids are checked like those of a chain step: they are stored in the run, and must not look like a credential.
    const { harnessId, modelId, thinkingOptionId } = namedFields(record, ["kind", "harnessId", "modelId", "thinkingOptionId"]);
    assertId(harnessId);
    assertUnmasked(harnessId);
    const choice: CustomChoice = { kind: "custom", harnessId };
    for (const [field, value] of [["modelId", modelId], ["thinkingOptionId", thinkingOptionId]] as const) {
      if (value === undefined) continue;
      assertId(value);
      assertUnmasked(value);
      choice[field] = value;
    }
    return choice;
  }
  throw new RpcFailure("INVALID");
}

export function summarizeRun(run: RelayRun, pools: Readonly<Record<string, PoolState>> = {}, now = 0, defaults?: DefaultModels): RunSummary {
  return {
    id: run.id, state: run.state, stateSince: run.stateSince, hold: run.hold, sendRevoked: run.sendRevoked,
    originThreadId: run.origin.threadId, originTitle: run.origin.title, cwd: run.cwd,
    chainName: run.chain.name, chainId: run.chain.id,
    ...(run.group === undefined ? {} : {
      group: {
        roomTitle: run.group.roomTitle, displayName: run.group.displayName,
        ...(run.group.seatedAt === undefined ? {} : { seatedAt: run.group.seatedAt }),
        ...(run.group.seatedThreadId === undefined ? {} : { seatedThreadId: run.group.seatedThreadId }),
      },
    }),
    ...(run.note === undefined ? {} : { note: run.note }),
    ...(run.noteCode === undefined ? {} : { noteCode: run.noteCode }),
    ...(run.graceUntil === undefined ? {} : { graceUntil: run.graceUntil }),
    ...(run.retryAt === undefined ? {} : { retryAt: run.retryAt }),
    ...(run.deadlineAt === undefined ? {} : { deadlineAt: run.deadlineAt }),
    ...(run.state !== "asking" ? {} : { asking: describeAsking(run, pools, now, defaults) }),
    ...(isWaitingInPlace(run) || isRunningInPlace(run) ? { inPlace: true as const } : {}),
    batons: run.batons.map(({ threadId, harnessId, modelId, startedAt, endedAt, outcome, failureRule, pool }) => ({
      threadId, harnessId, startedAt, pool,
      ...(modelId === undefined ? {} : { modelId }),
      ...(endedAt === undefined ? {} : { endedAt }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(failureRule === undefined ? {} : { failureRule }),
    })),
    attempts: run.attempts.map(({ n, harnessId, modelId, outcome, errorCode, threadId, sentAt }) => ({
      n, harnessId, outcome,
      ...(modelId === undefined ? {} : { modelId }),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(threadId === undefined ? {} : { threadId }),
      ...(sentAt === undefined ? {} : { sentAt }),
    })),
  };
}

function fitSnapshot(snapshot: StateSnapshot, protectedRuns: number): void {
  let bytes = jsonBytes({ ok: snapshot });
  function trim(items: unknown[], keep: number, front = false): void {
    while (bytes > MAX_RPC_RETURN_BYTES && items.length > keep) {
      const removed = front ? items.shift() : items.pop();
      bytes -= jsonBytes(removed) + Number(items.length > 0);
    }
  }

  trim(snapshot.watching.threads, 0);
  trim(snapshot.runs, protectedRuns);
  trim(snapshot.incidents, 0);
  trim(snapshot.harnesses, 0);
  for (const run of snapshot.runs) {
    trim(run.attempts, 1, true);
    trim(run.batons, 1, true);
  }
  // Preserve the release controls even if the full histories and display paths do not fit.
  for (const run of snapshot.runs) {
    if (bytes <= MAX_RPC_RETURN_BYTES) return;
    bytes -= jsonBytes(run.cwd) - jsonBytes("");
    run.cwd = "";
    trim(run.attempts, 0);
    trim(run.batons, 0);
  }
  while (bytes > MAX_RPC_RETURN_BYTES) {
    const index = snapshot.chains.findLastIndex((chain) => chain.id !== snapshot.settings.defaultChainId);
    if (index === -1) break;
    const [removed] = snapshot.chains.splice(index, 1);
    bytes -= jsonBytes(removed) + Number(snapshot.chains.length > 0);
  }
}

function readState(runtime: RpcRuntime): StateSnapshot {
  const state = runtime.getState();
  const settings = runtime.getSettings();
  const { health, heartbeatAt } = runtime.getHealth();
  const loading = health === "loading";
  const watching = runtime.getWatching();
  const now = runtime.clock.now();
  const catalog = runtime.getHarnesses();
  // W22 (D27): what the page previews, what the question offers and what the relay picks go by the same defaults.
  const defaults = defaultModelsOf(catalog.harnesses);
  const threads = loading ? [] : watching.threads.slice(0, MAX_WATCHED_THREADS)
    .filter(({ threadId, harnessId }) => threadId.length <= 2 * MAX_PERSISTED_ID_CHARS && harnessId.length <= 2 * MAX_PERSISTED_ID_CHARS)
    .map((thread): WatchedThread => {
      const selection = selectChain(state.chains, settings, thread);
      return {
        ...thread,
        cwd: Buffer.byteLength(thread.cwd) <= MAX_PERSISTED_CWD_BYTES ? thread.cwd : "",
        title: displayTitle(thread.title, MAX_PERSISTED_TITLE_CODE_UNITS),
        chainId: selection?.chain.id ?? settings.defaultChainId,
        chainSource: selection?.source ?? "default",
        next: selection ? previewNextStep(selection.chain, state, thread.harnessId, now, defaults) : { kind: "none" },
      };
    });
  const ordered = loading ? [] : [...state.runs].sort((left, right) => right.updatedAt - left.updatedAt);
  const protectedRuns = ordered.filter((run) => !isTerminal(run.state) || run.hold);
  const recentRuns = ordered.filter((run) => isTerminal(run.state) && !run.hold).slice(0, MAX_SNAPSHOT_TERMINAL_RUNS);
  const snapshot: StateSnapshot = {
    health, heartbeatAt, revision: state.revision, settings, settingsRevision: runtime.getSettingsRevision(),
    chains: loading ? [] : [...state.chains],
    harnesses: loading ? [] : [...catalog.harnesses],
    harnessesAt: loading ? 0 : catalog.harnessesAt,
    harnessIconsVersion: runtime.getHarnessIcons().version,
    watching: { ...watching, count: loading ? 0 : watching.count, threads },
    runs: [...protectedRuns, ...recentRuns].map((run) => summarizeRun(run, state.pools, now, defaults)),
    incidents: loading ? [] : [...state.incidents].sort((left, right) => right.at - left.at).slice(0, MAX_SNAPSHOT_INCIDENTS),
    pools: loading ? {} : state.pools,
    threadLinksRevision: settings.threadLinksRevision,
  };
  fitSnapshot(snapshot, protectedRuns.length);
  return snapshot;
}

function readiness(runtime: RpcRuntime, write: boolean): RpcError | undefined {
  const { health } = runtime.getHealth();
  if (health === "loading") return rpcError("LOADING", runtime.language());
  if (write && (health === "faulted" || health === "stateUnreadable")) return rpcError("FROZEN", runtime.language());
  return undefined;
}

function handleError(error: unknown, language: PackageLanguage): RpcError {
  if (error instanceof RpcFailure) return rpcError(error.code, language, error.reason);
  if (error instanceof StoreError) {
    if (error.code === "STATE_FULL") return rpcError("TOO_LARGE", language);
    if (error.code === "INVALID_DATA") return rpcError("INVALID", language);
    if (error.code === "STALE") return rpcError("STALE", language);
  }
  return rpcError("PERSIST_FAILED", language);
}

export function registerRpc(ctx: Pick<BackendContext, "handle">, runtime: RpcRuntime): void {
  const fail = (code: ErrorCode, reason?: RpcErrorReason) => rpcError(code, runtime.language(), reason);

  function register<M extends RpcMethod>(
    method: M,
    handle: (params: unknown, signal: AbortSignal) => RpcResult<RpcSuccess[M]> | Promise<RpcResult<RpcSuccess[M]>>,
    access?: "read" | "write",
  ): void {
    ctx.handle(method, async (params) => {
      const blocked = access && readiness(runtime, access === "write");
      if (blocked) return blocked;
      let cancel = () => {};
      const abort = new AbortController();
      const deadline = new Promise<RpcError>((resolve) => {
        cancel = runtime.clock.setTimeout(() => {
          abort.abort();
          resolve(fail("TIMEOUT"));
        }, RPC_HANDLER_TIMEOUT_MS);
      });
      try {
        const response = await Promise.race([handle(params, abort.signal), deadline]);
        return jsonBytes(response) <= MAX_RPC_RETURN_BYTES ? response : fail("TOO_LARGE");
      } catch (error) {
        return handleError(error, runtime.language());
      } finally {
        abort.abort();
        cancel();
      }
    });
  }

  function write<M extends RpcMethod>(
    method: M,
    handle: (params: unknown) => Promise<RpcResult<RpcSuccess[M]>>,
  ): void {
    register(method, (params) => runtime.transact<RpcSuccess[M]>(async () => readiness(runtime, true) ?? await handle(params)), "write");
  }

  function writeSettingsRpc<M extends RpcMethod>(
    method: M,
    handle: (params: unknown) => Promise<RpcResult<RpcSuccess[M]>>,
  ): void {
    const run = runtime.transactSettings ?? runtime.transact;
    register(method, (params) => run<RpcSuccess[M]>(async () => readiness(runtime, true) ?? await handle(params)), "write");
  }

  async function changeSettings(
    expected: unknown,
    change: (settings: Settings) => unknown,
  ): Promise<RpcReturns["settings.update"]> {
    assertCount(expected);
    if (expected !== runtime.getSettingsRevision()) return fail("STALE");
    const current = runtime.getSettings();
    const next = parseSettings(change(current));
    const { chains } = runtime.getState();
    if (next.defaultChainId !== current.defaultChainId && !chains.some((chain) => chain.id === next.defaultChainId)) {
      return fail("NOT_FOUND");
    }
    if (next.enabled && !current.enabled && !chains.some((chain) => chain.steps.some((step) => step.enabled))) {
      return fail("INVALID", "enableWithoutSteps");
    }
    await runtime.writeSettings(next);
    return { ok: { settings: runtime.getSettings(), settingsRevision: runtime.getSettingsRevision() } };
  }

  async function changeChains(
    expected: unknown,
    change: (chains: Chain[]) => Chain[],
  ): Promise<RpcReturns["chains.save"]> {
    assertCount(expected);
    const state = runtime.getState();
    if (expected !== state.revision) return fail("STALE");
    const chains = change(state.chains);
    const committed = await runtime.writeState({ ...state, chains });
    return { ok: { chains: committed.chains, revision: committed.revision } };
  }

  register(methods.stateGet, () => ({ ok: readState(runtime) }));
  register(methods.healthGet, () => ({ ok: runtime.getHealth() }));
  register(methods.threadLinksGet, () => ({ ok: runtime.getThreadLinks() }), "read");
  register(methods.harnessesIcons, () => ({ ok: runtime.getHarnessIcons() }), "read");

  writeSettingsRpc(methods.settingsUpdate, async (params) => {
    const { patch, expectSettingsRevision } = namedFields(params, ["patch", "expectSettingsRevision"]);
    return changeSettings(expectSettingsRevision, (settings) => {
      // A `deadline` key, even null, is not in patchFields and so is rejected here (I23).
      const changes = namedFields(patch, patchFields);
      return { ...settings, ...changes };
    });
  });
  writeSettingsRpc(methods.threadsExclude, async (params) => {
    const { threadId, excluded, expectSettingsRevision } = namedFields(params, ["threadId", "excluded", "expectSettingsRevision"]);
    return changeSettings(expectSettingsRevision, (settings) => {
      assertId(threadId);
      assertValid(typeof excluded === "boolean");
      const excludeThreads = new Set(settings.excludeThreads);
      if (excluded) excludeThreads.add(threadId);
      else excludeThreads.delete(threadId);
      return { ...settings, excludeThreads: [...excludeThreads] };
    });
  });
  writeSettingsRpc(methods.threadsSetChain, async (params) => {
    const { threadId, chainId, expectSettingsRevision } = namedFields(params, ["threadId", "chainId", "expectSettingsRevision"]);
    return changeSettings(expectSettingsRevision, (settings) => {
      assertId(threadId);
      if (chainId === null) {
        const chainByThread = { ...settings.chainByThread };
        delete chainByThread[threadId];
        return { ...settings, chainByThread };
      }
      assertId(chainId, MAX_CHAIN_ID_LENGTH);
      if (!runtime.getState().chains.some((chain) => chain.id === chainId)) throw new RpcFailure("NOT_FOUND");
      return { ...settings, chainByThread: { ...settings.chainByThread, [threadId]: chainId } };
    });
  });
  write(methods.chainsSave, async (params) => {
    const { chain, expectRevision } = namedFields(params, ["chain", "expectRevision"]);
    return changeChains(expectRevision, (chains) => {
      const next = parseChain(chain);
      const index = chains.findIndex(({ id }) => id === next.id);
      if (index !== -1) return chains.with(index, next);
      assertSize(chains.length < MAX_CHAINS);
      return [...chains, next];
    });
  });
  write(methods.chainsDelete, async (params) => {
    const { id, expectRevision } = namedFields(params, ["id", "expectRevision"]);
    const result = await changeChains(expectRevision, (chains) => {
      assertId(id, MAX_CHAIN_ID_LENGTH);
      if (id === runtime.getSettings().defaultChainId) throw new RpcFailure("CONFLICT");
      const remaining = chains.filter((chain) => chain.id !== id);
      if (remaining.length === chains.length) throw new RpcFailure("NOT_FOUND");
      return remaining;
    });
    // The cleanup decides for itself what is left to drop. It is not waited for: it queues behind the settings writes.
    if ("ok" in result) runtime.chainDeleted();
    return result;
  });
  for (const [method, action] of [[methods.runsCancel, "cancel"], [methods.runsRelease, "release"]] as const) {
    write(method, async (params) => {
      const { runId } = namedFields(params, ["runId"]);
      assertId(runId);
      return runtime.updateRun(runId, action);
    });
  }
  write(methods.runsAnswer, async (params) => {
    const { runId, choice } = namedFields(params, ["runId", "choice"]);
    assertId(runId);
    const answer = parseAnswerChoice(choice);
    // D27: a custom choice has to be one the catalog offers: the agent is in it, and the model and thinking level are the agent's.
    if (answer.kind === "custom") assertValid(validCustomChoice(runtime.getHarnesses().harnesses, answer));
    return runtime.answerRun(runId, answer);
  });
  write(methods.poolsClear, async (params) => {
    const { pool, expectVersion } = namedFields(params, ["pool", "expectVersion"]);
    assertId(pool);
    assertCount(expectVersion);
    const state = runtime.getState();
    const changed = clearPoolManually(state, pool, expectVersion);
    if (changed.status === "stale") return fail("STALE");
    const { pools } = await runtime.writeState({ ...state, ...changed.state });
    runtime.poolsChanged();
    return { ok: { pools } };
  });
  register(methods.harnessesRefresh, () => {
    runtime.refreshHarnesses();
    return { ok: { refreshing: true } };
  }, "write");
  register(methods.dryRunStart, (params) => {
    const { threadId } = namedFields(params, ["threadId"]);
    assertId(threadId);
    return runtime.dryRunStart(threadId);
  }, "write");
  register(methods.dryRunGet, (params) => {
    const { jobId } = namedFields(params, ["jobId"]);
    assertId(jobId);
    return runtime.dryRunGet(jobId);
  }, "read");
  // W28 (§13): refused while loading, as a read is; the interface then reports again after its next read that works.
  register(methods.uiLanguage, async (params) => {
    const { language } = namedFields(params, ["language"]);
    assertValid(language === "zh" || language === "en");
    await runtime.reportLanguage(language);
    return { ok: {} };
  }, "read");
  register(methods.devSimulateFailure, (params, signal) => {
    const { threadId } = namedFields(params, ["threadId"]);
    assertId(threadId);
    return runtime.simulateFailure(threadId, signal);
  }, "write");
}
