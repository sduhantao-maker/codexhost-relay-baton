// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { THREAD_LINKS_EVENT, THREAD_LINKS_REQUEST_EVENT } from "../../src/core/links.js";
import type { RelayThreadLinksRequestV1, RelayThreadLinksV1 } from "../../src/core/links.js";
import { OPEN_THREAD_EVENT, RPC_METHODS } from "../../src/core/rpc.js";
import type { OpenThreadDetail, RpcReturns } from "../../src/core/rpc.js";
import type { DesktopApi, DesktopDefine, WebApi } from "../../src/host/types.js";
import { activate as activateWeb } from "../../src/web/entry.js";

const requestDetail: RelayThreadLinksRequestV1 = { version: 1, provider: "relay-baton" };
const empty: RelayThreadLinksV1 = { version: 1, provider: "relay-baton", kind: "handoff", links: [], endpoints: {} };
const first: RelayThreadLinksV1 = {
  ...empty,
  links: [{ target: "target", source: "source", createdAtMs: 100 }],
  endpoints: { target: { status: "running" }, source: { status: "idle" } },
};
const second: RelayThreadLinksV1 = {
  ...first,
  endpoints: { target: { status: "waiting" }, source: { status: "idle" } },
};

let activateDesktop: Parameters<DesktopDefine>[0]["activate"];
let cleanup: (() => void)[];
let visibility: DocumentVisibilityState;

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
  cleanup = [];
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(async () => {
  for (const dispose of cleanup.reverse()) dispose();
  await vi.advanceTimersByTimeAsync(0);
  delete (document as unknown as Record<PropertyKey, unknown>)[Symbol.for("relay-baton:last-thread-links")];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

function request(detail: unknown = requestDetail) {
  document.dispatchEvent(new CustomEvent(THREAD_LINKS_REQUEST_EVENT, { detail }));
}

function subscribe() {
  const snapshots: RelayThreadLinksV1[] = [];
  const receive = (event: Event) => snapshots.push((event as CustomEvent<RelayThreadLinksV1>).detail);
  document.addEventListener(THREAD_LINKS_EVENT, receive);
  cleanup.push(() => document.removeEventListener(THREAD_LINKS_EVENT, receive));
  return snapshots;
}

function fakeHost(platform: "desktop" | "web", initial = first) {
  const readLinks = vi.fn<() => Promise<unknown>>().mockResolvedValue({ ok: initial });
  const readHealth = vi.fn<() => Promise<RpcReturns[typeof RPC_METHODS.healthGet]>>(
    async () => ({ ok: { health: "ok", heartbeatAt: Date.now(), lastScanAt: Date.now(), monitoring: true } }),
  );
  const readState = vi.fn<() => Promise<unknown>>(
    async () => ({ ok: { runs: [], harnesses: [], settings: { accent: "ink", glass: true } } }),
  );
  const openThread = vi.fn<(threadId: string) => Promise<void>>().mockResolvedValue(undefined);
  const signal = new AbortController();
  const storageListeners = new Set<(values: Record<string, unknown>) => void>();
  const onChange = vi.fn((listener: (values: Record<string, unknown>) => void) => {
    storageListeners.add(listener);
    return () => { storageListeners.delete(listener); };
  });
  const mountDesktop = vi.fn<DesktopApi["dom"]["mount"]>((node, parent) => parent.append(node));
  const webContainer = document.createElement("div");
  const disposeWebMount = vi.fn(() => webContainer.remove());
  const mountWeb = vi.fn<WebApi["dom"]["mount"]>(() => {
    document.body.append(webContainer);
    return { container: webContainer, dispose: disposeWebMount };
  });
  const api = {
    id: "relay-baton",
    apiVersion: 1 as const,
    signal: signal.signal,
    backend: {
      invoke: vi.fn((method: string) => {
        if (method === RPC_METHODS.threadLinksGet) return readLinks();
        if (method === RPC_METHODS.healthGet) return readHealth();
        if (method === RPC_METHODS.stateGet) return readState();
        throw new Error("Unexpected backend call");
      }),
    },
    navigate: { openThread },
    storage: { onChange, get: vi.fn(), set: vi.fn() },
    assets: { url: vi.fn() },
    sidebar: { observeRows: vi.fn() },
    threads: { watchTree: vi.fn() },
    track: vi.fn(),
  };
  return {
    readLinks,
    readHealth,
    readState,
    openThread,
    signal,
    onChange,
    mountDesktop,
    mountWeb,
    webContainer,
    disposeWebMount,
    start() {
      const dispose = platform === "desktop"
        ? activateDesktop({ ...api, dom: { mount: mountDesktop, mark: vi.fn(), unmark: vi.fn() } })
        : activateWeb({ ...api, dom: { mount: mountWeb } });
      if (typeof dispose !== "function") throw new Error("Expected a synchronous frontend disposer");
      cleanup.push(dispose);
      return dispose;
    },
    storageChange(values: Record<string, unknown>) {
      for (const listener of storageListeners) listener(values);
    },
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe.each([{ platform: "desktop", period: 15_000 }, { platform: "web", period: 60_000 }] as const)(
  "$platform entry",
  ({ platform, period }) => {
    it("publishes on first success when the sidebar loads first and requests during the read", async () => {
      const snapshots = subscribe();
      request();
      const addListener = vi.spyOn(document, "addEventListener");
      const host = fakeHost(platform);
      const pending = Promise.withResolvers<unknown>();
      host.readLinks.mockImplementationOnce(() => {
        expect(addListener).toHaveBeenCalledWith(THREAD_LINKS_REQUEST_EVENT, expect.any(Function));
        return pending.promise;
      });
      host.start();
      await settle();
      request();
      request();
      expect(snapshots).toEqual([]);
      expect(host.readLinks).toHaveBeenCalledTimes(1);
      pending.resolve({ ok: first });
      await settle();
      expect(snapshots).toEqual([first]);
      expect(host.readLinks).toHaveBeenCalledTimes(1);
    });

    it("resends the cached snapshot synchronously when the sidebar loads later", async () => {
      const host = fakeHost(platform);
      host.start();
      await settle();
      const snapshots = subscribe();
      request({ version: 2, provider: "relay-baton" });
      request({ version: 1, provider: "another-provider" });
      expect(snapshots).toEqual([]);
      request();
      request();
      expect(snapshots).toEqual([first, first]);
      expect(host.readLinks).toHaveBeenCalledTimes(1);
    });

    it("resends for generic and relay-baton requests, and ignores other providers or malformed details", async () => {
      const snapshots = subscribe();
      const host = fakeHost(platform);
      const pending = Promise.withResolvers<unknown>();
      host.readLinks.mockReturnValueOnce(pending.promise);
      host.start();
      await settle();

      request({ version: 1 });
      expect(snapshots).toEqual([]);
      pending.resolve({ ok: first });
      await settle();
      expect(snapshots).toEqual([first]);

      const nullProtoGeneric = Object.assign(Object.create(null) as Record<string, unknown>, { version: 1 });
      const nullProtoNamed = Object.assign(Object.create(null) as Record<string, unknown>, {
        version: 1,
        provider: "relay-baton",
      });
      class NonPlainRequest {
        version = 1;
      }

      document.dispatchEvent(new Event(THREAD_LINKS_REQUEST_EVENT));
      document.dispatchEvent(new CustomEvent(THREAD_LINKS_REQUEST_EVENT));
      for (const ignored of [
        null,
        1,
        "relay-baton",
        true,
        [],
        Object.assign([], { version: 1 }),
        Object.assign([], { version: 1, provider: "relay-baton" }),
        Object.assign(new Date(), { version: 1 }),
        Object.assign(new Map(), { version: 1 }),
        new NonPlainRequest(),
        Object.assign(new NonPlainRequest(), { provider: "relay-baton" }),
        {},
        { version: 2 },
        { version: 2, provider: "relay-baton" },
        { version: "1" },
        { version: "1", provider: "relay-baton" },
        { version: 1, provider: "another-provider" },
        { version: 1, provider: "" },
        { version: 1, provider: null },
        { version: 1, provider: 1 },
        { version: 1, provider: false },
      ]) {
        request(ignored);
      }
      expect(snapshots).toEqual([first]);

      request({ version: 1 });
      request(nullProtoGeneric);
      request({ version: 1, provider: "relay-baton" });
      request(nullProtoNamed);
      expect(snapshots).toEqual([first, first, first, first, first]);
      expect(host.readLinks).toHaveBeenCalledTimes(1);
    });

    it("resends cached empty snapshots and ignores equivalent active updates", async () => {
      const snapshots = subscribe();
      const host = fakeHost(platform, empty);
      host.start();
      await settle();
      request();
      expect(snapshots).toEqual([empty, empty]);
      host.readLinks.mockResolvedValue({ ok: first });
      await vi.advanceTimersByTimeAsync(period);
      host.readLinks.mockResolvedValue({
        ok: { ...first, endpoints: { source: { status: "idle" }, target: { status: "running" } } },
      });
      await vi.advanceTimersByTimeAsync(period);
      expect(snapshots).toEqual([empty, empty, first]);
    });

    it("polls at the platform interval only while visible and reads on activation and recovery", async () => {
      const host = fakeHost(platform);
      setVisibility("hidden");
      host.start();
      await settle();
      expect(host.readLinks).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(period * 2);
      expect(host.readLinks).toHaveBeenCalledTimes(1);
      setVisibility("visible");
      await settle();
      expect(host.readLinks).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(period - 1);
      expect(host.readLinks).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(host.readLinks).toHaveBeenCalledTimes(3);
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(period * 2);
      expect(host.readLinks).toHaveBeenCalledTimes(3);
    });

    it("coalesces visibility and interval triggers into one follow-up after an in-flight failure", async () => {
      const snapshots = subscribe();
      const host = fakeHost(platform);
      const pending = Promise.withResolvers<unknown>();
      host.readLinks.mockReturnValueOnce(pending.promise);
      host.start();
      await settle();
      await vi.advanceTimersByTimeAsync(period * 2);
      setVisibility("hidden");
      setVisibility("visible");
      expect(host.readLinks).toHaveBeenCalledTimes(1);
      pending.reject(new Error("Host unavailable"));
      await settle();
      expect(host.readLinks).toHaveBeenCalledTimes(2);
      expect(snapshots).toEqual([first]);
    });

    it("retains its last valid snapshot through RPC errors and publishes recovery", async () => {
      const snapshots = subscribe();
      const host = fakeHost(platform);
      host.start();
      await settle();
      host.readLinks.mockResolvedValueOnce({ error: { code: "LOADING", message: "Loading" } });
      await vi.advanceTimersByTimeAsync(period);
      host.readLinks.mockResolvedValueOnce({ ok: { ...first, version: 2 } });
      await vi.advanceTimersByTimeAsync(period);
      expect(snapshots).toEqual([first]);
      request();
      expect(snapshots).toEqual([first, first]);
      host.readLinks.mockResolvedValueOnce({ ok: second });
      await vi.advanceTimersByTimeAsync(period);
      expect(snapshots).toEqual([first, first, second]);
    });

    it("hands the actual navigation promise back synchronously and releases the listener on abort", async () => {
      const host = fakeHost(platform);
      const navigation = Promise.withResolvers<void>();
      host.openThread.mockReturnValueOnce(navigation.promise);
      const dispose = host.start();
      const detail: OpenThreadDetail = { threadId: "target" };
      window.dispatchEvent(new CustomEvent(OPEN_THREAD_EVENT, { detail }));
      expect(host.openThread).toHaveBeenCalledExactlyOnceWith("target");
      expect(detail).toEqual({ threadId: "target", handled: true, result: navigation.promise });
      navigation.resolve();
      await expect(detail.result).resolves.toBeUndefined();
      host.signal.abort();
      dispose();
      const afterAbort: OpenThreadDetail = { threadId: "another-target" };
      window.dispatchEvent(new CustomEvent(OPEN_THREAD_EVENT, { detail: afterAbort }));
      expect(afterAbort.handled).toBeUndefined();
      expect(host.openThread).toHaveBeenCalledTimes(1);
    });

    it("clears synchronously on unload and discards the late read across reactivation", async () => {
      const snapshots = subscribe();
      const host = fakeHost(platform);
      const pending = Promise.withResolvers<unknown>();
      host.readLinks.mockReturnValueOnce(pending.promise);
      const dispose = host.start();
      await settle();
      dispose();
      expect(snapshots).toEqual([empty]);
      request();
      expect(snapshots).toEqual([empty]);

      const fresh = fakeHost(platform, second);
      const disposeFresh = fresh.start();
      await settle();
      expect(fresh.readLinks).not.toHaveBeenCalled();

      pending.resolve({ ok: first });
      await settle();
      expect(fresh.readLinks).toHaveBeenCalledTimes(1);
      expect(snapshots).toEqual([empty, second]);
      dispose();
      expect(snapshots).toEqual([empty, second]);
      disposeFresh();
      setVisibility("hidden");
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(period * 2);
      expect(fresh.readLinks).toHaveBeenCalledTimes(1);
      expect(snapshots).toEqual([empty, second, empty]);
    });

    const hungRead = () => {
      const pending = Promise.withResolvers<unknown>();
      cleanup.push(() => pending.resolve(undefined));
      return pending.promise;
    };

    it("W26 immediately republishes the last non-empty snapshot on reactivation while the backend read is pending, answers requests with it, and skips duplicate dispatch when the read matches", async () => {
      const snapshots = subscribe();
      const firstHost = fakeHost(platform, first);
      const disposeFirst = firstHost.start();
      await settle();
      expect(snapshots).toEqual([first]);

      disposeFirst();
      expect(snapshots).toEqual([first, empty]);

      const pending = Promise.withResolvers<unknown>();
      cleanup.push(() => pending.resolve(undefined));
      const secondHost = fakeHost(platform, first);
      secondHost.readLinks.mockReturnValueOnce(pending.promise);
      secondHost.start();
      // Synchronously republished on activation before the backend answers.
      expect(snapshots).toEqual([first, empty, first]);

      // Requests during the pending read resend the republished snapshot.
      request();
      expect(snapshots).toEqual([first, empty, first, first]);

      // When the first read returns the exact same snapshot, no duplicate event is dispatched.
      pending.resolve({ ok: first });
      await settle();
      expect(snapshots).toEqual([first, empty, first, first]);

      // When a later read brings a changed snapshot, it dispatches normally.
      secondHost.readLinks.mockResolvedValueOnce({ ok: second });
      await vi.advanceTimersByTimeAsync(period);
      expect(snapshots).toEqual([first, empty, first, first, second]);
    });

    it("W26 does not let the unload clear overwrite the remembered snapshot across repeated unloads", async () => {
      const snapshots = subscribe();
      const firstHost = fakeHost(platform, first);
      const disposeFirst = firstHost.start();
      await settle();
      disposeFirst();

      const secondHost = fakeHost(platform, first);
      secondHost.readLinks.mockReturnValueOnce(hungRead());
      const disposeSecond = secondHost.start();
      expect(snapshots).toEqual([first, empty, first]);
      disposeSecond();
      expect(snapshots).toEqual([first, empty, first, empty]);

      const thirdHost = fakeHost(platform, first);
      thirdHost.readLinks.mockReturnValueOnce(hungRead());
      thirdHost.start();
      expect(snapshots).toEqual([first, empty, first, empty, first]);
    });

    it("W26 clears the remembered snapshot when the backend itself publishes an empty snapshot", async () => {
      const snapshots = subscribe();
      const firstHost = fakeHost(platform, first);
      const disposeFirst = firstHost.start();
      await settle();
      disposeFirst();

      // Reactivation republishes first, then backend returns empty and publishes it.
      const secondHost = fakeHost(platform, empty);
      const pending = Promise.withResolvers<unknown>();
      cleanup.push(() => pending.resolve(undefined));
      secondHost.readLinks.mockReturnValueOnce(pending.promise);
      const disposeSecond = secondHost.start();
      expect(snapshots).toEqual([first, empty, first]);
      pending.resolve({ ok: empty });
      await settle();
      expect(snapshots).toEqual([first, empty, first, empty]);
      disposeSecond();
      expect(snapshots).toEqual([first, empty, first, empty, empty]);

      // Next reactivation must not republish the old non-empty snapshot.
      const thirdHost = fakeHost(platform, first);
      thirdHost.readLinks.mockReturnValueOnce(hungRead());
      thirdHost.start();
      expect(snapshots).toEqual([first, empty, first, empty, empty]);
    });

    it("W26 retries a failed initial read with 1, 2, 4, 8, 16, 32s backoff across LOADING, error, timeout, and invalid replies, then restores normal polling after one success", async () => {
      const snapshots = subscribe();
      const firstHost = fakeHost(platform, first);
      const disposeFirst = firstHost.start();
      await settle();
      disposeFirst();
      snapshots.length = 0;

      const retryHost = fakeHost(platform, second);
      retryHost.readLinks
        .mockResolvedValueOnce({ error: { code: "LOADING", message: "Loading" } })
        .mockRejectedValueOnce(new Error("Host restarting"))
        .mockResolvedValueOnce({ error: { code: "TIMEOUT", message: "Timed out" } })
        .mockResolvedValueOnce({ ok: { version: 2 } })
        .mockResolvedValueOnce({ error: { code: "LOADING", message: "Still loading" } })
        .mockResolvedValueOnce({ error: { code: "LOADING", message: "Still loading" } })
        .mockResolvedValueOnce({ error: { code: "LOADING", message: "Still loading" } })
        .mockResolvedValueOnce({ ok: second });

      const disposeRetry = retryHost.start();
      expect(snapshots).toEqual([first]);
      await settle();
      expect(retryHost.readLinks).toHaveBeenCalledTimes(1);

      for (const [index, delayMs] of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 32_000].entries()) {
        await vi.advanceTimersByTimeAsync(delayMs - 1);
        expect(retryHost.readLinks).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(retryHost.readLinks).toHaveBeenCalledTimes(index + 2);
      }
      expect(snapshots).toEqual([first, second]);

      // After one success, normal polling resumes and a later error does not re-enter the 1s retry backoff.
      const callsAfterSuccess = retryHost.readLinks.mock.calls.length;
      retryHost.readLinks.mockResolvedValueOnce({ error: { code: "LOADING", message: "Transient" } });
      await vi.advanceTimersByTimeAsync(period);
      expect(retryHost.readLinks).toHaveBeenCalledTimes(callsAfterSuccess + 1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(retryHost.readLinks).toHaveBeenCalledTimes(callsAfterSuccess + 1);

      disposeRetry();
    });

    it("W26 cancels a scheduled initial retry on unload", async () => {
      const host = fakeHost(platform, first);
      host.readLinks
        .mockResolvedValueOnce({ error: { code: "LOADING", message: "Loading" } })
        .mockResolvedValueOnce({ error: { code: "LOADING", message: "Still loading" } });
      const dispose = host.start();
      await settle();
      expect(host.readLinks).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(host.readLinks).toHaveBeenCalledTimes(2);
      dispose();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(host.readLinks).toHaveBeenCalledTimes(2);
    });
  },
);

it("reads Web storage changes only on a new revision and coalesces repeated triggers", async () => {
  const host = fakeHost("web");
  const pending = Promise.withResolvers<unknown>();
  host.readLinks.mockReturnValueOnce(pending.promise);
  const dispose = host.start();
  await settle();
  host.storageChange({ accent: "amber" });
  host.storageChange({ threadLinksRevision: "one" });
  host.storageChange({ threadLinksRevision: "two" });
  expect(host.readLinks).toHaveBeenCalledTimes(1);
  pending.resolve({ ok: first });
  await settle();
  expect(host.readLinks).toHaveBeenCalledTimes(2);
  host.storageChange({ threadLinksRevision: "two", accent: "purple" });
  await settle();
  expect(host.readLinks).toHaveBeenCalledTimes(2);
  host.storageChange({ threadLinksRevision: "three" });
  await settle();
  expect(host.readLinks).toHaveBeenCalledTimes(3);
  dispose();
  host.storageChange({ threadLinksRevision: "four" });
  await settle();
  expect(host.readLinks).toHaveBeenCalledTimes(3);
});

it("skips storage subscriptions on Desktop", async () => {
  const host = fakeHost("desktop");
  host.start();
  await settle();
  expect(host.onChange).not.toHaveBeenCalled();
  host.storageChange({ threadLinksRevision: "one" });
  await settle();
  expect(host.readLinks).toHaveBeenCalledTimes(1);
});

const healthRegion = "[data-relay-baton-health]";
const askRegion = "[data-relay-baton-ask]";
const faulted = { ok: { health: "faulted", heartbeatAt: 0, lastScanAt: 0, monitoring: false } } as const;

it("mounts the Desktop health notice and ask card through the host and removes them on unload", async () => {
  const host = fakeHost("desktop");
  host.readHealth.mockResolvedValue(faulted);
  const dispose = host.start();
  await settle();

  const region = document.querySelector(healthRegion);
  const ask = document.querySelector(askRegion);
  expect(region?.textContent).toContain("has stopped working");
  expect(ask).not.toBeNull();
  expect(host.mountDesktop).toHaveBeenCalledWith(region, document.body);
  expect(host.mountDesktop).toHaveBeenCalledWith(ask, document.body);
  dispose();
  expect(region?.isConnected).toBe(false);
  expect(ask?.isConnected).toBe(false);
});

it("mounts the Web health notice and ask card in the app slot and releases them on unload", async () => {
  const host = fakeHost("web");
  host.readHealth.mockResolvedValue(faulted);
  const dispose = host.start();
  await settle();

  const region = host.webContainer.querySelector(healthRegion);
  const ask = host.webContainer.querySelector(askRegion);
  expect(region?.textContent).toContain("has stopped working");
  expect(ask).not.toBeNull();
  expect(host.mountWeb).toHaveBeenCalledWith("app");
  dispose();
  expect(region?.isConnected).toBe(false);
  expect(ask?.isConnected).toBe(false);
  expect(host.disposeWebMount).toHaveBeenCalledTimes(2);
  expect(host.webContainer.isConnected).toBe(false);
});

it.each(["desktop", "web"] as const)("skips the health notice and ask card when the %s host cannot mount them", async (platform) => {
  const host = fakeHost(platform);
  host.readHealth.mockResolvedValue(faulted);
  host.mountDesktop.mockImplementation(() => {});
  host.mountWeb.mockReturnValue(undefined);
  host.start();
  await settle();

  expect(document.querySelector(healthRegion)).toBeNull();
  expect(document.querySelector(askRegion)).toBeNull();
  expect(host.readHealth).not.toHaveBeenCalled();
  expect(host.readState).not.toHaveBeenCalled();
  expect(host.readLinks).toHaveBeenCalledOnce();
});

it("keeps only the latest activation if a clear listener reactivates synchronously", async () => {
  const original = fakeHost("web");
  original.start();
  await settle();
  const replacement = fakeHost("web");
  const latest = fakeHost("web", second);
  const onClear = (event: Event) => {
    if ((event as CustomEvent<RelayThreadLinksV1>).detail.links.length === 0) {
      document.removeEventListener(THREAD_LINKS_EVENT, onClear);
      latest.start();
    }
  };
  document.addEventListener(THREAD_LINKS_EVENT, onClear);
  cleanup.push(() => document.removeEventListener(THREAD_LINKS_EVENT, onClear));

  const disposeReplacement = replacement.start();
  await settle();
  disposeReplacement();
  expect(replacement.readLinks).not.toHaveBeenCalled();
  expect(latest.readLinks).toHaveBeenCalledTimes(1);
  const snapshots = subscribe();
  request();
  expect(snapshots).toEqual([second]);
});
