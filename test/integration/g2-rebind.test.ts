import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GroupRebindResult } from "../../src/core/ports.js";
import { RUN_NOTE_MESSAGES } from "../../src/core/machine.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, groupTurnText, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, linkPairs, memberFixture, MEMBER, ROOM } from "./g2-fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

// The fake host names a new session after the number of start requests it has received.
const SUCCESSOR = "successor-1";
const SECOND = "successor-2";
const seatThread = (f: Fixture) => f.host.seatOf(ROOM.id, MEMBER.id)?.threadId;
const unclear: GroupRebindResult = { outcome: "unclear", errorCode: "TIMEOUT" };
const noticeText = (agent: string, model = "synthetic-model") =>
  `[Relay Baton] ${MEMBER.name} ran out of quota. ${agent} · ${model} takes over with the same name and role.`;

/** Report the member's failure, then let the run go until it has asked the host to move the seat `times` times. */
async function untilSwapAsked(f: Fixture, times = 1) {
  await f.active.reportFailure(f.host.failure(MEMBER.thread));
  await advanceUntil(f, () => f.host.rebinds.length >= times);
  expect(f.host.rebinds.length).toBeGreaterThanOrEqual(times);
}

describe("I25 moving the seat to the new baton (design §6.12)", () => {
  it("asks for the swap only after the first turn is seen, and keeps showing 'confirming' until the host has moved the seat", async () => {
    const f = h = await memberFixture();
    // The new session exists but shows no turn yet: nothing to move the seat for.
    f.host.onStart = (request) => {
      const accepted = f.host.accept(request);
      f.host.threads.get(SUCCESSOR)!.hasFirstTurn = false;
      return accepted;
    };
    const swap = deferred<GroupRebindResult>();
    f.host.onRebind = (request) => {
      f.host.applyRebind(request);
      return swap.promise;
    };
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "confirming");
    await f.clock.advance(20_000);
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "confirming", attempts: [{ outcome: "accepted", threadId: SUCCESSOR }] });
    expect(f.host.rebinds).toEqual([]);

    f.host.threads.get(SUCCESSOR)!.hasFirstTurn = true;
    await advanceUntil(f, () => f.host.rebinds.length === 1);
    expect(f.host.rebinds).toEqual([{ roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR, redeliverFrom: 9 }]);

    // While the host is working on it the run still reads confirming: no baton, no seat record, no notice, no link.
    await f.clock.advance(60_000);
    const waiting = f.run(MEMBER.thread)!;
    expect(waiting.state).toBe("confirming");
    expect(waiting.batons).toHaveLength(1);
    expect(waiting.group).not.toHaveProperty("seatedThreadId");
    expect(f.host.groupNotices).toEqual([]);
    expect(await linkPairs(f)).toEqual([]);
    expect(f.host.rebinds).toHaveLength(1);

    swap.resolve({ outcome: "rebound" });
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    const running = f.run(MEMBER.thread)!;
    expect(running.state).toBe("running");
    expect(running.batons.map(({ threadId }) => threadId)).toEqual([MEMBER.thread, SUCCESSOR]);
    expect(running.group).toMatchObject({ seatedThreadId: SUCCESSOR, seatedAt: expect.any(Number) });
    expect(seatThread(f)).toBe(SUCCESSOR);
  });

  it("says so in the group exactly once, after the seat has moved, in the backend's language", async () => {
    const f = h = await memberFixture();
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    await f.clock.advance(120_000);
    expect(f.host.groupNotices).toEqual([{ roomId: ROOM.id, content: noticeText("codex") }]);
    // The read that found the seat, the look of the round at who sits on it, the swap, and only then the notice.
    expect(f.host.groupLog).toEqual([`list:${MEMBER.thread}`, `list:${MEMBER.thread}`, `rebind:${SUCCESSOR}`, `notice:${ROOM.id}`]);

    const zh = await memberFixture({ language: "zh" });
    await h.cleanup();
    h = zh;
    await untilSwapAsked(zh);
    await advanceUntil(zh, () => zh.host.groupNotices.length > 0);
    expect(zh.host.groupNotices).toEqual([{
      roomId: ROOM.id, content: `[接力棒] ${MEMBER.name} 的额度用完了，接下来由 codex · synthetic-model 接替，名字和角色不变。`,
    }]);
  });

  it("tells the page which session took the seat and when", async () => {
    const f = h = await memberFixture();
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    const { seatedAt } = f.run(MEMBER.thread)!.group!;
    // The seat moves after the start request went out (the fake host answers within the same millisecond).
    expect(seatedAt).toBeGreaterThanOrEqual(f.run(MEMBER.thread)!.batons[1]!.startedAt);
    expect(seatedAt).toBeLessThanOrEqual(f.clock.now());
    const summary = (await f.ok(RPC.stateGet)).runs.find(({ originThreadId }) => originThreadId === MEMBER.thread)!;
    expect(summary).toMatchObject({ state: "running", batons: [{ threadId: MEMBER.thread }, { threadId: SUCCESSOR }] });
    expect(summary.group).toEqual({ roomTitle: ROOM.title, displayName: MEMBER.name, seatedAt, seatedThreadId: SUCCESSOR });
  });

  it("I17 keeps credentials in the room and member names out of state.json, the log, the package, the notice and the page", async () => {
    const token = `chc_${"Q".repeat(43)}`;
    const f = h = await memberFixture({}, { room: `Design ${token}`, you: `Front ${token}` });
    f.host.groups.clear();
    f.host.addGroup(ROOM.id, `Design ${token}`, [{ threadId: MEMBER.thread, memberId: MEMBER.id, displayName: `Front ${token}` }]);
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.host.groupNotices.length > 0);
    await f.clock.advance(30_000);

    expect(f.run(MEMBER.thread)!.group).toMatchObject({ roomTitle: "Design chc_***", displayName: "Front chc_***" });
    for (const name of ["state.json", ...(await readdir(f.dataDir)).filter((file) => file.startsWith("backend.log"))]) {
      expect(await readFile(path.join(f.dataDir, name), "utf8")).not.toContain(token);
    }
    expect(f.host.requests[0]!.task).toContain('"Design chc_***"');
    expect(f.host.requests[0]!.task).not.toContain(token);
    expect(f.host.groupNotices[0]!.content).toBe("[Relay Baton] Front chc_*** ran out of quota. codex · synthetic-model takes over with the same name and role.");
    expect(JSON.stringify([f.notices, f.latest, await f.ok(RPC.stateGet)])).not.toContain(token);
  });

  it("masks secrets in the member's name and leaves the model out when the host did not say which one", async () => {
    const token = `chc_${"Q".repeat(43)}`;
    const f = h = await memberFixture({}, { you: `Front ${token}` });
    f.host.groups.get(ROOM.id)!.members[0]!.displayName = `Front ${token}`;
    f.host.onStart = (request) => {
      const accepted = f.host.accept(request);
      return { outcome: "accepted", threadId: accepted.outcome === "accepted" ? accepted.threadId : SUCCESSOR };
    };
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.host.groupNotices.length > 0);
    expect(f.host.groupNotices[0]!.content)
      .toBe(`[Relay Baton] Front chc_*** ran out of quota. codex takes over with the same name and role.`);
    expect(JSON.stringify(f.latest)).not.toContain(token);
  });

  it("only logs a notice that the host did not accept, and does not post it again", async () => {
    const f = h = await memberFixture();
    f.host.groupNoticeError = true;
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    await f.clock.advance(300_000);
    expect(f.run(MEMBER.thread)?.state).toBe("running");
    expect(f.host.groupLog.filter((entry) => entry.startsWith("notice:"))).toEqual([`notice:${ROOM.id}`]);
    expect(f.host.groupNotices).toEqual([]);
  });

  it("stops with groupRebindFailed when the host refuses, without a baton, a link, a notice or a second try", async () => {
    const f = h = await memberFixture();
    f.host.onRebind = () => ({ outcome: "rejected", errorCode: "INVALID_ARGUMENT" });
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "stopped");
    await f.clock.advance(300_000);

    const run = f.run(MEMBER.thread)!;
    expect(run).toMatchObject({
      state: "stopped", noteCode: "groupRebindFailed", note: RUN_NOTE_MESSAGES.groupRebindFailed, hold: false,
    });
    expect(run.batons.map(({ threadId }) => threadId)).toEqual([MEMBER.thread]);
    expect(run.group).not.toHaveProperty("seatedThreadId");
    expect(run.attempts).toMatchObject([{ outcome: "accepted", threadId: SUCCESSOR }]);
    expect(f.host.rebinds).toHaveLength(1);
    expect(f.host.groupNotices).toEqual([]);
    expect(await linkPairs(f)).toEqual([]);
    expect(seatThread(f)).toBe(MEMBER.thread);
    expect(f.notices.filter(({ kind }) => kind === "groupRebindFailed")).toEqual([
      { kind: "groupRebindFailed", harnessName: "codex", group: true },
    ]);
    const summary = (await f.ok(RPC.stateGet)).runs.find(({ id }) => id === run.id)!;
    expect(summary).toMatchObject({ state: "stopped", noteCode: "groupRebindFailed", group: { roomTitle: ROOM.title, displayName: MEMBER.name } });
    expect(summary.group).not.toHaveProperty("seatedAt");
  });

  it("counts a swap whose answer was lost as done when the seat turns out to have moved, with no second swap", async () => {
    const f = h = await memberFixture();
    f.host.onRebind = (request) => {
      f.host.applyRebind(request);
      return unclear;
    };
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    await f.clock.advance(120_000);
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    expect(f.host.rebinds).toHaveLength(1);
    // One look at the start of each round: the second finds that the holder no longer sits there and the new session does.
    // The group is told once, after that.
    expect(f.host.groupLog).toEqual([
      `list:${MEMBER.thread}`,
      `list:${MEMBER.thread}`, `rebind:${SUCCESSOR}`,
      `list:${MEMBER.thread}`, `list:${SUCCESSOR}`,
      `notice:${ROOM.id}`,
    ]);
  });

  it("tries three times, thirty seconds apart and looking at the seat first, then stops", async () => {
    const f = h = await memberFixture();
    const asked: number[] = [];
    f.host.onRebind = () => {
      asked.push(f.clock.now());
      return unclear;
    };
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => asked.length === 1);
    await f.clock.advance(29_999);
    expect(asked).toHaveLength(1);
    expect(f.run(MEMBER.thread)?.state).toBe("confirming");
    await f.clock.advance(1);
    expect(asked).toHaveLength(2);
    await f.clock.advance(30_000);
    expect(asked).toHaveLength(3);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "stopped", 10_000);

    expect(asked[1]! - asked[0]!).toBe(30_000);
    expect(asked[2]! - asked[1]!).toBe(30_000);
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "stopped", noteCode: "groupRebindFailed" });
    expect(f.run(MEMBER.thread)!.batons).toHaveLength(1);
    await f.clock.advance(300_000);
    expect(f.host.rebinds).toHaveLength(3);
    // One look before each swap, and one more after the last, where no round follows. Never two for the same swap.
    const look = `list:${MEMBER.thread}`;
    const swap = `rebind:${SUCCESSOR}`;
    expect(f.host.groupLog).toEqual([look, look, swap, look, swap, look, swap, look]);
    expect(f.host.groupNotices).toEqual([]);
    expect(seatThread(f)).toBe(MEMBER.thread);
    expect(f.notices.filter(({ kind }) => kind === "groupRebindFailed")).toHaveLength(1);
  });

  it("succeeds on a second swap after the first got no answer and had not moved the seat", async () => {
    const f = h = await memberFixture();
    let calls = 0;
    f.host.onRebind = (request) => ++calls === 1 ? unclear : f.host.applyRebind(request);
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    expect(f.host.rebinds).toHaveLength(2);
    expect(f.host.groupNotices).toHaveLength(1);
  });

  it("looks at the seat again before the second swap, so a first swap that landed late is not asked for twice", async () => {
    const f = h = await memberFixture();
    let landing: Parameters<typeof f.host.applyRebind>[0] | undefined;
    let landed = false;
    f.host.onRebind = (request) => {
      landing = request;
      return unclear;
    };
    f.host.onGroupList = (threadId) => {
      // The swap that got no answer takes effect after the first round's look, before the second round's.
      if (landing && !landed && threadId === MEMBER.thread) {
        landed = true;
        f.host.applyRebind(landing);
      }
      return f.host.seatsFor(threadId);
    };
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    expect(f.host.rebinds).toHaveLength(1);
    expect(f.host.groupNotices).toHaveLength(1);
  });

  it("does not take the host's refusal at its word when an earlier swap may have landed: it looks once more", async () => {
    const f = h = await memberFixture();
    let calls = 0;
    f.host.onRebind = (request) => {
      if (++calls === 1) return unclear;
      // The seat is already the new session, so the real host refuses the second swap to it.
      f.host.applyRebind(request);
      return { outcome: "rejected", errorCode: "INVALID_ARGUMENT" };
    };
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    expect(f.run(MEMBER.thread)!.noteCode).toBeUndefined();
    expect(f.host.rebinds).toHaveLength(2);
  });

  it("does not ask blind when the seat cannot be read: a failed look uses up the round", async () => {
    const f = h = await memberFixture();
    f.host.onRebind = () => unclear;
    let failing = false;
    f.host.onGroupList = (threadId) => {
      if (failing) throw Object.assign(new Error("Synthetic list failure"), { code: "HTTP_ERROR" });
      return f.host.seatsFor(threadId);
    };
    await untilSwapAsked(f);
    failing = true;
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "stopped");
    // One swap asked, every look after it failed: nothing was asked a second time without knowing the seat.
    expect(f.host.rebinds).toHaveLength(1);
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "stopped", noteCode: "groupRebindFailed" });
  });

  describe("after a restart in the middle of the swap", () => {
    it("looks first and, finding the seat already moved, enters running without a second swap", async () => {
      const f = h = await memberFixture();
      // The seat moved on the host, but the answer never came back before the backend went down.
      f.host.onRebind = (request) => {
        f.host.applyRebind(request);
        return new Promise<GroupRebindResult>(() => {});
      };
      await untilSwapAsked(f);
      await f.clock.advance(5_000);
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "confirming", batons: [{ threadId: MEMBER.thread }] });

      f.host.onRebind = (request) => f.host.applyRebind(request);
      f.host.groupLog.length = 0;
      await f.launch();
      await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
      expect(f.host.rebinds).toHaveLength(1);
      // The holder no longer sits on the seat and the new session does: nothing is asked of the host but the two reads.
      expect(f.host.groupLog).toEqual([`list:${MEMBER.thread}`, `list:${SUCCESSOR}`, `notice:${ROOM.id}`]);
    });

    it("looks first and, finding the seat unmoved, asks for the swap", async () => {
      const f = h = await memberFixture();
      f.host.onRebind = () => new Promise<GroupRebindResult>(() => {});
      await untilSwapAsked(f);
      await f.clock.advance(5_000);

      f.host.onRebind = (request) => f.host.applyRebind(request);
      f.host.groupLog.length = 0;
      await f.launch();
      await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
      expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
      // The holder still sits on the seat, so the swap is asked for (again): it had never landed.
      expect(f.host.groupLog).toEqual([`list:${MEMBER.thread}`, `rebind:${SUCCESSOR}`, `notice:${ROOM.id}`]);
    });
  });

  it("never moves the seat for a session whose task was not confirmed", async () => {
    const f = h = await memberFixture();
    f.host.onStart = (request) => {
      const accepted = f.host.accept(request);
      f.host.threads.get(SUCCESSOR)!.hasFirstTurn = false;
      return accepted;
    };
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "needsUser", 700_000);
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "needsUser", noteCode: "emptySession", hold: true });
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupNotices).toEqual([]);
  });

  it("carries the replay point from one baton to the next and moves the seat from the baton that sat on it", async () => {
    const f = h = await memberFixture();
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    expect(f.host.rebinds[0]).toEqual({ roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR, redeliverFrom: 9 });

    // The first baton fails on quota in a turn that the group delivered, with messages 31 and 30.
    f.host.threads.get(SUCCESSOR)!.task = groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [31, 30] });
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.rebinds.length === 2 && f.run(MEMBER.thread)?.state === "running" && f.run(MEMBER.thread)!.batons.length === 3);
    const run = f.run(MEMBER.thread)!;
    expect(run.batons.map(({ threadId }) => threadId)).toEqual([MEMBER.thread, SUCCESSOR, SECOND]);
    expect(f.host.rebinds[1]).toEqual({ roomId: ROOM.id, memberId: MEMBER.id, threadId: SECOND, redeliverFrom: 30 });
    expect(run.group).toMatchObject({ seatedThreadId: SECOND, redeliverFrom: 30 });
    expect(seatThread(f)).toBe(SECOND);
    expect(f.host.groupNotices.map(({ content }) => content)).toEqual([noticeText("codex"), noticeText("codex")]);
    expect(await linkPairs(f)).toEqual([`${SUCCESSOR}>${SECOND}`, `${MEMBER.thread}>${SUCCESSOR}`]);
  });

  it("replays nothing for the next baton when the turn that failed was not delivered by the group", async () => {
    const f = h = await memberFixture();
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");

    // A private message to the member: no group tag, so no replay point.
    f.host.threads.get(SUCCESSOR)!.task = "Please carry on with the private task.";
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.rebinds.length === 2 && f.run(MEMBER.thread)?.state === "running" && f.run(MEMBER.thread)!.batons.length === 3);
    expect(f.run(MEMBER.thread)!.batons).toHaveLength(3);
    expect(f.host.rebinds[1]).toEqual({ roomId: ROOM.id, memberId: MEMBER.id, threadId: SECOND });
    expect(f.host.rebinds[1]).not.toHaveProperty("redeliverFrom");
    expect(f.run(MEMBER.thread)!.group).not.toHaveProperty("redeliverFrom");
    expect(seatThread(f)).toBe(SECOND);
  });

  it("waits and tries again for a baton whose failed turn cannot be read yet, and falls back after two minutes", async () => {
    const f = h = await memberFixture();
    await untilSwapAsked(f);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");

    f.host.status(SUCCESSOR, "failed", QUOTA);
    const readable = f.host.messages.bind(f.host);
    f.host.onMessages = (id) => {
      if (id === SUCCESSOR) throw new Error("Synthetic message read unavailable");
      return readable(id);
    };
    await f.clock.advance(60_000);
    // Not claimed yet, so no next baton and no swap.
    expect(f.run(MEMBER.thread)?.batons).toHaveLength(2);
    expect(f.host.rebinds).toHaveLength(1);
    await advanceUntil(f, () => f.host.rebinds.length === 2 && f.run(MEMBER.thread)?.state === "running", 400_000);
    expect(f.host.rebinds[1]).toEqual({ roomId: ROOM.id, memberId: MEMBER.id, threadId: SECOND });
  });

  it("gives the new session a link to the old member only once the seat has moved", async () => {
    const f = h = await memberFixture();
    const swap = deferred<GroupRebindResult>();
    f.host.onRebind = (request) => {
      f.host.applyRebind(request);
      return swap.promise;
    };
    await untilSwapAsked(f);
    await f.clock.advance(150_000);
    expect(f.run(MEMBER.thread)?.state).toBe("confirming");
    expect(await linkPairs(f)).toEqual([]);
    swap.resolve({ outcome: "rebound" });
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    await f.clock.advance(150_000);
    expect(await linkPairs(f)).toEqual([`${MEMBER.thread}>${SUCCESSOR}`]);
  });
});
