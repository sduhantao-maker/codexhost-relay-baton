import { describe, expect, it } from "vitest";
import { alreadyHandedOff, handedBackTo, taskMovedAway } from "../../src/core/handoff.js";
import { HANDOFF_WINDOW_MS } from "../../src/core/limits.js";

const HOUR = 60 * 60_000;
/** A run is its confirmed batons, the origin first: each is [thread, startedAt]. */
const run = (...batons: [thread: string, startedAt: number][]) => ({
  batons: batons.map(([threadId, startedAt]) => ({ threadId, startedAt })),
});

it("I22: an origin that failed again after the hand-over, within 24 hours, is the already-handed-off case, with the last baton", () => {
  const handed = run(["origin", 0], ["first", 1_000], ["second", 5_000]);
  // The origin handed over to `first`, so the clock starts at 1 000, not at the later hand-over to `second`.
  expect(alreadyHandedOff([handed], "origin", 2_000)).toEqual({ handedOffTo: "second", handedOffAt: 1_000 });
  expect(alreadyHandedOff([handed], "origin", 1_000 + HOUR)).toEqual({ handedOffTo: "second", handedOffAt: 1_000 });
});

it("I22: a middle baton counts too, with its own hand-over time, and the last baton of the run does not", () => {
  const three = run(["a", 0], ["b", 1_000], ["c", 10_000]);
  // b handed over to c when c started, at 10 000.
  expect(alreadyHandedOff([three], "b", 10_001)).toEqual({ handedOffTo: "c", handedOffAt: 10_000 });
  expect(alreadyHandedOff([three], "b", 10_000)).toBeUndefined();
  expect(alreadyHandedOff([three], "b", 5_000)).toBeUndefined();
  expect(alreadyHandedOff([three], "b", 10_000 + HANDOFF_WINDOW_MS)).toEqual({ handedOffTo: "c", handedOffAt: 10_000 });
  expect(alreadyHandedOff([three], "b", 10_000 + HANDOFF_WINDOW_MS + 1)).toBeUndefined();
  // c is the last baton: it has handed nothing over, whatever the run's state.
  expect(alreadyHandedOff([three], "c", 20_000)).toBeUndefined();
  // a handed over at 1 000: its window ended long before b's did.
  expect(alreadyHandedOff([three], "a", 1_000 + HANDOFF_WINDOW_MS + 5_000)).toBeUndefined();
  expect(alreadyHandedOff([three], "a", 20_000)).toEqual({ handedOffTo: "c", handedOffAt: 1_000 });
});

it("I22: the window opens strictly after the next baton started and closes after exactly 24 hours", () => {
  const handed = run(["origin", 0], ["first", 1_000]);
  const at = (offset: number) => alreadyHandedOff([handed], "origin", 1_000 + offset);
  expect(at(-1)).toBeUndefined();
  expect(at(0)).toBeUndefined();
  expect(at(1)).toEqual({ handedOffTo: "first", handedOffAt: 1_000 });
  expect(at(HANDOFF_WINDOW_MS - 1)).toEqual({ handedOffTo: "first", handedOffAt: 1_000 });
  expect(at(HANDOFF_WINDOW_MS)).toEqual({ handedOffTo: "first", handedOffAt: 1_000 });
  expect(at(HANDOFF_WINDOW_MS + 1)).toBeUndefined();
  expect(HANDOFF_WINDOW_MS).toBe(24 * HOUR);
});

it("I22: a run that never confirmed a successor, or a thread that is in no run, does not count", () => {
  const neverRan = run(["origin", 0]);
  const elsewhere = run(["other", 0], ["successor", 1_000]);
  expect(alreadyHandedOff([], "origin", 2_000)).toBeUndefined();
  expect(alreadyHandedOff([run()], "origin", 2_000)).toBeUndefined();
  expect(alreadyHandedOff([neverRan], "origin", 2_000)).toBeUndefined();
  expect(alreadyHandedOff([elsewhere], "origin", 2_000)).toBeUndefined();
  // Only the thread that handed over is covered, not the one that took over.
  expect(alreadyHandedOff([elsewhere], "successor", 2_000)).toBeUndefined();
});

