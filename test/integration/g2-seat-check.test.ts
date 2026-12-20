import { afterEach, describe, expect, it } from "vitest";
import { RUN_NOTE_MESSAGES } from "../../src/core/machine.js";
import type { GroupRebindResult } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, linkPairs, memberFixture, MEMBER, ROOM } from "./g2-fixture.js";

// G2a round 2 (design §6.12, "换之前先核对座位"): every round looks at who sits on the group seat before the swap is
// asked for. The holder (the origin the first time, `seatedThreadId` after that) is asked first, and the new session
// only when the holder no longer sits there.
let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

// The fake host names a new session after the number of start requests it has received.
const SUCCESSOR = "successor-1";
const SECOND = "successor-2";
const THIRD = "third-session";
const holderLook = `list:${MEMBER.thread}`;
const unclear: GroupRebindResult = { outcome: "unclear", errorCode: "TIMEOUT" };
const seatOwner = (f: Fixture) => f.host.seatOf(ROOM.id, MEMBER.id)?.threadId;
const seat = (f: Fixture) => f.host.groups.get(ROOM.id)!.members[0]!;
const stopped = (f: Fixture) => () => f.run(MEMBER.thread)?.state === "stopped";
const running = (f: Fixture) => () => f.run(MEMBER.thread)?.state === "running";

/** The run went as far as a stop: the seat was left alone, no baton, no link, no word in the group. */
async function expectSeatLeftAlone(f: Fixture, owner: string | undefined) {
  const run = f.run(MEMBER.thread)!;
  expect(run).toMatchObject({
    state: "stopped", noteCode: "groupSeatChanged", note: RUN_NOTE_MESSAGES.groupSeatChanged, hold: false,
  });
  expect(run.batons.map(({ threadId }) => threadId)).toEqual([MEMBER.thread]);
  expect(run.group).not.toHaveProperty("seatedThreadId");
  expect(f.host.groupNotices).toEqual([]);
  expect(await linkPairs(f)).toEqual([]);
  expect(seatOwner(f)).toBe(owner);
  // A notification that says what happened and which agent, and no name of the group or of the member.
  expect(f.notices.filter(({ kind }) => kind === "groupSeatChanged")).toEqual([
    { kind: "groupSeatChanged", harnessName: "codex", group: true },
  ]);
  const outgoing = JSON.stringify(f.notices);
  for (const name of [ROOM.title, MEMBER.name]) expect(outgoing).not.toContain(name);
  const summary = (await f.ok(RPC.stateGet)).runs.find(({ id }) => id === run.id)!;
  expect(summary).toMatchObject({ state: "stopped", noteCode: "groupSeatChanged", group: { roomTitle: ROOM.title, displayName: MEMBER.name } });
  expect(summary.group).not.toHaveProperty("seatedAt");
}

