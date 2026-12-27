import { describe, expect, it } from "vitest";
import type { Baton, RelayRun, RunState } from "../../src/core/model.js";
import { parentMessage } from "../../src/core/parent-message.js";

const run = (patch: Partial<RelayRun>): RelayRun => ({
  id: "run", origin: { threadId: "child-1", title: "Synthetic", harnessId: "codex", failedTurnId: "turn" },
  parentThreadId: "parent-1", cwd: "/work", cwdReal: "/work", cwdId: { dev: 1, ino: 1 },
  chain: { id: "default", name: "", steps: [], whenExhausted: "wait" }, maxHops: 6, batons: [], attempts: [], cycle: 0,
  usedSteps: [], deadSteps: [], sendRevoked: false, hold: false, state: "stopped", stateSince: 1, createdAt: 1, updatedAt: 1,
  ...patch,
});

// §6.10: the parent is told why a child's relay stopped, from the fixed sentence of the note code.
it("tells a parent in the note code's own words that the task went back to another conversation", () => {
  const stopped = run({ noteCode: "handedBack", note: "The task was handed back to another conversation." });
  expect(parentMessage(stopped, "en")).toBe(
    "[Relay Baton] The relay for child conversation codex://threads/child-1 has stopped: "
    + "The task was handed back to another conversation. Your attention is needed.",
  );
  expect(parentMessage(stopped, "zh")).toBe(
    "[接力棒] 子对话 codex://threads/child-1 的接力停下了：任务已交回其他会话。需要你处理。",
  );
});

// §6.10, D28: the first message to the parent says what the failure was. A simulated failure (`dev.simulateFailure`) is no quota failure,
// so it says "simulated", as the question card, the records page and the system notice do (D27). A real failure reads as before.
describe("the first message to the parent says what kind of failure it was", () => {
  const failedBy = (failureRule?: string): Pick<RelayRun, "batons"> => ({
    batons: [{
      threadId: "child-1", watchedTurnId: "turn", attemptN: null, harnessId: "codex", pool: "codex", startedAt: 1, endedAt: 2,
      outcome: "quota", ...(failureRule === undefined ? {} : { failureRule }),
    } satisfies Baton],
  });
  const link = "codex://threads/child-1";
  const zhReal = (state: "grace" | "asking") => state === "grace"
    ? `[接力棒] 子对话 ${link} 额度用完。接力棒会按接力链让下一步接着做，新会话挂在你下面，不用重新派。结束时会再通知你。`
    : `[接力棒] 子对话 ${link} 额度用完。接力棒正在等用户决定：可能开一个新会话挂在你下面，也可能等额度恢复后由它自己接着做。都不用重新派。结束时会再通知你。`;
  const enReal = (state: "grace" | "asking") => state === "grace"
    ? `[Relay Baton] Child conversation ${link} ran out of quota. The next step in the relay chain will continue in a new child conversation under you. Please do not delegate again. You will be notified when the relay ends.`
    : `[Relay Baton] Child conversation ${link} ran out of quota. Relay Baton is waiting for the user to decide: a new conversation may take over under you, or this one may carry on by itself once its quota is back. Either way, please do not delegate again. You will be notified when the relay ends.`;

  it.each<["grace" | "asking"]>([["grace"], ["asking"]])("writes \"simulated\" in the %s message, in both languages", (state) => {
    const simulated = run({ state, ...failedBy("simulated") });
    expect(parentMessage(simulated, "zh")).toBe(zhReal(state).replace("额度用完。", "模拟了一次额度失败（不是真的额度用完）。"));
    expect(parentMessage(simulated, "en")).toBe(enReal(state).replace("ran out of quota.", "simulated a quota failure (its quota did not really run out)."));
    expect(parentMessage(simulated, "zh")).toContain("模拟");
    expect(parentMessage(simulated, "en")).toContain("simulated");
    // The relay is real, so the rest of the message, "do not delegate again" included, is the same.
    expect(parentMessage(simulated, "zh")).toContain("不用重新派");
    expect(parentMessage(simulated, "en")).toMatch(/please do not delegate again\./iu);
  });

  it.each<["grace" | "asking", string | undefined]>([
    ["grace", "codex-usage"], ["asking", "codex-usage"], ["grace", "external-log-rate"], ["asking", "claude-cooling-down"],
    ["grace", undefined], ["asking", undefined],
  ])("keeps the %s message of a real failure (rule %s) as it was", (state, rule) => {
    const real = run({ state, ...failedBy(rule) });
    expect(parentMessage(real, "zh")).toBe(zhReal(state));
    expect(parentMessage(real, "en")).toBe(enReal(state));
  });

  // As the question card does (D27): the failure this message is about is the last baton's, and the origin's does not count.
  it("takes the cause from the last baton", () => {
    const simulatedBaton = failedBy("simulated").batons[0]!;
    const realBaton = { ...simulatedBaton, threadId: "baton-2", failureRule: "codex-usage" };
    expect(parentMessage(run({ state: "asking", batons: [simulatedBaton, realBaton] }), "zh")).toBe(zhReal("asking"));
    expect(parentMessage(run({ state: "asking", batons: [realBaton, simulatedBaton] }), "en")).toContain("simulated a quota failure");
  });

  it.each<[RunState]>([["done"], ["stopped"], ["needsUser"]])("leaves the %s message alone: it says nothing about quota", (state) => {
    const withNote = { noteCode: "completed" as const };
    const simulated = run({ state, ...failedBy("simulated"), ...(state === "done" ? {} : withNote) });
    const real = run({ state, ...failedBy("codex-usage"), ...(state === "done" ? {} : withNote) });
    // `done` reads the last baton's thread, so give both runs the same threads and compare what the cause alone changes.
    expect(parentMessage(simulated, "zh")).toBe(parentMessage(real, "zh"));
    expect(parentMessage(simulated, "en")).toBe(parentMessage(real, "en"));
  });
});
