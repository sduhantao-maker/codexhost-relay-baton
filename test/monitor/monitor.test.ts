import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CATALOG_SWEEP_INTERVAL_MS, PENDING_FAILURE_TTL_MS } from "../../src/core/limits.js";
import type {
  Clock, FailureObservation, HostActivityReader, HostApi, ListedThread, ThreadMessagesView, ThreadResultView, ThreadStatus,
} from "../../src/core/ports.js";
import { watchGaps } from "../../src/backend/gap.js";
import type { Gap } from "../../src/backend/gap.js";
import { Monitor } from "../../src/backend/monitor.js";
import type { WatchedTurn } from "../../src/backend/monitor.js";
import { ReadPriority, Scheduler } from "../../src/backend/scheduler.js";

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

function row(threadId: string, fields: Partial<ListedThread> = {}): ListedThread {
  return {
    threadId, status: "running", harnessId: "test-harness", deepLink: "example",
    updatedAt: new Date(NOW).toISOString(), ...fields,
  };
}

function view(threadId: string, status: ThreadStatus, turnId = "turn-one", fields: Partial<ThreadResultView> = {}): ThreadResultView {
  return {
    threadId, harnessId: "test-harness", status,
    turn: { status, turnId },
    result: { availability: "unavailable", message: "synthetic failure" },
    progress: [], pendingQuestions: [], ...fields,
  };
}

function harness(initialRows: ListedThread[] = []) {
  const state = { rows: initialRows, generation: "host-one", batons: [] as WatchedTurn[] };
  const views = new Map<string, ThreadResultView>();
  const messages = new Map<string, ThreadMessagesView>();
  const handled = new Set<string>();
  const log = vi.fn();
  const onWaiting = vi.fn();
  const report = vi.fn<(observation: FailureObservation) => void | Promise<void>>();
  const scheduler = new Scheduler(clock);
  const api = {
    getConnection: vi.fn<HostApi["getConnection"]>(async () => ({
      health: "ok", host: { hostGeneration: state.generation, pid: 1, startedAt: "2026-01-01T00:00:00Z" },
    })),
    listThreads: vi.fn<HostApi["listThreads"]>(async () => ({ threads: state.rows, nextCursor: null })),
    listChildren: vi.fn<HostApi["listChildren"]>(async () => ({ threads: [], nextCursor: null })),
    readThreadResult: vi.fn<HostApi["readThreadResult"]>(async (id) => views.get(id) ?? view(id, "running")),
    readThreadMessages: vi.fn<HostApi["readThreadMessages"]>(async (id) => {
      const configured = messages.get(id);
      if (configured) return configured;
      const current = views.get(id) ?? view(id, "running");
      return { ...current, totalTurns: current.turn ? 1 : 0, from: current.turn ? 1 : null, to: current.turn ? 1 : null, turns: [] };
    }),
  };
  const activity = { read: vi.fn<HostActivityReader["read"]>(async () => ({ sessions: [], notifications: [] })) };
  const exclude = vi.fn((_thread: { threadId: string; cwd?: string }) => false);
  const monitor = new Monitor({
    api, activity, clock, scheduler, log, currentBatons: () => state.batons, onWaiting,
    isExcluded: exclude,
    sink: { reportFailure: report, isHandled: (threadId, turnId) => handled.has(`${threadId}:${turnId}`) },
  });
  return { state, views, messages, handled, report, log, api, activity, monitor, scheduler, exclude, onWaiting };
}

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

