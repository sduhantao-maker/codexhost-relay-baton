// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary, StateSnapshot } from "../../src/core/rpc.js";
import type { BackendApi } from "../../src/host/types.js";
import { installAskCard } from "../../src/web/ask-card.js";

// Local times, so that the clock times in the words do not depend on the machine's time zone.
const NOW = new Date(2026, 11, 15, 16, 0, 0).valueOf();
const LATER = new Date(2026, 11, 15, 18, 30, 0).valueOf();
const TOMORROW = new Date(2026, 11, 16, 2, 5, 0).valueOf();

function askingRun(id: string, resume?: { retryAt?: number }): RunSummary {
  return {
    id, state: "asking", stateSince: NOW - 5_000, hold: false, sendRevoked: false, originThreadId: `thread-${id}`,
    originTitle: `Conversation ${id}`, cwd: "~/work/app", chainName: "Main Chain", chainId: "default",
    batons: [{ threadId: `thread-${id}`, harnessId: "codex", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "codex-usage" }],
    attempts: [],
    asking: {
      plannedStepId: "step-lark",
      options: [{ stepId: "step-lark", harnessId: "claude-code", modelId: "lark-mid", pool: "claude-code", available: true }],
      ...(resume === undefined ? {} : { resume }),
    },
  };
}

let snapshot: StateSnapshot;
let invoke: ReturnType<typeof vi.fn<BackendApi["invoke"]>>;
let answerWith: (params: unknown) => unknown;
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  document.documentElement.lang = "zh-CN";
  snapshot = createDemoSnapshot("zh-CN", NOW);
  snapshot.runs = [];
  answerWith = () => {
    snapshot.runs = [];
    return { ok: { ...askingRun("r1"), state: "waitingReset" } };
  };
  invoke = vi.fn(async (method: string, params?: unknown) => {
    if (method === RPC_METHODS.stateGet) return { ok: structuredClone(snapshot) };
    if (method === RPC_METHODS.runsAnswer) return answerWith(params);
    throw new Error(`Unexpected method ${method}`);
  });
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function mountCard() {
  dispose = installAskCard({ backend: { invoke }, navigate: { openThread: async () => {} } }, document, (region) => {
    document.body.append(region);
    return () => region.remove();
  });
  await vi.advanceTimersByTimeAsync(0);
}

const host = () => document.querySelector<HTMLElement>("[data-relay-baton-ask]")!;
const resumeButton = (id: string) => host().querySelector<HTMLButtonElement>(`[data-ask-resume="${id}"]`);
const words = (button: HTMLButtonElement) => Array.from(button.querySelectorAll("span"), (node) => node.textContent);
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("W27: the floating card offers to carry on in the original conversation", () => {
  it.each([
    ["zh-CN", { retryAt: LATER }, ["恢复后在原对话继续", "约 18:30"]],
    ["zh-CN", {}, ["恢复后在原对话继续", "现在就继续"]],
    ["zh-CN", { retryAt: TOMORROW }, ["恢复后在原对话继续", "约 12月16日 02:05"]],
    ["en", { retryAt: LATER }, ["Continue here once quota is back", "~18:30"]],
    ["en", {}, ["Continue here once quota is back", "now"]],
    ["en", { retryAt: TOMORROW }, ["Continue here once quota is back", "~Dec 16 02:05"]],
  ])("says when (%s, %o)", async (lang, resume, expected) => {
    document.documentElement.lang = lang;
    snapshot.runs = [askingRun("r1", resume)];
    await mountCard();
    const button = resumeButton("r1")!;
    expect(words(button)).toEqual(expected);
    // A row of its own under the three buttons, as secondary as "choose another", a real button for the keyboard.
    expect(button.tagName).toBe("BUTTON");
    expect(button.type).toBe("button");
    expect(button.classList.contains("rb-btn")).toBe(true);
    expect(button.classList.contains("rb-secondary")).toBe(true);
    const actions = host().querySelector('[data-ask-run="r1"] .rb-ask-actions')!;
    expect(actions.contains(button)).toBe(false);
    expect(actions.nextElementSibling).toBe(button);
  });

  it("has no row when the question does not offer it", async () => {
    snapshot.runs = [askingRun("r1")];
    await mountCard();
    expect(resumeButton("r1")).toBeNull();
    expect(host().querySelector(".rb-ask-resume")).toBeNull();
  });

  it("answers resume, and holds every button while the answer is out", async () => {
    snapshot.runs = [askingRun("r1", {}), askingRun("r2", {})];
    let release!: (value: unknown) => void;
    answerWith = () => new Promise((resolve) => { release = resolve; });
    await mountCard();
    resumeButton("r1")!.click();
    await settle();
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "r1", choice: { kind: "resume" } });
    for (const selector of ['[data-ask-plan="r1"]', '[data-ask-choose="r1"]', '[data-ask-decline="r1"]', '[data-ask-resume="r1"]']) {
      expect(host().querySelector<HTMLButtonElement>(selector)!.disabled, selector).toBe(true);
    }
    expect(resumeButton("r2")!.disabled).toBe(false);
    snapshot.runs = [askingRun("r2", {})];
    release({ ok: { ...askingRun("r1"), state: "waitingReset" } });
    await settle();
    expect(resumeButton("r1")).toBeNull();
    expect(resumeButton("r2")!.disabled).toBe(false);
  });

  it.each([
    [{ error: { code: "CONFLICT", message: "no" } }, "所选步骤已删除或已停用，或者这次询问已经结束。"],
    [{ error: { code: "PERSIST_FAILED", message: "写不进去" } }, "写不进去"],
    ["throw", "操作未能完成，请重试。"],
  ])("says what went wrong (%o) and can be tried again", async (response, text) => {
    snapshot.runs = [askingRun("r1", {})];
    answerWith = () => {
      if (response === "throw") throw new Error("offline");
      return response;
    };
    await mountCard();
    resumeButton("r1")!.click();
    await settle();
    expect(host().querySelector('[role="alert"]')!.textContent).toContain(text);
    expect(resumeButton("r1")!.disabled).toBe(false);
  });

  it("is a full width row whose words wrap, so that it fits a phone", async () => {
    snapshot.runs = [askingRun("r1", { retryAt: TOMORROW })];
    await mountCard();
    const css = host().querySelector("style")!.textContent!;
    const rule = /\.rb-ask-host \.rb-btn\.rb-ask-resume \{([^}]*)\}/u.exec(css)?.[1];
    expect(rule).toBeDefined();
    expect(rule).toContain("width: 100%");
    expect(rule).toContain("white-space: normal");
    expect(rule).toContain("height: auto");
  });
});
