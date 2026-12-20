import { describe, expect, it, vi } from "vitest";
import { ChildWatch } from "../../src/backend/child-watch.js";
import { CHILD_WATCH_TIMEOUT_MS, MAX_CHILD_WATCHES } from "../../src/core/limits.js";
import type { Attempt, Baton, RelayRun } from "../../src/core/model.js";
import type { PackageChild } from "../../src/core/package.js";
import type { ThreadWatchState } from "../../src/core/ports.js";

// W10 (§6.11): the unit under test is the trigger and the calls. Which children there are comes from a stub, and the
// relay's own wiring is covered by test/integration/w10-child-watch.test.ts.
const DAY_MS = 24 * 60 * 60 * 1_000;
const baton = (threadId: string): Baton => ({
  threadId, attemptN: null, harnessId: "codex", pool: "codex", watchedTurnId: `turn-${threadId}`, startedAt: 0,
});
const attempt = (n: number, patch: Partial<Attempt> = {}): Attempt => ({
  n, stepId: "next", harnessId: "claude-code", pool: "claude-code", poolVersionSeen: 0, packageHash: "hash",
  requestId: `rb-run-${n}`, hostGeneration: "generation", outcome: "accepted", ...patch,
});
function run(batons: Baton[], patch: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run", origin: { threadId: "origin", title: "Origin", harnessId: "codex", failedTurnId: "turn-origin" },
    cwd: "/workspace", cwdReal: "/workspace", cwdId: { dev: 1, ino: 1 },
    chain: { id: "chain", name: "Chain", whenExhausted: "wait", steps: [{ id: "next", harnessId: "claude-code", enabled: true }] },
    maxHops: 6, batons, attempts: [], cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
    state: "running", stateSince: 0, createdAt: 0, updatedAt: 0, ...patch,
  };
}
const kid = (id: string, state: PackageChild["state"] = "running"): PackageChild => ({ threadId: id, harnessId: "codex", state });
const group = { roomId: "room", memberId: "member", roomTitle: "Room", displayName: "Member" };
type ChildrenOf = (threadIds: readonly string[], except: ReadonlySet<string>) => readonly PackageChild[];

