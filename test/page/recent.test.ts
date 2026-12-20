import { expect, it } from "vitest";
import type { WatchedThread } from "../../src/core/rpc.js";
import { isRunning, orderRecent } from "../../src/page/recent.js";

function thread(threadId: string, extra: Partial<WatchedThread> = {}): WatchedThread {
  return {
    threadId, title: threadId, harnessId: "codex", cwd: "~/example", excluded: false, topLevel: true, running: true,
    chainId: "default", chainSource: "default", next: { kind: "none" }, ...extra,
  };
}

/** A row from a backend older than the page, without the running flag that the core type now requires. */
function withoutRunning(row: WatchedThread): WatchedThread {
  const { running: _running, ...rest } = row;
  return rest as WatchedThread;
}

const ids = (threads: readonly WatchedThread[]) => threads.map(({ threadId }) => threadId);

it("counts a conversation as running unless the backend says it is not", () => {
  expect(isRunning(thread("a", { running: true }))).toBe(true);
  expect(isRunning(thread("b", { running: false }))).toBe(false);
  expect(isRunning(withoutRunning(thread("c")))).toBe(true);
});

it("puts running conversations first in the order given and the rest by latest activity", () => {
  const input = [
    thread("idle-old", { running: false, lastActiveAt: 1_000 }),
    thread("run-2", { lastActiveAt: 10 }),
    thread("idle-new", { running: false, lastActiveAt: 9_000 }),
    thread("run-1", { lastActiveAt: 99_000 }),
    thread("idle-mid", { running: false, lastActiveAt: 5_000 }),
  ];
  expect(ids(orderRecent(input))).toEqual(["run-2", "run-1", "idle-new", "idle-mid", "idle-old"]);
  expect(ids(input)).toEqual(["idle-old", "run-2", "idle-new", "run-1", "idle-mid"]);
});

it("lists an idle conversation without a last-activity time after those that have one, in the order given", () => {
  const input = [
    thread("unknown-1", { running: false }),
    thread("known", { running: false, lastActiveAt: 4_000 }),
    thread("unknown-2", { running: false }),
  ];
  expect(ids(orderRecent(input))).toEqual(["known", "unknown-1", "unknown-2"]);
});

it("keeps the given order when every row is running or lacks the flag", () => {
  expect(ids(orderRecent([thread("c"), thread("a"), thread("b")]))).toEqual(["c", "a", "b"]);
  const older = ["c", "a", "b"].map((id) => withoutRunning(thread(id)));
  expect(ids(orderRecent(older))).toEqual(["c", "a", "b"]);
});

it("orders by running state and activity only, not by whether relay is switched off", () => {
  const input = [
    thread("idle-off", { running: false, excluded: true, lastActiveAt: 8_000 }),
    thread("idle-on", { running: false, lastActiveAt: 2_000 }),
    thread("running-off", { excluded: true }),
  ];
  expect(ids(orderRecent(input))).toEqual(["running-off", "idle-off", "idle-on"]);
});
