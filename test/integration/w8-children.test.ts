import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CATALOG_SWEEP_INTERVAL_MS, MAX_SETTINGS_BYTES } from "../../src/core/limits.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { fixture, type Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

async function childFixture(options?: Parameters<typeof fixture>[0], parent = "parent") {
  h = await fixture(options);
  await h.seed();
  h.host.add(parent);
  h.host.complete(parent);
  h.host.add("child", { title: "Private child title", task: "Private child task" });
  h.host.children.set(parent, ["child"]);
  await h.launch();
}

it("I19 persists the original parent with the claim and recovers it during grace", async () => {
  await childFixture();
  expect((await h.ok(RPC.stateGet)).settings.relayChildren).toBe(true);
  h.host.status("child", "failed");
  await h.clock.advance(20_000);
  const created = h.run("child");
  expect(created).toMatchObject({ parentThreadId: "parent", state: "grace" });
  expect(h.observedWrites.find(state => "child:turn-child" in state.handled)?.runs).toContainEqual(created);
  await h.launch();
  expect(h.run("child")).toMatchObject({ id: created!.id, parentThreadId: "parent" });
});

it("I19 disabling child relay persists the setting and claims only handled", async () => {
  await childFixture();
  const { settingsRevision } = await h.ok(RPC.stateGet);
  await h.ok(RPC.settingsUpdate, { patch: { relayChildren: false }, expectSettingsRevision: settingsRevision });
  await h.launch();
  expect((await h.ok(RPC.stateGet)).settings.relayChildren).toBe(false);
  h.host.status("child", "failed");
  await h.clock.advance(20_000);
  expect(h.latest).toMatchObject({ handled: { "child:turn-child": h.clock.now() }, runs: [], pools: {}, incidents: [] });
  expect(h.host.messageReads).not.toContain("child");
});

it("simulates a child with its original parent when child relay is enabled", async () => {
  await childFixture();
  h.host.complete("child");
  const { runId } = await h.ok(RPC.devSimulateFailure, { threadId: "child" });
  expect(h.run("child")).toMatchObject({ id: runId, state: "grace", parentThreadId: "parent" });
  expect(h.latest.pools).toEqual({});
});

it("rejects a non-boolean child relay setting restored from storage", async () => {
  h = await fixture();
  await h.ctx.writeSettings({ relayChildren: "false" });
  await h.launch();
  expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "faulted" });
});

const graceMessage = "[接力棒] 子对话 codex://threads/child 额度用完。接力棒会按接力链让下一步接着做，新会话挂在你下面，不用重新派。结束时会再通知你。";

it("I19 starts every hop under the original parent and sends exactly the two fixed messages across restart", async () => {
  await childFixture({ language: "zh", settings: { readHostLog: true } });
  h.host.status("child", "failed");
  await h.clock.advance(20_000);
  expect(h.host.mailbox).toEqual([{ threadId: "parent", message: graceMessage }]);
  await h.launch();
  await h.clock.advance(45_000);
  expect(h.run("child")?.state).toBe("running");
  const first = h.run("child")!.batons.at(-1)!;
  h.host.logEntries.set(first.threadId, {
    harnessId: first.harnessId, threadId: first.threadId, turnId: first.watchedTurnId, code: "quotaExhausted",
  });
  h.host.status(first.threadId, "failed", "External Harness failed during execution");
  await h.clock.advance(30_000);
  expect(h.host.requests.map(request => request.parentThreadId)).toEqual(["parent", "parent"]);
  expect(h.host.mailbox).toHaveLength(1);
  const last = h.run("child")!.batons.at(-1)!;
  expect(last.threadId).not.toBe(first.threadId);
  h.host.complete(last.threadId, "Private final reply");
  await h.clock.advance(25_000);
  expect(h.run("child")?.state).toBe("done");
  await h.launch();
  expect(h.host.mailbox).toEqual([
    { threadId: "parent", message: graceMessage },
    { threadId: "parent", message: `[接力棒] 接手的子对话 codex://threads/${last.threadId} 已结束。请读它的结果再继续。` },
  ]);
});

it("I19 omits the missing parent from starts and both notifications", async () => {
  await childFixture();
  h.host.threads.delete("parent");
  h.host.status("child", "failed");
  await h.clock.advance(45_000);
  expect(h.run("child")).toMatchObject({ state: "running", parentThreadId: "parent" });
  expect(h.host.requests).toHaveLength(1);
  expect(h.host.requests[0]).not.toHaveProperty("parentThreadId");
  h.host.complete(h.run("child")!.batons.at(-1)!.threadId);
  await h.clock.advance(25_000);
  expect(h.run("child")?.state).toBe("done");
  expect(h.host.mailbox).toEqual([]);
});