function setup(children: readonly PackageChild[] | ChildrenOf = []) {
  const state = { operational: true };
  const watchThread = vi.fn<(threadId: string, notifyThreadId: string, timeoutMs: number) => Promise<ThreadWatchState>>(
    async () => "watching",
  );
  const log = vi.fn();
  const childrenOf = vi.fn<ChildrenOf>(typeof children === "function" ? children : () => children);
  const watch = new ChildWatch({ api: { watchThread }, operational: () => state.operational, childrenOf, log });
  const calls = () => watchThread.mock.calls;
  return { state, watchThread, log, childrenOf, watch, calls };
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe("W10 who is subscribed to what, once a run has gained a baton", () => {
  it("subscribes the new baton to the children that are running or waiting, for 24 hours, in the order of the list", async () => {
    const t = setup([kid("a"), kid("b", "idle"), kid("c", "waiting"), kid("d", "idle"), kid("e")]);
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(3));
    expect(t.calls()).toEqual([["a", "first", DAY_MS], ["c", "first", DAY_MS], ["e", "first", DAY_MS]]);
    expect(CHILD_WATCH_TIMEOUT_MS).toBe(DAY_MS);
    expect(t.log).not.toHaveBeenCalled();
  });

  it("reads the list at the moment of the commit, with the origin and the earlier batons as owners and all the run's sessions left out", () => {
    const t = setup([kid("a")]);
    const before = run([baton("origin"), baton("first")]);
    const after = run([baton("origin"), baton("first"), baton("second")], { attempts: [attempt(1, { threadId: "first" }), attempt(2, { threadId: "second" })] });
    t.watch.committed([before], [after]);
    // Synchronously: a later table must not be able to change what this hand-over subscribes to.
    expect(t.childrenOf).toHaveBeenCalledTimes(1);
    const [owners, except] = t.childrenOf.mock.calls[0]!;
    expect(owners).toEqual(["origin", "first"]);
    expect([...except].sort()).toEqual(["first", "origin", "second"]);
  });

  it(`takes at most ${MAX_CHILD_WATCHES}, the first ones of the list, whatever the list holds`, async () => {
    const crowded = Array.from({ length: MAX_CHILD_WATCHES + 5 }, (_, index) => kid(`kid-${index + 1}`));
    const t = setup(crowded);
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(MAX_CHILD_WATCHES));
    await settle();
    expect(t.calls().map(([id]) => id)).toEqual(crowded.slice(0, MAX_CHILD_WATCHES).map(({ threadId }) => threadId));
  });

  it("names a child once, even when the list names it twice", async () => {
    const t = setup([kid("a"), kid("b"), kid("a")]);
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(2));
    await settle();
    expect(t.calls().map(([id]) => id)).toEqual(["a", "b"]);
  });

  it.each([
    ["only idle children", [kid("a", "idle"), kid("b", "idle")]],
    ["no children", []],
  ])("makes no call with %s", async (_name, list) => {
    const t = setup(list);
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await settle();
    expect(t.childrenOf).toHaveBeenCalledTimes(1);
    expect(t.watchThread).not.toHaveBeenCalled();
  });

  it("acts only on a baton gained between two commits: a run that is new in the commit, or has not gained one, gets nothing", async () => {
    const t = setup([kid("a")]);
    const one = run([baton("origin")]);
    const two = run([baton("origin"), baton("first")]);
    t.watch.committed([], [two]);
    t.watch.committed([two], [two]);
    t.watch.committed([two], [{ ...two, state: "done" }]);
    t.watch.committed([one], [run([baton("origin")], { state: "waitingReset" })]);
    // The run left the state, and another one is new. Neither is a hand-over.
    t.watch.committed([two], []);
    t.watch.committed([two], [run([baton("origin"), baton("first")], { id: "another" })]);
    await settle();
    expect(t.childrenOf).not.toHaveBeenCalled();
    expect(t.watchThread).not.toHaveBeenCalled();
  });

  it("subscribes nobody for a hand-over of a turn that the group delivered", async () => {
    const t = setup([kid("a")]);
    const delivered = { group: { ...group, redeliverFrom: 7 } };
    t.watch.committed([run([baton("origin")], delivered)], [run([baton("origin"), baton("seated")], delivered)]);
    await settle();
    expect(t.childrenOf).not.toHaveBeenCalled();
    expect(t.watchThread).not.toHaveBeenCalled();
  });

  it("W14 (D18): subscribes for a seat that followed a failure the group did not deliver, as for any relay", async () => {
    const t = setup([kid("a")]);
    t.watch.committed([run([baton("origin")], { group })], [run([baton("origin"), baton("seated")], { group })]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(1));
    expect(t.calls()).toEqual([["a", "seated", DAY_MS]]);
  });

  it("subscribes each baton gained in one commit on its own: the later one also watches what the earlier one was handed", async () => {
    const t = setup(() => [kid("a")]);
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first"), baton("second")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(2));
    expect(t.childrenOf.mock.calls.map(([owners]) => owners)).toEqual([["origin"], ["origin", "first"]]);
    expect(t.calls()).toEqual([["a", "first", DAY_MS], ["a", "second", DAY_MS]]);
  });

  it("skips a baton or a child whose thread id the host could not have given", async () => {
    const t = setup([kid("a:b"), kid("ok")]);
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(1));
    expect(t.calls()).toEqual([["ok", "first", DAY_MS]]);
    const bad = setup([kid("ok")]);
    bad.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("not valid")])]);
    await settle();
    expect(bad.watchThread).not.toHaveBeenCalled();
  });
});

