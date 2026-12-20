import { afterEach, describe, expect, it } from "vitest";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import type { RelayRun } from "../../src/core/model.js";
import { eventually, groupTurnText, NOW, QUOTA, terminalRun } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, groupChain, memberFixture, MEMBER, ROOM } from "./g2-fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SUCCESSOR = "successor-1";
const SECOND = "successor-2";
const runsOf = (f: Fixture, thread: string) => f.latest.runs.filter((run) => run.origin.threadId === thread);

/** A new turn of the member's thread fails on quota, delivered by the given text, and the failure is reported. */
async function failAgain(f: Fixture, turnId: string, task: string, observedAt = f.clock.now()) {
  const thread = f.host.threads.get(MEMBER.thread)!;
  const previousTurnId = thread.view.turn!.turnId;
  const previousTask = thread.task;
  thread.task = task;
  thread.view = { ...thread.view, turn: { turnId, status: "running" } };
  f.host.status(MEMBER.thread, "failed", QUOTA);
  f.host.onMessages = (id, range) => {
    if (id !== MEMBER.thread) return f.host.messages(id);
    const turns = [
      { turnId: previousTurnId, turnNumber: 1, status: "failed" as const, messages: [{ id: "u1", role: "user" as const, text: previousTask }] },
      { turnId, turnNumber: 2, status: "failed" as const, messages: [{ id: "u2", role: "user" as const, text: task }] },
    ];
    const filtered = range
      ? turns.filter((turn) => (range.from === undefined || turn.turnNumber >= range.from) && (range.to === undefined || turn.turnNumber <= range.to))
      : turns;
    return {
      ...f.host.result(id),
      totalTurns: 2,
      from: filtered.length ? filtered[0]!.turnNumber : null,
      to: filtered.length ? filtered.at(-1)!.turnNumber : null,
      turns: filtered,
    };
  };
  await f.active.reportFailure(f.host.failure(MEMBER.thread, { observedAt }));
}

/** The member's first run reaches a running baton that then finishes: the seat has changed hands and the run is done. */
async function seatGivenUp(f: Fixture) {
  await f.active.reportFailure(f.host.failure(MEMBER.thread));
  await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
  f.host.complete(SUCCESSOR, "Ready");
  await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "done");
  expect(f.run(MEMBER.thread)).toMatchObject({ state: "done", group: { seatedThreadId: SUCCESSOR } });
}

