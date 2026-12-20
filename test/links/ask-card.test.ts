// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { ASK_POLL_INTERVAL_MS } from "../../src/core/limits.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary, StateSnapshot } from "../../src/core/rpc.js";
import type { BackendApi } from "../../src/host/types.js";
import { installAskCard } from "../../src/web/ask-card.js";

const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);

function askingRun(id: string, patch: Partial<RunSummary> = {}): RunSummary {
  return {
    id,
    state: "asking",
    stateSince: NOW - 5_000,
    hold: false,
    sendRevoked: false,
    originThreadId: `thread-${id}`,
    originTitle: `Conversation ${id}`,
    cwd: "~/work/app",
    chainName: "Main Chain",
    chainId: "default",
    batons: [{ threadId: `thread-${id}`, harnessId: "codex", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "codex-usage" }],
    attempts: [],
    asking: {
      plannedStepId: "step-deepseek",
      askReminderAt: NOW + 595_000,
      options: [
        { stepId: "step-claude", harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "high", pool: "claude-code", available: true },
        { stepId: "step-codex", harnessId: "codex", modelId: "cedar-pro", thinkingOptionId: "medium", pool: "codex", available: false, retryAt: NOW + 30 * 60_000 },
        { stepId: "step-deepseek", harnessId: "pi", modelId: "wren-mini", pool: "pi", available: true },
      ],
    },
    ...patch,
  };
}

