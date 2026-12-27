// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTH_POLL_INTERVAL_MS, HEARTBEAT_STALE_AFTER_MS, SCAN_STALE_AFTER_MS } from "../../src/core/limits.js";
import { OPEN_THREAD_EVENT, RPC_METHODS } from "../../src/core/rpc.js";
import type { Health, OpenThreadDetail } from "../../src/core/rpc.js";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { healthMessages } from "../../src/page/health.js";
import { threadUrl } from "../../src/page/index.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage> | undefined;
const pollInterval = HEALTH_POLL_INTERVAL_MS;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
});

afterEach(() => {
  page?.close();
  page = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("page health and lifecycle", () => {
  it("polls every 30 visible seconds, reports the third rejection, resets on success and stops on abort", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const ui = page = mountPage();
    await settle();
    const healthCalls = () => ui.invoke.mock.calls.filter(([method]) => method === RPC_METHODS.healthGet);
    visibility.mockReturnValue("hidden");
    await vi.advanceTimersByTimeAsync(pollInterval * 2);
    expect(healthCalls()).toHaveLength(0);
    visibility.mockReturnValue("visible");
    ui.invoke.mockRejectedValueOnce(new Error("first"));
    ui.invoke.mockResolvedValueOnce({ error: { code: "LOADING", message: "second" } });
    ui.invoke.mockRejectedValueOnce(new Error("third"));
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(healthCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(healthCalls()).toHaveLength(2);
    expect(ui.find(".rb-health").textContent).toBe("");
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(healthCalls()).toHaveLength(3);
    expect(ui.find(".rb-health").textContent).toMatch(/backend is not responding/);
    ui.invoke.mockImplementationOnce(async () => ({
      ok: { health: "ok", heartbeatAt: Date.now(), lastScanAt: Date.now(), monitoring: false },
    }));
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(ui.find(".rb-health").textContent).toBe("");
    ui.invoke.mockRejectedValueOnce(new Error("after healthy"));
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(ui.find(".rb-health").textContent).toBe("");
    const calls = healthCalls().length;
    ui.abort.abort();
    await vi.advanceTimersByTimeAsync(pollInterval * 2);
    expect(healthCalls()).toHaveLength(calls);
    expect(ui.root.childElementCount).toBe(0);
    expect(ui.unsubscribeLocale).toHaveBeenCalledOnce();
    expect(ui.unsubscribeScheme).toHaveBeenCalledOnce();
  });

  it.each([
    ["loading", "正在加载", "is loading"],
    ["faulted", "插件管理", "plugin management"],
    ["stateUnreadable", "state.json 改名", "rename state.json"],
    ["noCredentials", "有效的宿主凭据", "Valid host credentials"],
    ["credentialsRejected", "宿主拒绝了凭据", "host rejected the credentials"],
    ["hostUnreachable", "连不上宿主", "host is unreachable"],
    ["unsupportedDataDir", "不受支持的数据目录", "unsupported data folder"],
  ] as const)("localizes %s", (health: Health, zh, en) => {
    const now = Date.now();
    const reading = { health, heartbeatAt: now, lastScanAt: now, monitoring: true };
    expect(healthMessages(reading, 0, now, "zh").join("")).toContain(zh);
    expect(healthMessages(reading, 0, now, "en").join("")).toContain(en);
  });

  it("ignores stale scans while monitoring is disabled and checks heartbeat either way", () => {
    const now = Date.now();
    const reading = {
      health: "ok" as const, monitoring: true,
      heartbeatAt: now - HEARTBEAT_STALE_AFTER_MS, lastScanAt: now - SCAN_STALE_AFTER_MS,
    };
    expect(healthMessages(reading, 0, now, "en")).toEqual([]);
    const staleScan = { ...reading, lastScanAt: reading.lastScanAt - 1 };
    expect(healthMessages(staleScan, 0, now, "zh")).toEqual(["监视已停"]);
    expect(healthMessages({ ...staleScan, monitoring: false }, 0, now, "en")).toEqual([]);
    for (const monitoring of [true, false]) {
      expect(healthMessages({ ...reading, monitoring, heartbeatAt: reading.heartbeatAt - 1 }, 0, now, "en"))
        .toEqual(["Monitoring has stopped."]);
    }
  });

  it("clears the stale-scan warning after turning off relay and keeps it clear after polling", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const snapshot = createDemoSnapshot();
    snapshot.settings.enabled = true;
    snapshot.watching.lastScanAt = Date.now() - SCAN_STALE_AFTER_MS - 1;
    const ui = page = mountPage({ snapshot });
    await settle();
    expect(ui.find(".rb-health").textContent).toBe("Monitoring has stopped.");
    ui.tab("settings");
    ui.find('[data-focus="enable-relay"]').click();
    await settle();
    expect(ui.backend.snapshot.settings.enabled).toBe(false);
    expect(ui.find(".rb-health").textContent).toBe("");
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(ui.invoke.mock.calls.some(([method]) => method === RPC_METHODS.healthGet)).toBe(true);
    expect(ui.find(".rb-health").textContent).toBe("");
  });

  it("syncs heartbeat, lastScanAt, and monitoring from state.get after a long background stay without showing a stale warning", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const initial = createDemoSnapshot("zh-CN");
    initial.settings.enabled = true;
    initial.heartbeatAt = Date.now();
    initial.watching.lastScanAt = Date.now();
    const ui = page = mountPage({ snapshot: initial, locale: "zh-CN" });
    await settle();
    ui.tab("settings");
    expect(ui.find(".rb-health").textContent).toBe("");
    expect(ui.find(".rb-status").textContent).toMatch(/运行中|已关闭/);

    // Stay in background long enough for both heartbeat (>90s) and scan (>5m) readings to expire.
    visibility.mockReturnValue("hidden");
    await vi.advanceTimersByTimeAsync(SCAN_STALE_AFTER_MS + 60_000);
    const healthCalls = () => ui.invoke.mock.calls.filter(([method]) => method === RPC_METHODS.healthGet);
    expect(healthCalls()).toHaveLength(0);

    // Return to the page and trigger a refresh via state.get before any health.get has run.
    let nextSnapshot = {
      ...ui.backend.snapshot,
      heartbeatAt: Date.now() - 5_000,
      watching: { ...ui.backend.snapshot.watching, lastScanAt: Date.now() - 5_000 },
    };
    const triggerStateRefresh = async (snapshot: typeof nextSnapshot) => {
      nextSnapshot = snapshot;
      ui.invoke.mockImplementationOnce(async () => ({ error: { code: "STALE", message: "stale" } }));
      ui.invoke.mockImplementationOnce(async () => ({ ok: structuredClone(nextSnapshot) }));
      ui.find<HTMLInputElement>('[data-focus="accent:amber"]').click();
      await settle();
    };

    await triggerStateRefresh(nextSnapshot);
    expect(healthCalls()).toHaveLength(0);
    expect(ui.find(".rb-health").textContent).toBe("");
    expect(ui.find(".rb-status").textContent).toMatch(/运行中|已关闭/);

    // A genuine scan stall (time advances while lastScanAt stops updating) still warns, and a fresh lastScanAt clears it.
    const stalledScanAt = nextSnapshot.watching.lastScanAt;
    await vi.advanceTimersByTimeAsync(SCAN_STALE_AFTER_MS + 1_000);
    await triggerStateRefresh({
      ...nextSnapshot,
      heartbeatAt: Date.now() - 1_000,
      watching: { ...nextSnapshot.watching, lastScanAt: stalledScanAt },
      settings: { ...nextSnapshot.settings, enabled: true },
    });
    expect(ui.find(".rb-health").textContent).toBe("监视已停");

    await triggerStateRefresh({
      ...nextSnapshot,
      heartbeatAt: Date.now() - 1_000,
      watching: { ...nextSnapshot.watching, lastScanAt: Date.now() - 1_000 },
      settings: { ...nextSnapshot.settings, enabled: true },
    });
    expect(ui.find(".rb-health").textContent).toBe("");

    // Turning monitoring off elsewhere clears a stale-scan warning on state.get; heartbeat staleness also clears via state.get.
    const oldScanAt = nextSnapshot.watching.lastScanAt;
    await vi.advanceTimersByTimeAsync(SCAN_STALE_AFTER_MS + 10_000);
    await triggerStateRefresh({
      ...nextSnapshot,
      heartbeatAt: Date.now() - 1_000,
      watching: { ...nextSnapshot.watching, lastScanAt: oldScanAt },
      settings: { ...nextSnapshot.settings, enabled: false },
    });
    expect(healthCalls()).toHaveLength(0);
    expect(ui.find(".rb-health").textContent).toBe("");
    expect(ui.find(".rb-status").textContent).toMatch(/运行中|已关闭/);

    // An older state.get snapshot does not regress a newer health.get reading (heartbeatAt or lastScanAt).
    const olderSnapshot = structuredClone(nextSnapshot);
    olderSnapshot.settings.enabled = true;
    olderSnapshot.heartbeatAt = Date.now() - HEARTBEAT_STALE_AFTER_MS - 1_000;
    olderSnapshot.watching.lastScanAt = Date.now() - SCAN_STALE_AFTER_MS - 1_000;
    visibility.mockReturnValue("visible");
    ui.invoke.mockImplementationOnce(async () => ({
      ok: { health: "ok", heartbeatAt: Date.now(), lastScanAt: Date.now(), monitoring: true },
    }));
    ui.invoke.mockImplementationOnce(async () => ({ ok: olderSnapshot }));
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(healthCalls()).toHaveLength(1);
    expect(ui.find(".rb-health").textContent).toBe("");
    expect(ui.find(".rb-status").textContent).toMatch(/运行中|已关闭/);
  });

  // W24: the age of a reading is judged when its call was made (health.get, or state.get merged into it). Drawing the page
  // again later, for whatever reason, must not age it by the time that has passed since.
  /** A fresh reading, then a stay in the background longer than either age limit, then back in the foreground with no network. */
  async function returnFromBackgroundOffline() {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const snapshot = createDemoSnapshot("zh-CN");
    snapshot.settings.enabled = true;
    snapshot.heartbeatAt = Date.now();
    snapshot.watching.lastScanAt = Date.now();
    const ui = page = mountPage({ snapshot, locale: "zh-CN" });
    await settle();
    ui.tab("settings");
    expect(ui.find(".rb-health").textContent).toBe("");

    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(SCAN_STALE_AFTER_MS + 60_000);

    // Only the methods listed here fail.
    const offline = new Set<string>([RPC_METHODS.healthGet, RPC_METHODS.stateGet]);
    ui.invoke.mockImplementation(async (method, params) => {
      if (offline.has(method)) throw new Error("offline");
      return ui.backend.invoke(method, params);
    });
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    const healthCalls = () => ui.invoke.mock.calls.filter(([method]) => method === RPC_METHODS.healthGet);
    expect(healthCalls()).toHaveLength(1);
    return { ui, offline, healthCalls };
  }

  it("shows nothing for an old reading when health.get and state.get both fail on return, and no response on the third failure", async () => {
    const { ui, offline, healthCalls } = await returnFromBackgroundOffline();
    expect(ui.find(".rb-health").textContent).toBe("");

    // A change made on the stale page is turned away as out of date, and the reload that follows fails too.
    ui.invoke.mockImplementationOnce(async () => ({ error: { code: "STALE", message: "stale" } }));
    ui.find<HTMLInputElement>('[data-focus="accent:amber"]').click();
    await settle();
    expect(ui.find(".rb-notice").textContent).toBe("已被别处修改，暂时无法刷新。");
    expect(ui.find(".rb-health").textContent).toBe("");

    ui.tab("records");
    expect(ui.find(".rb-health").textContent).toBe("");

    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(healthCalls()).toHaveLength(2);
    expect(ui.find(".rb-health").textContent).toBe("");
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(healthCalls()).toHaveLength(3);
    expect(ui.find(".rb-health").textContent).toBe("接力棒的后端没有响应");

    // The backend answers again with a current heartbeat (the fake backend's own heartbeat does not move with the fake clock).
    offline.clear();
    ui.invoke.mockImplementationOnce(async () => ({
      ok: { health: "ok", heartbeatAt: Date.now(), lastScanAt: Date.now(), monitoring: true },
    }));
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(ui.find(".rb-health").textContent).toBe("");
  });

  it("shows nothing for an old reading when a saved change cannot be followed by a state reload", async () => {
    const { ui } = await returnFromBackgroundOffline();
    ui.find<HTMLInputElement>('[data-focus="accent:amber"]').click();
    await settle();
    expect(ui.find(".relay-baton-page").dataset.accent).toBe("amber");
    expect(ui.find(".rb-notice").textContent).toBe("修改已保存，未能刷新其他状态。");
    expect(ui.find(".rb-health").textContent).toBe("");
  });

  // Not to be lost with the change above: a heartbeat that really has stopped is still told from the readings health.get brings.
  it("still says monitoring has stopped when health.get keeps bringing the same heartbeat, even with state.get failing", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const snapshot = createDemoSnapshot("zh-CN");
    snapshot.settings.enabled = true;
    snapshot.heartbeatAt = Date.now();
    snapshot.watching.lastScanAt = Date.now();
    const ui = page = mountPage({ snapshot, locale: "zh-CN" });
    await settle();
    ui.invoke.mockImplementation(async (method, params) => {
      if (method === RPC_METHODS.stateGet) throw new Error("offline");
      return ui.backend.invoke(method, params);
    });

    // The fake backend's heartbeat stays where it was. At 90 seconds it is at the limit, not past it.
    await vi.advanceTimersByTimeAsync(HEARTBEAT_STALE_AFTER_MS);
    expect(ui.find(".rb-health").textContent).toBe("");
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(ui.find(".rb-health").textContent).toBe("监视已停");
  });

  // W24 supplement 1: a reading is aged at the time its call was made. A call made before the page was hidden can be answered
  // while the page is suspended, and the page handles the answer only after it returns. The stay is not the reading's age.
  /** The relay is on and the first state.get gave a fresh reading. `stayInBackground` hides the page past both age limits and shows it again. */
  async function mountWithFreshReading() {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const snapshot = createDemoSnapshot("zh-CN");
    snapshot.settings.enabled = true;
    snapshot.heartbeatAt = Date.now();
    snapshot.watching.lastScanAt = Date.now();
    const ui = page = mountPage({ snapshot, locale: "zh-CN" });
    await settle();
    async function stayInBackground() {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(SCAN_STALE_AFTER_MS + 60_000);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
    }
    return { ui, stayInBackground };
  }

  it("shows nothing when health.get, called before a long background stay, is answered only after the page returns", async () => {
    const { ui, stayInBackground } = await mountWithFreshReading();
    const healthCalls = () => ui.invoke.mock.calls.filter(([method]) => method === RPC_METHODS.healthGet);
    const answer = Promise.withResolvers<unknown>();
    let issuedAt = 0;
    ui.invoke.mockImplementationOnce(() => {
      issuedAt = Date.now();
      return answer.promise;
    });
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(healthCalls()).toHaveLength(1);

    // The call is still out when the page returns, so the page makes no new one.
    await stayInBackground();
    expect(healthCalls()).toHaveLength(1);
    expect(ui.find(".rb-health").textContent).toBe("");

    // The state.get that follows the answer fails, so the banner shows what this one reading says and nothing more.
    ui.invoke.mockRejectedValueOnce(new Error("offline"));
    answer.resolve({ ok: { health: "ok", heartbeatAt: issuedAt, lastScanAt: issuedAt, monitoring: true } });
    await settle();
    expect(ui.find(".rb-health").textContent).toBe("");
  });

  it("shows nothing when state.get, called before a long background stay, is answered only after the page returns", async () => {
    const { ui, stayInBackground } = await mountWithFreshReading();
    const answer = Promise.withResolvers<unknown>();
    let issuedAt = 0;
    // The poll's health.get is answered at once. The state.get that follows it is the call that is left out.
    ui.invoke.mockImplementation(async (method, params) => {
      if (method === RPC_METHODS.stateGet && issuedAt === 0) {
        issuedAt = Date.now();
        return answer.promise;
      }
      return ui.backend.invoke(method, params);
    });
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(issuedAt).not.toBe(0);

    await stayInBackground();
    expect(ui.find(".rb-health").textContent).toBe("");

    // The snapshot the backend had when the call was made.
    const sent = ui.backend.snapshot;
    answer.resolve({ ok: { ...sent, heartbeatAt: issuedAt, watching: { ...sent.watching, lastScanAt: issuedAt } } });
    await settle();
    expect(ui.find(".rb-health").textContent).toBe("");
  });

  it("uses roving tab focus and follows the host locale, color scheme and reduced-motion styles", async () => {
    const ui = page = mountPage();
    await settle();
    const chains = ui.find("[data-tab=chains]");
    chains.focus();
    chains.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    const records = ui.find("[data-tab=records]");
    expect(document.activeElement).toBe(records);
    expect(chains.tabIndex).toBe(-1);
    expect(records.getAttribute("aria-selected")).toBe("true");
    expect(ui.find("[role=tabpanel]").getAttribute("aria-labelledby")).toBe(records.id);
    const move = (key: string) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    move("End");
    expect(document.activeElement).toBe(ui.find("[data-tab=settings]"));
    move("Home");
    expect(document.activeElement).toBe(chains);
    move("ArrowLeft");
    expect(document.activeElement).toBe(ui.find("[data-tab=settings]"));
    ui.setLocale("zh-CN");
    ui.setScheme("dark");
    expect(records.textContent).toBe("记录");
    expect(ui.find(".relay-baton-page").dataset.scheme).toBe("dark");
    const css = ui.find("style").textContent ?? "";
    const reducedMotion = css.split("@media (prefers-reduced-motion: reduce)")[1];
    expect(reducedMotion).toContain(".relay-baton-page *::after");
    expect(reducedMotion).toContain("transition: none !important");
    expect(reducedMotion).toContain("animation: none !important");
    const tokens = css.split("\n").filter((line) => line.trimEnd().endsWith("{") && !line.trimStart().startsWith("@"));
    expect(tokens.length).toBeGreaterThan(15);
    expect(tokens.every((line) => line.trimStart().startsWith(".relay-baton-page"))).toBe(true);
  });
});