it("I22: with several runs the latest hand-over of the thread inside the window decides, and its run's last baton is named", () => {
  const old = run(["origin", 0], ["old-successor", 1_000]);
  const recent = run(["origin", 40 * HOUR], ["recent-first", 40 * HOUR + 1_000], ["recent-last", 40 * HOUR + 9_000]);
  const failedAt = 41 * HOUR;
  expect(alreadyHandedOff([old, recent], "origin", failedAt)).toEqual({ handedOffTo: "recent-last", handedOffAt: 40 * HOUR + 1_000 });
  expect(alreadyHandedOff([recent, old], "origin", failedAt)).toEqual({ handedOffTo: "recent-last", handedOffAt: 40 * HOUR + 1_000 });
  // The older hand-over is out of the window, so it cannot decide alone.
  expect(alreadyHandedOff([old], "origin", failedAt)).toBeUndefined();
  // Both inside the window: the newer one wins whatever the order.
  const both = [run(["origin", 0], ["a", 1_000]), run(["origin", 0], ["b", 3_000])];
  expect(alreadyHandedOff(both, "origin", 5_000)).toEqual({ handedOffTo: "b", handedOffAt: 3_000 });
  expect(alreadyHandedOff([...both].reverse(), "origin", 5_000)).toEqual({ handedOffTo: "b", handedOffAt: 3_000 });
});

it("I22: a thread that handed over in one run and was the origin of another takes the latest hand-over", () => {
  // `x` was a middle baton in run one (handed over at 8 000) and the origin of run two (handed over at 3 000).
  const first = run(["w", 0], ["x", 1_000], ["y", 8_000]);
  const second = run(["x", 0], ["z", 3_000]);
  expect(alreadyHandedOff([first, second], "x", 9_000)).toEqual({ handedOffTo: "y", handedOffAt: 8_000 });
  expect(alreadyHandedOff([second, first], "x", 9_000)).toEqual({ handedOffTo: "y", handedOffAt: 8_000 });
});

// G2 (§6.12): the same rule, counted per group.
const inRoom = (roomId: string, ...batons: [thread: string, startedAt: number][]) => ({ ...run(...batons), group: { roomId } });

it("I26: a failure of a turn the group delivered only counts the hand-overs of its own room", () => {
  const room1 = inRoom("room-1", ["member", 0], ["new", 1_000]);
  expect(alreadyHandedOff([room1], "member", 2_000, "room-1")).toEqual({ handedOffTo: "new", handedOffAt: 1_000 });
  expect(alreadyHandedOff([room1], "member", 2_000, "room-2")).toBeUndefined();
  // Two groups, one conversation: each seat hands over on its own, and each room's window counts from its own run.
  const room2 = inRoom("room-2", ["member", 0], ["other", 5_000]);
  expect(alreadyHandedOff([room1, room2], "member", 6_000, "room-1")).toEqual({ handedOffTo: "new", handedOffAt: 1_000 });
  expect(alreadyHandedOff([room1, room2], "member", 6_000, "room-2")).toEqual({ handedOffTo: "other", handedOffAt: 5_000 });
  expect(alreadyHandedOff([room1, room2], "member", 4_000, "room-2")).toBeUndefined();
});

it("W14 (D18): a failure the group did not deliver counts every run, with a seat or without", () => {
  const ordinary = run(["member", 0], ["ordinary-baton", 1_000]);
  const grouped = inRoom("room-1", ["member", 0], ["new", 1_000]);
  // The seat goes with the task, so a conversation that gave up its seat and is woken by a child session or a private
  // chat has handed its task over, the same as one relayed without a seat.
  expect(alreadyHandedOff([grouped], "member", 2_000)).toEqual({ handedOffTo: "new", handedOffAt: 1_000 });
  expect(alreadyHandedOff([ordinary], "member", 2_000)).toEqual({ handedOffTo: "ordinary-baton", handedOffAt: 1_000 });
  // The latest hand-over decides, whichever kind of run it belongs to and in whatever order the runs come.
  const newer = run(["member", 0], ["newer-baton", 1_500]);
  const later = inRoom("room-2", ["member", 0], ["later", 3_000]);
  expect(alreadyHandedOff([grouped, newer], "member", 4_000)).toEqual({ handedOffTo: "newer-baton", handedOffAt: 1_500 });
  expect(alreadyHandedOff([newer, grouped], "member", 4_000)).toEqual({ handedOffTo: "newer-baton", handedOffAt: 1_500 });
  expect(alreadyHandedOff([later, grouped, newer], "member", 4_000)).toEqual({ handedOffTo: "later", handedOffAt: 3_000 });
  expect(alreadyHandedOff([newer, grouped, later], "member", 4_000)).toEqual({ handedOffTo: "later", handedOffAt: 3_000 });
});

it("I26: a failure the group delivered is not held back by an ordinary run's hand-over", () => {
  const ordinary = run(["member", 0], ["ordinary-baton", 1_000]);
  expect(alreadyHandedOff([ordinary], "member", 2_000, "room-1")).toBeUndefined();
  expect(alreadyHandedOff([ordinary, inRoom("room-1", ["member", 0], ["new", 1_000])], "member", 2_000, "room-1"))
    .toEqual({ handedOffTo: "new", handedOffAt: 1_000 });
});