let snapshot: StateSnapshot;
let invoke: ReturnType<typeof vi.fn<BackendApi["invoke"]>>;
let openThread: ReturnType<typeof vi.fn<(threadId: string) => Promise<void>>>;
let dispose: (() => void) | undefined;
let visible = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  visible = true;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
  document.documentElement.lang = "zh-CN";
  document.documentElement.removeAttribute("data-color-scheme");
  document.documentElement.className = "";
  snapshot = createDemoSnapshot("zh-CN", NOW);
  snapshot.runs = [];
  openThread = vi.fn(async () => undefined);
  invoke = vi.fn(async (method: string) => {
    if (method === RPC_METHODS.stateGet) return { ok: structuredClone(snapshot) };
    if (method === RPC_METHODS.runsAnswer) {
      snapshot.runs = [];
      const done = askingRun("r1", { state: "packing" });
      delete done.asking;
      return { ok: done };
    }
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
  dispose = installAskCard(
    { backend: { invoke }, navigate: { openThread } },
    document,
    (region) => {
      document.body.append(region);
      return () => region.remove();
    },
  );
  await vi.advanceTimersByTimeAsync(0);
}

const host = () => document.querySelector<HTMLElement>("[data-relay-baton-ask]");

describe("W13 floating ask card", () => {
  it("stays hidden when no runs are asking, appears when one arrives, and disappears when resolved", async () => {
    await mountCard();
    expect(host()?.querySelector(".rb-ask-card")).toBeNull();

    snapshot.runs = [askingRun("r1", { originTitle: "排查打包问题" })];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    const card = host()?.querySelector(".rb-ask-card");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("排查打包问题");
    expect(card?.textContent).toContain("Codex");

    // Clicking title opens the conversation via navigate.openThread
    host()?.querySelector<HTMLButtonElement>('[data-ask-open="thread-r1"]')?.click();
    expect(openThread).toHaveBeenCalledExactlyOnceWith("thread-r1");

    // Disappears once no runs are asking
    snapshot.runs = [];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(host()?.querySelector(".rb-ask-card")).toBeNull();
  });

  it("supports confirm plan, choose another (disabling exhausted pools with reset time), and decline", async () => {
    snapshot.runs = [askingRun("r1")];
    await mountCard();

    // Confirm plan
    host()?.querySelector<HTMLButtonElement>('[data-ask-plan="r1"]')?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "r1", choice: { kind: "plan" } });

    // Re-appear and test "换一个" picker
    snapshot.runs = [askingRun("r2")];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    host()?.querySelector<HTMLButtonElement>('[data-ask-choose="r2"]')?.click();
    const claudeBtn = host()?.querySelector<HTMLButtonElement>('[data-ask-step="r2:step-claude"]')!;
    const codexBtn = host()?.querySelector<HTMLButtonElement>('[data-ask-step="r2:step-codex"]')!;
    expect(claudeBtn.disabled).toBe(false);
    expect(claudeBtn.textContent).toContain("Claude Code");
    expect(claudeBtn.textContent).toContain("Lark Mid");
    expect(claudeBtn.textContent).toContain("high");
    // W22 part C (D27): a step whose pool is out can be chosen; the reminder is beside it.
    expect(codexBtn.disabled).toBe(false);
    expect(codexBtn.textContent).toMatch(/额度约 \d{2}:\d{2} 恢复/u);

    claudeBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "r2",
      choice: { kind: "step", stepId: "step-claude" },
    });

    // Re-appear and test decline
    snapshot.runs = [askingRun("r3")];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    host()?.querySelector<HTMLButtonElement>('[data-ask-decline="r3"]')?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "r3", choice: { kind: "decline" } });
  });

  it("lists multiple asking runs including group chat room/member names and collapses into a badge", async () => {
    snapshot.runs = [
      askingRun("g1", { group: { roomTitle: "架构讨论", displayName: "前端" } }),
      askingRun("r2", { originTitle: "重构测试" }),
    ];
    await mountCard();

    const rows = host()?.querySelectorAll("[data-ask-run]");
    expect(rows).toHaveLength(2);
    expect(rows?.[0]?.textContent).toContain("架构讨论");
    expect(rows?.[0]?.textContent).toContain("前端");
    expect(rows?.[1]?.textContent).toContain("重构测试");

    // Collapse to compact badge
    host()?.querySelector<HTMLButtonElement>("[data-ask-collapse]")?.click();
    expect(host()?.querySelector(".rb-ask-card")).toBeNull();
    const pill = host()?.querySelector<HTMLButtonElement>("[data-ask-expand]");
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("2");

    // Expand again
    pill?.click();
    expect(host()?.querySelector(".rb-ask-card")).not.toBeNull();
  });

  it("applies light and dark scheme classes and reacts to host color scheme", async () => {
    snapshot.runs = [askingRun("r1")];
    document.documentElement.dataset.colorScheme = "light";
    await mountCard();
    expect(host()?.classList.contains("rb-scheme-light")).toBe(true);
    expect(host()?.dataset.scheme).toBe("light");

    document.documentElement.dataset.colorScheme = "dark";
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(host()?.classList.contains("rb-scheme-dark")).toBe(true);
    expect(host()?.dataset.scheme).toBe("dark");
  });

  it("refreshes options and shows an inline notice when runs.answer returns CONFLICT", async () => {
    snapshot.runs = [askingRun("r1")];
    invoke.mockImplementation(async (method: string) => {
      if (method === RPC_METHODS.stateGet) return { ok: structuredClone(snapshot) };
      if (method === RPC_METHODS.runsAnswer) {
        // Step became unavailable on backend
        snapshot.runs[0]!.asking!.options[0]!.available = false;
        snapshot.runs[0]!.asking!.options[0]!.retryAt = NOW + 45 * 60_000;
        return { error: { code: "CONFLICT", message: "当前状态下无法执行此操作。" } };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    await mountCard();
    host()?.querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')?.click();
    host()?.querySelector<HTMLButtonElement>('[data-ask-step="r1:step-claude"]')?.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(host()?.querySelector(".rb-ask-notice")?.textContent).toContain("所选步骤已删除或已停用，或者这次询问已经结束");
    // The options are refreshed, and the one that is out now says when it comes back. It can still be chosen (D27).
    const refreshed = host()?.querySelector<HTMLButtonElement>('[data-ask-step="r1:step-claude"]');
    expect(refreshed?.disabled).toBe(false);
    expect(refreshed?.textContent).toMatch(/额度约 \d{2}:\d{2} 恢复/u);
  });

  // W22, the review: a conflict means the step is gone or off, or the question has ended (a pool that is out is none, D27). Say that.
  it.each<[string, string]>([
    ["zh-CN", "所选步骤已删除或已停用，或者这次询问已经结束。"],
    ["en", "The chosen step was deleted or turned off, or this question has already ended."],
  ])("says what a conflict means (%s)", async (lang, expected) => {
    document.documentElement.lang = lang;
    snapshot.runs = [askingRun("r1")];
    invoke.mockImplementation(async (method: string) => {
      if (method === RPC_METHODS.stateGet) return { ok: structuredClone(snapshot) };
      if (method === RPC_METHODS.runsAnswer) return { error: { code: "CONFLICT", message: "当前状态下无法执行此操作。" } };
      throw new Error(`Unexpected method ${method}`);
    });
    await mountCard();
    host()?.querySelector<HTMLButtonElement>('[data-ask-plan="r1"]')?.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(host()?.querySelector(".rb-ask-notice")?.textContent).toBe(expected);
  });
});

describe("W22 part A: the card says why the relay is asked (D27)", () => {
  const metaText = () => host()?.querySelector(".rb-ask-meta")?.textContent;
  const withRule = (failureRule: string, harnessId = "claude-code", id = "r1"): Partial<RunSummary> => ({
    batons: [{ threadId: `thread-${id}`, harnessId, startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule }],
  });

  it.each<[string, string, string, string, string]>([
    ["external-log-rate", "claude-code", "zh-CN", "Claude Code · 请求太频繁", "额度用完"],
    ["codex-usage", "codex", "zh-CN", "Codex · Codex 用量到上限", "额度用完"],
    ["claude-usage", "claude-code", "zh-CN", "Claude Code · Claude 用量到上限", "额度用完"],
    ["simulated", "claude-code", "zh-CN", "Claude Code · 模拟的额度失败", "额度用完"],
    ["external-log-rate", "claude-code", "en", "Claude Code · Rate limited", "ran out of quota"],
    ["simulated", "claude-code", "en", "Claude Code · Simulated quota failure", "ran out of quota"],
  ])("writes rule %s of %s (%s) as %s, not as quota gone", async (rule, harnessId, lang, expected, notExpected) => {
    document.documentElement.lang = lang;
    snapshot.runs = [askingRun("r1", withRule(rule, harnessId))];
    await mountCard();
    expect(metaText()).toBe(expected);
    expect(metaText()).not.toContain(notExpected);
  });

  it("still says the quota is gone when the run has no rule on record", async () => {
    snapshot.runs = [askingRun("r1", { batons: [{ threadId: "thread-r1", harnessId: "claude-code", startedAt: NOW - 60_000, outcome: "quota" }] })];
    await mountCard();
    expect(metaText()).toBe("Claude Code 额度用完");
  });

  it("tags a simulated run beside its title, in both languages, and tags no other run", async () => {
    snapshot.runs = [askingRun("sim", withRule("simulated", "claude-code", "sim")), askingRun("real", withRule("external-log-rate", "claude-code", "real"))];
    await mountCard();
    const tag = (id: string) => host()?.querySelector(`[data-ask-run="${id}"] [data-ask-simulated]`);
    expect(tag("sim")?.textContent).toBe("模拟");
    expect(tag("real")).toBeNull();

    document.documentElement.lang = "en";
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(tag("sim")?.textContent).toBe("Simulated");
    expect(tag("real")).toBeNull();
  });

  // W22, the review: the tag goes with this question. It is about the failure of the baton that failed last, whatever began the run.
  const relayedAfterSimulation = (id: string): Partial<RunSummary> => ({
    batons: [
      { threadId: `thread-${id}`, harnessId: "claude-code", startedAt: NOW - 300_000, endedAt: NOW - 240_000, outcome: "quota", failureRule: "simulated" },
      { threadId: `baton-${id}`, harnessId: "claude-code", startedAt: NOW - 120_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "external-log-rate" },
    ],
  });

  it("does not tag the question about a real failure of a run that began as a simulation", async () => {
    snapshot.runs = [askingRun("again", relayedAfterSimulation("again"))];
    await mountCard();
    expect(host()?.querySelector('[data-ask-run="again"] [data-ask-simulated]')).toBeNull();
    expect(metaText()).toBe("Claude Code · 请求太频繁");
  });

  it("takes the tag off when the same run asks again about a baton that failed for real", async () => {
    snapshot.runs = [askingRun("again", withRule("simulated", "claude-code", "again"))];
    await mountCard();
    expect(host()?.querySelector('[data-ask-run="again"] [data-ask-simulated]')?.textContent).toBe("模拟");

    snapshot.runs = [askingRun("again", relayedAfterSimulation("again"))];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(host()?.querySelector('[data-ask-run="again"] [data-ask-simulated]')).toBeNull();
    expect(metaText()).toBe("Claude Code · 请求太频繁");
  });
});

describe("W22 part B: the card names the model that is rate limited (D27)", () => {
  const retryAt = NOW + 2 * 3_600_000 + 19 * 60_000;
  const limited = (): Partial<RunSummary> => ({
    batons: [{ threadId: "thread-r1", harnessId: "claude-code", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "external-log-rate", pool: "claude-code" }],
    asking: {
      plannedStepId: "step-codex",
      options: [
        { stepId: "step-claude", harnessId: "claude-code", modelId: "claude-sonnet-5-5", pool: "claude-code", available: false, retryAt, limitedModelId: "claude-sonnet-5-5" },
        { stepId: "step-codex", harnessId: "codex", modelId: "cedar-pro", pool: "codex", available: true },
      ],
    },
  });

  it("writes the model and the time, in the line that says why and beside the step that the model's pool holds back", async () => {
    snapshot.runs = [askingRun("r1", limited())];
    snapshot.pools = { "claude-code:claude-sonnet-5-5": { version: 12, tries: 1, exhaustedAt: NOW - 5_000, retryAt } };
    await mountCard();
    const hm = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(retryAt);
    expect(host()?.querySelector(".rb-ask-meta")?.textContent).toBe(`Claude Code · claude-sonnet-5-5 限流，约 ${hm} 恢复`);

    host()?.querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')?.click();
    const option = host()?.querySelector<HTMLButtonElement>('[data-ask-step="r1:step-claude"]');
    expect(option?.disabled).toBe(false);
    expect(option?.textContent).toContain(`claude-sonnet-5-5 限流，约 ${hm} 恢复`);
  });
});
