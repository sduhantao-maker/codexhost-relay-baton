// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

const NOW = new Date(2026, 11, 15, 16, 0, 0).valueOf();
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

function askingRun(patch: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "ask-1",
    state: "asking",
    stateSince: NOW - 5_000,
    hold: false,
    sendRevoked: false,
    originThreadId: "demo-ask",
    originTitle: "排查构建脚本",
    cwd: "~/work/demo",
    chainName: "",
    chainId: "default",
    batons: [{ threadId: "demo-ask", harnessId: "codex", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "codex-usage" }],
    attempts: [],
    asking: {
      plannedStepId: "step-lark",
      askReminderAt: NOW + 595_000,
      options: [
        { stepId: "step-cedar", harnessId: "codex", modelId: "cedar-pro", thinkingOptionId: "medium", pool: "codex", available: false, retryAt: NOW + 18 * 60_000 },
        { stepId: "step-lark", harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "low", pool: "claude-code", available: true },
        { stepId: "step-wren", harnessId: "pi", modelId: "wren-mini", pool: "weekend", available: false, noAutoRecovery: true },
      ],
    },
    ...patch,
  };
}

describe("W13 plugin page UI", () => {
  it("shows askBeforeRelay toggle with localized copy and updates settings", async () => {
    const snapshot = createDemoSnapshot("zh-CN", NOW);
    page = mountPage({ snapshot, locale: "zh-CN" });
    page.tab("settings");
    await settle();

    const toggle = page.find<HTMLButtonElement>('[role="switch"][data-focus="askBeforeRelay"]');
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const row = toggle.closest(".rb-row")!;
    expect(row.textContent).toContain("接力前先问我");
    expect(row.textContent).toContain("打开后，每次接力前先问你：按计划，换一个，或这次不接力。你不回答就一直等，每 10 分钟提醒一次。");

    toggle.click();
    await settle();
    expect(page.invoke).toHaveBeenCalledWith(RPC_METHODS.settingsUpdate, {
      patch: { askBeforeRelay: true },
      expectSettingsRevision: snapshot.settingsRevision,
    });
    expect(page.find<HTMLButtonElement>('[data-focus="askBeforeRelay"]').getAttribute("aria-checked")).toBe("true");

    page.setLocale("en");
    const enRow = page.find('[data-focus="askBeforeRelay"]').closest(".rb-row")!;
    expect(enRow.textContent).toContain("Ask before relaying");
    expect(enRow.textContent).toContain("10 minutes");
  });

  it("shows asking actions in Records tab and handles plan, step choice, decline, and conflict", async () => {
    const snapshot = createDemoSnapshot("zh-CN", NOW);
    snapshot.runs = [askingRun()];
    page = mountPage({ snapshot, locale: "zh-CN" });
    page.tab("records");
    await settle();

    const record = page.find('[data-run-id="ask-1"]');
    expect(record.textContent).toContain("等待你的确认");
    expect(record.querySelector('[data-focus="ask-plan:ask-1"]')).not.toBeNull();
    expect(record.querySelector('[data-focus="ask-choose:ask-1"]')).not.toBeNull();
    expect(record.querySelector('[data-focus="ask-decline:ask-1"]')).not.toBeNull();

    // Open "换一个" picker: a step whose pool is out is a choice with the reminder beside it (W22 part C, D27), not a disabled one
    page.find<HTMLButtonElement>('[data-focus="ask-choose:ask-1"]').click();
    const codexOpt = page.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-cedar"]');
    const larkOpt = page.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-lark"]');
    const wrenOpt = page.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-wren"]');
    expect(codexOpt.disabled).toBe(false);
    expect(codexOpt.textContent).toMatch(/额度约 \d{2}:\d{2} 恢复/u);
    expect(wrenOpt.disabled).toBe(false);
    expect(wrenOpt.textContent).toContain("只能手动清除");
    expect(larkOpt.disabled).toBe(false);

    // Clicking decline calls runs.answer with decline and shows the declined reason
    page.find<HTMLButtonElement>('[data-focus="ask-decline:ask-1"]').click();
    await settle();
    expect(page.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "ask-1",
      choice: { kind: "decline" },
    });
    expect(page.find('[data-run-id="ask-1"]').textContent).toContain("你选择了不接力");
  });

  it("answers with plan, chooses a specific step, and handles CONFLICT in Records tab", async () => {
    const snapshot = createDemoSnapshot("zh-CN", NOW);
    snapshot.runs = [askingRun({ id: "ask-plan" }), askingRun({ id: "ask-step" })];
    page = mountPage({ snapshot, locale: "zh-CN" });
    page.tab("records");
    await settle();

    // Confirm plan
    page.find<HTMLButtonElement>('[data-focus="ask-plan:ask-plan"]').click();
    await settle();
    expect(page.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "ask-plan",
      choice: { kind: "plan" },
    });

    // Choose another step
    page.find<HTMLButtonElement>('[data-focus="ask-choose:ask-step"]').click();
    page.find<HTMLButtonElement>('[data-focus="ask-step:ask-step:step-lark"]').click();
    await settle();
    expect(page.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "ask-step",
      choice: { kind: "step", stepId: "step-lark" },
    });
    page.close();

    // CONFLICT triggers refresh and shows warning notice
    const conflictSnap = createDemoSnapshot("zh-CN", NOW);
    conflictSnap.runs = [askingRun({ id: "ask-conflict" })];
    let stateCalls = 0;
    page = mountPage({
      snapshot: conflictSnap,
      locale: "zh-CN",
      invoke: async (method) => {
        if (method === RPC_METHODS.stateGet) {
          stateCalls++;
          return { ok: structuredClone(conflictSnap) };
        }
        if (method === RPC_METHODS.healthGet) {
          return { ok: { health: "ok", heartbeatAt: NOW, lastScanAt: NOW, monitoring: true } };
        }
        if (method === RPC_METHODS.runsAnswer) {
          conflictSnap.runs[0]!.asking!.options[1]!.available = false;
          conflictSnap.runs[0]!.asking!.options[1]!.retryAt = NOW + 25 * 60_000;
          return { error: { code: "CONFLICT", message: "当前状态下无法执行此操作。" } };
        }
        throw new Error(`Unexpected ${method}`);
      },
    });
    page.tab("records");
    await settle();
    const beforeRefresh = stateCalls;
    page.find<HTMLButtonElement>('[data-focus="ask-plan:ask-conflict"]').click();
    await settle();
    expect(stateCalls).toBeGreaterThan(beforeRefresh);
    expect(page.root.querySelector(".rb-notice")?.textContent).toContain("所选步骤已删除或已停用，或者这次询问已经结束");
  });

  // W22, the review: a conflict means the step is gone or off, or the question has ended (a pool that is out is none, D27). Say that.
  it.each<[string, string]>([
    ["zh-CN", "所选步骤已删除或已停用，或者这次询问已经结束。"],
    ["en", "The chosen step was deleted or turned off, or this question has already ended."],
  ])("says what a conflict means (%s)", async (locale, expected) => {
    const snapshot = createDemoSnapshot(locale, NOW);
    snapshot.runs = [askingRun({ id: "ask-conflict" })];
    page = mountPage({
      snapshot,
      locale,
      invoke: async (method) => {
        if (method === RPC_METHODS.stateGet) return { ok: structuredClone(snapshot) };
        if (method === RPC_METHODS.healthGet) return { ok: { health: "ok", heartbeatAt: NOW, lastScanAt: NOW, monitoring: true } };
        if (method === RPC_METHODS.runsAnswer) return { error: { code: "CONFLICT", message: "当前状态下无法执行此操作。" } };
        throw new Error(`Unexpected ${method}`);
      },
    });
    page.tab("records");
    await settle();
    page.find<HTMLButtonElement>('[data-focus="ask-plan:ask-conflict"]').click();
    await settle();
    expect(page.root.querySelector(".rb-notice")?.textContent).toBe(expected);
  });
});