describe("I26 a run that replaces a group member, next to the rest of the relay (design §6.12)", () => {
  it("leaves no note in the session that gave up the seat, even though it has a child conversation", async () => {
    const f = h = await memberFixture();
    f.host.add("child-1", { title: "Child task", task: "Private child task" });
    f.host.complete("child-1");
    f.host.children.set(MEMBER.thread, ["child-1"]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    await f.clock.advance(120_000);

    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", batons: [{}, { threadId: SUCCESSOR }] });
    // The child is known: the package lists it, as it does for any relay. Only the note is left out.
    expect(f.host.requests[0]!.task).toContain("codex://threads/child-1");
    expect(f.host.mailbox).toEqual([]);
  });

  it("gives the baton the group's rules in place of the usual ones, and the usual sections as background", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.host.requests.length === 1);
    const task = f.host.requests[0]!.task;
    expect(task.startsWith("<handoff_context>\n# Relay task (baton 1)\nYou are taking over the member Frontend in the group chat \"Design\", "))
      .toBe(true);
    expect(task).toContain(`Earlier group messages can be read with codexhost group read ${ROOM.id}.`);
    expect(task).not.toContain("## Rules");
    expect(task).not.toContain("Continue its task");
    expect(task).toContain("## Original task");
    expect(task).toContain("## Relay history");
    expect(task).toContain(`codex://threads/${MEMBER.thread}`);
  });

  describe("the 24-hour rule for a conversation whose task has moved on is counted per group", () => {
    it("lets one conversation that sits in two groups hand over each seat on its own", async () => {
      const f = h = await memberFixture();
      f.host.addGroup("room-2", "Review", [{ threadId: MEMBER.thread, memberId: "member-2", displayName: "Backend" }]);
      await seatGivenUp(f);
      const gaveUp = f.latest.runs[0]!;

      // Minutes later the same session fails in the other group. It is not "already handed over" there.
      await failAgain(f, "turn-member-a-2", groupTurnText({ room: "Review", you: "Backend", seqs: [40, 41] }));
      expect(f.latest.incidents).toEqual([]);
      expect(runsOf(f, MEMBER.thread)).toHaveLength(2);
      const second = runsOf(f, MEMBER.thread)[1]!;
      expect(second).toMatchObject({ state: "grace", group: { roomId: "room-2", memberId: "member-2", displayName: "Backend", redeliverFrom: 40 } });

      await advanceUntil(f, () => f.latest.runs.find(({ id }) => id === second.id)?.state === "running");
      const running = f.latest.runs.find(({ id }) => id === second.id)!;
      expect(running.state).toBe("running");
      // Each room's seat went to its own run's baton.
      expect(f.host.seatOf(ROOM.id, MEMBER.id)?.threadId).toBe(SUCCESSOR);
      expect(f.host.seatOf("room-2", "member-2")?.threadId).toBe(SECOND);
      expect(f.host.rebinds).toEqual([
        { roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR, redeliverFrom: 9 },
        { roomId: "room-2", memberId: "member-2", threadId: SECOND, redeliverFrom: 40 },
      ]);
      expect(f.latest.runs.find(({ id }) => id === gaveUp.id)!.group).toMatchObject({ roomId: ROOM.id, seatedThreadId: SUCCESSOR });
    });

    it("only reminds when a session that gave up its seat reports a group turn of that room: it holds no seat there any more", async () => {
      const f = h = await memberFixture();
      await seatGivenUp(f);
      // The member no longer holds the seat, so a group turn it somehow reports fails to find one: only a reminder.
      await failAgain(f, "turn-member-a-2", groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [50] }));
      expect(runsOf(f, MEMBER.thread)).toHaveLength(1);
      expect(f.latest.incidents).toEqual([expect.objectContaining({ rule: "groupSeatUnknown", turnId: "turn-member-a-2" })]);
    });

    it("does not relay again a failure that is not the group's once the conversation has given up its seat (W14, D18)", async () => {
      const f = h = await memberFixture();
      await seatGivenUp(f);
      const reads = f.host.groupListReads.length;

      // W14: whatever woke the old session, its task has gone to the new one with the seat; this is "already handed over".
      await failAgain(f, "turn-member-a-private", "Please carry on with the private task.");
      expect(runsOf(f, MEMBER.thread)).toHaveLength(1);
      expect(f.latest.incidents).toEqual([
        expect.objectContaining({ rule: "alreadyHandedOff", handedOffTo: SUCCESSOR, turnId: "turn-member-a-private" }),
      ]);
      // It sits on no seat now: the one look at the seats finds none.
      expect(f.host.groupListReads).toHaveLength(reads + 1);
    });

    it("relays the member again as a group run when the work was handed back to it together with its seat (work package R)", async () => {
      const f = h = await memberFixture();
      await seatGivenUp(f);
      await eventually(() => expect(f.host.handoffs.has(SUCCESSOR)).toBe(true));
      // The user hands the work back in the host, and the host moves the seat back to the member (rebindGroupMembers).
      f.host.handBack(SUCCESSOR, MEMBER.thread);
      f.host.groups.get(ROOM.id)!.members[0]!.threadId = MEMBER.thread;
      const reads = f.host.chainReads.length;

      await failAgain(f, "turn-member-a-again", groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [50] }));
      expect(f.latest.incidents).toEqual([]);
      expect(f.host.chainReads.slice(reads)).toEqual([MEMBER.thread]);
      expect(runsOf(f, MEMBER.thread)).toHaveLength(2);
      expect(runsOf(f, MEMBER.thread)[1]).toMatchObject({
        state: "grace", origin: { failedTurnId: "turn-member-a-again" }, group: { roomId: ROOM.id, memberId: MEMBER.id },
      });
    });

    it("does not let an earlier ordinary hand-over block a failure of a turn the group delivered, but still blocks a private one", async () => {
      const earlier: RelayRun = {
        ...terminalRun("earlier-run", 1),
        origin: { threadId: MEMBER.thread, title: "Earlier", harnessId: "codex", failedTurnId: "turn-earlier" },
        state: "done", noteCode: "completed", note: "Relay completed.",
        batons: [
          { threadId: MEMBER.thread, attemptN: null, harnessId: "codex", pool: "codex", watchedTurnId: "turn-earlier", startedAt: NOW - 5_000, endedAt: NOW - 4_000, outcome: "quota" },
          { threadId: "earlier-baton", attemptN: 1, harnessId: "pi", pool: "pi", watchedTurnId: "turn-earlier-1", startedAt: NOW - 3_000 },
        ],
      };
      const f = h = await memberFixture({}, {}, { runs: [earlier] });

      // A group turn is judged against the runs of its own room only, and there is none: it is relayed.
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      expect(f.latest.incidents).toEqual([]);
      expect(f.latest.runs.filter(({ group }) => group !== undefined)).toHaveLength(1);

      // A failure that is not from a group is judged against the runs that did not replace a member: the earlier hand-over holds.
      await failAgain(f, "turn-member-a-private", "Please carry on with the private task.");
      expect(f.latest.incidents).toEqual([expect.objectContaining({ rule: "alreadyHandedOff", handedOffTo: "earlier-baton", turnId: "turn-member-a-private" })]);
      expect(runsOf(f, MEMBER.thread).filter(({ id }) => id !== "earlier-run")).toHaveLength(1);
    });
  });

  it("dev.simulateFailure still answers GROUP_TURN for a turn the group delivered, and touches neither the seat nor the group", async () => {
    const f = h = await memberFixture();
    f.host.status(MEMBER.thread, "completed");
    const before = structuredClone(f.latest);
    const answer = await f.rpc(RPC.devSimulateFailure, { threadId: MEMBER.thread });
    expect(answer).toMatchObject({ error: { code: "GROUP_TURN" } });
    // The sentence no longer says that group members are not relayed: they are, and a rehearsal would replace one.
    expect([
      "A turn delivered by a group chat can't be simulated, so a rehearsal never replaces a group member.",
      "群聊送来的一轮不能模拟，免得演练时换掉群成员。",
    ]).toContain((answer as { error: { message: string } }).error.message);
    expect(f.latest).toEqual(before);
    expect(f.host.groupLog).toEqual([]);
    expect(f.host.seatOf(ROOM.id, MEMBER.id)?.threadId).toBe(MEMBER.thread);
  });

  it("keeps the chain choice of the member's own harness: the ring starts after the member's harness", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.host.requests.length === 1);
    // The member runs on codex, whose first chain step is step-a, so step-b is tried first (§6.4).
    expect(groupChain.steps[0]!.id).toBe("step-a");
    expect(f.run(MEMBER.thread)!.attempts[0]).toMatchObject({ stepId: "step-b", harnessId: "codex" });
  });
});
