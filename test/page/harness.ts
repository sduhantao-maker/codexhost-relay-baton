import { expect, vi } from "vitest";
import { createDemoSnapshot, createFakeBackend } from "../../scripts/screenshots/backend.js";
import type { AgentIcon } from "../../src/core/agent-icon.js";
import type { StateSnapshot } from "../../src/core/rpc.js";
import type { PageApi } from "../../src/host/types.js";
import { mount } from "../../src/page/index.js";

export function mountPage({
  snapshot = createDemoSnapshot(), locale = "en", scheme = "light", target = "desktop", invoke: handler, icons,
}: {
  snapshot?: StateSnapshot;
  locale?: string;
  scheme?: PageApi["colorScheme"];
  target?: PageApi["hostTarget"];
  invoke?: PageApi["backend"]["invoke"];
  /** What `harnesses.icons` serves from the fake backend. Without it no agent has an icon. */
  icons?: Record<string, AgentIcon>;
} = {}) {
  // jsdom has the dialog element but does not implement the browser's modal methods.
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
  }
  const root = document.createElement("div");
  document.body.append(root);
  const backend = createFakeBackend(snapshot, undefined, icons);
  const invoke = vi.fn(handler ?? backend.invoke);
  let onLocale: ((value: string) => void) | undefined;
  let onScheme: ((value: PageApi["colorScheme"]) => void) | undefined;
  const unsubscribeLocale = vi.fn();
  const unsubscribeScheme = vi.fn();
  const abort = new AbortController();
  mount(root, {
    id: "relay-baton",
    apiVersion: 1,
    hostTarget: target,
    locale,
    onLocaleChange(listener) { onLocale = listener; return unsubscribeLocale; },
    colorScheme: scheme,
    onColorSchemeChange(listener) { onScheme = listener; return unsubscribeScheme; },
    signal: abort.signal,
    assets: { async url() { throw new Error("Unexpected asset load"); } },
    storage: {
      async get() { throw new Error("Unexpected storage read"); },
      async set() { throw new Error("Unexpected storage write"); },
      onChange() { throw new Error("Unexpected storage subscription"); },
    },
    backend: { invoke },
  });

  function find<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = root.querySelector<T>(selector);
    expect(element, selector).not.toBeNull();
    return element!;
  }

  return {
    root, backend, invoke, abort, find, unsubscribeLocale, unsubscribeScheme,
    setLocale(value: string) { onLocale?.(value); },
    setScheme(value: PageApi["colorScheme"]) { onScheme?.(value); },
    tab(name: "chains" | "records" | "settings") { find(`[data-tab="${name}"]`).click(); },
    close() { abort.abort(); root.remove(); },
  };
}

export async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}
