import { RPC_METHODS } from "../core/rpc.js";
import type { BackendApi } from "../host/types.js";
import type { UiLang } from "./ask-format.js";

/** The language of the interface a document shows: its `lang`, or the browser's when it has none. */
export function detectLang(doc: Document): UiLang {
  const root = doc.documentElement;
  const view = doc.defaultView;
  return /^zh(?:-|$)/iu.test(root.lang || view?.navigator.language || "") ? "zh" : "en";
}

/**
 * W28 (D31, §14). Tells the backend which language an entry's interface is in: when the entry starts and when the language changes. A
 * report that does not get through is owed until a read of the backend by the same entry works again. There is no timer of its own, one
 * report is on its way at a time, and only the latest language is sent. A failure shows nothing and stops nothing.
 */
export function createLanguageReport(backend: BackendApi, current: () => UiLang) {
  /** The language of the last report that was tried. */
  let sent: UiLang | undefined;
  /** The language the backend last answered to; undefined while a report is owed. */
  let told: UiLang | undefined;
  let sending = false;
  let disposed = false;

  async function send(): Promise<void> {
    if (disposed || sending) return;
    const language = current();
    sent = language;
    told = undefined;
    sending = true;
    try {
      const response = await backend.invoke(RPC_METHODS.uiLanguage, { language });
      if (typeof response === "object" && response !== null && "ok" in response) told = language;
    } catch {
      // Owed until the next read of the backend that works.
    }
    sending = false;
    // It changed while the report was on its way.
    if (current() !== language) void send();
  }

  return {
    /** At the start, and whenever the interface's language may have changed. */
    changed() { if (current() !== sent) void send(); },
    /** After a read of the backend worked: a report that is owed goes now. */
    read() { if (sent !== undefined && current() !== told) void send(); },
    dispose() { disposed = true; },
  };
}
