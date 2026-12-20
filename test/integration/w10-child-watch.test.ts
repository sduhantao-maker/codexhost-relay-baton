import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CATALOG_SWEEP_INTERVAL_MS, MAX_CHILD_WATCHES, MAX_PACKAGE_CHILDREN } from "../../src/core/limits.js";
import type { ThreadWatchState } from "../../src/core/ports.js";
import { eventually, fixture, NOW } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, memberFixture, MEMBER } from "./g2-fixture.js";

// W10 (§6.11, I27): when the next baton has taken a task over, it is subscribed to the children of the origin and of the
// earlier batons that are still running or waiting for an answer, so it is told when they finish or ask a question.
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

const DAY_MS = 24 * 60 * 60 * 1_000;
const HEADING = "## Existing child conversations";
type Kid = readonly [id: string, state: "running" | "waiting" | "idle"];

/**
 * A running origin whose children are given newest activity first. A running child just stays running; an idle one has
 * finished; a waiting one runs, and the activity summary (the only place that shows it) says it waits for an answer.
 */
async function originWithChildren(kids: readonly Kid[], options: Parameters<typeof fixture>[0] = {}) {
  h = await fixture(options);
  await h.seed();
  h.host.add("origin", { task: "Finish the quarterly report." });
  kids.forEach(([id, state], index) => {
    h.host.add(id, { title: `Task ${id}`, task: "Private child task" });
    if (state === "idle") h.host.complete(id);
    if (state === "waiting") h.activity.sessions.push({ threadId: id, title: "", project: "", state: "waiting", updatedAt: NOW });
    h.host.threads.get(id)!.updatedAt = NOW - (index + 1) * 1_000;
  });
  if (kids.length > 0) h.host.children.set("origin", kids.map(([id]) => id));
}

/** The origin fails on quota and the relay reaches its grace period: the successor does not exist yet. */
async function failOrigin() {
  await h.launch();
  await h.clock.advance(5_000);
  h.host.status("origin", "failed");
  await h.clock.advance(20_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
}

/** The grace period ends and the successor starts: the run is running with it. Returns its thread. */
async function confirmSuccessor(): Promise<string> {
  await h.clock.advance(25_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
  return h.run("origin")!.batons.at(-1)!.threadId;
}

const packageChildIds = (task: string) =>
  task.split(`\n${HEADING}\n`)[1]!.split("\n\n")[0]!.split("\n").map((line) => line.split("codex://threads/")[1]!);
const watched = (notifyThreadId: string, ...threadIds: string[]) =>
  threadIds.map((threadId) => ({ threadId, notifyThreadId, timeoutMs: DAY_MS }));

/** The backend log's lines for a task name. It waits for the log's own writes: for `expected` lines, or a moment if none. */
async function logLines(name: string, expected: number): Promise<string[]> {
  const read = async () => (await readFile(join(h.dataDir, "backend.log"), "utf8").catch(() => "")).split("\n").filter((line) => line.includes(name));
  for (let attempt = 0; attempt < (expected > 0 ? 50 : 5); attempt++) {
    const lines = await read();
    if (expected > 0 && lines.length >= expected) return lines;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  return read();
}

describe("I27 the next baton is subscribed to the children that are still running or waiting (design §6.11)", () => {
  it("subscribes it to the running and waiting children, for 24 hours, in the package's order, and not to idle ones", async () => {
    const kids: Kid[] = [["run-1", "running"], ["idle-1", "idle"], ["wait-1", "waiting"], ["idle-2", "idle"], ["run-2", "running"]];
    await originWithChildren(kids);
    await failOrigin();
    // The relay has not made a baton yet, so nobody is subscribed: only a hand-over that is committed counts.
    expect(h.host.watchCalls).toEqual([]);
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));

    expect(h.host.watchCalls).toEqual(watched(successor, "run-1", "wait-1", "run-2"));
    // The package listed all five, newest first; the subscriptions are those of that list that are alive.
    expect(packageChildIds(h.host.requests[0]!.task)).toEqual(kids.map(([id]) => id));
    expect([...h.host.subscriptions.keys()]).toEqual([`run-1|${successor}`, `wait-1|${successor}`, `run-2|${successor}`]);
    // Later commits (the stable-pool timer, baton reads) do not subscribe again, and the children get no message.
    await h.clock.advance(150_000);
    expect(h.host.watchCalls).toHaveLength(3);
    expect(h.host.mailbox.filter(({ threadId }) => threadId !== "origin")).toEqual([]);
    // The children's parent stays the origin: the host's own record of who started whom is not touched.
    expect([...h.host.children.entries()]).toEqual([["origin", kids.map(([id]) => id)]]);
  });

  it.each([
    ["every child is idle", [["idle-1", "idle"], ["idle-2", "idle"]] as Kid[]],
    ["there are no children", [] as Kid[]],
  ])("subscribes nobody when %s", async (_name, kids) => {
    await originWithChildren(kids);
    await failOrigin();
    await confirmSuccessor();
    await h.clock.advance(150_000);
    expect(h.host.watchCalls).toEqual([]);
  });

  it("subscribes nobody while the successor has not taken the task: a start the host rejects makes no baton", async () => {
    await originWithChildren([["run-1", "running"]]);
    h.host.onStart = async () => ({ outcome: "rejected", errorCode: "INVALID_ARGUMENT" });
    await failOrigin();
    await h.clock.advance(25_000 + 120_000);
    expect(h.run("origin")!.batons).toHaveLength(1);
    expect(h.host.watchCalls).toEqual([]);
  });

  it(`takes the package's list, which holds at most ${MAX_PACKAGE_CHILDREN}: 25 running children give the 20 of the list, in its order`, async () => {
    const ids = Array.from({ length: MAX_CHILD_WATCHES + 5 }, (_, index) => `kid-${index + 1}`);
    await originWithChildren(ids.map((id): Kid => [id, "running"]));
    await failOrigin();
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(MAX_CHILD_WATCHES));
    await h.clock.advance(60_000);
    expect(h.host.watchCalls).toEqual(watched(successor, ...ids.slice(0, MAX_CHILD_WATCHES)));
    expect(packageChildIds(h.host.requests[0]!.task)).toEqual(ids.slice(0, MAX_PACKAGE_CHILDREN));
  });

  it("subscribes to the children of that list only: a running child older than the twenty newest is not in it, so not subscribed", async () => {
    const idle = Array.from({ length: MAX_PACKAGE_CHILDREN }, (_, index): Kid => [`idle-${index + 1}`, "idle"]);
    await originWithChildren([...idle, ["old-run", "running"]]);
    await failOrigin();
    await confirmSuccessor();
    await h.clock.advance(150_000);
    expect(packageChildIds(h.host.requests[0]!.task)).toEqual(idle.map(([id]) => id));
    expect(h.host.watchCalls).toEqual([]);
  });
});

