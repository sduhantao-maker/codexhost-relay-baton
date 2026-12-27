import { HEALTH_POLL_INTERVAL_MS } from "../core/limits.js";
import { OPEN_THREAD_EVENT, RPC_METHODS } from "../core/rpc.js";
import type { OpenThreadDetail, RpcMethod, RpcParams, RpcReturns, RpcSuccess, StateSnapshot } from "../core/rpc.js";
import type { PageApi } from "../host/types.js";
import { createAgentIcon } from "../ui/agent-icon.js";
import { createLanguageReport } from "../ui/language.js";
import { applyPageLook } from "../ui/page-tokens.js";
import { createCallout } from "./components.js";
import { enableDialog, relayFocus, renderStatus } from "./header.js";
import { createChainsView } from "./chains.js";
import { createDevOptionsView } from "./dev-options.js";
import { createDryRunView } from "./dry-run.js";
import { healthSummary, type HealthReading } from "./health.js";
import { createRecordsView } from "./records.js";
import { createSettingsView } from "./settings.js";
import { pageCss } from "./styles.js";
import { h, tr, type Language, type NoticeTone, type ViewContext, type WriteMethod, type WriteStatus } from "./view.js";

const tabs = ["chains", "records", "settings"] as const;
type Tab = typeof tabs[number];

function writeVersion<M extends WriteMethod>(state: StateSnapshot, method: M, params: RpcParams[M]): number | undefined {
  switch (method) {
    case "settings.update":
    case "threads.exclude":
    case "threads.setChain":
      return state.settingsRevision;
    case "pools.clear": {
      const { pool } = params as RpcParams["pools.clear"];
      return Object.hasOwn(state.pools, pool) ? state.pools[pool]?.version : undefined;
    }
    default:
      return state.revision;
  }
}

function applyWrite(state: StateSnapshot, result: RpcSuccess[WriteMethod]): StateSnapshot {
  if ("chains" in result) return { ...state, ...result };
  if ("settings" in result) return { ...state, ...result };
  if ("pools" in result) return { ...state, ...result };
  return { ...state, runs: state.runs.map((run) => run.id === result.id ? result : run) };
}

export function threadUrl(href: string, threadId: string): URL {
  const url = new URL(href);
  url.searchParams.set("session", threadId);
  return url;
}

