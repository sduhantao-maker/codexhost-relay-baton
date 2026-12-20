// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

const NOW = new Date(2026, 11, 16, 12, 0, 0).valueOf();
const at = (hours: number, minutes: number) => new Date(2026, 11, 16, hours, minutes, 0).valueOf();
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

// W22 part B (D27, §14): the pool of one model is written as the agent and the model, with the time it comes back.
it.each([
  ["zh-CN", "Claude Code · claude-sonnet-5-5", "等到 14:19"],
  ["en", "Claude Code · claude-sonnet-5-5", "Wait until 14:19"],
])("%s: lists the pool of one model on the settings page by the agent and the model, with its recovery time", async (locale, label, recovery) => {
  const snapshot = createDemoSnapshot(locale, NOW);
  snapshot.pools = {
    "claude-code:claude-sonnet-5-5": { version: 12, tries: 1, exhaustedAt: NOW - 60_000, retryAt: at(14, 19) },
    codex: snapshot.pools.codex!,
  };
  page = mountPage({ snapshot, locale });
  page.tab("settings");
  await settle();

  const row = page.find('[data-focus="clear-pool:claude-code:claude-sonnet-5-5"]').closest<HTMLElement>(".rb-row")!;
  expect(row.querySelector(".rb-label")?.textContent).toBe(label);
  expect(row.querySelector(".rb-desc")?.textContent).toBe(recovery);
  // The pool that is the agent's own is written as it was, by its name.
  const codex = page.find('[data-focus="clear-pool:codex"]').closest<HTMLElement>(".rb-row")!;
  expect(codex.querySelector(".rb-label")?.textContent).toBe("codex");
});

it("clears the pool of a model with its own name and version", async () => {
  const snapshot = createDemoSnapshot("zh-CN", NOW);
  snapshot.pools = { "claude-code:claude-sonnet-5-5": { version: 12, tries: 1, exhaustedAt: NOW - 60_000, retryAt: at(14, 19) } };
  page = mountPage({ snapshot, locale: "zh-CN" });
  page.tab("settings");
  await settle();
  const key = "clear-pool:claude-code:claude-sonnet-5-5";
  page.find<HTMLButtonElement>(`[data-focus="${key}"]`).click();
  page.find<HTMLButtonElement>(`[data-focus="${key}"]`).click();
  await settle();
  expect(page.invoke).toHaveBeenCalledWith(RPC_METHODS.poolsClear, { pool: "claude-code:claude-sonnet-5-5", expectVersion: 12 });
});

function askingRun(patch: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "ask-1", state: "asking", stateSince: NOW - 5_000, hold: false, sendRevoked: false, originThreadId: "demo-ask",
    originTitle: "排查构建脚本", cwd: "~/work/demo", chainName: "", chainId: "default",
    batons: [{ threadId: "demo-ask", harnessId: "claude-code", startedAt: NOW - 60_000, endedAt: NOW - 60_000, outcome: "quota", failureRule: "external-log-rate", pool: "claude-code" }],
    attempts: [],
    asking: {
      plannedStepId: "step-cedar",
      options: [
        { stepId: "step-cedar", harnessId: "codex", modelId: "cedar-pro", pool: "codex", available: true },
        { stepId: "step-sonnet", harnessId: "claude-code", modelId: "claude-sonnet-5-5", pool: "claude-code", available: false, retryAt: at(14, 19), limitedModelId: "claude-sonnet-5-5" },
        { stepId: "step-opus", harnessId: "claude-code", modelId: "claude-opus-5-5", pool: "claude-code", available: true },
      ],
    },
    ...patch,
  };
}

it("says which model holds a step back and when, in the records page's list and in its line that says why", async () => {
  const snapshot = createDemoSnapshot("zh-CN", NOW);
  snapshot.runs = [askingRun()];
  snapshot.pools = { "claude-code:claude-sonnet-5-5": { version: 12, tries: 1, exhaustedAt: NOW - 60_000, retryAt: at(14, 19) } };
  page = mountPage({ snapshot, locale: "zh-CN" });
  page.tab("records");
  await settle();
  const record = page.find('[data-run-id="ask-1"]');
  expect(record.querySelector(".rb-ask-summary")?.textContent).toContain("Claude Code · claude-sonnet-5-5 限流，约 14:19 恢复");

  page.find<HTMLButtonElement>('[data-focus="ask-choose:ask-1"]').click();
  const sonnet = page.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-sonnet"]');
  expect(sonnet.disabled).toBe(false);
  expect(sonnet.textContent).toContain("claude-sonnet-5-5 限流，约 14:19 恢复");
  expect(sonnet.textContent).not.toContain("额度约");
  expect(page.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-opus"]').textContent).not.toContain("限流");
});
