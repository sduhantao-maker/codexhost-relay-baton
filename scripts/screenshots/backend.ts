/** In-memory RPC double for the page tests and screenshot harness. All sample data is fictional. */
import {
  DEFAULT_GRACE_MS, DEFAULT_MAX_HOPS, DRY_RUN_TTL_MS, MAX_CHAINS, MAX_DRY_RUN_JOBS,
  MAX_PERSISTED_ID_CHARS, MAX_STEPS_PER_CHAIN,
} from "../../src/core/limits.js";
import type { AgentIcon } from "../../src/core/agent-icon.js";
import { validCustomChoice } from "../../src/core/chain.js";
import type { Chain, Settings } from "../../src/core/model.js";
import type { HarnessInfo, RpcError, RpcMethod, RpcParams, RpcReturns, RunSummary, StateSnapshot, WatchedThread } from "../../src/core/rpc.js";
import type { BackendApi } from "../../src/host/types.js";

const MINUTE = 60_000;
const dryRunText = `# 接力任务（第 1 棒）

## 原始任务
核对观测索引中的日期、图号和站点编号。
把需要人工复核的条目记到 notes/review.md。

## 最近的用户要求
先校对样例批次 A，保留原始观测表。

## 中断时的进度
已核对 18 条记录，其中 2 条日期待确认。
接下来对照图例检查站点编号。

## 工作区快照
分支：review/field-atlas
修改：notes/review.md

## 接力记录
- codex://threads/demo-index

## 没有取得的内容
- 之前各轮的结论`;