describe("page writes and navigation", () => {
  it.each([false, true])("reloads after TIMEOUT and compares the requested settings revision (changed=%s)", async (changed) => {
    const ui = page = mountPage();
    await settle();
    ui.tab("settings");
    ui.invoke.mockImplementationOnce(async (method, params) => {
      if (changed) await ui.backend.invoke(method, params);
      else await ui.backend.invoke(RPC_METHODS.runsCancel, { runId: "demo-grace" });
      return { error: { code: "TIMEOUT", message: "timed out" } };
    });
    ui.find<HTMLInputElement>('[data-focus="accent:amber"]').click();
    await settle();
    expect(ui.invoke.mock.calls.slice(-2).map(([method]) => method)).toEqual([RPC_METHODS.settingsUpdate, RPC_METHODS.stateGet]);
    expect(ui.find(".rb-notice").textContent).toContain(changed ? "version changed" : "version is unchanged");
    expect(ui.find(".relay-baton-page").dataset.accent).toBe(changed ? "amber" : "cyan");
  });

  it("disables draft saving after a disconnected write until the backend responds again", async () => {
    const ui = page = mountPage();
    await settle();
    ui.find('[data-focus="move-step-cedar"]').dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const save = () => ui.find<HTMLButtonElement>('[data-focus="save-chain"]');
    ui.invoke.mockRejectedValueOnce(new Error("offline"));
    save().click();
    await settle();
    expect(save().disabled).toBe(true);
    expect(ui.find(".rb-savebar").textContent).toMatch(/not ready/);
    expect(ui.find(".rb-notice").textContent).toMatch(/could not be confirmed/);
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(save().disabled).toBe(false);
    ui.find('[data-focus="discard-chain"]').click();
  });

  it("compares pool version after timeout, including a deleted entry", async () => {
    const ui = page = mountPage();
    await settle();
    ui.tab("settings");
    const button = () => ui.find('[data-focus="clear-pool:weekend"]');
    button().click();
    ui.invoke.mockImplementationOnce(async (method, params) => {
      await ui.backend.invoke(method, params);
      return { error: { code: "TIMEOUT", message: "timed out" } };
    });
    button().click();
    await settle();
    expect(ui.find(".rb-notice").textContent).toContain("version changed");
    expect(ui.root.querySelector('[data-focus="clear-pool:weekend"]')).toBeNull();
  });

  it("reloads a rejected optimistic settings write and does not retry it", async () => {
    const ui = page = mountPage({ locale: "zh-CN" });
    await settle();
    ui.tab("settings");
    await ui.backend.invoke(RPC_METHODS.settingsUpdate, { patch: { accent: "ink" }, expectSettingsRevision: 4 });
    ui.find<HTMLInputElement>('[data-focus="accent:amber"]').click();
    await settle();
    // W28: the page also reports its language once when it opens, which `w28-language-report.test.ts` covers.
    expect(ui.invoke.mock.calls.filter(([method]) => method !== RPC_METHODS.uiLanguage)).toEqual([
      [RPC_METHODS.stateGet],
      // W17: the icons are read once for the version state.get shows, and the refresh after the rejection shows the same one.
      [RPC_METHODS.harnessesIcons],
      [RPC_METHODS.settingsUpdate, { patch: { accent: "amber" }, expectSettingsRevision: 4 }],
      [RPC_METHODS.stateGet],
    ]);
    expect(ui.find(".rb-notice").textContent).toBe("已被别处修改，已刷新");
    expect(ui.find(".relay-baton-page").dataset.accent).toBe("ink");
  });

  it("dispatches to the page window, handles a navigation rejection, and supplies the desktop fallback", async () => {
    const ui = page = mountPage({ snapshot: createDemoSnapshot(), target: "desktop" });
    await settle();
    ui.tab("records");
    const open = ui.find('[data-focus="origin:demo-held"]');
    const received: OpenThreadDetail[] = [];
    window.addEventListener(OPEN_THREAD_EVENT, (event) => {
      const { detail } = event as CustomEvent<OpenThreadDetail>;
      received.push(detail);
      detail.handled = true;
      detail.result = Promise.reject(new Error("synthetic navigation rejection"));
    }, { once: true });
    open.click();
    await settle();
    expect(received.map(({ threadId }) => threadId)).toEqual(["demo-atlas"]);
    expect(ui.find(".rb-notice").textContent).toContain("Could not open the conversation");
    open.click();
    expect(ui.find(".rb-notice").textContent).toBe("Open this conversation from the sidebar.");
    const url = threadUrl("https://example.test/plugins?tab=relay&session=old#records", "example + / ?");
    expect(url.searchParams.get("session")).toBe("example + / ?");
    expect(url.searchParams.get("tab")).toBe("relay");
    expect(url.hash).toBe("#records");
  });
});

