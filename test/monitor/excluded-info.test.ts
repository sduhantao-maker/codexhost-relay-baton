import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST_CREDENTIALS_RETRY_MS, MAX_RECENT_ROWS, MAX_WATCHED_THREADS } from "../../src/core/limits.js";
import type {
  Clock, FailureObservation, HostActivityReader, HostApi, ListedThread, ThreadListPage, ThreadResultView,
} from "../../src/core/ports.js";
import { Monitor } from "../../src/backend/monitor.js";
import { ReadPriority, Scheduler } from "../../src/backend/scheduler.js";

// W11 (§13, I28): a conversation on the exclusion list that the recent scan does not list has no title, agent or folder
// on the settings list. The monitor reads each such conversation once, only to show it.
const NOW = Date.UTC(2026, 0, 1);
const ROUND = 20_000;
const clock: Clock = {
  now: () => Date.now(),
  setTimeout(task, ms) {
    const timer = setTimeout(task, ms);
    return () => clearTimeout(timer);
  },
};
const advance = vi.advanceTimersByTimeAsync;

/** The priority a scheduled read runs at, visible to the host double that is called inside it. */
const levels = new AsyncLocalStorage<number>();
class LeveledScheduler extends Scheduler {
  override read<T>(priority: ReadPriority, task: () => T | Promise<T>): Promise<T> {
    return super.read(priority, () => levels.run(priority, task));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

function row(threadId: string, fields: Partial<ListedThread> = {}): ListedThread {
  return {
    threadId, status: "completed", harnessId: "test-harness", deepLink: "example",
    updatedAt: new Date(NOW).toISOString(), ...fields,
  };
}

/** What `thread/read` says about a conversation. Every field the settings list shows has a recognizable value. */
function info(threadId: string, fields: Partial<ThreadResultView> = {}): ThreadResultView {
  return {
    threadId, harnessId: "codex", cwd: `/synthetic/${threadId}`, title: `Title of ${threadId}`,
    status: "completed", turn: { turnId: `turn-${threadId}`, status: "completed" },
    result: { availability: "available", text: "Done." }, progress: [], pendingQuestions: [], ...fields,
  };
}

function missing(): Error {
  return Object.assign(new Error("synthetic: thread not found"), { code: "THREAD_NOT_FOUND" });
}

function harness(rows: ListedThread[] = []) {
  const state = { rows, generation: "host-one" };
  const views = new Map<string, ThreadResultView>();
  const reads: { id: string; level: number | undefined }[] = [];
  const log = vi.fn();
  const report = vi.fn<(observation: FailureObservation) => void | Promise<void>>();
  const excluded = new Set<string>();
  const api = {
    getConnection: vi.fn<HostApi["getConnection"]>(async () => ({
      health: "ok", host: { hostGeneration: state.generation, pid: 1, startedAt: "2026-01-01T00:00:00Z" },
    })),
    listThreads: vi.fn<HostApi["listThreads"]>(async () => ({ threads: state.rows, nextCursor: null })),
    listChildren: vi.fn<HostApi["listChildren"]>(async () => ({ threads: [], nextCursor: null })),
    readThreadResult: vi.fn<HostApi["readThreadResult"]>(async (id) => {
      reads.push({ id, level: levels.getStore() });
      const view = views.get(id);
      if (!view) throw missing();
      return view;
    }),
    readThreadMessages: vi.fn<HostApi["readThreadMessages"]>(async () => { throw new Error("unexpected message read"); }),
  };
  const activity = { read: vi.fn<HostActivityReader["read"]>(async () => ({ sessions: [], notifications: [] })) };
  const monitor = new Monitor({
    api, activity, clock, scheduler: new LeveledScheduler(clock), log,
    isExcluded: ({ threadId }) => excluded.has(threadId),
    sink: { reportFailure: report, isHandled: () => false },
  });
  /** What the backend does when the settings change: remember the list for the exclusion test and tell the monitor. */
  const exclude = (ids: readonly string[]) => {
    excluded.clear();
    for (const id of ids) excluded.add(id);
    monitor.setExcludedThreads(ids);
  };
  /** The rows the settings list shows for these excluded ids, by id. */
  const listed = (ids: readonly string[]) => Object.fromEntries(
    monitor.snapshot({ pinned: ids, relayChildren: true }).threads.map((thread) => [thread.threadId, thread]));
  /** The titles the settings list shows for these ids, in the order given. */
  const titles = (ids: readonly string[]) => {
    const rows = listed(ids);
    return ids.map((id) => rows[id]?.title);
  };
  const readIds = () => reads.map(({ id }) => id);
  return { state, views, reads, readIds, log, report, api, activity, monitor, exclude, listed, titles };
}

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

describe("W11 titles of conversations on the exclusion list", () => {
  it("reads each one once at level four while the master switch is off, and shows what it read", async () => {
    const h = harness();
    h.views.set("old-a", info("old-a", { harnessId: "claude-code", title: "Archived task A", cwd: "/synthetic/folder-a" }));
    h.views.set("old-b", info("old-b", { title: "Archived task B" }));
    h.monitor.setEnabled(false);
    h.exclude(["old-a", "old-b"]);
    h.monitor.start();
    await advance(5);

    expect(h.reads).toEqual([{ id: "old-a", level: ReadPriority.Parents }, { id: "old-b", level: ReadPriority.Parents }]);
    expect(h.listed(["old-a", "old-b"])).toMatchObject({
      "old-a": {
        threadId: "old-a", title: "Archived task A", harnessId: "claude-code", cwd: "/synthetic/folder-a",
        excluded: true, running: false, topLevel: "unknown",
      },
      "old-b": { title: "Archived task B", harnessId: "codex", cwd: "/synthetic/old-b", excluded: true, running: false },
    });
    expect(h.listed(["old-a"])["old-a"]).not.toHaveProperty("lastActiveAt");
    h.monitor.stop();
  });

  it("only reads to show: no scan, no candidate, no failure report, whatever state the conversation is in", async () => {
    const h = harness();
    h.views.set("quota", info("quota", {
      status: "failed", turn: { turnId: "turn-q", status: "failed" },
      result: { availability: "unavailable", message: "You've hit your usage limit." },
    }));
    h.views.set("busy", info("busy", {
      status: "running", turn: { turnId: "turn-b", status: "running" }, result: { availability: "pending" },
    }));
    h.monitor.setEnabled(false);
    h.exclude(["quota", "busy"]);
    h.monitor.start();
    await advance(10 * 60_000);

    expect(h.readIds()).toEqual(["quota", "busy"]);
    expect(h.monitor.snapshot({ pinned: ["quota", "busy"], relayChildren: true })).toMatchObject({ count: 0, lastScanAt: 0, lastSweepAt: 0 });
    expect(h.monitor.hasRunningThreads()).toBe(false);
    expect(Object.values(h.listed(["quota", "busy"])).every(({ running }) => !running)).toBe(true);
    expect(h.report).not.toHaveBeenCalled();
    expect(h.api.listThreads).not.toHaveBeenCalled();
    expect(h.api.listChildren).not.toHaveBeenCalled();
    expect(h.api.readThreadMessages).not.toHaveBeenCalled();
    expect(h.activity.read).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("does nothing at all while the master switch is off and the list is empty", async () => {
    const h = harness([row("anything", { status: "running" })]);
    h.monitor.setEnabled(false);
    h.monitor.start();
    await advance(10 * 60_000);
    expect(h.api.getConnection).not.toHaveBeenCalled();
    expect(h.api.readThreadResult).not.toHaveBeenCalled();
    expect(h.api.listThreads).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("reads one the recent scan has not listed with the switch on, and leaves count and candidates alone", async () => {
    const h = harness([row("live", { status: "running" }), row("recent-one", { title: "Listed in the scan" })]);
    h.views.set("live", info("live", { status: "running", turn: { turnId: "turn-live", status: "running" }, result: { availability: "pending" } }));
    h.views.set("long-idle", info("long-idle", {
      status: "running", turn: { turnId: "turn-long", status: "running" }, result: { availability: "pending" },
    }));
    h.exclude(["long-idle"]);
    h.monitor.start();
    await advance(5);

    expect(h.readIds().filter((id) => id === "long-idle")).toEqual(["long-idle"]);
    expect(h.reads.find(({ id }) => id === "long-idle")?.level).toBe(ReadPriority.Parents);
    expect(h.listed(["long-idle"])["long-idle"]).toMatchObject({
      title: "Title of long-idle", harnessId: "codex", cwd: "/synthetic/long-idle", excluded: true, running: false,
    });
    // Only the running one that is not excluded is watched.
    expect(h.monitor.snapshot()).toMatchObject({ count: 1 });
    expect(h.monitor.snapshot().threads.map(({ threadId }) => threadId)).toEqual(["live"]);
    expect(h.report).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("does not read one the recent scan lists, and waits for the first scan before it decides", async () => {
    const h = harness();
    h.views.set("listed", info("listed", { title: "From thread read" }));
    h.views.set("unlisted", info("unlisted"));
    const firstScan = deferred<ThreadListPage>();
    h.api.listThreads.mockImplementation(async (query) =>
      query?.limit === 50 ? firstScan.promise : { threads: h.state.rows, nextCursor: null });
    h.exclude(["listed", "unlisted"]);
    h.monitor.start();
    await advance(ROUND);
    // The scan has not come back: reading now would read a conversation it is about to list.
    expect(h.reads).toEqual([]);

    firstScan.resolve({ threads: [row("listed", { title: "From the recent scan", cwd: "/synthetic/scan" })], nextCursor: null });
    await advance(5);
    expect(h.readIds()).toEqual(["unlisted"]);
    expect(h.listed(["listed", "unlisted"])).toMatchObject({
      listed: { title: "From the recent scan", cwd: "/synthetic/scan", excluded: true },
      unlisted: { title: "Title of unlisted" },
    });
    await advance(10 * 60_000);
    expect(h.readIds()).toEqual(["unlisted"]);
    h.monitor.stop();
  });

  it("starts the reading that was waiting for the first scan when the switch is turned off, since no scan will come", async () => {
    const h = harness();
    h.views.set("unlisted", info("unlisted"));
    const never = deferred<ThreadListPage>();
    h.api.listThreads.mockImplementation(async (query) =>
      query?.limit === 50 ? never.promise : { threads: h.state.rows, nextCursor: null });
    h.exclude(["unlisted"]);
    h.monitor.start();
    await advance(ROUND);
    expect(h.reads).toEqual([]);

    h.monitor.setEnabled(false);
    await advance(5);
    expect(h.readIds()).toEqual(["unlisted"]);
    expect(h.listed(["unlisted"])["unlisted"]).toMatchObject({ title: "Title of unlisted" });
    h.monitor.stop();
  });

  it("does not read one that is a running candidate when it is excluded", async () => {
    const h = harness();
    h.api.listThreads.mockImplementation(async (query) =>
      query?.limit === 50 ? { threads: [], nextCursor: null } : { threads: [row("swept", { status: "running" })], nextCursor: null });
    h.views.set("swept", info("swept", { status: "running", turn: { turnId: "turn-s", status: "running" }, result: { availability: "pending" } }));
    h.monitor.start();
    await advance(5);
    // Found by the sweep only, never by the recent scan: a candidate, not a recent row.
    expect(h.monitor.snapshot().threads.map(({ threadId }) => threadId)).toEqual(["swept"]);
    h.api.readThreadResult.mockClear();
    h.reads.length = 0;
    h.exclude(["swept"]);
    await advance(5);
    expect(h.reads).toEqual([]);
    h.monitor.stop();
  });

  it("shows an empty title, agent and folder for a read that failed, logs one line with only the task name, and reads it once", async () => {
    const h = harness();
    h.views.set("fine", info("fine"));
    h.monitor.setEnabled(false);
    h.exclude(["broken", "fine"]);
    h.monitor.start();
    await advance(5);

    expect(h.readIds()).toEqual(["broken", "fine"]);
    expect(h.listed(["broken", "fine"])).toMatchObject({
      broken: { title: "", harnessId: "", cwd: "", excluded: true, running: false },
      fine: { title: "Title of fine" },
    });
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledWith({ taskName: "monitorExcludedInfo", errorClass: "Error", errorCode: "THREAD_NOT_FOUND" });
    expect(JSON.stringify(h.log.mock.calls)).not.toContain("broken");

    // Neither time nor snapshots try it again.
    for (let index = 0; index < 5; index++) {
      h.listed(["broken", "fine"]);
      await advance(10 * 60_000);
    }
    expect(h.readIds()).toEqual(["broken", "fine"]);
    expect(h.log).toHaveBeenCalledTimes(1);
    h.monitor.stop();
  });

  // With the switch on a scan ends every 20 seconds and each end looks at the list again: that must not try a failed one again.
  it("does not try a failed read again however many scans go by with the switch on", async () => {
    const h = harness();
    h.views.set("fine", info("fine"));
    h.exclude(["broken", "fine"]);
    h.monitor.start();
    await advance(5);
    expect(h.readIds()).toEqual(["broken", "fine"]);
    expect(h.log).toHaveBeenCalledTimes(1);

    await advance(30 * 60_000);
    expect(h.api.listThreads.mock.calls.filter(([query]) => query?.limit === 50).length).toBeGreaterThan(50);
    expect(h.readIds()).toEqual(["broken", "fine"]);
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.listed(["broken", "fine"])).toMatchObject({ broken: { title: "" }, fine: { title: "Title of fine" } });
    h.monitor.stop();
  });

  it("takes an answer about another conversation for a failed read and shows nothing of it", async () => {
    const h = harness();
    h.views.set("asked", info("someone-else", { title: "Belongs to someone else", harnessId: "claude-code" }));
    h.monitor.setEnabled(false);
    h.exclude(["asked"]);
    h.monitor.start();
    await advance(5);
    expect(h.listed(["asked"])["asked"]).toMatchObject({ title: "", harnessId: "", cwd: "" });
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledWith({ taskName: "monitorExcludedInfo", errorClass: "Error" });
    await advance(10 * 60_000);
    expect(h.readIds()).toEqual(["asked"]);
    h.monitor.stop();
  });

  // The settings list drops a row whose agent id is longer than 256 characters (rpc.ts), and an excluded row has to stay on
  // the list or it could not be restored. So what the host says is cut down to what the list can carry.
  it("keeps what it stores within what the list can carry: a long title is cut, an absurd agent id or folder is empty", async () => {
    const h = harness();
    h.views.set("long", info("long", { title: "T".repeat(500), harnessId: "x".repeat(129), cwd: `/${"d".repeat(4_096)}` }));
    h.views.set("limit", info("limit", { title: "T".repeat(200), harnessId: "y".repeat(128), cwd: `/${"d".repeat(4_095)}` }));
    h.monitor.setEnabled(false);
    h.exclude(["long", "limit"]);
    h.monitor.start();
    await advance(5);
    const rows = h.listed(["long", "limit"]);
    expect(rows["long"]).toMatchObject({ title: "T".repeat(200), harnessId: "", cwd: "" });
    expect(rows["limit"]).toMatchObject({ title: "T".repeat(200), harnessId: "y".repeat(128), cwd: `/${"d".repeat(4_095)}` });
    h.monitor.stop();
  });

  it("tries a failed read again when the list changes, and logs a failure again only if it fails again", async () => {
    const h = harness();
    h.monitor.setEnabled(false);
    h.exclude(["broken"]);
    h.monitor.start();
    await advance(5);
    expect(h.readIds()).toEqual(["broken"]);
    expect(h.log).toHaveBeenCalledTimes(1);

    h.exclude(["broken", "second"]);
    await advance(5);
    // `second` is unknown to the host double too. Both failed again: two more lines, one for each.
    expect(h.readIds()).toEqual(["broken", "broken", "second"]);
    expect(h.log).toHaveBeenCalledTimes(3);

    // The host knows it now. A list change reads it again and the row fills in.
    h.views.set("broken", info("broken", { title: "Back again" }));
    h.exclude(["broken", "second", "third"]);
    await advance(5);
    expect(h.readIds()).toEqual(["broken", "broken", "second", "broken", "second", "third"]);
    expect(h.listed(["broken"])["broken"]).toMatchObject({ title: "Back again", harnessId: "codex" });
    h.monitor.stop();
  });

  it("does not take a list that holds the same ids in another order for a change", async () => {
    const h = harness();
    h.monitor.setEnabled(false);
    h.exclude(["broken", "fine"]);
    h.views.set("fine", info("fine"));
    h.monitor.start();
    await advance(5);
    expect(h.readIds()).toEqual(["broken", "fine"]);
    h.exclude(["fine", "broken", "fine"]);
    await advance(10 * 60_000);
    expect(h.readIds()).toEqual(["broken", "fine"]);
    h.monitor.stop();
  });

  it("reads only what is new when the list grows, and forgets what leaves it", async () => {
    const h = harness();
    for (const id of ["a", "b", "c"]) h.views.set(id, info(id));
    h.monitor.setEnabled(false);
    h.exclude(["a", "b"]);
    h.monitor.start();
    await advance(5);
    expect(h.readIds()).toEqual(["a", "b"]);

    h.exclude(["a", "b", "c"]);
    await advance(5);
    expect(h.readIds()).toEqual(["a", "b", "c"]);
    expect(Object.keys(h.listed(["a", "b", "c"]))).toEqual(["a", "b", "c"]);

    h.exclude(["b", "c"]);
    await advance(5);
    expect(h.readIds()).toEqual(["a", "b", "c"]);
    expect(Object.keys(h.listed(["b", "c"])).sort()).toEqual(["b", "c"]);
    expect(h.listed(["b", "c"])["b"]).toMatchObject({ title: "Title of b" });

    // `a` came off the list, so its answer went with it: putting it back reads it again.
    h.exclude(["a", "b", "c"]);
    await advance(5);
    expect(h.readIds()).toEqual(["a", "b", "c", "a"]);
    expect(h.listed(["a"])["a"]).toMatchObject({ title: "Title of a" });
    h.monitor.stop();
  });

  it("reads each conversation once, however many snapshots are taken and however long it runs", async () => {
    const h = harness();
    for (const id of ["a", "b"]) h.views.set(id, info(id));
    h.exclude(["a", "b"]);
    h.monitor.start();
    await advance(5);
    for (let index = 0; index < 30; index++) {
      expect(h.listed(["a", "b"])["a"]).toMatchObject({ title: "Title of a" });
      await advance(ROUND);
    }
    expect(h.readIds()).toEqual(["a", "b"]);
    h.monitor.stop();
  });

  it.each([false, true])("forgets what it read when the host restarts and reads again, master switch on: %s", async (enabled) => {
    const h = harness();
    h.views.set("old", info("old", { title: "Before the restart" }));
    h.monitor.setEnabled(enabled);
    h.exclude(["old", "gone"]);
    h.monitor.start();
    await advance(5);
    expect(h.readIds()).toEqual(["old", "gone"]);
    expect(h.listed(["old"])["old"]).toMatchObject({ title: "Before the restart" });

    h.state.generation = "host-two";
    h.views.set("old", info("old", { title: "After the restart" }));
    h.views.set("gone", info("gone"));
    await advance(2 * ROUND);
    // The restart is also the one occasion, besides a list change, to try the failed one again.
    expect(h.readIds()).toEqual(["old", "gone", "old", "gone"]);
    expect(h.listed(["old", "gone"])).toMatchObject({ old: { title: "After the restart" }, gone: { title: "Title of gone" } });
    await advance(10 * 60_000);
    expect(h.readIds()).toEqual(["old", "gone", "old", "gone"]);
    h.monitor.stop();
  });

  it("drops an answer that arrives from a host run that has ended", async () => {
    const h = harness();
    h.monitor.setEnabled(false);
    const late = deferred<ThreadResultView>();
    h.api.readThreadResult.mockImplementationOnce(() => late.promise);
    h.exclude(["old"]);
    h.monitor.start();
    await advance(5);
    expect(h.api.readThreadResult).toHaveBeenCalledTimes(1);

    h.state.generation = "host-two";
    h.views.set("old", info("old", { title: "From the new run" }));
    late.resolve(info("old", { title: "From the old run" }));
    await advance(2 * ROUND);
    expect(h.listed(["old"])["old"]).toMatchObject({ title: "From the new run" });
    // A host run that ended is not a failed read of this conversation: nothing is logged, and it is read in the new run.
    expect(h.log).not.toHaveBeenCalled();
    expect(h.api.readThreadResult).toHaveBeenCalledTimes(2);
    h.monitor.stop();
  });

  it("brings a conversation the recent scan lists no more back by reading it, once the scan has pushed it out of memory", async () => {
    const h = harness([row("pinned", { title: "From the scan" })]);
    h.views.set("pinned", info("pinned", { title: "From thread read" }));
    let phase = 0;
    h.api.listThreads.mockImplementation(async (query) => {
      if (query?.limit !== 50 || phase === 0) return { threads: h.state.rows, nextCursor: null };
      const page = query.cursor ? Number(query.cursor) : 1;
      return {
        threads: Array.from({ length: 50 }, (_, index) => row(`new-${page}-${index}`, { updatedAt: new Date(NOW + 100_000).toISOString() })),
        nextCursor: page < 10 ? String(page + 1) : null,
      };
    });
    h.exclude(["pinned"]);
    h.monitor.start();
    await advance(5);
    expect(h.reads).toEqual([]);
    expect(h.listed(["pinned"])["pinned"]).toMatchObject({ title: "From the scan" });

    // One scan lists 500 rows: more than the monitor remembers, so the oldest listed row, `pinned`, goes first.
    expect(MAX_RECENT_ROWS).toBeLessThan(500);
    phase = 1;
    await advance(ROUND);
    expect(h.readIds()).toEqual(["pinned"]);
    // The busy rows now fill the list to its cut. With the switch off only the excluded ones are listed, and the answer is kept.
    h.monitor.setEnabled(false);
    expect(h.listed(["pinned"])["pinned"]).toMatchObject({ title: "From thread read", cwd: "/synthetic/pinned" });
    expect(h.readIds()).toEqual(["pinned"]);
    h.monitor.stop();
  });

  it("reads one conversation at a time, so that at most one request waits at level four", async () => {
    const h = harness();
    const gates = new Map<string, ReturnType<typeof deferred<ThreadResultView>>>();
    h.api.readThreadResult.mockImplementation((id) => {
      const gate = deferred<ThreadResultView>();
      gates.set(id, gate);
      return gate.promise;
    });
    h.monitor.setEnabled(false);
    h.exclude(["a", "b", "c"]);
    h.monitor.start();
    await advance(5);
    expect(h.api.readThreadResult.mock.calls.map(([id]) => id)).toEqual(["a"]);

    gates.get("a")!.resolve(info("a"));
    await advance(5);
    expect(h.api.readThreadResult.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
    gates.get("b")!.resolve(info("b"));
    await advance(5);
    gates.get("c")!.resolve(info("c"));
    await advance(5);
    expect(h.api.readThreadResult.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c"]);
    expect(h.titles(["a", "b", "c"])).toEqual(["Title of a", "Title of b", "Title of c"]);
    h.monitor.stop();
  });

  it("keeps up with a list that changes while it is reading", async () => {
    const h = harness();
    const gate = deferred<ThreadResultView>();
    h.api.readThreadResult.mockImplementationOnce(() => gate.promise);
    for (const id of ["first", "added"]) h.views.set(id, info(id));
    h.monitor.setEnabled(false);
    h.exclude(["first"]);
    h.monitor.start();
    await advance(5);
    h.exclude(["first", "added"]);
    await advance(5);
    expect(h.api.readThreadResult).toHaveBeenCalledTimes(1);
    gate.resolve(info("first"));
    await advance(5);
    expect(h.readIds()).toEqual(["added"]);
    expect(h.titles(["first", "added"])).toEqual(["Title of first", "Title of added"]);
    h.monitor.stop();
  });

  it("drops an answer for a conversation that left the list while it was being read", async () => {
    const h = harness();
    const gate = deferred<ThreadResultView>();
    h.api.readThreadResult.mockImplementationOnce(() => gate.promise);
    h.monitor.setEnabled(false);
    h.exclude(["leaving"]);
    h.monitor.start();
    await advance(5);
    h.exclude([]);
    gate.resolve(info("leaving"));
    await advance(5);
    // Back on the list later, it has to be read again: nothing of the earlier answer was kept.
    h.views.set("leaving", info("leaving", { title: "Second answer" }));
    h.exclude(["leaving"]);
    await advance(5);
    expect(h.listed(["leaving"])["leaving"]).toMatchObject({ title: "Second answer" });
    expect(h.api.readThreadResult).toHaveBeenCalledTimes(2);
    h.monitor.stop();
  });

  it("reads at most the newest 200 ids of a longer list", async () => {
    const h = harness();
    const ids = Array.from({ length: MAX_WATCHED_THREADS + 50 }, (_, index) => `ex-${index}`);
    for (const id of ids) h.views.set(id, info(id));
    h.monitor.setEnabled(false);
    h.exclude(ids);
    h.monitor.start();
    await advance(5);
    expect(h.reads).toHaveLength(MAX_WATCHED_THREADS);
    expect(h.readIds()).not.toContain("ex-0");
    expect(h.readIds()).not.toContain("ex-49");
    expect(h.readIds()[0]).toBe("ex-50");
    expect(h.readIds().at(-1)).toBe("ex-249");
    h.monitor.stop();
  });

  it("waits for the host with the switch off and reads as soon as the connection is back", async () => {
    const h = harness();
    h.views.set("old", info("old"));
    const connection = h.api.getConnection.getMockImplementation()!;
    h.api.getConnection.mockResolvedValue({ health: "hostUnreachable" });
    h.monitor.setEnabled(false);
    h.exclude(["old"]);
    h.monitor.start();
    await advance(HOST_CREDENTIALS_RETRY_MS);
    expect(h.reads).toEqual([]);
    h.api.getConnection.mockImplementation(connection);
    await advance(HOST_CREDENTIALS_RETRY_MS + 5);
    expect(h.readIds()).toEqual(["old"]);
    expect(h.listed(["old"])["old"]).toMatchObject({ title: "Title of old" });
    h.monitor.stop();
  });

  it("starts reading when the switch is turned off and on again, without reading what it already has", async () => {
    const h = harness();
    for (const id of ["a", "b"]) h.views.set(id, info(id));
    h.exclude(["a", "b"]);
    h.monitor.start();
    await advance(5);
    expect(h.readIds()).toEqual(["a", "b"]);
    h.monitor.setEnabled(false);
    await advance(ROUND);
    h.monitor.setEnabled(true);
    await advance(2 * ROUND);
    expect(h.readIds()).toEqual(["a", "b"]);
    expect(h.titles(["a", "b"])).toEqual(["Title of a", "Title of b"]);
    h.monitor.stop();
  });
});

// W11 round 2 (§13). A list of more than 200 rows used to be cut by its display order. An excluded row the scan never
// listed has no activity time, so it sorts last and was the first to go: the conversation the user had just set not to
// relay vanished from the list (user report 2026-12-05, question 4). Now what goes first is an ordinary idle row, then a
// row set not to relay, and a running one last. What stays is shown in the order the list always had.
describe("W11 round 2: the cut of a full list keeps what is set not to relay", () => {
  type Row = ReturnType<Monitor["snapshot"]>["threads"][number];
  /** The order of the list: running first, then the newest, and the rows with no activity time last. */
  const displayOrder = (a: Row, b: Row) => Number(b.running) - Number(a.running)
    || (b.lastActiveAt ?? -Infinity) - (a.lastActiveAt ?? -Infinity) || (a.threadId < b.threadId ? -1 : 1);
  const runningView = (id: string) => info(id, {
    status: "running", turn: { turnId: `turn-${id}`, status: "running" }, result: { availability: "pending" },
  });
  const ago = (ms: number) => new Date(NOW - ms).toISOString();

  it("gives up the oldest idle rows first, keeps every running row and every row set not to relay, and keeps the order", async () => {
    // The newest idle row has the highest number, so a cut by id instead of by age would show.
    const idle = Array.from({ length: 230 }, (_, index) => row(`idle-${229 - index}`, { updatedAt: ago((index + 1) * 1_000) }));
    const running = ["run-a", "run-b", "run-c"];
    // Rows set not to relay that the scan lists: one newer than most idle rows, one older than all of them.
    const listedExcluded = [row("excluded-new", { updatedAt: ago(100_500) }), row("excluded-old", { updatedAt: ago(3 * 60 * 60_000) })];
    // And two it never listed: no activity time, the last in the list.
    const unlisted = ["unlisted-a", "unlisted-b"];
    const pinned = [...listedExcluded.map(({ threadId }) => threadId), ...unlisted];
    const h = harness([...running.map((id) => row(id, { status: "running" })), ...idle, ...listedExcluded]);
    for (const id of running) h.views.set(id, runningView(id));
    for (const id of unlisted) h.views.set(id, info(id));
    h.exclude(pinned);
    h.monitor.start();
    await advance(5);

    // 3 running + 230 idle + 4 set not to relay = 237 rows: 37 go, all of them idle ones.
    const { threads } = h.monitor.snapshot({ pinned, relayChildren: true });
    const ids = threads.map(({ threadId }) => threadId);
    expect(ids).toHaveLength(MAX_WATCHED_THREADS);
    for (const id of [...running, ...pinned]) expect(ids).toContain(id);
    expect(Object.fromEntries(threads.filter(({ excluded }) => excluded).map(({ threadId, running: on }) => [threadId, on])))
      .toEqual({ "excluded-new": false, "excluded-old": false, "unlisted-a": false, "unlisted-b": false });
    const keptIdle = ids.filter((id) => id.startsWith("idle-")).map((id) => Number(id.slice("idle-".length)));
    expect(keptIdle).toHaveLength(193);
    expect(Math.max(...keptIdle)).toBe(229);
    expect(Math.min(...keptIdle)).toBe(37);

    // The order is the one the list always had, with the excluded rows where their activity time puts them.
    expect(ids).toEqual([...threads].sort(displayOrder).map(({ threadId }) => threadId));
    expect(ids.slice(0, 3)).toEqual(running);
    expect(ids[3]).toBe("idle-229");
    expect(ids.indexOf("excluded-new")).toBe(3 + 100);
    expect(ids.slice(-3)).toEqual(["excluded-old", "unlisted-a", "unlisted-b"]);
    expect(h.listed(pinned)["unlisted-a"]).toMatchObject({ title: "Title of unlisted-a", excluded: true });
    h.monitor.stop();
  });

  it("gives up a row set not to relay only after the idle ones, and a running one last", async () => {
    const running = Array.from({ length: 120 }, (_, index) => `run-${String(index).padStart(3, "0")}`);
    // Nothing lists these, so none has an activity time and they stay in the order of their ids.
    const excluded = Array.from({ length: 100 }, (_, index) => `ex-${String(index).padStart(3, "0")}`);
    const idle = Array.from({ length: 30 }, (_, index) => row(`idle-${index}`, { updatedAt: ago((index + 1) * 1_000) }));
    const h = harness([...running.map((id) => row(id, { status: "running" })), ...idle]);
    for (const id of running) h.views.set(id, runningView(id));
    for (const id of excluded) h.views.set(id, info(id));
    h.exclude(excluded);
    h.monitor.start();
    await advance(5);

    // 120 + 100 + 30 = 250 rows. All the running ones stay and the excluded ones fill the rest; no idle row is left.
    const ids = h.monitor.snapshot({ pinned: excluded, relayChildren: true }).threads.map(({ threadId }) => threadId);
    expect(ids).toEqual([...running, ...excluded.slice(0, 80)]);
    h.monitor.stop();
  });

  it("changes nothing while the list fits", async () => {
    const idle = Array.from({ length: 150 }, (_, index) => row(`idle-${149 - index}`, { updatedAt: ago((index + 1) * 1_000) }));
    const h = harness([row("run-a", { status: "running" }), ...idle, row("excluded-listed", { updatedAt: ago(60 * 60_000) })]);
    h.views.set("run-a", runningView("run-a"));
    h.views.set("unlisted", info("unlisted"));
    h.exclude(["excluded-listed", "unlisted"]);
    h.monitor.start();
    await advance(5);
    const { threads } = h.monitor.snapshot({ pinned: ["excluded-listed", "unlisted"], relayChildren: true });
    expect(threads).toHaveLength(1 + 150 + 2);
    expect(threads.map(({ threadId }) => threadId)).toEqual([...threads].sort(displayOrder).map(({ threadId }) => threadId));
    expect(threads.at(-1)?.threadId).toBe("unlisted");
    h.monitor.stop();
  });
});