it("I19 keeps the parent after a point-read timeout and logs mailbox failures without retry", async () => {
  const parent = "parent-private-id";
  await childFixture(undefined, parent);
  const send = vi.spyOn(h.host, "sendMailbox").mockRejectedValue(new Error("Private mailbox error"));
  h.host.quarantined.add(parent);
  h.host.status("child", "failed");
  await h.clock.advance(45_000);
  expect(h.host.requests).toHaveLength(1);
  expect(h.host.requests[0]?.parentThreadId).toBe(parent);
  h.host.complete(h.run("child")!.batons.at(-1)!.threadId);
  await h.clock.advance(45_000);
  await h.launch();
  expect(h.run("child")?.state).toBe("done");
  expect(send).toHaveBeenCalledTimes(2);
  const log = await readFile(join(h.dataDir, "backend.log"), "utf8");
  expect(log.match(/"taskName":"parentMailboxFailed","threadPrefix":"parent-p"/g)).toHaveLength(2);
  expect(log).not.toContain("Private");
  expect(log).not.toContain(parent);
});

it.each(["cancel", "disabled", "unclear"] as const)("I19 sends the terminal reason once for %s", async reason => {
  await childFixture();
  h.host.status("child", "failed");
  await h.clock.advance(20_000);
  expect(h.host.mailbox).toHaveLength(1);
  const runId = h.run("child")!.id;
  if (reason === "cancel") {
    await h.ok(RPC.runsCancel, { runId });
    await h.ok(RPC.runsCancel, { runId });
  } else if (reason === "disabled") {
    const { settingsRevision } = await h.ok(RPC.stateGet);
    await h.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: settingsRevision });
  } else {
    h.host.onStart = () => ({ outcome: "unclear", errorCode: "PRIVATE" });
    await h.clock.advance(25_000);
  }
  await h.clock.advance(20_000);
  const note = {
    cancel: "Relay was cancelled.", disabled: "Relay was disabled.",
    unclear: "The start result is unclear. Check the working folder and the conversation list.",
  }[reason];
  expect(h.host.mailbox).toHaveLength(2);
  expect(h.host.mailbox[1]).toEqual({
    threadId: "parent",
    message: `[Relay Baton] The relay for child conversation codex://threads/child has stopped: ${note} Your attention is needed.`,
  });
});

it.each([1, 2])("I19 checks a readable parent after %i complete directory misses", async misses => {
  await childFixture();
  const list = h.host.listThreads.bind(h.host);
  h.host.listThreads = async query => {
    const page = await list(query);
    return { ...page, threads: page.threads.filter(row => row.threadId !== "parent") };
  };
  await h.clock.advance(misses * CATALOG_SWEEP_INTERVAL_MS);
  h.host.status("child", "failed");
  await h.clock.advance(45_000);
  expect(h.run("child")).toMatchObject({ state: "running", parentThreadId: "parent" });
  expect(h.host.requests).toHaveLength(1);
  expect(h.host.requests[0]?.parentThreadId).toBe(misses === 2 ? undefined : "parent");
  expect(h.host.mailbox).toHaveLength(misses === 2 ? 0 : 1);
  h.host.complete(h.run("child")!.batons.at(-1)!.threadId);
  await h.clock.advance(25_000);
  expect(h.run("child")?.state).toBe("done");
  expect(h.host.mailbox).toHaveLength(misses === 2 ? 0 : 2);
});

it("loads a full-size legacy configuration and keeps automatic revision writes within budget", async () => {
  h = await fixture();
  await h.launch();
  const { relayChildren, ...legacy } = (await h.ok(RPC.stateGet)).settings;
  expect(relayChildren).toBe(true);
  const saved = { ...legacy, excludeFolders: Array.from({ length: 70 }, (_, i) => `/folder-${i}/`),
    threadLinksRevision: "0".repeat(64), relaySettingsRevision: 1 };
  // This was exactly admissible with the old writer's worst-case revision reservation.
  let padding = MAX_SETTINGS_BYTES - Buffer.byteLength(JSON.stringify({ ...saved, relaySettingsRevision: Number.MAX_SAFE_INTEGER }));
  for (let i = 0; i < saved.excludeFolders.length && padding > 0; i++) {
    const size = Math.min(padding, 4096 - saved.excludeFolders[i]!.length);
    saved.excludeFolders[i] += "x".repeat(size);
    padding -= size;
  }
  expect(padding).toBe(0);
  await h.ctx.writeSettings(saved);
  await h.launch();
  expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
  expect((await h.ok(RPC.stateGet)).settings.relayChildren).toBe(true);
  expect(h.settings.threadLinksRevision).not.toBe(saved.threadLinksRevision);
  expect(Buffer.byteLength(JSON.stringify(h.settings))).toBeLessThanOrEqual(MAX_SETTINGS_BYTES);
});
