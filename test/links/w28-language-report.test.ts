// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { THREAD_LINKS_EVENT } from "../../src/core/links.js";
import type { RelayThreadLinksV1 } from "../../src/core/links.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { DesktopDefine, WebApi } from "../../src/host/types.js";
import { activate as activateWeb } from "../../src/web/entry.js";

const links: RelayThreadLinksV1 = {
  version: 1, provider: "relay-baton", kind: "handoff",
  links: [{ target: "target", source: "source", createdAtMs: 100 }],
  endpoints: { target: { status: "running" }, source: { status: "idle" } },
};
const loading = { error: { code: "LOADING", message: "Loading" } };

let activateDesktop: Parameters<DesktopDefine>[0]["activate"];
let disposers: (() => void)[] = [];

beforeAll(async () => {
  const define: DesktopDefine = (definition) => { activateDesktop = definition.activate; };
  vi.stubGlobal("define", define);
  try {
    await import("../../src/desktop/entry.js");
  } finally {
    vi.unstubAllGlobals();
  }
});

beforeEach(() => {
  vi.useFakeTimers();
  document.documentElement.lang = "zh-CN";
});

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  await vi.advanceTimersByTimeAsync(0);
  delete (document as unknown as Record<PropertyKey, unknown>)[Symbol.for("relay-baton:last-thread-links")];
  document.documentElement.removeAttribute("lang");
  document.documentElement.className = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeHost(platform: "desktop" | "web") {
  /** Every language reported, in order. */
  const reports: string[] = [];
  const report = vi.fn<() => Promise<unknown>>().mockResolvedValue({ ok: {} });
  const readLinks = vi.fn<() => Promise<unknown>>().mockResolvedValue({ ok: links });
  const readState = vi.fn<() => Promise<unknown>>()
    .mockResolvedValue({ ok: { runs: [], harnesses: [], settings: { accent: "ink", glass: true } } });
  const readHealth = vi.fn<() => Promise<unknown>>()
    .mockImplementation(async () => ({ ok: { health: "ok", heartbeatAt: Date.now(), lastScanAt: Date.now(), monitoring: true } }));
  const signal = new AbortController();
  const container = document.createElement("div");
  const api = {
    id: "relay-baton",
    apiVersion: 1 as const,
    signal: signal.signal,
    backend: {
      invoke: vi.fn((method: string, params?: unknown) => {
        if (method === RPC_METHODS.uiLanguage) {
          reports.push((params as { language: string }).language);
          return report();
        }
        if (method === RPC_METHODS.threadLinksGet) return readLinks();
        if (method === RPC_METHODS.healthGet) return readHealth();
        if (method === RPC_METHODS.stateGet) return readState();
        throw new Error("Unexpected backend call");
      }),
    },
    navigate: { openThread: vi.fn(async () => {}) },
    storage: { onChange: vi.fn(() => () => {}), get: vi.fn(), set: vi.fn() },
    assets: { url: vi.fn() },
    sidebar: { observeRows: vi.fn() },
    threads: { watchTree: vi.fn() },
    track: vi.fn(),
  };
  return {
    reports, report, readLinks, readState, readHealth,
    start() {
      const dispose = platform === "desktop"
        ? activateDesktop({ ...api, dom: { mount: (node: Element, parent: Element) => { parent.append(node); }, mark: vi.fn(), unmark: vi.fn() } } as never)
        : activateWeb({
          ...api,
          dom: {
            mount: (() => {
              document.body.append(container);
              return { container, dispose: () => container.remove() };
            }) as WebApi["dom"]["mount"],
          },
        });
      if (typeof dispose !== "function") throw new Error("Expected a synchronous frontend disposer");
      disposers.push(dispose);
      return dispose;
    },
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
async function speak(lang: string) {
  document.documentElement.lang = lang;
  await settle();
}

describe.each(["desktop", "web"] as const)("W28: the %s entry tells the backend the interface's language (§14)", (platform) => {
  it("tells it once when it starts, and again only when the language changes", async () => {
    const host = fakeHost(platform);
    host.start();
    await settle();
    expect(host.reports).toEqual(["zh"]);
    // Not with the reads that go on, not for a change of theme, and not for another name of the same language.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    document.documentElement.className = "dark";
    await speak("zh-Hans");
    expect(host.reports).toEqual(["zh"]);
    await speak("en-US");
    expect(host.reports).toEqual(["zh", "en"]);
    await speak("zh");
    expect(host.reports).toEqual(["zh", "en", "zh"]);
  });

  it("tells it again after the next read that succeeds, when it did not get through", async () => {
    const host = fakeHost(platform);
    host.report.mockResolvedValueOnce(loading);
    host.readLinks.mockResolvedValueOnce(loading);
    host.readState.mockRejectedValue(new Error("Loading"));
    host.readHealth.mockRejectedValue(new Error("Loading"));
    host.start();
    await settle();
    expect(host.reports).toEqual(["zh"]);
    // The links are read again a second later, and that read succeeds.
    await vi.advanceTimersByTimeAsync(999);
    expect(host.reports).toEqual(["zh"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.reports).toEqual(["zh", "zh"]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(host.reports).toEqual(["zh", "zh"]);
  });

  it.each([["card", 5_000], ["health notice", 30_000]] as const)("counts a read by the %s too", async (reader, interval) => {
    const host = fakeHost(platform);
    host.report.mockRejectedValueOnce(new Error("Timed out"));
    // The links never answer; the read is let go after the entry is unloaded, so that it does not hold up the next one.
    const links = Promise.withResolvers<unknown>();
    disposers.push(() => links.resolve(undefined));
    host.readLinks.mockReturnValue(links.promise);
    (reader === "card" ? host.readHealth : host.readState).mockRejectedValue(new Error("down"));
    host.start();
    await vi.advanceTimersByTimeAsync(interval);
    expect(host.reports).toEqual(["zh", "zh"]);
  });

  it("sends one at a time, and then only the latest language", async () => {
    const held = Promise.withResolvers<unknown>();
    const host = fakeHost(platform);
    host.report.mockReturnValueOnce(held.promise);
    host.start();
    await settle();
    await speak("en");
    await speak("zh");
    await speak("en");
    expect(host.reports).toEqual(["zh"]);
    held.resolve({ ok: {} });
    await settle();
    expect(host.reports).toEqual(["zh", "en"]);
  });

  it("says nothing more once it is unloaded", async () => {
    const held = Promise.withResolvers<unknown>();
    const host = fakeHost(platform);
    host.report.mockReturnValueOnce(held.promise);
    const dispose = host.start();
    await settle();
    await speak("en");
    dispose();
    held.resolve({ ok: {} });
    await settle();
    await speak("zh");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(host.reports).toEqual(["zh"]);
  });

  it("keeps the links and the card going when the report fails", async () => {
    const snapshots: RelayThreadLinksV1[] = [];
    const receive = (event: Event) => snapshots.push((event as CustomEvent<RelayThreadLinksV1>).detail);
    document.addEventListener(THREAD_LINKS_EVENT, receive);
    disposers.push(() => document.removeEventListener(THREAD_LINKS_EVENT, receive));
    const host = fakeHost(platform);
    host.report.mockRejectedValue(new Error("Host unavailable"));
    host.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(snapshots).toEqual([links]);
    expect(host.readState.mock.calls.length).toBeGreaterThan(1);
    expect(document.querySelector("[data-relay-baton-ask]")).not.toBeNull();
  });
});