describe("W10 a subscription that fails, and a backend that stops", () => {
  it("logs each failure with the task name alone, still tries the other children, and never tries one again", async () => {
    const t = setup([kid("a"), kid("b"), kid("c")]);
    t.watchThread.mockImplementation(async (id) => {
      if (id === "b") throw Object.assign(new Error("Private watch failure for b"), { code: "HTTP_ERROR", status: 500 });
      return "watching";
    });
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(3));
    await settle();
    expect(t.calls().map(([id]) => id)).toEqual(["a", "b", "c"]);
    expect(t.log.mock.calls).toEqual([[{ taskName: "childWatchFailed" }]]);
    expect(JSON.stringify(t.log.mock.calls)).not.toMatch(/Private|first|origin|HTTP_ERROR/);
  });

  it("takes alreadyTerminal and alreadyNeedsInput as answers, not failures, and does nothing more", async () => {
    const t = setup([kid("a"), kid("b"), kid("c")]);
    const answers: Record<string, ThreadWatchState> = { a: "alreadyTerminal", b: "alreadyNeedsInput", c: "watching" };
    t.watchThread.mockImplementation(async (id) => answers[id]!);
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(3));
    await settle();
    expect(t.calls()).toHaveLength(3);
    expect(t.log).not.toHaveBeenCalled();
  });

  it("does not let a log that throws, or a host call that throws at once, escape or stop the others", async () => {
    const t = setup([kid("a"), kid("b")]);
    t.log.mockImplementation(() => { throw new Error("log broke"); });
    t.watchThread.mockImplementationOnce(() => { throw new Error("thrown before any promise"); });
    expect(() => t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])])).not.toThrow();
    await vi.waitFor(() => expect(t.calls()).toHaveLength(2));
    expect(t.log).toHaveBeenCalledTimes(1);
  });

  it("stops calling the host once the backend is no longer operating", async () => {
    const t = setup([kid("a"), kid("b"), kid("c")]);
    t.watchThread.mockImplementation(async () => {
      t.state.operational = false;
      return "watching";
    });
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(1));
    await settle();
    expect(t.calls().map(([id]) => id)).toEqual(["a"]);
    expect(t.log).not.toHaveBeenCalled();
  });

  it("makes no call at all when the backend is not operating", async () => {
    const t = setup([kid("a")]);
    t.state.operational = false;
    t.watch.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await settle();
    expect(t.watchThread).not.toHaveBeenCalled();
  });
});

