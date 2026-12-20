import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_SWEEP_INTERVAL_MS, CATALOG_SWEEP_PAGE_SIZE, MAX_PACKAGE_CHILDREN } from "../../src/core/limits.js";
import type { ThreadListQuery } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { eventually, fixture, NOW } from "./fixture.js";
import type { Fixture } from "./fixture.js";

// W9 (§6.11): a conversation that has delegated child conversations is relayed.
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

const HEADING = "## Existing child conversations";

/** A running origin with `count` idle children. child-1 is the most recently active, child-N the oldest. */
async function originWithChildren(count: number, options: Parameters<typeof fixture>[0] = {}) {
  h = await fixture(options);
  await h.seed();
  h.host.add("origin", { task: "Finish the quarterly report." });
  const ids = Array.from({ length: count }, (_, index) => `child-${index + 1}`);
  ids.forEach((id, index) => {
    h.host.add(id, { title: `Child task ${index + 1}`, task: "Private child task" });
    h.host.complete(id);
    h.host.threads.get(id)!.updatedAt = NOW - (index + 1) * 1_000;
  });
  if (count > 0) h.host.children.set("origin", ids);
  return ids;
}

async function relayOrigin() {
  await h.launch();
  await h.clock.advance(5_000);
  h.host.status("origin", "failed");
  await h.clock.advance(20_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
  await h.clock.advance(25_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
  return h.host.requests[0]!.task;
}

function childLines(task: string): string[] {
  const body = task.split(`\n${HEADING}\n`)[1]!.split("\n\n")[0]!;
  return body.split("\n");
}

describe("W9 the successor's package lists the origin's children", () => {
  it("writes the section with title, harness, state and link, newest activity first", async () => {
    await originWithChildren(3);
    h.host.threads.get("child-1")!.view.harnessId = "claude-code";
    // child-2 is still running; child-3 is waiting for the user, which only the activity summary shows.
    h.host.threads.get("child-2")!.view = { ...h.host.threads.get("child-2")!.view, status: "running", turn: { turnId: "turn-child-2", status: "running" } };
    h.activity.sessions.push({ threadId: "child-3", title: "", project: "", state: "waiting", updatedAt: NOW });
    const task = await relayOrigin();
    expect(task).toContain(`\n${HEADING}\n`);
    expect(childLines(task)).toEqual([
      "- Child task 1 (claude-code, idle) codex://threads/child-1",
      "- Child task 2 (codex, running) codex://threads/child-2",
      "- Child task 3 (codex, waiting for your answer) codex://threads/child-3",
    ]);
    expect(task).toContain("These child conversations were started by the original conversation or by an earlier successor.");
    // The note closes the section and stays whole; other sections may follow it.
    expect(task.split(`\n${HEADING}\n`)[1]!.split("\n\n")[1]!.endsWith("to get a child's result, read it with codexhost thread read.")).toBe(true);
    // The section sits between the relay history and the (absent) unavailable-content section; nothing private leaks in.
    expect(task.indexOf("## Relay history")).toBeLessThan(task.indexOf(HEADING));
    expect(task).not.toContain("Private child task");
  });

  it("masks credentials in the children's titles", async () => {
    await originWithChildren(1);
    h.host.threads.get("child-1")!.view.title = "Rotate keys, pin=291627";
    const task = await relayOrigin();
    expect(childLines(task)).toEqual(["- Rotate keys, pin=*** (codex, idle) codex://threads/child-1"]);
    expect(task).not.toContain("291627");
  });

  it("lists at most twenty children, the most recently active ones", async () => {
    await originWithChildren(MAX_PACKAGE_CHILDREN + 5);
    const lines = childLines(await relayOrigin());
    expect(lines).toHaveLength(MAX_PACKAGE_CHILDREN);
    expect(lines[0]!.endsWith("codex://threads/child-1")).toBe(true);
    expect(lines.at(-1)!.endsWith(`codex://threads/child-${MAX_PACKAGE_CHILDREN}`)).toBe(true);
    expect(lines.join("\n")).not.toContain(`child-${MAX_PACKAGE_CHILDREN + 1}`);
  });

  it("leaves the section out when the origin has no children, and does not count other conversations' children", async () => {
    await originWithChildren(0);
    h.host.add("elsewhere-parent");
    h.host.complete("elsewhere-parent");
    h.host.add("elsewhere-child", { title: "Someone else's child" });
    h.host.complete("elsewhere-child");
    h.host.children.set("elsewhere-parent", ["elsewhere-child"]);
    const task = await relayOrigin();
    expect(task).not.toContain("Child conversations");
    expect(task).not.toContain("Someone else's child");
  });

  // W9 round 4 (§6.11): packing makes exactly one extra read, of the failed baton's children, one page. It used to make none.
  it("makes one extra read to find the children, of the failed baton, and nothing else", async () => {
    await originWithChildren(3);
    await h.launch();
    await h.clock.advance(5_000);
    const childReads: { threadId: string; limit: number | undefined }[] = [];
    const list = h.host.listChildren.bind(h.host);
    h.host.listChildren = async (threadId, query?: ThreadListQuery) => {
      childReads.push({ threadId, limit: query?.limit });
      return list(threadId);
    };
    h.host.status("origin", "failed");
    await h.clock.advance(20_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
    // Classification rechecks the parent table before it creates the run; those listings are not the packing read.
    const beforePacking = childReads.length;
    expect(beforePacking).toBeGreaterThan(0);
    const messageReads = h.host.messageReads.length;
    await h.clock.advance(25_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    // Between grace and the start request: one listing, of the origin, one page of the sweep's size, and no other kind.
    expect(childReads.slice(beforePacking)).toEqual([{ threadId: "origin", limit: CATALOG_SWEEP_PAGE_SIZE }]);
    expect(h.host.messageReads.length).toBeGreaterThan(messageReads);
    expect(h.host.requests[0]!.task).toContain(HEADING);
  });

  it("also shows the children in a dry run", async () => {
    await originWithChildren(2);
    await h.launch();
    await h.clock.advance(5_000);
    const job = await h.ok(RPC.dryRunStart, { threadId: "origin" });
    await h.clock.advance(1_000);
    const result = await h.ok(RPC.dryRunGet, job);
    expect(result.status).toBe("done");
    expect(result.text).toContain(HEADING);
    expect(result.text).toContain("codex://threads/child-1");
    expect(h.host.requests).toHaveLength(0);
  });
});

// ---- §6.11: the one note to a conversation once the next baton has taken its task (I22) ----
const toOrigin = () => h.host.mailbox.filter(({ threadId }) => threadId === "origin");
const successorOf = (id = "origin") => h.run(id)!.batons.at(-1)!;

describe("W9 the origin gets one hand-over note when the successor is running", () => {
  it("sends it after the successor is running, not before, with the successor's link", async () => {
    await originWithChildren(2);
    await h.launch();
    await h.clock.advance(5_000);
    h.host.status("origin", "failed");
    await h.clock.advance(20_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
    expect(toOrigin()).toEqual([]);
    await h.clock.advance(25_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    const link = `codex://threads/${successorOf().threadId}`;
    await eventually(() => expect(toOrigin()).toHaveLength(1));
    const note = {
      threadId: "origin",
      message: `[Relay Baton] This task has been taken over by ${link}. If a child conversation or another notice wakes you again later, do not carry on with the original task. Reply only: Handed over to ${link}.`,
    };
    expect(toOrigin()).toEqual([note]);
    // Later commits (the stable-pool timer, baton reads) must not send it again.
    await h.clock.advance(150_000);
    expect(toOrigin()).toEqual([note]);
    // Nothing private is in it, and the children's own conversations get nothing.
    expect(toOrigin()[0]!.message).not.toContain("Child task");
    expect(h.host.mailbox.filter(({ threadId }) => threadId.startsWith("child-"))).toEqual([]);
  });

  it("writes the Chinese wording from the design", async () => {
    await originWithChildren(1, { language: "zh" });
    await relayOrigin();
    await eventually(() => expect(toOrigin()).toHaveLength(1));
    const link = `codex://threads/${successorOf().threadId}`;
    await h.clock.advance(150_000);
    expect(toOrigin().map(({ message }) => message)).toEqual([
      `[接力棒] 这个任务已由 ${link} 接手。之后你再被子对话或其他通知叫醒时，不要接着做原来的任务，只回复：已转交给 ${link}。`,
    ]);
  });

  it("does not send it again after a restart or when a later baton takes over", async () => {
    await originWithChildren(1, { settings: { readHostLog: true } });
    await relayOrigin();
    await eventually(() => expect(toOrigin()).toHaveLength(1));

    await h.launch();
    await h.clock.advance(60_000);
    expect(toOrigin()).toHaveLength(1);

    // The first baton runs out of quota too and the next step takes over: still one note, still to the first successor.
    const first = successorOf();
    h.host.logEntries.set(first.threadId, { harnessId: first.harnessId, threadId: first.threadId, turnId: first.watchedTurnId, code: "quotaExhausted" });
    h.host.status(first.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    await h.clock.advance(60_000);
    expect(toOrigin()).toHaveLength(1);
    expect(toOrigin()[0]!.message).toContain(`codex://threads/${first.threadId}.`);
    await h.launch();
    await h.clock.advance(60_000);
    expect(toOrigin()).toHaveLength(1);
  });

  it("sends nothing after a restart for a run that was already running: only a baton gained in a commit it sees counts", async () => {
    await originWithChildren(1);
    await relayOrigin();
    await eventually(() => expect(toOrigin()).toHaveLength(1));
    h.active.stop();
    h.host.mailbox.length = 0;
    await h.launch();
    await h.clock.advance(60_000);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    expect(h.host.mailbox).toEqual([]);
  });

  it("sends nothing when the origin has no children", async () => {
    await originWithChildren(0);
    await relayOrigin();
    expect(h.run("origin")).toMatchObject({ state: "running" });
    await h.clock.advance(60_000);
    expect(h.host.mailbox).toEqual([]);
  });

  it("logs a failed send without content, does not retry it, and the relay carries on", async () => {
    await originWithChildren(1);
    const send = vi.spyOn(h.host, "sendMailbox").mockRejectedValue(new Error("Private mailbox error"));
    await relayOrigin();
    await eventually(() => expect(send).toHaveBeenCalledTimes(1));
    await h.clock.advance(120_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    const log = await readFile(join(h.dataDir, "backend.log"), "utf8");
    expect(log.match(/"taskName":"handoverMailboxFailed","threadPrefix":"origin"/g)).toHaveLength(1);
    expect(log).not.toContain("Private");
  });

  it("also reaches an origin that is itself a child, next to its parent's own notices", async () => {
    await originWithChildren(1, { language: "en" });
    h.host.add("parent");
    h.host.complete("parent");
    h.host.children.set("parent", ["origin"]);
    await relayOrigin();
    await eventually(() => expect(toOrigin()).toHaveLength(1));
    expect(h.run("origin")).toMatchObject({ parentThreadId: "parent" });
    expect(h.host.mailbox.map(({ threadId }) => threadId)).toEqual(["parent", "origin"]);
    expect(h.host.mailbox[0]!.message).toContain("ran out of quota");
    expect(toOrigin()[0]!.message).toContain("has been taken over by");
  });
});

// ---- W9 round 3: the note goes to every baton that handed the task on, not only the origin ----
describe("W9 every baton that handed the task on gets one note, with the link of the baton that took over", () => {
  const toThread = (id: string) => h.host.mailbox.filter(({ threadId }) => threadId === id);

  /** origin (codex, with a child) → first baton (pi) → second baton (claude-code). The first baton may have a child too. */
  async function threeBatons(options: { firstHasChild: boolean }) {
    await originWithChildren(1, { settings: { readHostLog: true } });
    await relayOrigin();
    const first = successorOf();
    if (options.firstHasChild) {
      h.host.add("first-baton-child", { title: "The first baton's child" });
      h.host.complete("first-baton-child");
      h.host.children.set(first.threadId, ["first-baton-child"]);
      // A full sweep puts the new relation into the table the note decision reads.
      await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    }
    h.host.logEntries.set(first.threadId, { harnessId: first.harnessId, threadId: first.threadId, turnId: first.watchedTurnId, code: "quotaExhausted" });
    h.host.status(first.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    const [, b, c] = h.run("origin")!.batons;
    return { first: b!.threadId, second: c!.threadId };
  }
  const note = (link: string) => expect.stringContaining(`This task has been taken over by codex://threads/${link}.`);

  it("sends the origin a note about the first baton and the first baton a note about the second, exactly one each", async () => {
    const { first, second } = await threeBatons({ firstHasChild: true });
    await eventually(() => expect(toThread(first)).toHaveLength(1));
    expect(toOrigin().map(({ message }) => message)).toEqual([note(first)]);
    expect(toThread(first).map(({ message }) => message)).toEqual([note(second)]);
    // The last baton has handed nothing on, so it gets none; the children's own conversations get none either.
    expect(toThread(second)).toEqual([]);
    expect(h.host.mailbox).toHaveLength(2);
    // Neither later commits nor a restart repeat them.
    await h.clock.advance(150_000);
    await h.launch();
    await h.clock.advance(60_000);
    expect(toOrigin()).toHaveLength(1);
    expect(toThread(first)).toHaveLength(1);
    expect(h.host.mailbox).toHaveLength(2);
  });

  it("sends the middle baton nothing when it has no children, and the origin still gets its note", async () => {
    const { first, second } = await threeBatons({ firstHasChild: false });
    await h.clock.advance(150_000);
    expect(toOrigin().map(({ message }) => message)).toEqual([note(first)]);
    expect(toThread(first)).toEqual([]);
    expect(toThread(second)).toEqual([]);
    expect(h.host.mailbox).toHaveLength(1);
  });

  it("sends the origin nothing when it has no children, while the middle baton that has one still gets its note", async () => {
    // Children belong to a conversation, not to the run: the origin has none here, the first baton has one.
    await originWithChildren(0, { settings: { readHostLog: true } });
    await relayOrigin();
    const first = successorOf();
    h.host.add("first-baton-child");
    h.host.complete("first-baton-child");
    h.host.children.set(first.threadId, ["first-baton-child"]);
    await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    h.host.logEntries.set(first.threadId, { harnessId: first.harnessId, threadId: first.threadId, turnId: first.watchedTurnId, code: "quotaExhausted" });
    h.host.status(first.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
    const second = h.run("origin")!.batons[2]!.threadId;
    await eventually(() => expect(toThread(first.threadId)).toHaveLength(1));
    expect(toOrigin()).toEqual([]);
    expect(toThread(first.threadId).map(({ message }) => message)).toEqual([note(second)]);
  });
});

// ---- W9 round 3: the package of a later relay also lists what the batons so far delegated ----
describe("W9 the second relay's package lists the children of the origin and of the baton that failed", () => {
  const enNote = "These child conversations were started by the original conversation or by an earlier successor. Their parent does not change, and their completion notices still go to the conversation that started them. Once you take over, Relay Baton subscribes you to the ones still running, so you are also notified when they finish or ask a question. Children marked as waiting for your answer are asking a question and cannot be subscribed to yet: answer with codexhost thread answer, then subscribe with codexhost thread watch. If no notice comes, subscribe yourself; to get a child's result, read it with codexhost thread read.";

  /**
   * The origin (with `originChildren` idle children, child-1 the newest) is relayed to a first baton, which delegates
   * `firstChildren` children of its own (b-child-1 the newest, interleaved with the origin's), then runs out of quota
   * too. Returns the first baton's thread and the task text of the second relay's start request.
   */
  async function secondRelay(options: { originChildren: number; firstChildren: number; extra?: (first: string, ids: { origin: string[]; first: string[] }) => void }) {
    const originIds = await originWithChildren(options.originChildren, { settings: { readHostLog: true } });
    await relayOrigin();
    const first = successorOf().threadId;
    const firstIds = Array.from({ length: options.firstChildren }, (_, index) => `b-child-${index + 1}`);
    firstIds.forEach((id, index) => {
      h.host.add(id, { title: `B child ${index + 1}` });
      h.host.complete(id);
      h.host.threads.get(id)!.updatedAt = NOW - 500 - index * 1_000;
    });
    if (firstIds.length > 0) h.host.children.set(first, firstIds);
    options.extra?.(first, { origin: originIds, first: firstIds });
    // A full sweep puts the first baton's children into the relation table the package reads.
    await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    const baton = h.run("origin")!.batons.at(-1)!;
    h.host.logEntries.set(baton.threadId, { harnessId: baton.harnessId, threadId: baton.threadId, turnId: baton.watchedTurnId, code: "quotaExhausted" });
    h.host.status(baton.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
    return { first, task: h.host.requests[1]!.task };
  }

  it("merges both owners' children, newest first, and names the sentence for children started by an earlier session", async () => {
    const { task } = await secondRelay({ originChildren: 3, firstChildren: 2 });
    // Recency: b-child-1 (-500), child-1 (-1000), child-2 (-2000), b-child-2 (-1500)... sorted newest first.
    expect(childLines(task).map((line) => line.replace(/^- (.*?) \(.*$/, "$1"))).toEqual([
      "B child 1", "Child task 1", "B child 2", "Child task 2", "Child task 3",
    ]);
    expect(task.split(`\n${HEADING}\n`)[1]!.split("\n\n")[1]).toBe(enNote);
    // The first relay's package, made before the first baton existed, listed only the origin's children.
    const firstTask = h.host.requests[0]!.task;
    expect(childLines(firstTask)).toHaveLength(3);
    expect(firstTask).not.toContain("B child");
  });

  it("does not list the run's own batons, even when the relation table shows one as a child of another", async () => {
    const { first, task } = await secondRelay({
      originChildren: 2, firstChildren: 1,
      // An artificial relation, to see the exclusion in the real wiring: the first baton is listed under the origin.
      extra: (firstThread, ids) => h.host.children.set("origin", [...ids.origin, firstThread]),
    });
    const lines = childLines(task);
    expect(lines.join("\n")).not.toContain(`codex://threads/${first}`);
    expect(lines.join("\n")).not.toContain("codex://threads/origin");
    expect(lines).toHaveLength(3);
    // The run's own batons are still in the relay history, which is a different section.
    expect(task.split("## Relay history\n")[1]!.split("\n\n")[0]).toContain(`codex://threads/${first}`);
  });

  it("lists a child that both owners report only once", async () => {
    const { task } = await secondRelay({
      originChildren: 1, firstChildren: 1,
      extra: (first) => {
        h.host.add("shared-child", { title: "Shared child" });
        h.host.complete("shared-child");
        h.host.children.set("origin", ["child-1", "shared-child"]);
        h.host.children.set(first, ["b-child-1", "shared-child"]);
      },
    });
    const lines = childLines(task);
    expect(lines.filter((line) => line.includes("codex://threads/shared-child"))).toHaveLength(1);
    expect(lines).toHaveLength(3);
  });

  it("lists the twenty most recently active children of the two owners together and keeps the closing sentence whole", async () => {
    const { task } = await secondRelay({ originChildren: 14, firstChildren: 14 });
    const lines = childLines(task);
    expect(lines).toHaveLength(MAX_PACKAGE_CHILDREN);
    const ids = lines.map((line) => line.split("codex://threads/")[1]);
    // Newest first, alternating: b-child-1 (-500), child-1 (-1000), b-child-2 (-1500), child-2 (-2000), ...
    expect(ids.slice(0, 4)).toEqual(["b-child-1", "child-1", "b-child-2", "child-2"]);
    expect(ids).toContain("b-child-10");
    expect(ids).toContain("child-10");
    expect(ids).not.toContain("b-child-11");
    expect(ids).not.toContain("child-11");
    expect(task.split(`\n${HEADING}\n`)[1]!.split("\n\n")[1]).toBe(enNote);
  });

  it("makes a dry run list only the children of the conversation it tries, with the same heading and closing sentence", async () => {
    const { first } = await secondRelay({ originChildren: 3, firstChildren: 2 });
    const job = await h.ok(RPC.dryRunStart, { threadId: first });
    await h.clock.advance(1_000);
    const result = await h.ok(RPC.dryRunGet, job);
    expect(result.status).toBe("done");
    // The first baton's original task is the first relay's package, which has a section of this name too: take the last.
    const section = result.text!.split(`\n${HEADING}\n`).at(-1)!;
    expect(section.split("\n\n")[0]!.split("\n").map((line) => line.split("codex://threads/")[1])).toEqual(["b-child-1", "b-child-2"]);
    expect(section.split("\n\n")[1]).toBe(enNote);
  });
});