describe("I27 later hand-overs of the same task", () => {
  it("subscribes the third baton to what the origin and the second baton delegated that is still running, and leaves the second one's subscriptions alone", async () => {
    await originWithChildren([["o-run", "running"], ["o-idle", "idle"]], { settings: { readHostLog: true } });
    await failOrigin();
    const first = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(1));
    expect(h.host.watchCalls).toEqual(watched(first, "o-run"));

    // The first baton delegates two children of its own, one running, and a sweep puts them into the relation table.
    h.host.add("b-run", { title: "B running" });
    h.host.threads.get("b-run")!.updatedAt = NOW - 500;
    h.host.add("b-idle", { title: "B idle" });
    h.host.complete("b-idle");
    h.host.threads.get("b-idle")!.updatedAt = NOW - 5_000;
    h.host.children.set(first, ["b-run", "b-idle"]);
    await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    const baton = h.run("origin")!.batons.at(-1)!;
    h.host.logEntries.set(baton.threadId, { harnessId: baton.harnessId, threadId: baton.threadId, turnId: baton.watchedTurnId, code: "quotaExhausted" });
    h.host.status(baton.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    const second = h.run("origin")!.batons[2]!.threadId;
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));

    // The third baton gets the children of both owners that are alive, newest activity first. The earlier call stays as it was.
    expect(h.host.watchCalls).toEqual([...watched(first, "o-run"), ...watched(second, "b-run", "o-run")]);
    expect(packageChildIds(h.host.requests[1]!.task)).toEqual(["b-run", "o-run", "o-idle", "b-idle"]);
    // The second baton keeps the subscription it had: nothing was removed or made again.
    expect([...h.host.subscriptions.keys()].sort()).toEqual([`b-run|${second}`, `o-run|${first}`, `o-run|${second}`].sort());
    expect(h.host.subscriptions.get(`o-run|${first}`)).toEqual({ threadId: "o-run", notifyThreadId: first, timeoutMs: DAY_MS });
    await h.clock.advance(150_000);
    expect(h.host.watchCalls).toHaveLength(3);
  });
});