it("I26: inside a room the window and the last-baton rules of §6.11 hold, and the latest hand-over decides", () => {
  const room = inRoom("room-1", ["a", 0], ["b", 1_000], ["c", 10_000]);
  expect(alreadyHandedOff([room], "b", 10_001, "room-1")).toEqual({ handedOffTo: "c", handedOffAt: 10_000 });
  expect(alreadyHandedOff([room], "b", 10_000, "room-1")).toBeUndefined();
  expect(alreadyHandedOff([room], "c", 20_000, "room-1")).toBeUndefined();
  expect(alreadyHandedOff([room], "b", 10_000 + HANDOFF_WINDOW_MS + 1, "room-1")).toBeUndefined();
  // `a` handed over in both runs of the room: the one whose hand-over is the more recent decides, in any order.
  const earlier = inRoom("room-1", ["a", 0], ["x", 500]);
  const later = inRoom("room-1", ["a", 0], ["y", 2_000]);
  expect(alreadyHandedOff([earlier, room], "a", 12_000, "room-1")).toEqual({ handedOffTo: "c", handedOffAt: 1_000 });
  expect(alreadyHandedOff([room, later], "a", 12_000, "room-1")).toEqual({ handedOffTo: "y", handedOffAt: 2_000 });
  expect(alreadyHandedOff([later, room], "a", 12_000, "room-1")).toEqual({ handedOffTo: "y", handedOffAt: 2_000 });
});

// §6.4 (contract C4): the host's chain head against the baton the relay hands the task on from.
describe("taskMovedAway", () => {
  const holder = { threadId: "holder", startedAt: 1_000 };
  const chain = (headThreadId: string, ...threads: { threadId: string; receivedAtMs?: number }[]) => ({ headThreadId, threads });

  it("says the task has not moved while the holder is the head, alone or at the end of a chain", () => {
    expect(taskMovedAway(chain("holder", { threadId: "holder" }), holder)).toBe(false);
    expect(taskMovedAway(
      chain("holder", { threadId: "origin" }, { threadId: "holder", receivedAtMs: 1_200 }), holder,
    )).toBe(false);
  });

  it("says it has moved when another conversation took the context at or after the holder began the work that failed", () => {
    const moved = (receivedAtMs: number) => chain("other", { threadId: "holder" }, { threadId: "other", receivedAtMs });
    expect(taskMovedAway(moved(1_000), holder)).toBe(true);
    expect(taskMovedAway(moved(5_000), holder)).toBe(true);
  });

  it("does not count a head that took the context before the holder began: that is history, not a move", () => {
    // The user went back to an old conversation and worked on, so a chain it once handed on still ends elsewhere.
    expect(taskMovedAway(chain("old", { threadId: "holder" }, { threadId: "old", receivedAtMs: 999 }), holder)).toBe(false);
  });

  it("takes a head with no time, or one the chain does not list, as a move, so that nothing starts on a guess", () => {
    expect(taskMovedAway(chain("other", { threadId: "holder" }, { threadId: "other" }), holder)).toBe(true);
    expect(taskMovedAway(chain("other", { threadId: "holder" }), holder)).toBe(true);
  });
});

// §6.11 (work package R): the hand-over that would stop a failure may have been undone by a hand-back in the host.
describe("handedBackTo", () => {
  const chain = (headThreadId: string, ...threads: { threadId: string; receivedAtMs?: number }[]) => ({ headThreadId, threads });
  const handedOffAt = 5_000;

  it("says the work was handed back when the conversation is the head and got its context at or after the hand-over", () => {
    expect(handedBackTo(chain("origin", { threadId: "baton" }, { threadId: "origin", receivedAtMs: 5_000 }), "origin", handedOffAt)).toBe(true);
    expect(handedBackTo(chain("origin", { threadId: "baton" }, { threadId: "origin", receivedAtMs: 9_000 }), "origin", handedOffAt)).toBe(true);
  });

  it("says it was not when another conversation is the head: the task is where the hand-over left it", () => {
    expect(handedBackTo(chain("baton", { threadId: "origin" }, { threadId: "baton", receivedAtMs: 6_000 }), "origin", handedOffAt)).toBe(false);
  });

  it("says it was not when the conversation's context is older than the hand-over: that is an earlier chapter, not a hand-back", () => {
    expect(handedBackTo(chain("origin", { threadId: "origin", receivedAtMs: 4_999 }), "origin", handedOffAt)).toBe(false);
  });

  it("says it was not when nothing shows when the conversation got its context, or the chain is unknown", () => {
    // A chain of one conversation: it never received context, so nothing was handed back to it.
    expect(handedBackTo(chain("origin", { threadId: "origin" }), "origin", handedOffAt)).toBe(false);
    expect(handedBackTo(chain("origin"), "origin", handedOffAt)).toBe(false);
    expect(handedBackTo(undefined, "origin", handedOffAt)).toBe(false);
  });
});
