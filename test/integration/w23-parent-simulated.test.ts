import { afterEach, expect, it } from "vitest";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { fixture, type Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

async function childFixture(options?: Parameters<typeof fixture>[0]) {
  h = await fixture(options);
  await h.seed();
  h.host.add("parent");
  h.host.complete("parent");
  h.host.add("child", { title: "Private child title", task: "Private child task" });
  h.host.children.set("parent", ["child"]);
  await h.launch();
}

// §6.10, D28: the first message to the parent of a child says "simulated" when the failure came from `dev.simulateFailure`, and the
// same words as before when the failure was real. The whole path: the run is made with the rule `simulated` on its first baton,
// the commit reaches the parent relay, and the mailbox of the parent gets the message.
it.each([
  ["zh", "[接力棒] 子对话 codex://threads/child 模拟了一次额度失败（不是真的额度用完）。接力棒会按接力链让下一步接着做，新会话挂在你下面，不用重新派。结束时会再通知你。"],
  ["en", "[Relay Baton] Child conversation codex://threads/child simulated a quota failure (its quota did not really run out). The next step in the relay chain will continue in a new child conversation under you. Please do not delegate again. You will be notified when the relay ends."],
] as const)("tells the parent of a simulated child failure that it is a simulation (%s)", async (language, message) => {
  await childFixture({ language });
  h.host.complete("child");
  const { runId } = await h.ok(RPC.devSimulateFailure, { threadId: "child" });
  expect(h.run("child")).toMatchObject({ id: runId, state: "grace", parentThreadId: "parent" });
  expect(h.run("child")?.batons[0]).toMatchObject({ failureRule: "simulated" });
  await h.clock.advance(20_000);
  expect(h.host.mailbox).toEqual([{ threadId: "parent", message }]);
});

it("keeps the words of a real failure for the parent of a child", async () => {
  await childFixture({ language: "zh" });
  h.host.status("child", "failed");
  await h.clock.advance(20_000);
  expect(h.run("child")).toMatchObject({ state: "grace", parentThreadId: "parent" });
  expect(h.host.mailbox).toEqual([{
    threadId: "parent",
    message: "[接力棒] 子对话 codex://threads/child 额度用完。接力棒会按接力链让下一步接着做，新会话挂在你下面，不用重新派。结束时会再通知你。",
  }]);
});