describe("I27 a stop ends its own hand-over only", () => {
  it("tries again at the next hand-over: the third baton is subscribed on its own after the second one's was stopped", async () => {
    await originWithChildren([["o-run", "running"], ["o-run-2", "running"]], { settings: { readHostLog: true } });
    let refuse = true;
    h.host.onWatch = async (threadId, notifyThreadId, timeoutMs) => {
      if (refuse) throw Object.assign(new Error("Private refusal"), { code: "INVALID_ARGUMENT", status: 400 });
      return h.host.applyWatch(threadId, notifyThreadId, timeoutMs);
    };
    await failOrigin();
    const first = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(1));
    expect(h.host.watchCalls).toEqual(watched(first, "o-run"));

    // The host accepts from now on. The first baton runs a while, runs out of quota too, and the next baton takes over.
    refuse = false;
    await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    const baton = h.run("origin")!.batons.at(-1)!;
    h.host.logEntries.set(baton.threadId, { harnessId: baton.harnessId, threadId: baton.threadId, turnId: baton.watchedTurnId, code: "quotaExhausted" });
    h.host.status(baton.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    const second = h.run("origin")!.batons[2]!.threadId;
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));

    expect(h.host.watchCalls).toEqual([...watched(first, "o-run"), ...watched(second, "o-run", "o-run-2")]);
    expect([...h.host.subscriptions.keys()]).toEqual([`o-run|${second}`, `o-run-2|${second}`]);
  });
});