export function mount(root: HTMLElement, api: PageApi): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win || api.signal.aborted) return () => {};
  const view = win;
  let lang: Language = api.locale.toLowerCase().startsWith("zh") ? "zh" : "en";
  // W28 (D31, §14): the backend writes in the language the interface is in.
  const languageReport = createLanguageReport(api.backend, () => lang);
  let tab: Tab = "chains";
  let snapshot: StateSnapshot | undefined;
  let health: HealthReading | undefined;
  // W24 (design §14): the local time at which the call was made that brought what `health` last took in (health.get, or
  // state.get merged in). Its age is judged at that moment, so neither the time its answer is handled nor drawing the page
  // again later ages it.
  let healthIssuedAt = 0;
  let failures = 0;
  let stateUnavailable = false;
  let openMenu: string | undefined;
  let dialog: HTMLDialogElement | undefined;
  let enableRevision: number | undefined;
  let switching: boolean | undefined;
  let polling = false;
  let busy = false;
  let stopped = false;
  let request = 0;
  let timer: number | undefined;
  let refreshPending = false;
  let confirmation: { key: string; version: number | undefined } | undefined;
  let highlightedRunId: string | undefined;
  let saveFocus: string | undefined;
  // W17 (§13): the icons come from their own call and are read again only when state.get shows another version. What is kept here is
  // checked each time it is drawn (`createAgentIcon`), so it is not trusted.
  let agentIcons: Readonly<Record<string, unknown>> = {};
  let iconsAsked: string | undefined;

  const t = (zh: string, en: string) => tr(lang, zh, en);
  const shell = h(doc, "div", { class: "relay-baton-page", "data-scheme": api.colorScheme });
  const title = h(doc, "h1", { class: "rb-sr-only" });
  const tabList = h(doc, "nav", { class: "rb-seg", role: "tablist" });
  const status = h(doc, "div");
  const healthBanner = h(doc, "div", { class: "rb-health", role: "status" });
  const noticeBanner = h(doc, "div", { class: "rb-notice", role: "status" });
  const panel = h(doc, "div", { class: "rb-panel", id: "rb-panel", role: "tabpanel", tabindex: "0" });
  const dryRun = createDryRunView(invoke);
  const devOptions = createDevOptionsView();
  const chains = createChainsView(doc);
  const renderers = {
    chains: chains.render,
    records: createRecordsView(),
    settings: createSettingsView(dryRun.render, devOptions),
  };
  const tabButtons = new Map(tabs.map((name) => {
    const button = h(doc, "button", {
      type: "button", role: "tab", id: `rb-tab-${name}`, "aria-controls": panel.id, "data-tab": name,
    });
    button.addEventListener("click", () => selectTab(name, true));
    tabList.append(button);
    return [name, button] as const;
  }));
  const header = h(doc, "header", { class: "rb-head" }, tabList, status);
  shell.append(h(doc, "style", {}, pageCss), title, header, healthBanner, noticeBanner, panel);
  root.replaceChildren(shell);

  function focusKey(): string | undefined {
    const active = (root.getRootNode() as Document | ShadowRoot).activeElement as HTMLElement | null;
    return active && shell.contains(active) ? active.dataset.focus : undefined;
  }

  function editingField(): boolean {
    const active = (root.getRootNode() as Document | ShadowRoot).activeElement;
    return !!active && panel.contains(active) && active.matches("input, textarea, select, [contenteditable=true]");
  }

  function selectTab(name: Tab, focus: boolean): void {
    if (tab !== name) {
      if (tab === "records") highlightedRunId = undefined;
      tab = name;
      openMenu = undefined;
      confirmation = undefined;
      saveFocus = undefined;
      render();
    }
    if (focus) tabButtons.get(name)?.focus();
  }

  tabList.addEventListener("keydown", (event) => {
    const index = tabs.indexOf(tab);
    const next = {
      ArrowRight: tabs[(index + 1) % tabs.length], ArrowLeft: tabs[(index + tabs.length - 1) % tabs.length],
      Home: tabs[0], End: tabs[tabs.length - 1],
    }[event.key];
    if (!next) return;
    event.preventDefault();
    selectTab(next, true);
  });

  shell.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !confirmation) return;
    confirmation = undefined;
    event.preventDefault();
    render();
  });

  function isConfirming(key: string, version?: number): boolean {
    return confirmation?.key === key && confirmation.version === version;
  }

  function confirm(key: string, action: () => void, version?: number): void {
    if (busy) return;
    if (isConfirming(key, version)) {
      confirmation = undefined;
      action();
    } else {
      confirmation = { key, version };
      render();
    }
  }

  function setOpenMenu(key: string | undefined, restoreFocusKey?: string): void {
    if (openMenu !== key) confirmation = undefined;
    openMenu = key;
    render(restoreFocusKey);
  }

  function closeOutsideMenu(event: Event): void {
    if (!openMenu) return;
    const inMenu = event.composedPath().some((node) =>
      node instanceof view.Element && node.matches(".rb-menu-wrap") && shell.contains(node));
    if (inMenu) return;
    const trigger = shell.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]');
    setOpenMenu(undefined, trigger?.dataset.focus);
  }

  function notice(message: string, tone: NoticeTone = "warn"): void {
    if (stopped) return;
    noticeBanner.replaceChildren(...(message ? [createCallout(doc, tone, message)] : []));
  }

  function notReady(): boolean {
    return !snapshot || stateUnavailable || failures >= 3 ||
      ["loading", "faulted", "stateUnreadable"].includes(health?.health ?? snapshot.health);
  }

  // An agent ID such as "constructor" must not find a property of the object itself.
  const iconOf = (id: string): unknown => Object.hasOwn(agentIcons, id) ? agentIcons[id] : undefined;

  function focusControl(key: string): boolean {
    const control = Array.from(shell.querySelectorAll<HTMLElement>("[data-focus]"))
      .find((element) => element.dataset.focus === key && !element.matches(":disabled"));
    control?.focus({ preventScroll: true });
    return !!control;
  }

  function closeDialog(): void {
    dialog?.close();
    dialog?.remove();
    dialog = undefined;
    enableRevision = undefined;
    focusControl(relayFocus);
  }

  function toggleRelay(): void {
    if (!snapshot || busy || notReady()) return;
    const expectSettingsRevision = snapshot.settingsRevision;
    const update = (enabled: boolean) => {
      switching = enabled;
      void write(RPC_METHODS.settingsUpdate, { patch: { enabled }, expectSettingsRevision });
    };
    if (snapshot.settings.enabled) {
      update(false);
      return;
    }
    if (dialog || !snapshot.chains.some((chain) => chain.steps.some((step) => step.enabled))) return;
    enableRevision = expectSettingsRevision;
    dialog = enableDialog(doc, lang, closeDialog, () => {
      closeDialog();
      update(true);
    });
    shell.append(dialog);
    dialog.showModal();
    focusControl("cancel-enable");
  }

  function render(focus?: string): void {
    if (stopped) return;
    let selectedFocus = focus ?? focusKey() ?? saveFocus;
    title.textContent = t("接力棒", "Relay Baton");
    shell.lang = lang === "zh" ? "zh-CN" : "en";
    applyPageLook(shell, snapshot?.settings);
    tabList.setAttribute("aria-label", title.textContent);
    const labels = { chains: t("接力链", "Chains"), records: t("记录", "Records"), settings: t("设置", "Settings") };
    for (const [name, button] of tabButtons) {
      button.textContent = labels[name];
      button.setAttribute("aria-selected", String(name === tab));
      button.tabIndex = name === tab ? 0 : -1;
    }
    panel.setAttribute("aria-labelledby", `rb-tab-${tab}`);
    panel.setAttribute("aria-busy", String(busy));
    const summary = healthSummary(health, failures, healthIssuedAt, lang);
    const unavailable = notReady();
    status.replaceChildren(renderStatus(doc, lang, snapshot, summary, busy || unavailable, switching, toggleRelay));
    if (dialog && (unavailable || enableRevision !== snapshot?.settingsRevision || snapshot?.settings.enabled ||
      !snapshot?.chains.some((chain) => chain.steps.some((step) => step.enabled)))) {
      closeDialog();
      selectedFocus = relayFocus;
    }
    if (healthBanner.textContent !== summary.messages.join("")) {
      healthBanner.replaceChildren(...(summary.messages.length ? [createCallout(doc, summary.tone === "danger" ? "danger" : "warn",
        summary.messages.map((message) => h(doc, "p", {}, message)))] : []));
    }
    const ctx: ViewContext | undefined = snapshot && {
      doc, lang, snapshot, busy: busy || unavailable, notReady: unavailable,
      backendStatus: summary.shortText, backendTone: summary.tone, openMenu, setOpenMenu,
      highlightedRunId,
      render, write, simulateFailure, confirm, isConfirming, openThread, notice,
      agentIcon: (id, name, size, className) => createAgentIcon(doc, { id, name, data: iconOf(id), size, fallback: "none", className }),
      agentAvatar: (id, name, size, className) => createAgentIcon(doc, { id, name, data: iconOf(id), size, fallback: "initial", className }),
    };
    panel.replaceChildren(ctx
      ? renderers[tab](ctx)
      : (tab === "chains" ? chains.renderOffline(lang, notice, render) : undefined) ??
        h(doc, "p", { class: "rb-empty" }, t("正在读取配置…", "Loading configuration…")));
    if (selectedFocus && !focusControl(selectedFocus) && !busy && !dialog) panel.focus({ preventScroll: true });
  }

  function openThread(threadId: string): void {
    const detail: OpenThreadDetail = { threadId };
    view.dispatchEvent(new view.CustomEvent(OPEN_THREAD_EVENT, { detail }));
    if (detail.handled) {
      void detail.result?.catch(() => {
        if (!stopped) notice(t("会话打开失败，请从侧栏打开。", "Could not open the conversation. Open it from the sidebar."));
      });
    } else if (api.hostTarget === "web") {
      view.location.assign(threadUrl(view.location.href, threadId).href);
    } else {
      notice(t("请从侧栏打开此会话。", "Open this conversation from the sidebar."));
    }
  }

  async function invoke<M extends RpcMethod>(method: M, params: RpcParams[M]): Promise<RpcReturns[M]> {
    const result = await (params === undefined ? api.backend.invoke(method) : api.backend.invoke(method, params)) as RpcReturns[M];
    // W28: a report of the language that is still owed goes with the next call of the page's that works.
    if (typeof result === "object" && result !== null && "ok" in result) languageReport.read();
    return result;
  }

  /** Reads the icons for this version of the set. A set that cannot be read is asked for again at the next refresh. */
  async function loadIcons(version: string): Promise<void> {
    if (iconsAsked === version) return;
    iconsAsked = version;
    try {
      const result = await invoke(RPC_METHODS.harnessesIcons, undefined);
      if (stopped || iconsAsked !== version) return;
      const served: unknown = "ok" in result ? result.ok.icons : undefined;
      if (typeof served !== "object" || served === null || Array.isArray(served)) {
        iconsAsked = undefined;
        return;
      }
      agentIcons = served as Record<string, unknown>;
      // Like a passive refresh, it does not redraw the page under a field that is being typed in.
      if (editingField()) refreshPending = true;
      else render();
    } catch {
      if (iconsAsked === version) iconsAsked = undefined;
    }
  }

  async function refresh(passive = false): Promise<boolean> {
    const current = ++request;
    try {
      const issuedAt = Date.now();
      const result = await invoke(RPC_METHODS.stateGet, undefined);
      if (stopped || current !== request) return false;
      if (!("ok" in result)) throw new Error("State unavailable");
      stateUnavailable = false;
      if (passive && editingField()) {
        refreshPending = true;
        return false;
      }
      const previousHealth = snapshot?.health;
      snapshot = result.ok;
      refreshPending = false;
      // A backend older than the page sends no version, and then there are no icons to read.
      if (typeof snapshot.harnessIconsVersion === "string" && snapshot.harnessIconsVersion) void loadIcons(snapshot.harnessIconsVersion);
      if (!health || (previousHealth && previousHealth !== snapshot.health)) {
        health = {
          health: snapshot.health, heartbeatAt: snapshot.heartbeatAt,
          lastScanAt: snapshot.watching.lastScanAt, monitoring: snapshot.settings.enabled,
        };
      } else {
        health = {
          ...health,
          heartbeatAt: Math.max(health.heartbeatAt, snapshot.heartbeatAt),
          lastScanAt: Math.max(health.lastScanAt, snapshot.watching.lastScanAt),
          monitoring: snapshot.settings.enabled,
        };
      }
      healthIssuedAt = issuedAt;
      render();
      return true;
    } catch {
      if (!stopped && current === request) {
        stateUnavailable = true;
        render();
      }
      return false;
    }
  }

  async function handleTimeout(before: number | undefined, current: () => number | undefined): Promise<WriteStatus> {
    const loaded = await refresh();
    if (!loaded || !snapshot) {
      notice(t("操作超时，未能刷新状态。请核对当前设置后再试。", "The request timed out and state could not be reloaded. Check the current state before trying again."));
      return "error";
    }
    const changed = before !== current();
    notice(changed
      ? t("操作超时，版本已变化。已刷新，请核对当前状态。", "The request timed out. The version changed. State was reloaded for you to check.")
      : t("操作超时，已刷新。版本未变化。", "The request timed out. State was reloaded and the version is unchanged."));
    return changed ? "changed" : "unchanged";
  }

  async function handleStale(): Promise<WriteStatus> {
    const loaded = await refresh();
    notice(loaded
      ? t("已被别处修改，已刷新", "Changed elsewhere. The page was refreshed.")
      : t("已被别处修改，暂时无法刷新。", "Changed elsewhere. The page could not be refreshed."));
    return "stale";
  }

  async function write<M extends WriteMethod>(method: M, params: RpcParams[M]): Promise<WriteStatus> {
    if (busy || stopped || !snapshot) return "error";
    const before = writeVersion(snapshot, method, params);
    if (notReady()) return "error";
    ++request;
    busy = true;
    confirmation = undefined;
    saveFocus = focusKey();
    notice("");
    render();
    try {
      const result = await invoke(method, params);
      if (stopped) return "error";
      if ("ok" in result) {
        snapshot = applyWrite(snapshot, result.ok);
        if (!await refresh()) {
          // Only the switch changed. Nothing new was read, so the time of the call stays (W24).
          if (health) health = { ...health, monitoring: snapshot.settings.enabled };
          notice(t("修改已保存，未能刷新其他状态。", "Changes were saved. The rest of the page could not be refreshed."));
        }
        return "ok";
      }
      if (result.error.code === "STALE") return await handleStale();
      if (result.error.code === "TIMEOUT") return await handleTimeout(before, () => snapshot && writeVersion(snapshot, method, params));
      if (result.error.code === "CONFLICT" && method === RPC_METHODS.runsAnswer) {
        await refresh();
        // D27: a pool that is out is no conflict. The step is gone or off, or the question has ended.
        notice(t("所选步骤已删除或已停用，或者这次询问已经结束。", "The chosen step was deleted or turned off, or this question has already ended."), "warn");
        return "error";
      }
      if (result.error.code === "LOADING" || result.error.code === "FROZEN") stateUnavailable = true;
      notice(result.error.message, "danger");
      return "error";
    } catch {
      stateUnavailable = true;
      if (!stopped) notice(t("无法确认修改结果。请核对当前状态。", "The change could not be confirmed. Check the current state."), "danger");
      return "error";
    } finally {
      busy = false;
      switching = undefined;
      render();
      saveFocus = undefined;
    }
  }

  async function simulateFailure(threadId: string): Promise<WriteStatus> {
    if (busy || stopped || !snapshot) return "error";
    if (notReady()) return "error";
    const before = snapshot.revision;
    let locatedRunId: string | undefined;
    ++request;
    busy = true;
    confirmation = undefined;
    saveFocus = focusKey();
    notice("");
    render();
    try {
      const result = await invoke(RPC_METHODS.devSimulateFailure, { threadId });
      if (stopped) return "error";
      if ("ok" in result) {
        locatedRunId = result.ok.runId;
        highlightedRunId = locatedRunId;
        tab = "records";
        saveFocus = `run:${locatedRunId}`;
        if (!await refresh()) {
          notice(t("已发起模拟接力，但未能刷新记录。", "Simulation started, but records could not be refreshed."));
        }
        return "ok";
      }
      if (result.error.code === "GROUP_TURN") {
        notice(t(
          "群聊送来的一轮不能模拟，免得演练时换掉群成员。",
          "A turn delivered by a group chat can't be simulated, so a rehearsal never replaces a group member.",
        ), "danger");
        return "error";
      }
      if (result.error.code === "GROUP_SEAT") {
        notice(t(
          "这个会话坐着群座位，演练不换座位。",
          "This conversation sits on a group chat seat, so a rehearsal never replaces a group member.",
        ), "danger");
        return "error";
      }
      if (result.error.code === "INVALID") {
        const childrenEnabled = snapshot.settings.relayChildren;
        notice(t(
          `无法模拟：请确认总开关已打开、对话${childrenEnabled ? "" : "是顶层且"}未被排除、最近一轮已结束，且这一轮尚未模拟过。刚打开总开关时，父子关系可能还没查完，稍等几秒再试。`,
          `Cannot simulate: make sure relay is enabled, the conversation is ${childrenEnabled ? "" : "top-level and "}not excluded, its latest turn has ended, and this turn has not been simulated yet. If you just turned on the relay switch, parent-child checks may still be in progress. Wait a few seconds and try again.`,
        ), "danger");
        return "error";
      }
      if (result.error.code === "CONFLICT") {
        notice(t("这个会话已有未结束的接力。", "This conversation already has an active relay run."), "danger");
        return "error";
      }
      if (result.error.code === "NOT_FOUND") {
        notice(t("读不到这个会话。", "This conversation could not be read."), "danger");
        return "error";
      }
      if (result.error.code === "STALE") return await handleStale();
      if (result.error.code === "TIMEOUT") return await handleTimeout(before, () => snapshot?.revision);
      notice(result.error.message, "danger");
      return "error";
    } catch {
      if (!stopped) notice(t("无法确认修改结果。请核对当前状态。", "The change could not be confirmed. Check the current state."), "danger");
      return "error";
    } finally {
      busy = false;
      render();
      if (locatedRunId && !stopped) {
        const target = Array.from(panel.querySelectorAll<HTMLElement>("[data-run-id]"))
          .find((element) => element.dataset.runId === locatedRunId);
        target?.scrollIntoView?.({ block: "nearest" });
      }
      saveFocus = undefined;
    }
  }

  const isVisible = () => doc.visibilityState !== "hidden";

  async function poll(): Promise<void> {
    if (polling || stopped || !isVisible()) return;
    polling = true;
    try {
      const issuedAt = Date.now();
      const result = await invoke(RPC_METHODS.healthGet, undefined);
      if (stopped || !isVisible()) return;
      if (!("ok" in result)) throw new Error("Health check rejected");
      const wasNotReady = notReady();
      const previousStatus = health?.health;
      failures = 0;
      health = result.ok;
      healthIssuedAt = issuedAt;
      const messages = healthSummary(health, failures, healthIssuedAt, lang).messages;
      if (wasNotReady !== notReady() || previousStatus !== health.health || healthBanner.textContent !== messages.join("")) render();
      if (!busy && !editingField()) await refresh(true);
      else refreshPending = true;
    } catch {
      if (!stopped && isVisible()) {
        failures++;
        if (failures === 3) render();
      }
    } finally {
      polling = false;
    }
  }

  function onVisibility(): void {
    view.clearInterval(timer);
    if (!isVisible()) return;
    void poll();
    timer = view.setInterval(() => { void poll(); }, HEALTH_POLL_INTERVAL_MS);
  }

  function onFocusOut(): void {
    queueMicrotask(() => {
      if (refreshPending && !stopped && !busy && !editingField() && isVisible()) {
        refreshPending = false;
        void refresh(true);
      }
    });
  }

  const stopLocale = api.onLocaleChange((locale) => {
    const reopen = !!dialog;
    if (reopen) closeDialog();
    lang = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
    languageReport.changed();
    render();
    if (reopen) toggleRelay();
  });
  const stopTheme = api.onColorSchemeChange((scheme) => { shell.dataset.scheme = scheme; });
  if (isVisible()) timer = view.setInterval(() => { void poll(); }, HEALTH_POLL_INTERVAL_MS);
  doc.addEventListener("visibilitychange", onVisibility);
  doc.addEventListener("click", closeOutsideMenu);
  shell.addEventListener("focusout", onFocusOut);
  api.signal.addEventListener("abort", stop, { once: true });
  render();
  void refresh();
  languageReport.changed();

  function stop(): void {
    if (stopped) return;
    stopped = true;
    view.clearInterval(timer);
    chains.stop();
    dryRun.stop();
    if (dialog) closeDialog();
    doc.removeEventListener("click", closeOutsideMenu);
    doc.removeEventListener("visibilitychange", onVisibility);
    api.signal.removeEventListener("abort", stop);
    languageReport.dispose();
    stopLocale();
    stopTheme();
    shell.remove();
  }

  return stop;
}