describe("shared page header", () => {
  it("supports switch keys, moves focus into the modal, and returns it on Escape or cancel", async () => {
    const ui = page = mountPage();
    await settle();
    const toggle = () => ui.find('[data-focus="enable-relay"][role="switch"]');
    const key = (node: HTMLElement, value: string) => node.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }));
    for (const activation of [" ", "Enter"]) {
      toggle().focus();
      expect(toggle().getAttribute("aria-checked")).toBe("false");
      key(toggle(), activation);
      const dialog = ui.find('[role="dialog"][aria-modal="true"]');
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(dialog.querySelectorAll("h3")).toHaveLength(2);
      if (activation === " ") key(document.activeElement as HTMLElement, "Escape");
      else ui.find('[data-focus="cancel-enable"]').click();
      expect(ui.root.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(toggle());
    }
    expect(ui.invoke).not.toHaveBeenCalledWith("settings.update", expect.anything());
  });

  it("shows switching feedback until the write returns and closes a stale enable dialog", async () => {
    const ui = page = mountPage();
    await settle();
    const toggle = () => ui.find<HTMLButtonElement>('[data-focus="enable-relay"]');
    toggle().click();
    const remote = ui.backend.snapshot.settingsRevision;
    await ui.backend.invoke("settings.update", { patch: { maxHops: 3 }, expectSettingsRevision: remote });
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(ui.root.querySelector('[role="dialog"]')).toBeNull();
    expect(ui.backend.snapshot.settings.enabled).toBe(false);
    toggle().click();
    let finish!: () => void;
    ui.invoke.mockImplementationOnce(async (method, params) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return ui.backend.invoke(method, params);
    });
    ui.find('[data-focus="confirm-enable"]').click();
    expect(toggle().disabled).toBe(true);
    expect(ui.find(".rb-status").textContent).toContain("Turning on");
    finish();
    await settle();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(ui.find(".rb-status").textContent).toMatch(/Running.*watching/i);
    expect(document.activeElement).toBe(toggle());
  });
});