export function createDemoSnapshot(locale = "en", now = Date.now()): StateSnapshot {
  const copy = (zh: string, en: string) => locale.startsWith("zh") ? zh : en;
  const chains: Chain[] = [
    {
      id: "default", name: "", whenExhausted: "wait",
      steps: [
        { id: "step-cedar", harnessId: "codex", modelId: "cedar-pro", thinkingOptionId: "medium", enabled: true },
        { id: "step-lark", harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "low", enabled: true },
        { id: "step-wren", harnessId: "pi", modelId: "wren-mini", pool: "weekend", enabled: true },
        { id: "step-spare", harnessId: "example-harness", modelId: "retired-model", pool: "weekend", enabled: false },
      ],
    },
    {
      id: "quick-review", name: copy("快速校对", "Quick review"), whenExhausted: "wait",
      steps: [{ id: "step-review", harnessId: "codex", modelId: "cedar-lite", enabled: true }],
    },
  ];
  const harnesses: HarnessInfo[] = [
    {
      id: "codex", name: "Codex", available: true, defaultModelId: "cedar-pro", defaultThinkingOptionId: "medium",
      permissionNote: "fullAccess", quotaDetectable: true,
      models: [{ id: "cedar-pro", label: "Cedar Pro", thinking: ["low", "medium", "high"] }, { id: "cedar-lite", label: "Cedar Lite", thinking: ["low", "medium"] }],
    },
    {
      id: "claude-code", name: "Claude Code", available: true, defaultModelId: "lark-mid", defaultThinkingOptionId: "low",
      permissionNote: "auto", quotaDetectable: true,
      models: [{ id: "lark-mid", label: "Lark Mid", thinking: ["low", "high"] }],
    },
    {
      id: "pi", name: "pi", available: true, defaultModelId: "wren-mini", permissionNote: "native", quotaDetectable: false,
      models: [{ id: "wren-mini", label: "Wren Mini", thinking: [] }],
    },
    {
      id: "example-harness", name: copy("示例智能体", "Example harness"), available: false,
      unavailableReason: copy("未配置", "Not configured"), permissionNote: "unverified", quotaDetectable: "unverified", models: [],
    },
  ];
  const cwd = "~/example/field-atlas";
  const originTitle = copy("校对野外图册", "Proofread the field atlas");
  // Three running conversations, then an idle one and one that is set to not relay (running first, as the backend sends them).
  const recent: WatchedThread[] = [
    { threadId: "demo-index", title: copy("整理观测索引", "Organize observation index"), harnessId: "codex", cwd, excluded: false, topLevel: true, running: true, lastActiveAt: now - 20_000, chainId: "default", chainSource: "harness", next: { kind: "step", harnessId: "claude-code", modelId: "lark-mid" } },
    { threadId: "demo-review", title: copy("审核图件标注", "Review map annotations"), harnessId: "pi", cwd, excluded: false, topLevel: true, running: true, lastActiveAt: now - MINUTE, chainId: "quick-review", chainSource: "thread", next: { kind: "wait", retryAt: now + 18 * MINUTE } },
    { threadId: "demo-metadata", title: copy("整理样本元数据", "Organize sample metadata"), harnessId: "pi", cwd, excluded: false, topLevel: true, running: true, lastActiveAt: now - 2 * MINUTE, chainId: "default", chainSource: "default", next: { kind: "step", harnessId: "claude-code", modelId: "lark-mid" } },
    { threadId: "demo-draft", title: copy("起草图例说明", "Draft the legend notes"), harnessId: "claude-code", cwd, excluded: false, topLevel: true, running: false, lastActiveAt: now - 47 * MINUTE, chainId: "quick-review", chainSource: "harness", next: { kind: "wait", retryAt: now + 18 * MINUTE } },
    { threadId: "demo-archive", title: copy("归档旧版图册", "Archive the old atlas"), harnessId: "pi", cwd, excluded: true, topLevel: true, running: false, lastActiveAt: now - 3 * 60 * MINUTE, chainId: "default", chainSource: "default", next: { kind: "step", harnessId: "claude-code", modelId: "lark-mid" } },
  ];
  return {
    health: "ok", heartbeatAt: now, revision: 7, settingsRevision: 4, harnessesAt: now - MINUTE, harnessIconsVersion: "demo",
    settings: {
      enabled: false, defaultChainId: "default", chainByHarness: { codex: "default", "claude-code": "quick-review" },
      chainByThread: { "demo-review": "quick-review" }, excludeThreads: ["demo-archive"], excludeFolders: ["~/example/archive"],
      graceMs: DEFAULT_GRACE_MS, maxHops: DEFAULT_MAX_HOPS, maxConcurrentStarts: 1,
      keepAwake: "watching", readHostLog: true, relayChildren: true, groupMembers: "relay", askBeforeRelay: false, accent: "cyan", glass: false, threadLinksRevision: "demo",
    },
    chains, harnesses,
    watching: {
      count: 3, lastScanAt: now - 5_000, lastSweepAt: now - 3 * MINUTE,
      atCapacity: false, reconciling: false, hostLog: "ok", lagMs: [14, 25, 19, 12, 16, 28, 30],
      threads: recent,
    },
    runs: [
      {
        id: "demo-held", state: "needsUser", stateSince: now - 32 * MINUTE, hold: true, sendRevoked: true,
        originThreadId: "demo-atlas", originTitle, cwd, chainName: "", chainId: "default",
        noteCode: "confirmationUnclear", note: "The new conversation exists, but task delivery could not be confirmed.",
        batons: [{ threadId: "demo-atlas", harnessId: "codex", startedAt: now - 54 * MINUTE, endedAt: now - 44 * MINUTE, outcome: "quota", failureRule: "codex-usage" }],
        attempts: [{ n: 1, harnessId: "claude-code", modelId: "lark-mid", outcome: "accepted", threadId: "demo-atlas-next", sentAt: now - 42 * MINUTE }],
      },
      {
        id: "demo-running", state: "running", stateSince: now - 6 * MINUTE, hold: false, sendRevoked: false,
        originThreadId: "demo-guide", originTitle: copy("整理图例规范", "Revise the legend guide"), cwd: "~/example/map-guide",
        chainName: copy("快速校对", "Quick review"), chainId: "quick-review",
        batons: [
          { threadId: "demo-guide", harnessId: "claude-code", startedAt: now - 17 * MINUTE, endedAt: now - 8 * MINUTE, outcome: "quota", failureRule: "external-log-quota" },
          { threadId: "demo-guide-next", harnessId: "codex", modelId: "cedar-lite", startedAt: now - 6 * MINUTE },
        ],
        attempts: [{ n: 1, harnessId: "codex", modelId: "cedar-lite", outcome: "accepted", threadId: "demo-guide-next", sentAt: now - 7 * MINUTE }],
      },
      {
        id: "demo-grace", state: "grace", stateSince: now - 42_000, graceUntil: now + 48_000, hold: false, sendRevoked: false,
        originThreadId: "demo-table", originTitle: copy("核对采样表", "Check the sampling table"), cwd: "~/example/sample-catalog",
        chainName: "", chainId: "default", batons: [{ threadId: "demo-table", harnessId: "codex", startedAt: now - 5 * MINUTE, endedAt: now - 42_000, outcome: "quota", failureRule: "codex-usage" }], attempts: [],
      },
    ],
    incidents: [
      { id: "demo-incident", threadId: "demo-label-set", title: copy("导出标注清单", "Export annotation list"), harnessId: "pi", turnId: "demo-turn", at: now - 3 * MINUTE, kind: "unknown", rule: "unknown" },
    ],
    pools: {
      codex: { version: 8, tries: 2, exhaustedAt: now - 42 * MINUTE, retryAt: now + 18 * MINUTE },
      weekend: { version: 9, tries: 1, exhaustedAt: now - 20 * MINUTE, retryAt: now + 10 * MINUTE, noAutoRecovery: true },
    },
    threadLinksRevision: "demo",
  };
}

