import { THREAD_LINKS_EVENT, THREAD_LINKS_REQUEST_EVENT } from "../core/links.js";
import type { RelayThreadLinksV1 } from "../core/links.js";
import { DESKTOP_LINKS_POLL_INTERVAL_MS, WEB_LINKS_POLL_INTERVAL_MS } from "../core/limits.js";
import { OPEN_THREAD_EVENT, RPC_METHODS } from "../core/rpc.js";
import type { OpenThreadDetail } from "../core/rpc.js";
import type { WebApi } from "../host/types.js";
import { installAskCard } from "./ask-card.js";
import { installHealth } from "./health.js";
import { canonicalThreadLinks, createEmptyThreadLinks, validateThreadLinks } from "./thread-links.js";

// A desktop script reload evaluates a new bundle in the same document.
const activationKey = Symbol.for("relay-baton:frontend");
type ActivationDocument = Document & {
  [activationKey]?: { dispose?: () => void; read?: Promise<void> };
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function shouldResendThreadLinks(detail: unknown): boolean {
  if (!isPlainObject(detail) || !Object.hasOwn(detail, "version") || detail.version !== 1) return false;
  const provider = Object.hasOwn(detail, "provider") ? detail.provider : undefined;
  return provider === undefined || provider === "relay-baton";
}

export function activateFrontend(
  api: Pick<WebApi, "backend" | "navigate" | "signal" | "storage">,
  platform: "desktop" | "web",
  mountHealth: Parameters<typeof installHealth>[2],
  doc: ActivationDocument = document,
): () => void {
  const view = doc.defaultView;
  if (!view || api.signal.aborted) return () => {};

  doc[activationKey]?.dispose?.();
  // Clearing the old snapshot can synchronously trigger another activation.
  if (doc[activationKey]?.dispose || api.signal.aborted) return () => {};
  const state = doc[activationKey] ?? {};
  doc[activationKey] = state;
  let active = true;
  let reading = false;
  let reread = false;
  let lastSnapshot: string | undefined;
  let lastRevision: string | undefined;
  let pollTimer: number | undefined;
  let stopStorage: (() => void) | undefined;
  let stopHealth: (() => void) | undefined;
  let stopAskCard: (() => void) | undefined;

  const publish = (detail: RelayThreadLinksV1) => {
    doc.dispatchEvent(new view.CustomEvent(THREAD_LINKS_EVENT, { detail }));
  };
  const publishCached = () => {
    if (lastSnapshot !== undefined) publish(JSON.parse(lastSnapshot) as RelayThreadLinksV1);
  };
  const onRequest = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (shouldResendThreadLinks(detail)) publishCached();
  };
  const onOpenThread = (event: Event) => {
    const detail = (event as CustomEvent<OpenThreadDetail>).detail;
    if (!detail || typeof detail.threadId !== "string" || detail.handled) return;
    detail.handled = true;
    detail.result = api.navigate.openThread(detail.threadId);
  };
  const releaseState = () => {
    if (!state.dispose && !state.read && doc[activationKey] === state) delete doc[activationKey];
  };

  async function readSnapshot() {
    if (!active) return;
    reread = false;
    try {
      const result = await api.backend.invoke(RPC_METHODS.threadLinksGet);
      if (!active || !result || typeof result !== "object" || !("ok" in result)) return;
      const snapshot = validateThreadLinks(result.ok);
      if (!snapshot) return;
      const json = canonicalThreadLinks(snapshot);
      if (json !== lastSnapshot) {
        lastSnapshot = json;
        publish(snapshot);
      }
    } catch {
      // The next trigger retries, and the last successful snapshot stays available.
    }
  }

  async function read() {
    while (state.read) await state.read;
    if (active) {
      state.read = Promise.resolve().then(readSnapshot);
      await state.read;
      delete state.read;
      releaseState();
    }
    reading = false;
    if (active && reread) {
      reread = false;
      requestRead();
    }
  }

  function requestRead() {
    if (!active) return;
    if (reading) {
      reread = true;
      return;
    }
    reading = true;
    void read();
  }

  const stopPolling = () => {
    if (pollTimer === undefined) return;
    view.clearInterval(pollTimer);
    pollTimer = undefined;
  };

  const pollInterval = platform === "web" ? WEB_LINKS_POLL_INTERVAL_MS : DESKTOP_LINKS_POLL_INTERVAL_MS;
  const startPolling = () => {
    if (pollTimer === undefined) pollTimer = view.setInterval(requestRead, pollInterval);
  };
  const onVisibilityChange = () => {
    if (doc.visibilityState !== "visible") {
      stopPolling();
    } else if (pollTimer === undefined) {
      startPolling();
      requestRead();
    }
  };
  const dispose = () => {
    if (!active) return;
    active = false;
    doc.removeEventListener(THREAD_LINKS_REQUEST_EVENT, onRequest);
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    view.removeEventListener(OPEN_THREAD_EVENT, onOpenThread);
    api.signal.removeEventListener("abort", dispose);
    stopPolling();
    stopStorage?.();
    stopHealth?.();
    stopAskCard?.();
    if (state.dispose === dispose) delete state.dispose;
    releaseState();
    publish(createEmptyThreadLinks());
  };

  state.dispose = dispose;
  doc.addEventListener(THREAD_LINKS_REQUEST_EVENT, onRequest);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  view.addEventListener(OPEN_THREAD_EVENT, onOpenThread);
  api.signal.addEventListener("abort", dispose, { once: true });
  if (platform === "web") {
    stopStorage = api.storage.onChange((values) => {
      const revision = typeof values.threadLinksRevision === "string" ? values.threadLinksRevision : undefined;
      if (revision === lastRevision) return;
      lastRevision = revision;
      requestRead();
    });
    if (!active) {
      stopStorage();
      return dispose;
    }
  }
  if (doc.visibilityState === "visible") startPolling();
  requestRead();
  stopHealth = installHealth(api, doc, mountHealth);
  if (!active) stopHealth();
  stopAskCard = installAskCard(api, doc, mountHealth);
  if (!active) stopAskCard();
  return dispose;
}