describe("ordinary monitor", () => {
  it("keeps gap detection and targeted reads moving while both catalog scans keep failing (I14)", async () => {
    const h = harness([row("active")]);
    let recentCalls = 0;
    h.api.listThreads.mockImplementation(async (query) => {
      if (query?.limit === 50 && ++recentCalls === 1) return { threads: h.state.rows, nextCursor: null };
      throw new Error("synthetic catalog error");
    });
    h.api.readThreadResult.mockImplementation(async (id) => {
      await new Promise<void>((resolve) => clock.setTimeout(resolve, 500));
      return view(id, "running");
    });
    const gaps: Gap[] = [];
    const targeted = vi.fn(async () => "current baton");
    const stopGaps = watchGaps(clock, (gap) => {
      gaps.push(gap);
      h.monitor.noteGap(gap);
      void h.scheduler.read(ReadPriority.Relay, targeted);
    });
    h.monitor.start();
    await advance(ROUND + 1_000);
    expect(h.api.readThreadResult).toHaveBeenCalledTimes(2);
    expect(h.monitor.snapshot().lastSweepAt).toBe(0);
    const previous = Date.now();
    vi.setSystemTime(previous + 120_000);
    await advance(5_000);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.to - gaps[0]!.from).toBeGreaterThan(60_000);
    expect(h.monitor.snapshot().lastGap).toEqual(gaps[0]);
    expect(targeted).toHaveBeenCalledTimes(1);
    await advance(2 * ROUND);
    expect(h.api.readThreadResult.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(recentCalls).toBeGreaterThan(2);
    expect(h.monitor.snapshot().lastSweepAt).toBe(0);
    h.monitor.stop();
    stopGaps();
  });

  it("replays each unclaimed failure every round, stops on claim and expires at 30 minutes (I15)", async () => {
    const h = harness([row("claimed"), row("unclaimed", {
      cwd: "/example/work", title: "list title", createdAt: new Date(NOW - 1_000).toISOString(),
    })]);
    h.monitor.start();
    await advance(5);
    h.state.rows = [];
    h.views.set("claimed", view("claimed", "failed"));
    const failure = view("unclaimed", "failed", "turn-one", {
      title: "title when failed",
      progress: [
        { id: "old-turn", turnId: "another-turn", text: "ignore this text" },
        { id: "progress", turnId: "turn-one", text: "capture this text" },
      ],
    });
    h.views.set("unclaimed", failure);
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(2);
    const captured = h.report.mock.calls.map(([event]) => event).find((event) => event.evidence.threadId === "unclaimed")!;
    expect(captured).toMatchObject({
      source: "ordinary", cwd: "/example/work", title: "title when failed", topLevel: true,
      createdAt: NOW - 1_000, running: { turnId: "turn-one", hostGeneration: "host-one" },
      evidence: { turnStatus: "failed", hostGeneration: "host-one", message: "synthetic failure" },
      progress: [{ id: "progress", text: "capture this text" }],
    });
    failure.progress[1]!.text = "later edit";
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(4);
    expect(h.report.mock.calls.filter(([event]) => event.evidence.threadId === "unclaimed").map(([event]) => event))
      .toEqual([captured, captured]);
    expect(captured.progress[0]!.text).toBe("capture this text");
    h.handled.add("claimed:turn-one");
    const onlyUnclaimed = () => h.report.mock.calls.filter(([event]) => event.evidence.threadId === "unclaimed");
    await advance(captured.observedAt + 30 * 60_000 - Date.now() - 1);
    expect(onlyUnclaimed().length).toBeGreaterThan(2);
    const count = onlyUnclaimed().length;
    await advance(2 * ROUND);
    expect(onlyUnclaimed()).toHaveLength(count);
    expect(h.report.mock.calls.filter(([event]) => event.evidence.threadId === "claimed")).toHaveLength(2);
    expect(h.log).toHaveBeenCalledWith({ taskName: "pendingFailureExpired", threadPrefix: "unclaime" });
    expect(h.log).toHaveBeenCalledTimes(1);
    h.monitor.stop();
  });

  it("ignores historical, changed-turn, and single-status failures", async () => {
    const h = harness([row("historic"), row("changed"), row("mixed"), row("stopped")]);
    h.views.set("historic", view("historic", "failed"));
    h.monitor.start();
    await advance(5);
    h.state.rows = [];
    h.views.set("changed", view("changed", "failed", "turn-two"));
    h.views.set("mixed", view("mixed", "running", "turn-one", { turn: { status: "failed", turnId: "turn-one" } }));
    h.views.set("stopped", view("stopped", "interrupted"));
    await advance(ROUND);
    expect(h.report).not.toHaveBeenCalled();
    expect(h.monitor.snapshot().threads.map(({ threadId }) => threadId)).toEqual(["mixed"]);
    h.views.set("mixed", view("mixed", "failed"));
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report.mock.calls[0]![0].evidence.threadId).toBe("mixed");
    h.monitor.stop();
  });

  it("drops first-seen timestamps for completed history across full catalog sweeps", async () => {
    const h = harness();
    const rediscovered: string[] = [];
    let previousSweep = 0;
    h.monitor.start();
    for (let sweep = 0; sweep < 3; sweep++) {
      h.state.rows = Array.from({ length: 100 }, (_, index) => row(`history-${sweep}-${index}`, { status: "completed" }));
      rediscovered.push(h.state.rows[0]!.threadId);
      await advance(sweep === 0 ? 5 : CATALOG_SWEEP_INTERVAL_MS);
      const { lastSweepAt, count } = h.monitor.snapshot();
      expect(lastSweepAt).toBeGreaterThan(previousSweep);
      expect(count).toBe(0);
      previousSweep = lastSweepAt;
    }
    expect(h.api.readThreadResult).not.toHaveBeenCalled();

    h.state.rows = rediscovered.map((id) => row(id));
    await advance(ROUND);
    const enrollmentAt = h.monitor.snapshot().lastScanAt;
    expect(h.monitor.snapshot().count).toBe(rediscovered.length);
    for (const id of rediscovered) h.views.set(id, view(id, "failed"));
    h.state.rows = [];
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(rediscovered.length);
    for (const [observed] of h.report.mock.calls) {
      expect(observed).toMatchObject({ source: "ordinary", firstSeenAt: enrollmentAt });
      expect(observed).not.toHaveProperty("createdAt");
    }
    h.monitor.stop();
  });

  it("keeps a pending failure's discovery time until expiry and gives re-enrolled threads a new time", async () => {
    const h = harness([row("completed"), row("failed")]);
    h.monitor.start();
    await advance(5);
    const enrollmentAt = h.monitor.snapshot().lastScanAt;
    h.state.rows = [];
    h.views.set("completed", view("completed", "completed"));
    h.views.set("failed", view("failed", "failed"));
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ firstSeenAt: enrollmentAt }));
    expect(h.monitor.snapshot().count).toBe(0);
    await advance(PENDING_FAILURE_TTL_MS + ROUND);
    expect(h.report.mock.calls.every(([event]) => event.source === "ordinary" && event.firstSeenAt === enrollmentAt)).toBe(true);
    expect(h.log).toHaveBeenCalledWith({ taskName: "pendingFailureExpired", threadPrefix: "failed" });
    h.report.mockClear();

    h.state.rows = [row("completed"), row("failed")];
    for (const { threadId: id } of h.state.rows) h.views.set(id, view(id, "running", "second-turn"));
    await advance(ROUND);
    const newEnrollmentAt = h.monitor.snapshot().lastScanAt;
    expect(newEnrollmentAt).toBeGreaterThan(enrollmentAt);
    for (const { threadId: id } of h.state.rows) h.views.set(id, view(id, "failed", "second-turn"));
    h.state.rows = [];
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(2);
    for (const [event] of h.report.mock.calls) {
      expect(event).toMatchObject({ firstSeenAt: newEnrollmentAt, evidence: { turnId: "second-turn" } });
    }
    h.monitor.stop();
  });

  it("discards in-flight old-host results and requires new running evidence after a generation change", async () => {
    const h = harness([row("active")]);
    h.monitor.start();
    await advance(5);
    let finishRead: ((result: ThreadResultView) => void) | undefined;
    h.api.readThreadResult.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    await advance(ROUND);
    expect(finishRead).toBeDefined();
    h.state.generation = "host-two";
    h.views.set("active", view("active", "failed"));
    finishRead!(view("active", "failed"));
    await advance(5);
    expect(h.report).not.toHaveBeenCalled();
    expect(h.monitor.snapshot().count).toBe(0);
    h.views.set("active", view("active", "running", "new-turn"));
    await advance(ROUND);
    expect(h.monitor.hasRunningThreads()).toBe(true);
    h.state.rows = [];
    h.views.set("active", view("active", "failed", "new-turn"));
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report.mock.calls[0]![0].evidence.hostGeneration).toBe("host-two");
    h.monitor.stop();
  });

  it("stops an unreadable thread after ten minutes without re-enrolling from the same listing", async () => {
    const h = harness([row("lost")]);
    h.api.readThreadResult.mockRejectedValue(new Error("synthetic read error"));
    h.monitor.start();
    await advance(10 * 60_000 - 1);
    expect(h.monitor.snapshot().count).toBe(1);
    await advance(ROUND + 5);
    expect(h.monitor.snapshot().count).toBe(0);
    const calls = h.api.readThreadResult.mock.calls.length;
    await advance(2 * ROUND);
    expect(h.api.readThreadResult).toHaveBeenCalledTimes(calls);
    h.state.rows = [row("lost", { updatedAt: new Date(Date.now()).toISOString() })];
    h.api.readThreadResult.mockResolvedValue(view("lost", "running", "fresh-turn"));
    await advance(ROUND);
    expect(h.monitor.hasRunningThreads()).toBe(true);
    h.monitor.stop();
  });

  it("ages ordinary observations during a same-generation connection outage", async () => {
    const h = harness([row("active")]);
    h.monitor.start();
    await advance(5);
    expect(h.monitor.hasRunningThreads()).toBe(true);
    const connection = h.api.getConnection.getMockImplementation()!;
    h.api.getConnection.mockResolvedValue({ health: "hostUnreachable" });
    await advance(10 * 60_000 + 2 * ROUND);
    expect(h.monitor.snapshot().count).toBe(0);
    h.api.getConnection.mockImplementation(connection);
    h.state.rows = [row("active", { updatedAt: new Date(Date.now()).toISOString() })];
    h.views.set("active", view("active", "failed"));
    await advance(30_000);
    expect(h.report).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("I20 spends at most twenty priority-three result reads across pages, including unchanged turns", async () => {
    const known = Array.from({ length: 19 }, (_, i) => row(`known-${i}`));
    const h = harness(known);
    h.monitor.start();
    await advance(5);
    for (const { threadId } of known) h.views.set(threadId, view(threadId, "completed"));
    await advance(ROUND);
    const updatedAt = new Date(Date.now()).toISOString();
    const stopped = known.map(r => ({ ...r, status: "completed" as const, updatedAt }));
    const fresh = ["fresh", "over-budget"].map(id => row(id, { status: "completed", createdAt: updatedAt, updatedAt }));
    const rows = [...stopped, ...fresh];
    for (const r of rows) h.views.set(r.threadId, view(r.threadId, "failed"));
    h.api.listThreads.mockImplementation(async query => {
      if (query?.sort !== "updated-desc") return { threads: [], nextCursor: null };
      return query.cursor ? { threads: rows.slice(10), nextCursor: null } : { threads: rows.slice(0, 11), nextCursor: "more" };
    });
    const scheduled = vi.spyOn(h.scheduler, "read");
    h.api.readThreadResult.mockClear();
    await advance(ROUND);
    expect(h.api.readThreadResult.mock.calls.map(([id]) => id)).toEqual([...known.map(r => r.threadId), "fresh"]);
    expect(scheduled.mock.calls.every(([priority]) => priority === ReadPriority.Recent)).toBe(true);
    expect(h.report.mock.calls.map(([obs]) => obs.evidence.threadId)).toEqual(["fresh"]);
    h.api.readThreadResult.mockClear();
    await advance(ROUND);
    expect(h.api.readThreadResult).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("I20 remembers a baseline terminal read without claiming it and catches only the next failed turn", async () => {
    const h = harness([row("old")]);
    h.views.set("old", view("old", "failed"));
    h.monitor.start();
    await advance(5);
    expect(h.report).not.toHaveBeenCalled();
    h.state.rows = [row("old", { status: "completed", updatedAt: new Date(Date.now()).toISOString() })];
    h.views.set("old", view("old", "failed", "next"));
    await advance(ROUND);
    expect(h.report.mock.calls.map(([event]) => event.evidence.turnId)).toEqual(["next"]);
    h.monitor.stop();
  });

  it("I20 never carries prior turn IDs or a creation baseline into a new host generation", async () => {
    const h = harness([row("known")]);
    h.monitor.start();
    await advance(ROUND / 2);
    const updatedAt = new Date(Date.now()).toISOString();
    h.state.rows = [row("known", { status: "completed", updatedAt, createdAt: updatedAt })];
    h.views.set("known", view("known", "failed", "different"));
    h.state.generation = "host-two";
    await advance(2 * ROUND);
    expect(h.report).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("keeps recent pagination at tied boundaries, caps it at ten pages, and does not advance after error", async () => {
    const h = harness();
    let phase = 0;
    h.api.listThreads.mockImplementation(async (query) => {
      if (query?.limit !== 50) return { threads: [], nextCursor: null };
      if (phase === 0) return { threads: [row("initial", { status: "completed" })], nextCursor: "unused" };
      const pageNumber = query.cursor ? Number(query.cursor) : 1;
      if (phase === 1 && pageNumber === 3) throw new Error("synthetic page failure");
      return {
        threads: [row("tied", {
          status: "completed",
          updatedAt: new Date(phase === 1 ? NOW + 100_000 : NOW).toISOString(),
        })],
        nextCursor: String(pageNumber + 1),
      };
    });
    h.monitor.start();
    await advance(5);
    const lastScanAt = h.monitor.snapshot().lastScanAt;
    const recent = () => h.api.listThreads.mock.calls.filter(([query]) => query?.limit === 50);
    expect(recent()).toHaveLength(1);
    phase = 1;
    await advance(ROUND);
    expect(h.monitor.snapshot().lastScanAt).toBe(lastScanAt);
    expect(recent()).toHaveLength(4);
    phase = 2;
    await advance(5_000);
    expect(recent()).toHaveLength(14);
    expect(h.monitor.snapshot().lastScanAt).toBeGreaterThan(lastScanAt);
    h.monitor.stop();
  });

  it("discovers later catalog pages, honors exclusions, and caps the candidate set", async () => {
    const h = harness();
    h.exclude.mockImplementation(({ cwd }) => cwd === "/example/excluded");
    h.api.listThreads.mockImplementation(async (query) => {
      if (query?.limit === 50) return { threads: [], nextCursor: null };
      const offset = Number(query?.cursor ?? "0");
      return {
        threads: Array.from({ length: offset === 200 ? 2 : 100 }, (_, index) => {
          const id = offset + index;
          return row(`candidate-${id}`, id === 0 ? { cwd: "/example/excluded" } : {});
        }),
        nextCursor: offset === 200 ? null : String(offset + 100),
      };
    });
    h.monitor.start();
    await advance(5);
    expect(h.monitor.snapshot()).toMatchObject({ count: 200, atCapacity: true });
    expect(h.api.readThreadResult).not.toHaveBeenCalledWith("candidate-0");
    expect(h.api.readThreadResult).toHaveBeenCalledWith("candidate-200");
    expect(h.api.readThreadResult).not.toHaveBeenCalledWith("candidate-201");
    h.monitor.stop();
  });

  it("counts parent absence only on complete sweeps in one generation and clears it on a fresh sighting", async () => {
    const parent = row("parent", { status: "completed" });
    const h = harness([parent]);
    h.monitor.start();
    await advance(5);
    h.state.rows = [];
    let failLastPage = true;
    h.api.listThreads.mockImplementation(async (query) => {
      if (query?.sort === "created-desc" && failLastPage) {
        if (query.cursor) throw new Error("Directory page unavailable");
        return { threads: [], nextCursor: "more" };
      }
      return { threads: h.state.rows, nextCursor: null };
    });
    await advance(CATALOG_SWEEP_INTERVAL_MS);
    expect(h.monitor.absentFromSweeps("parent", h.state.generation)).toBe(false);
    failLastPage = false;
    await advance(5_000);
    expect(h.monitor.absentFromSweeps("parent", h.state.generation)).toBe(false);
    await advance(CATALOG_SWEEP_INTERVAL_MS);
    expect(h.monitor.absentFromSweeps("parent", h.state.generation)).toBe(true);
    h.state.rows = [parent];
    await advance(ROUND);
    expect(h.monitor.absentFromSweeps("parent", h.state.generation)).toBe(false);
    h.state.rows = [];
    h.state.generation = "host-two";
    await advance(ROUND);
    expect(h.monitor.absentFromSweeps("parent", h.state.generation)).toBe(false);
    h.monitor.stop();
  });

  it("returns unknown for a failed fresh parent recheck even when a previous sweep completed", async () => {
    const h = harness([row("parent", { status: "completed" }), row("child")]);
    h.monitor.start();
    await advance(5);
    expect(h.monitor.snapshot().lastSweepAt).toBeGreaterThan(0);
    expect(h.monitor.snapshot().threads[0]?.topLevel).toBe(true);
    h.api.listChildren.mockRejectedValueOnce(new Error("synthetic parent read error"));
    expect(await h.monitor.recheckParents("child")).toBe("unknown");
    h.api.listChildren.mockImplementation(async (id) => ({ threads: id === "parent" ? [row("child")] : [], nextCursor: null }));
    const catalogCalls = h.api.listThreads.mock.calls.length;
    expect(await Promise.all([h.monitor.recheckParents("child"), h.monitor.recheckParents("parent")])).toEqual([false, true]);
    expect(h.api.listThreads).toHaveBeenCalledTimes(catalogCalls + 1);
    h.monitor.stop();
  });

  it("reads known parent status without scanning and joins background checks when unknown", async () => {
    const h = harness([row("parent", { status: "completed" }), row("child", { status: "completed" })]);
    let releaseChildren!: () => void;
    const gate = new Promise<void>((resolve) => { releaseChildren = resolve; });
    h.api.listChildren.mockImplementation(async (id) => {
      await gate;
      return { threads: id === "parent" ? [row("child", { status: "completed" })] : [], nextCursor: null };
    });
    h.monitor.setEnabled(false);
    h.monitor.start();
    await advance(5);
    expect(h.monitor.knownTopLevel("parent")).toBe("unknown");

    h.monitor.setEnabled(true);
    expect(h.monitor.knownTopLevel("parent", "host-one")).toBe("unknown");

    const pendingParent = h.monitor.resolveTopLevel("parent", "host-one");
    const pendingChild = h.monitor.resolveTopLevel("child", "host-one");
    await advance(5);
    releaseChildren();
    expect(await Promise.all([pendingParent, pendingChild])).toEqual([true, false]);

    const listCalls = h.api.listThreads.mock.calls.length;
    const childCalls = h.api.listChildren.mock.calls.length;
    expect(h.monitor.knownTopLevel("parent", "host-one")).toBe(true);
    expect(h.monitor.knownTopLevel("child", "host-one")).toBe(false);
    expect(h.monitor.knownTopLevel("parent", "other-generation")).toBe("unknown");
    expect(await h.monitor.resolveTopLevel("parent", "host-one")).toBe(true);
    expect(await h.monitor.resolveTopLevel("child", "host-one")).toBe(false);
    expect(h.api.listThreads).toHaveBeenCalledTimes(listCalls);
    expect(h.api.listChildren).toHaveBeenCalledTimes(childCalls);
    h.monitor.stop();
  });

  it("uses activity to prioritize a confirmed candidate and emits waiting once for the current baton", async () => {
    const h = harness([row("other"), row("hinted")]);
    h.state.batons = [{ threadId: "baton", turnId: "baton-turn" }];
    h.activity.read.mockResolvedValue({
      sessions: [{ threadId: "hinted", state: "failed" }],
      notifications: [{ threadId: "baton", kind: "approval" }],
    });
    h.monitor.start();
    await advance(5);
    h.monitor.observeBatonResult(h.state.batons[0]!, view("baton", "running", "baton-turn"));
    h.state.rows = [];
    h.api.readThreadResult.mockClear();
    await advance(ROUND);
    expect(h.api.readThreadResult.mock.calls).toEqual([["hinted"], ["other"]]);
    expect(h.report).not.toHaveBeenCalled();
    await advance(9 * 60_000 + 40_000);
    expect(h.onWaiting).not.toHaveBeenCalled();
    await advance(ROUND);
    expect(h.onWaiting).toHaveBeenCalledWith(h.state.batons[0]);
    await advance(2 * ROUND);
    expect(h.onWaiting).toHaveBeenCalledTimes(1);
    h.monitor.stop();
  });

  it("keeps same-turn question tracking for current batons when ordinary watching is disabled", async () => {
    const h = harness([row("ordinary")]);
    h.state.batons = [{ threadId: "baton", turnId: "baton-turn" }];
    h.monitor.setEnabled(false);
    h.monitor.start();
    await advance(5);
    const question = { interactionId: "q", kind: "requestUserInput" as const, request: {} };
    h.monitor.observeBatonResult(h.state.batons[0]!, view("baton", "running", "baton-turn", {
      pendingQuestions: [{ ...question, turnId: "unrelated-turn" }],
    }));
    await advance(11 * 60_000);
    expect(h.onWaiting).not.toHaveBeenCalled();
    expect(h.api.listThreads).not.toHaveBeenCalled();
    h.monitor.observeBatonResult(h.state.batons[0]!, view("baton", "running", "baton-turn", {
      pendingQuestions: [{ ...question, turnId: "baton-turn" }],
    }));
    await advance(11 * 60_000);
    expect(h.onWaiting).toHaveBeenCalledExactlyOnceWith(h.state.batons[0]);
    expect(h.api.readThreadResult).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("bounds retained failures and keeps the newest UTF-8 progress after sink rejection", async () => {
    const rows = Array.from({ length: 200 }, (_, index) => row(`pending-${index}`));
    const h = harness(rows);
    h.api.listThreads.mockImplementation(async (query) => {
      const offset = Number(query?.cursor ?? "0");
      const limit = query?.limit ?? 50;
      return {
        threads: h.state.rows.slice(offset, offset + limit),
        nextCursor: offset + limit < h.state.rows.length ? String(offset + limit) : null,
      };
    });
    h.monitor.start();
    await advance(5);
    for (const { threadId } of rows) h.views.set(threadId, view(threadId, "failed"));
    h.state.rows = [];
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(200);
    h.state.rows = [row("new")];
    await advance(ROUND);
    const oversized = "a" + "中".repeat(22_000);
    const newer = view("new", "failed", "turn-one", { progress: [{ id: "last", turnId: "turn-one", text: oversized }] });
    h.views.set("new", newer);
    h.state.rows = [];
    h.report.mockImplementation((event) => {
      if (event.evidence.threadId === "new") return Promise.reject(new Error("synthetic delivery failure"));
    });
    await advance(ROUND);
    expect(h.report.mock.lastCall?.[0].evidence.threadId).toBe("new");
    const retained = h.report.mock.lastCall?.[0].progress[0]?.text;
    expect(Buffer.byteLength(retained!)).toBe(63_999);
    expect(retained).toMatch(/^中+$/u);
    h.report.mockClear();
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(200);
    expect(h.report.mock.calls.some(([event]) => event.evidence.threadId === "pending-0")).toBe(false);
    expect(h.report.mock.calls.some(([event]) => event.evidence.threadId === "new")).toBe(true);
    h.monitor.stop();
  });

  it("discards unclaimed pending ordinary failures when the host generation changes (§9.5)", async () => {
    const h = harness([row("old-fail")]);
    h.monitor.start();
    await advance(5);
    h.state.rows = [];
    h.views.set("old-fail", view("old-fail", "failed"));
    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report.mock.calls[0]![0].evidence.hostGeneration).toBe("host-one");
    h.report.mockClear();

    h.state.generation = "host-two";
    await advance(3 * ROUND);
    expect(h.report).not.toHaveBeenCalled();
    h.monitor.stop();
  });

  it("reports Antigravity completed turns matching rule 0, skips normal replies, and does no extra read for other harnesses", async () => {
    const agyQuota = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 42m31s.";
    const h = harness([
      row("agy-quota-result", { harnessId: "antigravity" }),
      row("agy-quota-messages", { harnessId: "antigravity" }),
      row("agy-normal", { harnessId: "antigravity" }),
      row("codex-completed", { harnessId: "codex" }),
      row("claude-completed", { harnessId: "claude-code" }),
    ]);
    h.views.set("agy-quota-result", view("agy-quota-result", "running", "turn-1", { harnessId: "antigravity" }));
    h.views.set("agy-quota-messages", view("agy-quota-messages", "running", "turn-1", { harnessId: "antigravity" }));
    h.views.set("agy-normal", view("agy-normal", "running", "turn-1", { harnessId: "antigravity" }));
    h.views.set("codex-completed", view("codex-completed", "running", "turn-1", { harnessId: "codex" }));
    h.views.set("claude-completed", view("claude-completed", "running", "turn-1", { harnessId: "claude-code" }));
    h.monitor.start();
    await advance(5);

    h.state.rows = [];
    h.views.set("agy-quota-result", view("agy-quota-result", "completed", "turn-1", {
      harnessId: "antigravity",
      result: { availability: "available", text: agyQuota },
      progress: [{ id: "p1", turnId: "turn-1", text: "progress before quota" }],
    }));
    const unavailableAgy = view("agy-quota-messages", "completed", "turn-1", {
      harnessId: "antigravity",
      result: { availability: "unavailable" },
    });
    h.views.set("agy-quota-messages", unavailableAgy);
    h.messages.set("agy-quota-messages", {
      ...unavailableAgy,
      totalTurns: 1, from: 1, to: 1,
      turns: [{
        turnId: "turn-1", turnNumber: 1, status: "completed",
        messages: [
          { id: "u1", role: "user", text: "do work" },
          { id: "a1", role: "agent", phase: "final", text: agyQuota },
        ],
      }],
    });
    h.views.set("agy-normal", view("agy-normal", "completed", "turn-1", {
      harnessId: "antigravity",
      result: { availability: "available", text: "Everything is complete." },
    }));
    h.views.set("codex-completed", view("codex-completed", "completed", "turn-1", {
      harnessId: "codex",
      result: { availability: "unavailable" },
    }));
    h.views.set("claude-completed", view("claude-completed", "completed", "turn-1", {
      harnessId: "claude-code",
      result: { availability: "available", text: agyQuota },
    }));

    await advance(ROUND);
    expect(h.report).toHaveBeenCalledTimes(2);
    const reportedIds = h.report.mock.calls.map(([obs]) => obs.evidence.threadId).sort();
    expect(reportedIds).toEqual(["agy-quota-messages", "agy-quota-result"]);
    const fromResult = h.report.mock.calls.map(([obs]) => obs).find((obs) => obs.evidence.threadId === "agy-quota-result")!;
    expect(fromResult).toMatchObject({
      source: "ordinary",
      running: { threadId: "agy-quota-result", turnId: "turn-1", hostGeneration: "host-one" },
      evidence: {
        threadId: "agy-quota-result",
        turnId: "turn-1",
        harnessId: "antigravity",
        turnStatus: "completed",
        message: agyQuota,
      },
      progress: [{ id: "p1", text: "progress before quota" }],
    });
    // Only the antigravity thread whose view:result lacked text triggered readThreadMessages.
    expect(h.api.readThreadMessages.mock.calls.map(([id]) => id)).toEqual(["agy-quota-messages"]);

    // Unclaimed rule-0 failures are replayed like ordinary failures until handled.
    h.handled.add("agy-quota-result:turn-1");
    await advance(ROUND);
    expect(h.report.mock.calls.filter(([obs]) => obs.evidence.threadId === "agy-quota-result")).toHaveLength(1);
    expect(h.report.mock.calls.filter(([obs]) => obs.evidence.threadId === "agy-quota-messages")).toHaveLength(2);
    h.monitor.stop();
  });

  it("ignores historic Antigravity completed 429 turns without prior running evidence", async () => {
    const agyQuota = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 42m31s.";
    const h = harness([row("historic-agy", { harnessId: "antigravity" })]);
    h.views.set("historic-agy", view("historic-agy", "completed", "turn-1", {
      harnessId: "antigravity",
      result: { availability: "unavailable" },
    }));
    h.messages.set("historic-agy", {
      ...h.views.get("historic-agy")!,
      totalTurns: 1, from: 1, to: 1,
      turns: [{
        turnId: "turn-1", turnNumber: 1, status: "completed",
        messages: [{ id: "a1", role: "agent", phase: "final", text: agyQuota }],
      }],
    });
    h.monitor.start();
    await advance(ROUND);
    expect(h.report).not.toHaveBeenCalled();
    expect(h.api.readThreadMessages).not.toHaveBeenCalled();
    h.monitor.stop();
  });
});

// ---- W9 round 4 (§6.11): the hand-over read lands in the current host run's relation table ----
describe("merging the hand-over read", () => {
  it("puts the children in the table of the current host run, and drops a result read under another run", async () => {
    const h = harness([row("parent", { status: "completed" })]);
    h.monitor.start();
    await advance(ROUND);
    expect(h.monitor.childrenOf(["parent"])).toEqual([]);
    const late = row("late", { status: "completed", title: "Late child" });

    h.monitor.mergeChildren("parent", [late], "another-host-run");
    expect(h.monitor.childrenOf(["parent"])).toEqual([]);
    h.monitor.mergeChildren("parent", [late], "host-one");
    expect(h.monitor.childrenOf(["parent"])).toEqual([{ threadId: "late", harnessId: "test-harness", state: "idle", title: "Late child" }]);
    expect(h.monitor.parentOf("late", "host-one")).toBe("parent");

    // A new host run starts a new baseline: the relation goes with the old one, and a late result for it is dropped.
    h.state.generation = "host-two";
    await advance(ROUND);
    expect(h.monitor.childrenOf(["parent"])).toEqual([]);
    h.monitor.mergeChildren("parent", [late], "host-one");
    expect(h.monitor.childrenOf(["parent"])).toEqual([]);
    h.monitor.stop();
  });

  it("ignores a result before the monitor has a baseline", () => {
    const h = harness();
    h.monitor.mergeChildren("parent", [row("late", { status: "completed" })], "host-one");
    expect(h.monitor.childrenOf(["parent"])).toEqual([]);
  });
});