const error = (code: RpcError["error"]["code"], message: string): RpcError => ({ error: { code, message } });
const stale = () => error("STALE", "The state has changed.");
const absent = () => error("NOT_FOUND", "The selected item is missing.");
const conflict = () => error("CONFLICT", "The action is unavailable in this state.");
const unused = () => error("INVALID", "The action is unused by this demo.");
const ok = <T>(value: T) => ({ ok: value });
const canCancel = ["grace", "asking", "packing", "queued", "waitingReset"];
const terminal = ["done", "stopped", "needsUser"];

/** `icons` is what `harnesses.icons` serves, under the snapshot's `harnessIconsVersion`. It has none unless the caller brings some. */
export function createFakeBackend(
  snapshot = createDemoSnapshot(), now = Date.now, icons: Record<string, AgentIcon> = {},
): BackendApi & { readonly snapshot: StateSnapshot } {
  const state = structuredClone(snapshot);
  const dryRunJobs = new Map<string, number>();
  const simulatedThreads = new Set<string>();
  let nextDryRunJob = 0;
  let nextSimulatedRun = 0;
  const settingsResult = () => ok({ settings: state.settings, settingsRevision: state.settingsRevision });
  const chainsResult = () => ok({ chains: state.chains, revision: state.revision });

  function watchedPreview(thread: WatchedThread): WatchedThread {
    const { settings, chains, harnesses, pools } = state;
    const explicit = settings.chainByThread[thread.threadId];
    const assigned = settings.chainByHarness[thread.harnessId];
    const selected = chains.find((chain) => chain.id === (explicit ?? assigned));
    const fallback = chains.find((chain) => chain.id === settings.defaultChainId);
    const chain = selected ?? fallback;
    const chainSource = selected ? (explicit ? "thread" : "harness") : "default";
    const excluded = settings.excludeThreads.includes(thread.threadId) || settings.excludeFolders.includes(thread.cwd);
    const candidates = chain?.steps.filter((step) =>
      step.enabled && harnesses.some((harness) => harness.id === step.harnessId && harness.available &&
        (!step.modelId || harness.models.some((model) => model.id === step.modelId))),
    ) ?? [];
    let next: WatchedThread["next"] = { kind: "none" };
    let nextRetry = Infinity;
    for (const step of candidates) {
      const pool = pools[step.pool || step.harnessId];
      if (pool?.noAutoRecovery) continue;
      if (pool && pool.retryAt > now()) {
        nextRetry = Math.min(nextRetry, pool.retryAt);
        continue;
      }
      next = { kind: "step", harnessId: step.harnessId, ...(step.modelId ? { modelId: step.modelId } : {}) };
      break;
    }
    if (next.kind === "none" && chain?.whenExhausted === "wait" && Number.isFinite(nextRetry)) {
      next = { kind: "wait", retryAt: nextRetry };
    }
    return { ...thread, chainId: chain?.id ?? settings.defaultChainId, chainSource, excluded, next };
  }

  function refreshPreviews() {
    state.watching.threads = state.watching.threads.map(watchedPreview);
    state.watching.hostLog = state.settings.readHostLog ? (state.watching.hostLog === "off" ? "ok" : state.watching.hostLog) : "off";
  }

  function changeSettings(patch: RpcParams["settings.update"]["patch"]) {
    state.settings = { ...state.settings, ...patch } as Settings;
    state.settingsRevision++;
    refreshPreviews();
    return settingsResult();
  }

  function changeRun(runId: string, change: (run: RunSummary) => RpcError | void) {
    const run = state.runs.find(({ id }) => id === runId);
    if (!run) return absent();
    const failure = change(run);
    if (failure) return failure;
    state.revision++;
    return ok(run);
  }

  const methods: { [M in RpcMethod]: (params: RpcParams[M]) => RpcReturns[M] } = {
    "ui.language": () => ({ ok: {} }),
    "state.get": () => ok(state),
    "health.get": () => ok({
      health: state.health, heartbeatAt: state.heartbeatAt, lastScanAt: state.watching.lastScanAt,
      monitoring: state.settings.enabled,
    }),
    "settings.update": ({ patch, expectSettingsRevision }) => {
      if (expectSettingsRevision !== state.settingsRevision) return stale();
      // The relay deadline was removed (design D6): the backend rejects any patch that carries one.
      if ("deadline" in patch) return error("INVALID", "The supplied parameters are invalid.");
      if (patch.enabled && !state.chains.some((chain) => chain.steps.some((step) => step.enabled))) {
        return error("INVALID", "Add an enabled step to a relay chain before turning relay on.");
      }
      return changeSettings(patch);
    },
    "chains.save": ({ chain, expectRevision }) => {
      if (expectRevision !== state.revision) return stale();
      const existing = state.chains.findIndex(({ id }) => id === chain.id);
      if (chain.steps.length > MAX_STEPS_PER_CHAIN || (existing < 0 && state.chains.length >= MAX_CHAINS)) {
        return error("TOO_LARGE", "The chain limit was reached.");
      }
      if (existing < 0) state.chains.push(chain);
      else state.chains[existing] = chain;
      state.revision++;
      refreshPreviews();
      return chainsResult();
    },
    "chains.delete": ({ id, expectRevision }) => {
      if (expectRevision !== state.revision) return stale();
      if (id === state.settings.defaultChainId) return conflict();
      if (!state.chains.some((chain) => chain.id === id)) return absent();
      state.chains = state.chains.filter((chain) => chain.id !== id);
      state.revision++;
      refreshPreviews();
      return chainsResult();
    },
    "threads.exclude": ({ threadId, excluded, expectSettingsRevision }) => {
      if (expectSettingsRevision !== state.settingsRevision) return stale();
      const excludeThreads = state.settings.excludeThreads.filter((id) => id !== threadId);
      if (excluded) excludeThreads.push(threadId);
      return changeSettings({ excludeThreads });
    },
    "threads.setChain": ({ threadId, chainId, expectSettingsRevision }) => {
      if (expectSettingsRevision !== state.settingsRevision) return stale();
      if (chainId !== null && !state.chains.some(({ id }) => id === chainId)) return absent();
      const chainByThread = { ...state.settings.chainByThread };
      if (chainId === null) delete chainByThread[threadId];
      else chainByThread[threadId] = chainId;
      return changeSettings({ chainByThread });
    },
    "runs.cancel": ({ runId }) => {
      const run = state.runs.find(({ id }) => id === runId);
      if (run?.state === "stopped") return ok(run);
      return changeRun(runId, (current) => {
        if (!canCancel.includes(current.state)) return conflict();
        current.state = "stopped";
        current.stateSince = now();
        current.sendRevoked = true;
        current.noteCode = "cancelled";
        current.note = "Relay was cancelled.";
      });
    },
    "runs.release": ({ runId }) => changeRun(runId, (run) => {
      if (!run.hold || !terminal.includes(run.state)) return conflict();
      run.hold = false;
    }),
    "runs.answer": ({ runId, choice }) => changeRun(runId, (run) => {
      if (run.state !== "asking") return conflict();
      if (choice.kind === "decline") {
        run.state = "stopped";
        run.stateSince = now();
        delete run.asking;
        run.noteCode = "declined";
        run.note = "You chose not to relay.";
        return;
      }
      if (choice.kind === "resume") {
        // W27: the conversation waits for its own quota and carries on; no new one is opened.
        const offer = run.asking?.resume;
        if (!offer) return conflict();
        run.state = "waitingReset";
        run.inPlace = true;
        run.retryAt = offer.retryAt ?? now();
        run.stateSince = now();
        delete run.asking;
        return;
      }
      if (choice.kind === "custom") {
        // D27: any agent, model and thinking level the catalog offers; the run takes it as a step of its own.
        if (!validCustomChoice(state.harnesses, choice)) return error("INVALID", "The supplied parameters are invalid.");
      } else {
        // D27: a step whose pool is out, or that was refused, can be chosen too. Only the plan needs a step that is available.
        const planned = choice.kind === "plan";
        const targetId = planned ? run.asking?.plannedStepId : choice.stepId;
        const opt = targetId ? run.asking?.options.find((item) => item.stepId === targetId) : undefined;
        if (!opt || (planned && !opt.available)) return conflict();
      }
      run.state = "packing";
      run.stateSince = now();
      delete run.asking;
    }),
    "pools.clear": ({ pool, expectVersion }) => {
      if (state.pools[pool]?.version !== expectVersion) return stale();
      delete state.pools[pool];
      state.revision++;
      refreshPreviews();
      return ok({ pools: state.pools });
    },
    "harnesses.refresh": () => {
      state.harnessesAt = now();
      return ok({ refreshing: true });
    },
    "harnesses.icons": () => ok({ version: state.harnessIconsVersion, icons }),
    "dryRun.start": () => {
      const at = now();
      for (const [id, expiresAt] of dryRunJobs) {
        if (expiresAt <= at) dryRunJobs.delete(id);
      }
      if (dryRunJobs.size >= MAX_DRY_RUN_JOBS) return conflict();
      const jobId = `demo-dry-run-${++nextDryRunJob}`;
      dryRunJobs.set(jobId, at + DRY_RUN_TTL_MS);
      return ok({ jobId });
    },
    "dryRun.get": ({ jobId }) => {
      const expiresAt = dryRunJobs.get(jobId);
      if (expiresAt === undefined || expiresAt <= now()) return ok({ status: "expired" });
      return ok({
        status: "done", text: dryRunText, bytes: new TextEncoder().encode(dryRunText).byteLength,
        missing: ["conclusions"],
      });
    },
    "threadLinks.get": () => ok({ version: 1, provider: "relay-baton", kind: "handoff", links: [], endpoints: {} }),
    "dev.simulateFailure": ({ threadId }) => {
      if (!state.settings.enabled || !threadId || threadId.length > MAX_PERSISTED_ID_CHARS
        || /[^\x21\x23-\x39\x3b-\x5b\x5d-\x7e]/u.test(threadId)) {
        return error("INVALID", "The supplied parameters are invalid.");
      }
      const thread = state.watching.threads.find((item) => item.threadId === threadId);
      if (!thread) return absent();
      if (thread.excluded || thread.topLevel !== true || simulatedThreads.has(threadId)) {
        return error("INVALID", "The supplied parameters are invalid.");
      }
      if (state.runs.some((run) => !terminal.includes(run.state) && (
        run.originThreadId === threadId || run.batons.some((baton) => baton.threadId === threadId) ||
        run.attempts.some((attempt) => attempt.threadId === threadId)
      ))) return conflict();
      const at = now();
      const runId = `demo-simulated-${++nextSimulatedRun}`;
      const chain = state.chains.find(({ id }) => id === thread.chainId);
      const asking = state.settings.askBeforeRelay;
      const enabledSteps = chain?.steps.filter((step) => step.enabled) ?? [];
      state.runs.push({
        id: runId,
        state: asking ? "asking" : "grace",
        stateSince: at,
        ...(asking
          ? {
            asking: {
              ...(enabledSteps[0] ? { plannedStepId: enabledSteps[0].id } : {}),
              askReminderAt: at + 10 * MINUTE,
              options: enabledSteps.map((step) => {
                const poolKey = step.pool || step.harnessId;
                const pool = state.pools[poolKey];
                const unavailable = Boolean(pool && (pool.noAutoRecovery || pool.retryAt > at));
                return {
                  stepId: step.id, harnessId: step.harnessId,
                  ...(step.modelId === undefined ? {} : { modelId: step.modelId }),
                  ...(step.thinkingOptionId === undefined ? {} : { thinkingOptionId: step.thinkingOptionId }),
                  pool: poolKey, available: !unavailable,
                  ...(unavailable && pool ? (pool.noAutoRecovery ? { noAutoRecovery: true } : { retryAt: pool.retryAt }) : {}),
                };
              }),
            },
          }
          : { graceUntil: at + state.settings.graceMs }),
        hold: false,
        sendRevoked: false,
        originThreadId: thread.threadId,
        originTitle: thread.title,
        cwd: thread.cwd,
        chainName: chain?.name ?? "",
        chainId: chain?.id ?? state.settings.defaultChainId,
        batons: [{
          threadId: thread.threadId,
          harnessId: thread.harnessId,
          startedAt: at - 5 * MINUTE,
          endedAt: at,
          outcome: "quota",
          failureRule: "simulated",
        }],
        attempts: [],
      });
      simulatedThreads.add(threadId);
      state.revision++;
      return ok({ runId });
    },
  };

  function invoke<M extends RpcMethod>(method: M, params: RpcParams[M]): RpcReturns[M] {
    return methods[method](params);
  }

  return {
    get snapshot() { return structuredClone(state); },
    async invoke(method, params) {
      if (!Object.hasOwn(methods, method)) return unused();
      if (method !== "state.get" && method !== "health.get") {
        if (state.health === "loading") return error("LOADING", "Relay Baton is starting.");
        if (method !== "dryRun.get" && method !== "threadLinks.get" && ["faulted", "stateUnreadable"].includes(state.health)) {
          return error("FROZEN", "Relay Baton is paused.");
        }
      }
      return structuredClone(invoke(method as RpcMethod, structuredClone(params) as RpcParams[RpcMethod]));
    },
  };
}