describe("I27 where the subscription is left out, fails, or is not repeated", () => {
  it("subscribes nobody when the run replaces a group-chat member, though the member has a running child", async () => {
    const f = h = await memberFixture();
    f.host.add("child-1", { title: "Child task", task: "Private child task" });
    f.host.children.set(MEMBER.thread, ["child-1"]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    await f.clock.advance(120_000);

    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: "successor-1" } });
    // The package lists the child as running, so only the rule for group runs explains the missing subscription.
    expect(f.host.requests[0]!.task).toContain("- Child task (codex, running) codex://threads/child-1");
    expect(f.host.watchCalls).toEqual([]);
  });

  it("logs a failed subscription with the task name alone, subscribes the others, does not retry, and the relay carries on", async () => {
    await originWithChildren([["run-1", "running"], ["run-2", "running"], ["run-3", "running"]]);
    h.host.onWatch = async (threadId) => {
      if (threadId === "run-2") throw Object.assign(new Error("Private watch failure"), { code: "HTTP_ERROR", status: 500 });
      return "watching" as const;
    };
    await failOrigin();
    await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));
    await h.clock.advance(300_000);

    expect(h.host.watchCalls.map(({ threadId }) => threadId)).toEqual(["run-1", "run-2", "run-3"]);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    const lines = await logLines("childWatchFailed", 1);
    // One line for the one failure: the task name, with no thread id, no error text and no error code.
    expect(lines).toEqual(['{"taskName":"childWatchFailed"}']);
    expect(await logLines("Private", 0)).toEqual([]);
  });

  it("is not troubled when a child already ended or already waits for an answer: the host registers nothing and the relay does nothing more", async () => {
    await originWithChildren([["run-1", "running"], ["run-2", "running"], ["run-3", "running"]]);
    const answers: Record<string, ThreadWatchState> = { "run-1": "alreadyTerminal", "run-2": "alreadyNeedsInput", "run-3": "watching" };
    h.host.onWatch = async (threadId) => answers[threadId]!;
    await failOrigin();
    await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));
    await h.clock.advance(300_000);

    expect(h.host.watchCalls).toHaveLength(3);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    expect(await logLines("childWatchFailed", 0)).toEqual([]);
  });

  it("skips a child the host no longer knows and still subscribes the rest, even when it is the first: a conversation that is gone is no reason to stop", async () => {
    await originWithChildren([["gone", "running"], ["run-2", "running"], ["run-3", "running"]]);
    await failOrigin();
    // The package is made with all three in the relation table; the host drops the first just before the baton starts.
    h.host.beforePermit = () => { h.host.threads.delete("gone"); };
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));
    expect([...h.host.subscriptions.keys()]).toEqual([`run-2|${successor}`, `run-3|${successor}`]);
    expect(await logLines("childWatchFailed", 1)).toEqual(['{"taskName":"childWatchFailed"}']);
    expect(await logLines("childWatchStopped", 0)).toEqual([]);
  });

  it("skips a child whose agent cannot be reached and goes on, even when it is the first", async () => {
    await originWithChildren([["run-1", "running"], ["run-2", "running"], ["run-3", "running"]]);
    h.host.onWatch = async (threadId, notifyThreadId, timeoutMs) => {
      if (threadId === "run-1") throw Object.assign(new Error("Private unreachable"), { code: "RUNTIME_UNREACHABLE", status: 400 });
      return h.host.applyWatch(threadId, notifyThreadId, timeoutMs);
    };
    await failOrigin();
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));
    expect([...h.host.subscriptions.keys()]).toEqual([`run-2|${successor}`, `run-3|${successor}`]);
    expect(await logLines("childWatchFailed", 1)).toEqual(['{"taskName":"childWatchFailed"}']);
    expect(await logLines("childWatchStopped", 0)).toEqual([]);
  });

  it("stops when the host does not accept the subscription: no more calls, one line under its own task name, and the relay carries on", async () => {
    await originWithChildren([["run-1", "running"], ["run-2", "running"], ["run-3", "running"]]);
    h.host.onWatch = async () => { throw Object.assign(new Error("Private refusal"), { code: "INVALID_ARGUMENT", status: 400 }); };
    await failOrigin();
    await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(1));
    await h.clock.advance(300_000);

    expect(h.host.watchCalls.map(({ threadId }) => threadId)).toEqual(["run-1"]);
    expect(h.host.subscriptions.size).toBe(0);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    // One line, with the task name alone: no thread id, no error text, no error code. The failed call is not logged twice.
    expect(await logLines("childWatchStopped", 1)).toEqual(['{"taskName":"childWatchStopped"}']);
    expect(await logLines("childWatchFailed", 0)).toEqual([]);
    expect(await logLines("Private", 0)).toEqual([]);
  });

  it("stops at a later subscription as well: where in the list the host says it does not accept it makes no difference", async () => {
    await originWithChildren([["run-1", "running"], ["run-2", "running"], ["run-3", "running"], ["run-4", "running"]]);
    h.host.onWatch = async (threadId, notifyThreadId, timeoutMs) => {
      if (threadId === "run-2") throw Object.assign(new Error("Private refusal"), { code: "FORBIDDEN", status: 400 });
      return h.host.applyWatch(threadId, notifyThreadId, timeoutMs);
    };
    await failOrigin();
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(2));
    await h.clock.advance(300_000);

    expect(h.host.watchCalls.map(({ threadId }) => threadId)).toEqual(["run-1", "run-2"]);
    // The subscription the host did accept stays.
    expect([...h.host.subscriptions.keys()]).toEqual([`run-1|${successor}`]);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    expect(await logLines("childWatchStopped", 1)).toEqual(['{"taskName":"childWatchStopped"}']);
    expect(await logLines("childWatchFailed", 0)).toEqual([]);
  });

  it("goes on after the first subscription times out: that says nothing about the next call", async () => {
    await originWithChildren([["run-1", "running"], ["run-2", "running"], ["run-3", "running"]]);
    h.host.onWatch = async (threadId, notifyThreadId, timeoutMs) => {
      if (threadId === "run-1") throw Object.assign(new Error("Private timeout"), { code: "TIMEOUT" });
      return h.host.applyWatch(threadId, notifyThreadId, timeoutMs);
    };
    await failOrigin();
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(3));
    await h.clock.advance(300_000);

    expect(h.host.watchCalls).toHaveLength(3);
    expect([...h.host.subscriptions.keys()]).toEqual([`run-2|${successor}`, `run-3|${successor}`]);
    expect(await logLines("childWatchFailed", 1)).toEqual(['{"taskName":"childWatchFailed"}']);
    expect(await logLines("childWatchStopped", 0)).toEqual([]);
  });

  it("does not subscribe again after a restart, for a run that was already running", async () => {
    await originWithChildren([["run-1", "running"], ["run-2", "waiting"]]);
    await failOrigin();
    await confirmSuccessor();
    await eventually(() => expect(h.host.watchCalls).toHaveLength(2));

    h.active.stop();
    h.host.watchCalls.length = 0;
    await h.launch();
    await h.clock.advance(60_000);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    expect(h.host.watchCalls).toEqual([]);
  });
});
