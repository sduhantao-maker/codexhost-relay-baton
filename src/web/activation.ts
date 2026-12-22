import { THREAD_LINKS_EVENT, THREAD_LINKS_REQUEST_EVENT } from "../core/links.js";
import type { RelayThreadLinksV1 } from "../core/links.js";
import {
  DESKTOP_LINKS_POLL_INTERVAL_MS,
  LINKS_INITIAL_RETRY_BACKOFF_MS,
  WEB_LINKS_POLL_INTERVAL_MS,
} from "../core/limits.js";
import { OPEN_THREAD_EVENT, RPC_METHODS } from "../core/rpc.js";
import type { OpenThreadDetail } from "../core/rpc.js";
import type { WebApi } from "../host/types.js";
import { installAskCard } from "./ask-card.js";
import { installHealth } from "./health.js";
import { canonicalThreadLinks, createEmptyThreadLinks, validateThreadLinks } from "./thread-links.js";

// A desktop script reload evaluates a new bundle in the same document.
const activationKey = Symbol.for("relay-baton:frontend");
// W26 (§11.3). Survives unload/reactivation on the same document; updated only from backend reads, never by unload clears.
const lastSnapshotKey = Symbol.for("relay-baton:last-thread-links");
type ActivationDocument = Document & {
  [activationKey]?: { dispose?: () => void; read?: Promise<void> };
  [lastSnapshotKey]?: string;
};

function readRememberedSnapshot(doc: ActivationDocument): RelayThreadLinksV1 | undefined {
  const stored = doc[lastSnapshotKey];
  if (typeof stored !== "string") return;
  try {
    const snapshot = validateThreadLinks(JSON.parse(stored));
    return snapshot && snapshot.links.length > 0 ? snapshot : undefined;
  } catch {
    return;
  }
}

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
  let hasSucceeded = false;
  let retryIndex = 0;
  let retryTimer: number | undefined;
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
  const cancelRetry = () => {
    if (retryTimer === undefined) return;
    view.clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const stopPolling = () => {
    if (pollTimer === undefined) return;
    view.clearInterval(pollTimer);
    pollTimer = undefined;
  };
  const pollInterval = platform === "web" ? WEB_LINKS_POLL_INTERVAL_MS : DESKTOP_LINKS_POLL_INTERVAL_MS;
  const startPolling = () => {
    if (pollTimer === undefined) pollTimer = view.setInterval(requestRead, pollInterval);
  };
  const scheduleRetry = () => {
    if (!active || hasSucceeded || retryTimer !== undefined) return;
    const delay = LINKS_INITIAL_RETRY_BACKOFF_MS[retryIndex] ?? LINKS_INITIAL_RETRY_BACKOFF_MS[0];
    retryIndex = Math.min(retryIndex + 1, LINKS_INITIAL_RETRY_BACKOFF_MS.length - 1);
    retryTimer = view.setTimeout(() => {
      retryTimer = undefined;
      requestRead();
    }, delay);
  };

  async function readSnapshot(): Promise<boolean> {
    if (!active) return false;
    reread = false;
    try {
      const result = await api.backend.invoke(RPC_METHODS.threadLinksGet);
      if (!active || !result || typeof result !== "object" || !("ok" in result)) return false;
      const snapshot = validateThreadLinks(result.ok);
      if (!snapshot) return false;
      const json = canonicalThreadLinks(snapshot);
      hasSucceeded = true;
      cancelRetry();
      doc[lastSnapshotKey] = json;
      if (json !== lastSnapshot) {
        lastSnapshot = json;
        publish(snapshot);
      }
      if (active && doc.visibilityState === "visible") startPolling();
      return true;
    } catch {
      // Initial reads back off quickly until the first valid snapshot; later errors wait for the normal poll.
      return false;
    }
  }

  async function read() {
    let succeeded = false;
    while (state.read) await state.read;
    if (active) {
      const attempt = Promise.resolve().then(readSnapshot);
      state.read = attempt.then(() => undefined);
      succeeded = await attempt;
      delete state.read;
      releaseState();
    }
    reading = false;
    if (!active) return;
    if (reread) {
      reread = false;
      requestRead();
    } else if (!succeeded && !hasSucceeded) {
      scheduleRetry();
    }
  }

  function requestRead() {
    if (!active) return;
    cancelRetry();
    if (reading) {
      reread = true;
      return;
    }
    reading = true;
    void read();
  }

  const onVisibilityChange = () => {
    if (doc.visibilityState !== "visible") {
      stopPolling();
    } else if (pollTimer === undefined) {
      if (hasSucceeded) startPolling();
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
    cancelRetry();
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
  const remembered = readRememberedSnapshot(doc);
  if (remembered) {
    lastSnapshot = canonicalThreadLinks(remembered);
    publish(remembered);
    if (!active) return dispose;
  }
  requestRead();
  stopHealth = installHealth(api, doc, mountHealth);
  if (!active) stopHealth();
  stopAskCard = installAskCard(api, doc, mountHealth);
  if (!active) stopAskCard();
  return dispose;
}
