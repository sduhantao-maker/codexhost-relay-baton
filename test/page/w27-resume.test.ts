// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary } from "../../src/core/rpc.js";
import type { PageApi } from "../../src/host/types.js";
import { mountPage, settle } from "./harness.js";

const NOW = new Date(2026, 11, 15, 16, 0, 0).valueOf();
const LATER = new Date(2026, 11, 15, 18, 30, 0).valueOf();
let page: ReturnType<typeof mountPage> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  page?.close();
  page = undefined;
  vi.useRealTimers();
});

const batons: RunSummary["batons"] = [
  { threadId: "demo-ask", harnessId: "codex", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "codex-usage" },
];

function run(patch: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "r1", state: "asking", stateSince: NOW - 5_000, hold: false, sendRevoked: false, originThreadId: "demo-ask",
    originTitle: "排查构建脚本", cwd: "~/work/demo", chainName: "", chainId: "default", batons, attempts: [],
    asking: {
      plannedStepId: "step-lark",
      options: [{ stepId: "step-lark", harnessId: "claude-code", modelId: "lark-mid", pool: "claude-code", available: true }],
    },
    ...patch,
  };
}
const asking = (resume?: { retryAt?: number }) => {
  const base = run();
  return run({ asking: { ...base.asking!, ...(resume === undefined ? {} : { resume }) } });
};

async function records(runs: RunSummary[], locale = "zh-CN", invoke?: PageApi["backend"]["invoke"]) {
  const snapshot = createDemoSnapshot(locale, NOW);
  snapshot.runs = runs;
  snapshot.incidents = [];
  page = mountPage({ snapshot, locale, ...(invoke === undefined ? {} : { invoke }) });
  page.tab("records");
  await settle();
  return { page, record: () => page!.find('[data-run-id="r1"]'), snapshot };
}

const button = () => page!.root.querySelector<HTMLButtonElement>('[data-focus="ask-resume:r1"]');
const words = (node: HTMLElement) => Array.from(node.querySelectorAll("span"), (item) => item.textContent);

describe("W27: the records page", () => {
  it.each([
    ["zh-CN", { retryAt: LATER }, ["恢复后在原对话继续", "约 18:30"]],
    ["zh-CN", {}, ["恢复后在原对话继续", "现在就继续"]],
    ["en", { retryAt: LATER }, ["Continue here once quota is back", "~18:30"]],
    ["en", {}, ["Continue here once quota is back", "now"]],
  ])("offers to carry on under the three buttons (%s, %o)", async (locale, resume, expected) => {
    await records([asking(resume)], locale);
    const offered = button()!;
    expect(words(offered)).toEqual(expected);
    expect(offered.classList.contains("rb-secondary")).toBe(true);
    const actions = page!.find(".rb-ask-actions");
    expect(actions.contains(offered)).toBe(false);
    expect(actions.nextElementSibling).toBe(offered);
  });

  it("has no row when the question does not offer it", async () => {
    await records([asking()]);
    expect(button()).toBeNull();
    expect(page!.root.querySelector(".rb-ask-resume")).toBeNull();
  });

  it("answers resume, then shows the run waiting with its time and a cancel button", async () => {
    await records([asking({ retryAt: LATER })]);
    button()!.click();
    await settle();
    expect(page!.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "r1", choice: { kind: "resume" } });
    const bar = page!.find('[data-run-id="r1"] .rb-rec-bar');
    expect(bar.textContent).toContain("等额度恢复，之后在原对话继续");
    expect(bar.textContent).toContain("重试时间");
    expect(bar.textContent).toContain("18:30");
    expect(bar.querySelector('[data-focus="cancel:r1"]')).not.toBeNull();
  });

  it("holds the button while the answer is out, and says what went wrong", async () => {
    let release!: (value: unknown) => void;
    const snapshot = createDemoSnapshot("zh-CN", NOW);
    snapshot.runs = [asking({})];
    snapshot.incidents = [];
    const invoke = vi.fn(async (method: string) => {
      if (method === RPC_METHODS.runsAnswer) return new Promise((resolve) => { release = resolve; });
      return { ok: structuredClone(snapshot) };
    });
    page = mountPage({ snapshot, locale: "zh-CN", invoke });
    page.tab("records");
    await settle();
    button()!.click();
    await settle();
    expect(button()!.disabled).toBe(true);
    release({ error: { code: "PERSIST_FAILED", message: "写不进去" } });
    await settle();
    expect(page.root.textContent).toContain("写不进去");
    expect(button()!.disabled).toBe(false);
  });

  it.each([
    ["zh-CN", "waitingReset", "等额度恢复，之后在原对话继续"],
    ["en", "waitingReset", "Waiting for quota, then continues in place"],
    ["zh-CN", "running", "已在原对话继续"],
    ["en", "running", "Continuing in place"],
  ] as const)("names a run that carries on in place (%s, %s)", async (locale, state, label) => {
    const inPlace = run({ state, inPlace: true, ...(state === "waitingReset" ? { retryAt: LATER } : {}) });
    delete inPlace.asking;
    await records([inPlace], locale);
    const record = page!.find('[data-run-id="r1"]');
    expect(record.querySelector(".rb-rec-bar")!.textContent).toContain(label);
    expect(record.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe(label);
    // Only a waiting one can be cancelled.
    expect(record.querySelector('[data-focus="cancel:r1"]') !== null).toBe(state === "waitingReset");
  });

  it("keeps the words of the other waiting and running runs", async () => {
    const waiting = run({ state: "waitingReset", retryAt: LATER });
    delete waiting.asking;
    await records([waiting]);
    expect(page!.find(".rb-rec-bar").textContent).toContain("等待额度恢复");
  });

  it.each([
    ["zh-CN", "resumed", "done", "额度恢复后，原对话已接着做完"],
    ["en", "resumed", "done", "The original conversation carried on and finished after its quota came back."],
    ["zh-CN", "resumeFailed", "needsUser", "额度应该已恢复，但没能在原对话里继续，请自己去发一句"],
    ["en", "resumeFailed", "needsUser", "The quota should be back, but the message to continue could not be sent. Please continue the conversation yourself."],
  ] as const)("explains how it ended (%s, %s)", async (locale, noteCode, state, text) => {
    const ended = run({ state, noteCode, note: "English fallback", batons: [{ ...batons[0]!, outcome: "completed", endedAt: NOW - 5_000, failureRule: undefined as never }] });
    delete ended.asking;
    delete ended.batons[0]!.failureRule;
    await records([ended], locale);
    const head = page!.root.querySelector<HTMLButtonElement>('[data-record="run"] button[aria-expanded="false"]');
    head?.click();
    const record = page!.find('[data-run-id="r1"]');
    expect(record.textContent).toContain(text);
    expect(record.textContent).not.toContain("English fallback");
  });
});
