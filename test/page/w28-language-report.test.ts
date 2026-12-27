// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot, createFakeBackend } from "../../scripts/screenshots/backend.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { PageApi } from "../../src/host/types.js";
import { mountPage } from "./harness.js";

let page: ReturnType<typeof mountPage> | undefined;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  page?.close();
  page = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The settings page in a locale, with every language it reports and what the backend answers to that. */
function opened(locale: string, answer: (report: ReturnType<typeof vi.fn<() => Promise<unknown>>>) => void = () => {}) {
  const reports: string[] = [];
  const report = vi.fn<() => Promise<unknown>>().mockResolvedValue({ ok: {} });
  answer(report);
  const snapshot = createDemoSnapshot(locale);
  const backend = createFakeBackend(snapshot);
  const invoke = (async (method: string, params?: unknown) => {
    if (method !== RPC_METHODS.uiLanguage) return backend.invoke(method, params);
    reports.push((params as { language: string }).language);
    return report();
  }) as PageApi["backend"]["invoke"];
  page = mountPage({ snapshot, locale, invoke });
  return { reports };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
async function speak(locale: string) {
  page!.setLocale(locale);
  await settle();
}

describe("W28: the settings page tells the backend the interface's language (§14)", () => {
  it.each([["zh-CN", "zh"], ["en-GB", "en"]])("tells it once when it opens in %s", async (locale, language) => {
    const { reports } = opened(locale);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reports).toEqual([language]);
  });

  it("tells it again when the locale changes to another language", async () => {
    const { reports } = opened("zh-CN");
    await settle();
    await speak("zh-TW");
    expect(reports).toEqual(["zh"]);
    await speak("en-US");
    expect(reports).toEqual(["zh", "en"]);
  });

  it("tells it again after a read that succeeds, when it did not get through", async () => {
    const { reports } = opened("zh-CN", (report) => report.mockResolvedValueOnce({ error: { code: "LOADING", message: "Loading" } }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reports).toEqual(["zh", "zh"]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reports).toEqual(["zh", "zh"]);
  });

  it("says nothing more once it is closed", async () => {
    const held = Promise.withResolvers<unknown>();
    const { reports } = opened("zh-CN", (report) => report.mockReturnValueOnce(held.promise));
    await settle();
    await speak("en-US");
    page!.close();
    held.resolve({ ok: {} });
    await settle();
    await speak("zh-CN");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reports).toEqual(["zh"]);
  });
});