describe("I25 looking at the seat before it is moved", () => {
  it("swaps after one look when the holder still sits on the seat", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    // The read that found the seat when the failure was claimed, then this round's look at the holder, then the swap.
    expect(f.host.groupLog.slice(0, 3)).toEqual([holderLook, holderLook, `rebind:${SUCCESSOR}`]);
    expect(f.host.rebinds).toHaveLength(1);
  });

  it("leaves the seat alone and stops with groupSeatChanged when someone else was given it during the grace period", async () => {
    const f = h = await memberFixture();
    f.host.add(THIRD, { harnessId: "codex" });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)?.state).toBe("grace");
    seat(f).threadId = THIRD; // the user moved the seat by hand
    await advanceUntil(f, stopped(f));

    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupLog).toEqual([holderLook, holderLook, `list:${SUCCESSOR}`]);
    await expectSeatLeftAlone(f, THIRD);
    expect(f.run(MEMBER.thread)!.attempts).toMatchObject([{ outcome: "accepted", threadId: SUCCESSOR }]);
  });

  it("stops the same way when the member was removed from the group", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    seat(f).status = "removed";
    await advanceUntil(f, stopped(f));

    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupLog).toEqual([holderLook, holderLook, `list:${SUCCESSOR}`]);
    await expectSeatLeftAlone(f, undefined);
  });

  it("does not count a seat that the host lists as removed, even though its own list should not show one", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    // From here on the host lists the holder's seat with status removed.
    f.host.onGroupList = (threadId) => f.host.seatsFor(threadId).map((entry) => ({ ...entry, member: { ...entry.member, status: "removed" as const } }));
    await advanceUntil(f, stopped(f));
    expect(f.host.rebinds).toEqual([]);
    await expectSeatLeftAlone(f, MEMBER.thread);
  });

  it("counts the seat as moved, without asking for the swap, when the new session already sits on it", async () => {
    const f = h = await memberFixture();
    f.host.onStart = (request) => {
      const accepted = f.host.accept(request);
      seat(f).threadId = SUCCESSOR; // put there by hand once the new session showed up
      return accepted;
    };
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupLog).toEqual([holderLook, holderLook, `list:${SUCCESSOR}`, `notice:${ROOM.id}`]);
  });

  describe("the seat is the room together with the member: another seat in the same room is not this one", () => {
    const addExtraSeat = (f: Fixture, threadId: string) => f.host.groups.get(ROOM.id)!.members.push({
      memberId: "member-extra", threadId, handle: "extra", displayName: "Extra", status: "active", harnessId: "codex",
    });

    it("does not take the new session for the holder of the seat when it sits at another seat of the room", async () => {
      const f = h = await memberFixture();
      f.host.onStart = (request) => {
        const accepted = f.host.accept(request);
        seat(f).threadId = THIRD; // the seat was moved by hand, and the new session was added by hand as another member
        addExtraSeat(f, SUCCESSOR);
        return accepted;
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, () => stopped(f)() || running(f)());
      expect(f.host.rebinds).toEqual([]);
      await expectSeatLeftAlone(f, THIRD);
    });

    it("does not take the old holder for the holder of the seat when it sits at another seat of the room", async () => {
      const f = h = await memberFixture();
      f.host.onStart = (request) => {
        const accepted = f.host.accept(request);
        seat(f).threadId = THIRD; // the seat was moved by hand, and the old session was added back as another member
        addExtraSeat(f, MEMBER.thread);
        return accepted;
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, () => stopped(f)() || running(f)());
      // It must not go on to swap the seat that someone else now holds.
      expect(f.host.rebinds).toEqual([]);
      await expectSeatLeftAlone(f, THIRD);
    });

    it("asks for the swap when the holder sits there and the new session sits at another seat, and the host's refusal stops it", async () => {
      const f = h = await memberFixture();
      f.host.onStart = (request) => {
        const accepted = f.host.accept(request);
        addExtraSeat(f, SUCCESSOR);
        return accepted;
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, stopped(f));
      // The new session is not counted as holding the seat, so no success is recorded; the host refuses a thread that is
      // already a member of the room.
      expect(f.host.rebinds).toHaveLength(1);
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "stopped", noteCode: "groupRebindFailed" });
      expect(f.run(MEMBER.thread)!.batons).toHaveLength(1);
      expect(seatOwner(f)).toBe(MEMBER.thread);
      expect(f.host.groupNotices).toEqual([]);
    });
  });

  describe("every round looks first, and a failed look uses up the round", () => {
    it("tries again thirty seconds later when the look failed, without asking for the swap in between", async () => {
      const f = h = await memberFixture();
      let failing = false;
      let failedAt = 0;
      let failures = 0;
      let swappedAt = 0;
      f.host.onGroupList = (threadId) => {
        if (failing) {
          failures++;
          failedAt ||= f.clock.now();
          throw Object.assign(new Error("Synthetic list failure"), { code: "HTTP_ERROR" });
        }
        return f.host.seatsFor(threadId);
      };
      f.host.onRebind = (request) => {
        swappedAt = f.clock.now();
        return f.host.applyRebind(request);
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread)); // the seat was found; from here on reads fail
      failing = true;
      await advanceUntil(f, () => failures >= 1);
      failing = false;
      expect(f.host.rebinds).toEqual([]);
      await advanceUntil(f, running(f));

      expect(failures).toBe(1);
      expect(f.host.rebinds).toHaveLength(1);
      expect(swappedAt - failedAt).toBe(30_000);
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    });

    it("stops with groupRebindFailed, never having asked for the swap, when the look fails in all three rounds", async () => {
      const f = h = await memberFixture();
      let failing = false;
      const failedAt: number[] = [];
      f.host.onGroupList = (threadId) => {
        if (failing) {
          failedAt.push(f.clock.now());
          throw Object.assign(new Error("Synthetic list failure"), { code: "HTTP_ERROR" });
        }
        return f.host.seatsFor(threadId);
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      failing = true;
      await advanceUntil(f, stopped(f));

      expect(f.host.rebinds).toEqual([]);
      expect(failedAt).toHaveLength(3);
      expect(failedAt[1]! - failedAt[0]!).toBe(30_000);
      expect(failedAt[2]! - failedAt[1]!).toBe(30_000);
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "stopped", noteCode: "groupRebindFailed" });
      expect(f.host.groupNotices).toEqual([]);
      expect(seatOwner(f)).toBe(MEMBER.thread);
    });

    it("finds the seat taken at the next round's look after a swap that got no answer, and does not ask again", async () => {
      const f = h = await memberFixture();
      f.host.add(THIRD, { harnessId: "codex" });
      f.host.onRebind = () => {
        seat(f).threadId = THIRD; // while the swap was out, the user gave the seat to someone else
        return unclear;
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, stopped(f));
      expect(f.host.rebinds).toHaveLength(1);
      await expectSeatLeftAlone(f, THIRD);
    });

    it("looks once more after the last swap that got no answer, and says the member was replaced if the seat is taken", async () => {
      const f = h = await memberFixture();
      let calls = 0;
      f.host.onRebind = () => {
        if (++calls === 3) seat(f).status = "removed";
        return unclear;
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, stopped(f));
      expect(f.host.rebinds).toHaveLength(3);
      // Rounds one to three look at the holder (which still sits there), and the last look comes after the last swap.
      expect(f.host.groupLog.filter((entry) => entry.startsWith("rebind:"))).toHaveLength(3);
      expect(f.host.groupLog.at(-1)).toBe(`list:${SUCCESSOR}`);
      await expectSeatLeftAlone(f, undefined);
    });

    it("looks again before believing a refusal that follows a swap that got no answer, and stops if the member is gone", async () => {
      const f = h = await memberFixture();
      let calls = 0;
      f.host.onRebind = () => {
        if (++calls === 1) return unclear;
        seat(f).status = "removed";
        return { outcome: "rejected", errorCode: "INVALID_ARGUMENT" };
      };
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, stopped(f));
      expect(f.host.rebinds).toHaveLength(2);
      await expectSeatLeftAlone(f, undefined);
    });

    it("believes a refusal at once when nothing earlier may have landed: the look just before it found the holder in place", async () => {
      const f = h = await memberFixture();
      f.host.onRebind = () => ({ outcome: "rejected", errorCode: "INVALID_ARGUMENT" });
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, stopped(f));
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "stopped", noteCode: "groupRebindFailed" });
      expect(f.host.groupLog).toEqual([holderLook, holderLook, `rebind:${SUCCESSOR}`]);
    });
  });

  describe("the holder is the session that sat on the seat last, not always the origin", () => {
    it("looks at seatedThreadId before the seat goes from the first baton to the second, and the origin is not asked", async () => {
      const f = h = await memberFixture();
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, running(f));
      await f.clock.advance(1_000);
      f.host.groupLog.length = 0;

      f.host.status(SUCCESSOR, "failed", QUOTA);
      await advanceUntil(f, () => f.host.rebinds.length === 2 && f.run(MEMBER.thread)?.batons.length === 3);
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SECOND } });
      expect(f.host.groupLog).toEqual([`list:${SUCCESSOR}`, `rebind:${SECOND}`, `notice:${ROOM.id}`]);
      expect(f.host.groupLog).not.toContain(holderLook);
      expect(seatOwner(f)).toBe(SECOND);
    });

    it("stops with groupSeatChanged before the second swap when the seat was given away while the first baton worked", async () => {
      const f = h = await memberFixture();
      f.host.add(THIRD, { harnessId: "codex" });
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, running(f));
      await f.clock.advance(1_000);
      seat(f).threadId = THIRD; // the user replaced the first baton by hand

      f.host.status(SUCCESSOR, "failed", QUOTA);
      await advanceUntil(f, stopped(f));
      const run = f.run(MEMBER.thread)!;
      expect(run).toMatchObject({ state: "stopped", noteCode: "groupSeatChanged", group: { seatedThreadId: SUCCESSOR } });
      expect(run.batons.map(({ threadId }) => threadId)).toEqual([MEMBER.thread, SUCCESSOR]);
      expect(f.host.rebinds).toHaveLength(1);
      expect(seatOwner(f)).toBe(THIRD);
      // The group was told about the first swap only.
      expect(f.host.groupNotices).toHaveLength(1);
    });
  });

  describe("after a restart in the middle of the swap, the first round looks at the seat all the same", () => {
    it("believes a refusal only after looking once more, since the swap sent before the restart may have landed since", async () => {
      const f = h = await memberFixture();
      f.host.onRebind = () => new Promise<GroupRebindResult>(() => {}); // sent, never answered; then the backend goes down
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, () => f.host.rebinds.length === 1);
      await f.clock.advance(5_000);

      // After the restart the look finds the holder in place; the swap is then refused because the earlier one landed.
      f.host.onRebind = (request) => {
        f.host.applyRebind(request);
        return { outcome: "rejected", errorCode: "INVALID_ARGUMENT" };
      };
      await f.launch();
      await advanceUntil(f, running(f));
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
      expect(f.host.rebinds).toHaveLength(2);
      expect(f.host.groupNotices).toHaveLength(1);
    });

    it("stops without a swap when the seat was given to someone else while the backend was down", async () => {
      const f = h = await memberFixture();
      f.host.add(THIRD, { harnessId: "codex" });
      f.host.onRebind = () => new Promise<GroupRebindResult>(() => {});
      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, () => f.host.rebinds.length === 1);
      await f.clock.advance(5_000);

      seat(f).threadId = THIRD;
      f.host.onRebind = (request) => f.host.applyRebind(request);
      f.host.groupLog.length = 0;
      await f.launch();
      await advanceUntil(f, stopped(f));
      expect(f.host.rebinds).toHaveLength(1);
      expect(f.host.groupLog).toEqual([holderLook, `list:${SUCCESSOR}`]);
      await expectSeatLeftAlone(f, THIRD);
    });
  });
});
