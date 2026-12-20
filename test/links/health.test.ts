// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  HEALTH_POLL_INTERVAL_MS,
  HEARTBEAT_STALE_AFTER_MS,
  SCAN_STALE_AFTER_MS,
} from "../../src/core/limits.js";
import type { Health } from "../../src/core/rpc.js";
import type { BackendApi } from "../../src/host/types.js";
import { DARK, LIGHT } from "../../src/ui/tokens.js";
import { installHealth } from "../../src/web/health.js";

const now = 1_000_000;
const invoke = vi.fn<BackendApi["invoke"]>();
let visible: boolean;
let dispose: (() => void) | undefined;

const reading = (health: Health, heartbeatAt = Date.now(), lastScanAt = Date.now(), monitoring = true) =>
  ({ ok: { health, heartbeatAt, lastScanAt, monitoring } });
const region = () => document.querySelector<HTMLElement>("[data-relay-baton-health]");
const message = () => region()?.textContent;
const nextPoll = () => vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS);

async function start(): Promise<void> {
  dispose = installHealth({ backend: { invoke } }, document, (node) => {
    document.body.append(node);
    return () => node.remove();
  });
  await vi.advanceTimersByTimeAsync(0);
}

async function setVisibility(value: boolean): Promise<void> {
  visible = value;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  visible = true;
  dispose = undefined;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
  document.documentElement.lang = "en";
  invoke.mockReset().mockImplementation(async () => reading("ok"));
});

afterEach(() => {
  dispose?.();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.documentElement.removeAttribute("lang");
  document.documentElement.removeAttribute("data-color-scheme");
});

it("checks health every 30 seconds only while visible and checks again on return", async () => {
  visible = false;
  await start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(invoke).not.toHaveBeenCalled();

  await setVisibility(true);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("health.get");
  await vi.advanceTimersByTimeAsync(29_999);
  expect(invoke).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(invoke).toHaveBeenCalledTimes(2);

  await setVisibility(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(invoke).toHaveBeenCalledTimes(2);
  await setVisibility(true);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("shows no response on the third consecutive rejection and clears it when healthy", async () => {
  invoke.mockRejectedValueOnce(new Error("sample private content"));
  await start();
  expect(message()).toBe("");

  await nextPoll();
  invoke.mockRejectedValue(new Error("sample private content"));
  await nextPoll();
  await nextPoll();
  expect(message()).toBe("");
  await nextPoll();
  expect(message()).toBe("Relay Baton's backend is not responding.");

  invoke.mockImplementation(async () => reading("ok"));
  await nextPoll();
  expect(message()).toBe("");
});

it("keeps the last known warning through brief rejections and fulfilled error payloads", async () => {
  invoke.mockResolvedValueOnce(reading("hostUnreachable"));
  await start();
  const warning = "Relay Baton couldn't reach the host.";
  expect(message()).toBe(warning);

  invoke.mockRejectedValueOnce(new Error("sample private content"));
  await nextPoll();
  expect(message()).toBe(warning);

  invoke.mockResolvedValueOnce({ error: { code: "TIMEOUT", message: "sample private content" } });
  await nextPoll();
  expect(message()).toBe(warning);

  invoke.mockResolvedValueOnce({ ok: { health: "sample private content", heartbeatAt: now, lastScanAt: now } });
  await nextPoll();
  expect(message()).toBe(warning);
});

it.each([
  ["loading", "正在读取状态"],
  ["faulted", "请在插件管理里关闭再启用"],
  ["stateUnreadable", "状态文件读不出"],
  ["noCredentials", "未找到可用的宿主凭据"],
  ["credentialsRejected", "宿主拒绝了接力棒的凭据"],
  ["hostUnreachable", "连不上宿主"],
  ["unsupportedDataDir", "只支持默认的宿主数据目录"],
] as const)("shows a Chinese warning for %s even when timestamps are stale", async (health, expected) => {
  document.documentElement.lang = "zh-CN";
  invoke.mockResolvedValue(reading(health, 0, 0));
  await start();
  expect(message()).toContain(expected);
  if (health === "stateUnreadable") {
    expect(message()).toContain("升级插件");
    expect(message()).toContain("state.json 改名");
    expect(message()).toContain("从空白状态开始");
  }
});

it("warns only after the heartbeat or scan has exceeded its age limit", async () => {
  invoke.mockResolvedValueOnce(reading("ok", now - HEARTBEAT_STALE_AFTER_MS, now - SCAN_STALE_AFTER_MS));
  await start();
  expect(message()).toBe("");

  invoke.mockImplementationOnce(async () => reading("ok", Date.now() - HEARTBEAT_STALE_AFTER_MS - 1));
  await nextPoll();
  expect(message()).toBe("Relay Baton monitoring has stopped.");

  invoke.mockImplementationOnce(async () => reading("ok", Date.now(), Date.now() - SCAN_STALE_AFTER_MS - 1));
  await nextPoll();
  expect(message()).toBe("Relay Baton monitoring has stopped.");

  await nextPoll();
  expect(message()).toBe("");
});

it("ignores stale scans while monitoring is off and resumes scan warnings when it is on", async () => {
  let monitoring = false;
  invoke.mockImplementation(async () => reading("ok", Date.now(), 0, monitoring));
  await start();
  expect(message()).toBe("");
  await nextPoll();
  expect(message()).toBe("");

  monitoring = true;
  await nextPoll();
  expect(message()).toBe("Relay Baton monitoring has stopped.");

  monitoring = false;
  await nextPoll();
  expect(message()).toBe("");

  invoke.mockImplementationOnce(async () => reading("ok", Date.now() - HEARTBEAT_STALE_AFTER_MS - 1, 0, false));
  await nextPoll();
  expect(message()).toBe("Relay Baton monitoring has stopped.");
});

it("uses an accessible corner region and the light and dark surface tokens", async () => {
  invoke.mockImplementation(async () => reading("faulted"));
  await start();
  expect(region()?.getAttribute("role")).toBe("status");
  expect(region()?.style.position).toBe("fixed");
  const hint = region()?.firstElementChild as HTMLElement;
  expect(hint.lang).toBe("en");
  const sample = document.createElement("div");
  sample.style.backgroundColor = LIGHT.surface;
  expect(hint.style.backgroundColor).toBe(sample.style.backgroundColor);

  document.documentElement.dataset.colorScheme = "dark";
  await nextPoll();
  sample.style.backgroundColor = DARK.surface;
  expect(hint.style.backgroundColor).toBe(sample.style.backgroundColor);
});

it("cleans up the health region and timer and drops a late health response on unload", async () => {
  const pending = Promise.withResolvers<unknown>();
  invoke.mockReturnValue(pending.promise);
  await start();
  await nextPoll();
  expect(invoke).toHaveBeenCalledTimes(1);
  dispose?.();
  expect(region()).toBeNull();

  pending.resolve(reading("faulted"));
  await setVisibility(false);
  await setVisibility(true);
  await nextPoll();
  expect(region()).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
});