// Round 3 (§6.11): a failure that says the host does not accept this kind of subscription (an argument it does not take, no
// support, no permission, or a reply that echoes another conversation to notify) stops the rest of the hand-over wherever it
// comes: a host that supports the subscription does not change its mind about the later children. A failure that concerns
// one conversation or one call (it is gone, its agent cannot be reached, a timeout) is skipped. The stop is logged under a
// task name of its own, and each hand-over starts over.
describe("W10 round 3 a host that does not accept the subscription stops the hand-over, a failure of one call does not", () => {
  const STOP_CODES = ["INVALID_ARGUMENT", "UNSUPPORTED", "FORBIDDEN", "UNAUTHORIZED", "CREDENTIALS_REJECTED", "NOTIFY_MISMATCH"] as const;
  const SKIP_CODES = [
    ["THREAD_NOT_FOUND", 400], ["RUNTIME_UNREACHABLE", 400], ["INTERNAL_ERROR", 500], ["HTTP_ERROR", 404], ["INVALID_RESPONSE", 200],
    ["TIMEOUT", undefined], ["HOST_UNREACHABLE", undefined], ["RESPONSE_INTERRUPTED", undefined], ["NO_CREDENTIALS", undefined],
    ["REQUEST_FAILED", undefined],
  ] as const;
  const failure = (code: string | undefined, status?: number) =>
    Object.assign(new Error(`Private text of ${code ?? "an error"}`), { ...(code === undefined ? {} : { code }), ...(status === undefined ? {} : { status }) });
  const handOver = (t: ReturnType<typeof setup>, from: Baton[] = [baton("origin")], to: Baton[] = [baton("origin"), baton("first")]) =>
    t.watch.committed([run(from)], [run(to)]);
  /** The host fails the named children with the given errors and accepts the others. */
  const failing = (t: ReturnType<typeof setup>, errors: Record<string, unknown>) =>
    t.watchThread.mockImplementation(async (id) => {
      if (id in errors) throw errors[id];
      return "watching";
    });
  const logged = (t: ReturnType<typeof setup>) => t.log.mock.calls.map(([entry]) => entry);
  const children = ["a", "b", "c", "d"];

  it("stops when the host does not accept the first subscription: one line under its own name, and none of the others is tried", async () => {
    const t = setup([kid("a"), kid("b"), kid("c")]);
    failing(t, { a: failure("INVALID_ARGUMENT", 400) });
    handOver(t);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(1));
    await settle();
    expect(t.calls()).toEqual([["a", "first", DAY_MS]]);
    expect(logged(t)).toEqual([{ taskName: "childWatchStopped" }]);
    expect(JSON.stringify(logged(t))).not.toMatch(/Private|INVALID_ARGUMENT|first|origin|childWatchFailed/);
  });

  it.each(STOP_CODES.flatMap((code) => ([["a", 1], ["b", 2], ["c", 3]] as const).map(([id, calls]) => [code, id, calls] as const)))(
    "stops at %s on the subscription of %s, wherever it comes: %i call(s) are made, and one line says why",
    async (code, id, calls) => {
      const t = setup(children.map((child) => kid(child)));
      failing(t, { [id]: failure(code, code === "NOTIFY_MISMATCH" ? 200 : 400) });
      handOver(t);
      await vi.waitFor(() => expect(t.calls()).toHaveLength(calls));
      await settle();
      expect(t.calls().map(([child]) => child)).toEqual(children.slice(0, calls));
      expect(logged(t)).toEqual([{ taskName: "childWatchStopped" }]);
    },
  );

  it.each(SKIP_CODES.flatMap(([code, status]) => (["a", "b", "c"] as const).map((id) => [code, status, id] as const)))(
    "skips a subscription that fails with %s (status %s) on the subscription of %s and goes on with the next child",
    async (code, status, id) => {
      const t = setup(children.map((child) => kid(child)));
      failing(t, { [id]: failure(code, status) });
      handOver(t);
      await vi.waitFor(() => expect(t.calls()).toHaveLength(children.length));
      await settle();
      expect(t.calls().map(([child]) => child)).toEqual(children);
      expect(logged(t)).toEqual([{ taskName: "childWatchFailed" }]);
    },
  );

  it("skips a failure and later stops on a refusal: one line for each, in the order they happened, and nothing after the stop", async () => {
    const t = setup(children.map((child) => kid(child)));
    failing(t, { a: failure("THREAD_NOT_FOUND", 400), b: failure("INVALID_ARGUMENT", 400) });
    handOver(t);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(2));
    await settle();
    expect(t.calls().map(([child]) => child)).toEqual(["a", "b"]);
    expect(logged(t)).toEqual([{ taskName: "childWatchFailed" }, { taskName: "childWatchStopped" }]);
  });

  it("takes alreadyTerminal and alreadyNeedsInput as answers, not as a reason to stop", async () => {
    const t = setup([kid("a"), kid("b"), kid("c")]);
    t.watchThread.mockResolvedValueOnce("alreadyTerminal").mockResolvedValueOnce("alreadyNeedsInput");
    handOver(t);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(3));
    expect(t.log).not.toHaveBeenCalled();
  });

  it("starts over with every hand-over: a stop ends its own hand-over, and the next baton's is tried again", async () => {
    const t = setup([kid("a"), kid("b")]);
    t.watchThread.mockRejectedValueOnce(failure("INVALID_ARGUMENT", 400));
    handOver(t);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(1));
    await settle();
    handOver(t, [baton("origin"), baton("first")], [baton("origin"), baton("first"), baton("second")]);
    await vi.waitFor(() => expect(t.calls()).toHaveLength(3));
    expect(t.calls()).toEqual([["a", "first", DAY_MS], ["a", "second", DAY_MS], ["b", "second", DAY_MS]]);
    expect(logged(t)).toEqual([{ taskName: "childWatchStopped" }]);
  });
});