describe("W22 part A: the records page says why the relay is asked (D27)", () => {
  const summaryOf = (record: HTMLElement) => record.querySelector(".rb-ask-summary")?.textContent ?? "";
  const failedBy = (failureRule?: string, harnessId = "claude-code"): Partial<RunSummary> => ({
    batons: [{
      threadId: "demo-ask", harnessId, startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota",
      ...(failureRule === undefined ? {} : { failureRule }),
    }],
  });

  it.each<[string, string, string | undefined, string]>([
    ["zh-CN", "external-log-rate", undefined, "Claude Code · 请求太频繁"],
    ["zh-CN", "simulated", undefined, "Claude Code · 模拟的额度失败"],
    ["zh-CN", "codex-usage", "codex", "Codex · Codex 用量到上限"],
    ["en", "external-log-rate", undefined, "Claude Code · Rate limited"],
    ["en", "simulated", undefined, "Claude Code · Simulated quota failure"],
  ])("%s: writes rule %s as %s", async (locale, rule, harnessId, expected) => {
    const snapshot = createDemoSnapshot(locale, NOW);
    snapshot.runs = [askingRun(failedBy(rule, harnessId))];
    page = mountPage({ snapshot, locale });
    page.tab("records");
    await settle();
    expect(summaryOf(page.find('[data-run-id="ask-1"]'))).toContain(expected);
    expect(summaryOf(page.find('[data-run-id="ask-1"]'))).not.toMatch(/额度用完|ran out of quota/u);
  });

  it("keeps the old sentence for a run with no rule on record", async () => {
    const snapshot = createDemoSnapshot("zh-CN", NOW);
    snapshot.runs = [askingRun(failedBy())];
    page = mountPage({ snapshot, locale: "zh-CN" });
    page.tab("records");
    await settle();
    expect(summaryOf(page.find('[data-run-id="ask-1"]'))).toContain("Claude Code 额度用完");
  });
});
