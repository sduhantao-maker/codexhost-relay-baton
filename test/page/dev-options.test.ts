// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { Health, StateSnapshot } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage> | undefined;
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

afterEach(() => {
  page?.close();
  page = undefined;
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  vi.restoreAllMocks();
});

async function setup({
  locale = "zh-CN",
  enabled = true,
  health = "ok",
  expand = true,
  snapshot: customSnapshot,
}: {
  locale?: string;
  enabled?: boolean;
  health?: Health;
  expand?: boolean;
  snapshot?: StateSnapshot;
} = {}) {
  const snapshot = customSnapshot ?? createDemoSnapshot(locale);
  snapshot.settings.enabled = enabled;
  snapshot.health = health;
  const ui = page = mountPage({ snapshot, locale });
  await settle();
  ui.tab("settings");
  ui.invoke.mockClear();
  const details = () => ui.find<HTMLDetailsElement>("details.rb-adv");
  const summary = () => ui.find<HTMLElement>('[data-focus="advanced-toggle"]');
  const input = () => ui.find<HTMLInputElement>('[data-focus="dev-simulate-thread"]');
  const button = () => ui.find<HTMLButtonElement>('[data-focus="dev-simulate-submit"]');
  if (expand) summary().click();
  const type = (value: string) => {
    const field = input();
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const simulateCalls = () => ui.invoke.mock.calls.filter(([method]) => method === RPC_METHODS.devSimulateFailure);
  return { ...ui, details, summary, input, button, type, simulateCalls };
}

it("is collapsed at the bottom of Settings by default, does not persist expansion, and collapses again on remount", async () => {
  const snapshot = createDemoSnapshot("zh-CN");
  const ui = await setup({ enabled: false, expand: false, snapshot });
  expect(ui.find(".rb-settings").lastElementChild).toBe(ui.details());
  expect(ui.details().contains(ui.find('[data-focus="dry-run-thread"]'))).toBe(true);
  expect(ui.details().textContent).toContain("最近全目录检查");
  expect(ui.details().contains(ui.button())).toBe(true);
  expect(ui.details().open).toBe(false);

  ui.summary().click();
  expect(ui.details().open).toBe(true);
  ui.setLocale("en");
  expect(ui.details().open).toBe(true);
  ui.summary().click();
  expect(ui.details().open).toBe(false);
  ui.setLocale("zh-CN");
  expect(ui.details().open).toBe(false);
  ui.summary().click();
  expect(ui.details().open).toBe(true);
  // W28: the locale changes above are reported; nothing else is called.
  expect(ui.invoke.mock.calls.filter(([method]) => method !== RPC_METHODS.uiLanguage)).toEqual([]);

  const persistedSnapshot = ui.backend.snapshot;
  ui.close();
  page = undefined;

  const remounted = await setup({ enabled: false, expand: false, snapshot: persistedSnapshot });
  expect(remounted.details().open).toBe(false);
});

it("disables simulation with an explanation while the master switch is off and enables it when turned on", async () => {
  const ui = await setup({ enabled: false });
  expect(ui.button().disabled).toBe(true);
  expect(ui.root.textContent).toContain("打开总开关后才能模拟");
  expect(ui.button().getAttribute("aria-describedby")).toBe("rb-dev-disabled-hint");

  ui.type("codex://threads/demo-index");
  ui.button().click();
  ui.input().form!.requestSubmit();
  await settle();
  expect(ui.simulateCalls()).toEqual([]);
  expect(ui.root.querySelector(".rb-dev-body .rb-confirm")).toBeNull();

  ui.setLocale("en");
  expect(ui.button().disabled).toBe(true);
  expect(ui.root.textContent).toContain("Turn on the relay switch before simulating.");

  ui.find('[data-focus="enable-relay"]').click();
  ui.find('[data-focus="confirm-enable"]').click();
  await settle();
  expect(ui.details().open).toBe(true);
  expect(ui.button().disabled).toBe(false);
  expect(ui.root.textContent).not.toContain("Turn on the relay switch before simulating.");
});

it.each([
  "", "  ", "codex://threads/", "x".repeat(129),
  "demo:colon", "codex://threads/demo:colon", "codex://threads/demo%3Acolon", "codex://threads/demo%3acolon",
  "codex://threads/demo%22", "codex://threads/demo%5C", "codex://threads/demo%20",
  "codex://threads/demo%0A", "codex://threads/demo%00", "codex://threads/demo%zz",
  "contains space", 'contains"quote', "contains\\backslash", "包含汉字", "contains\x7fdel",
])("rejects invalid thread input %j without confirmation or backend calls", async (invalid) => {
  const ui = await setup();
  ui.type(invalid);
  ui.button().click();
  await settle();
  expect(ui.invoke).not.toHaveBeenCalled();
  expect(ui.input().getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(ui.input());
  expect(ui.find(".rb-dev-feedback").textContent).toBe("不是有效的会话链接或编号");
  expect(ui.button().textContent).toBe("模拟一次额度失败");

  ui.setLocale("en");
  expect(ui.find(".rb-dev-feedback").textContent).toBe("Invalid conversation link or ID.");
});

it.each([
  ["  codex://threads/demo-index  ", "demo-index"],
  ["codex://threads/run%2Fone%23a%25", "run/one#a%"],
  ["\t demo!#9;?~  ", "demo!#9;?~"],
  ["x".repeat(128), "x".repeat(128)],
])("requires two clicks before calling dev.simulateFailure with parsed input %j", async (raw, threadId) => {
  const ui = await setup();
  ui.invoke.mockResolvedValueOnce({ error: { code: "NOT_FOUND", message: "missing" } });
  ui.type(raw);
  ui.button().click();
  await settle();
  expect(ui.simulateCalls()).toEqual([]);
  expect(ui.details().open).toBe(true);
  expect(ui.button().textContent).toBe("确认模拟");
  expect(ui.root.querySelector(".rb-dev-body .rb-confirm")).not.toBeNull();

  ui.button().click();
  await settle();
  expect(ui.simulateCalls()).toEqual([[RPC_METHODS.devSimulateFailure, { threadId }]]);
});

it("resets pending confirmation when the input changes or Escape is pressed", async () => {
  const ui = await setup();
  ui.type("demo-index");
  ui.button().click();
  expect(ui.button().textContent).toBe("确认模拟");

  ui.type("demo-metadata");
  expect(ui.button().textContent).toBe("模拟一次额度失败");
  expect(ui.root.querySelector(".rb-dev-body .rb-confirm")).toBeNull();
  ui.button().click();
  expect(ui.simulateCalls()).toEqual([]);
  expect(ui.button().textContent).toBe("确认模拟");

  ui.root.querySelector(".relay-baton-page")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(ui.button().textContent).toBe("模拟一次额度失败");
  expect(ui.simulateCalls()).toEqual([]);
});

it("switches to Records, locates, focuses, scrolls, and highlights the simulated run on success", async () => {
  const scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  const snapshot = createDemoSnapshot("zh-CN");
  snapshot.runs[2]!.stateSince = Date.now() + 60_000;
  const ui = await setup({ snapshot });
  ui.type("codex://threads/demo-index");
  ui.input().form!.requestSubmit();
  expect(ui.simulateCalls()).toEqual([]);
  ui.input().form!.requestSubmit();
  await settle();

  expect(ui.invoke.mock.calls.map(([method]) => method)).toEqual([
    RPC_METHODS.devSimulateFailure,
    RPC_METHODS.stateGet,
  ]);
  expect(ui.find('[data-tab="records"]').getAttribute("aria-selected")).toBe("true");
  const highlighted = ui.root.querySelectorAll('[data-highlighted="true"]');
  expect(highlighted).toHaveLength(1);
  const record = ui.find<HTMLElement>('[data-run-id="demo-simulated-1"]');
  expect(record).toBe(highlighted[0]);
  expect(ui.root.querySelector(".rb-records")?.firstElementChild).not.toBe(record);
  expect(record.classList.contains("rb-record-highlight")).toBe(true);
  expect(document.activeElement).toBe(record);
  expect(scrollIntoView).toHaveBeenCalledOnce();
  expect(scrollIntoView.mock.instances[0]).toBe(record);
  expect(record.textContent).toContain("模拟的额度失败");
  expect(record.textContent).not.toContain("simulated");

  ui.setLocale("en");
  expect(ui.find('[data-run-id="demo-simulated-1"]').textContent).toContain("Simulated quota failure");

  ui.tab("settings");
  expect(ui.input().value).toBe("");
  ui.tab("records");
  expect(ui.find('[data-run-id="demo-simulated-1"]').getAttribute("data-highlighted")).toBeNull();
});

it("still switches to Records and reports a notice if refreshing state fails after simulation succeeds", async () => {
  const ui = await setup({ locale: "zh-CN" });
  ui.invoke
    .mockResolvedValueOnce({ ok: { runId: "demo-simulated-missing" } })
    .mockRejectedValueOnce(new Error("refresh failed"));
  ui.type("demo-index");
  ui.button().click();
  ui.button().click();
  await settle();

  expect(ui.find('[data-tab="records"]').getAttribute("aria-selected")).toBe("true");
  expect(ui.find(".rb-notice").textContent).toBe("已发起模拟接力，但未能刷新记录。");
});

it.each([
  ["INVALID", "zh-CN", "无法模拟：请确认总开关已打开、对话是顶层且未被排除、最近一轮已结束，且这一轮尚未模拟过。刚打开总开关时，父子关系可能还没查完，稍等几秒再试。"],
  ["INVALID", "en", "Cannot simulate: make sure relay is enabled, the conversation is top-level and not excluded, its latest turn has ended, and this turn has not been simulated yet. If you just turned on the relay switch, parent-child checks may still be in progress. Wait a few seconds and try again."],
  ["CONFLICT", "zh-CN", "这个会话已有未结束的接力。"],
  ["CONFLICT", "en", "This conversation already has an active relay run."],
  ["NOT_FOUND", "zh-CN", "读不到这个会话。"],
  ["NOT_FOUND", "en", "This conversation could not be read."],
  ["GROUP_TURN", "zh-CN", "群聊送来的一轮不能模拟，免得演练时换掉群成员。"],
  ["GROUP_TURN", "en", "A turn delivered by a group chat can't be simulated, so a rehearsal never replaces a group member."],
  ["GROUP_SEAT", "zh-CN", "这个会话坐着群座位，演练不换座位。"],
  ["GROUP_SEAT", "en", "This conversation sits on a group chat seat, so a rehearsal never replaces a group member."],
] as const)("explains %s in %s and stays on Settings", async (code, locale, expected) => {
  const snapshot = createDemoSnapshot(locale);
  snapshot.settings.relayChildren = false;
  const ui = await setup({ locale, snapshot });
  ui.invoke.mockResolvedValueOnce({ error: { code, message: "Generic backend error." } });
  ui.type("demo-index");
  ui.button().click();
  ui.button().click();
  await settle();

  expect(ui.find('[data-tab="settings"]').getAttribute("aria-selected")).toBe("true");
  expect(ui.details().open).toBe(true);
  expect(ui.find(".rb-notice").textContent).toBe(expected);
});

it.each([
  ["zh-CN", "对话未被排除", "对话是顶层", "父子关系"],
  ["en", "the conversation is not excluded", "the conversation is top-level", "parent-child checks"],
])("explains INVALID for eligible child conversations in %s", async (locale, eligible, topLevel, checking) => {
  const ui = await setup({ locale });
  ui.invoke.mockResolvedValueOnce({ error: { code: "INVALID", message: "Generic backend error." } });
  ui.type("demo-index");
  ui.button().click();
  ui.button().click();
  await settle();
  const message = ui.find(".rb-notice").textContent;
  expect(message).toContain(eligible);
  expect(message).toContain(checking);
  expect(message).not.toContain(topLevel);
});

it.each([
  ["LOADING", "Relay Baton is starting."],
  ["FROZEN", "Relay Baton is frozen."],
  ["PERSIST_FAILED", "Could not save <script>alert(1)</script>"],
] as const)("reports %s using the existing write-operation notice as literal text", async (code, message) => {
  const ui = await setup({ locale: "en" });
  ui.invoke.mockResolvedValueOnce({ error: { code, message } });
  ui.type("demo-index");
  ui.button().click();
  ui.button().click();
  await settle();

  const banner = ui.find(".rb-notice");
  expect(banner.textContent).toBe(message);
  expect(banner.querySelector("script")).toBeNull();
  expect(ui.find(".rb-notice .rb-callout-text").children).toHaveLength(0);
  expect(ui.find('[data-tab="settings"]').getAttribute("aria-selected")).toBe("true");
});

it.each([false, true])("reloads state on TIMEOUT and compares revision (changed=%s)", async (changed) => {
  const ui = await setup({ locale: "zh-CN" });
  ui.invoke.mockImplementationOnce(async (method, params) => {
    if (changed) await ui.backend.invoke(method, params);
    return { error: { code: "TIMEOUT", message: "timed out" } };
  });
  ui.type("demo-index");
  ui.button().click();
  ui.button().click();
  await settle();

  expect(ui.invoke.mock.calls.map(([method]) => method)).toEqual([
    RPC_METHODS.devSimulateFailure,
    RPC_METHODS.stateGet,
  ]);
  expect(ui.find(".rb-notice").textContent).toContain(changed ? "版本已变化" : "版本未变化");
});

it("handles STALE, transport rejection, and frozen page health like other write operations", async () => {
  const ui = await setup({ locale: "zh-CN" });
  ui.invoke.mockResolvedValueOnce({ error: { code: "STALE", message: "stale" } });
  ui.type("demo-index");
  ui.button().click();
  ui.button().click();
  await settle();
  expect(ui.find(".rb-notice").textContent).toBe("已被别处修改，已刷新");

  ui.invoke.mockRejectedValueOnce(new Error("disconnect"));
  ui.button().click();
  ui.button().click();
  await settle();
  expect(ui.find(".rb-notice").textContent).toBe("无法确认修改结果。请核对当前状态。");
  ui.close();
  page = undefined;

  const frozen = await setup({ health: "faulted", enabled: true });
  expect(frozen.button().disabled).toBe(true);
});
