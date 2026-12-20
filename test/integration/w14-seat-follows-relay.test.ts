import { afterEach, describe, expect, it } from "vitest";
import { GROUP_MEMBER_RULE, GROUP_SEAT_UNKNOWN_RULE } from "../../src/core/group.js";
import type { PersistedState } from "../../src/core/model.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { fixture, groupTurnText, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, groupChain, linkPairs, memberFixture, MEMBER, ROOM } from "./g2-fixture.js";

// W14 (design D18, §6.12): a conversation that sits on a group seat when its quota runs out is relayed with the seat,
// whoever delivered the turn that failed. The seat follows every baton, and a replay is asked for only when the failed
// turn came from the group.
let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SUCCESSOR = "successor-1";
const SECOND = "successor-2";
const CHILD_NOTE = "<subagent_notification>The delegated sub-session timed out.</subagent_notification>";
const PRIVATE_CHAT = "Please carry on with the private task.";
const claimKey = `${MEMBER.thread}:turn-${MEMBER.thread}`;

/** A group member whose failed turn did not come from the group. Returns the launched fixture. */
async function seatedFixture(
  options: Parameters<typeof fixture>[0] = {},
  task = CHILD_NOTE,
  seed: Partial<PersistedState> = {},
): Promise<Fixture> {
  const f = await fixture(options);
  await f.seed({ chains: [groupChain], ...seed });
  f.host.add(MEMBER.thread, { harnessId: "codex", title: "Member A", task });
  f.host.status(MEMBER.thread, "failed", QUOTA);
  f.host.addGroup(ROOM.id, ROOM.title, [{ threadId: MEMBER.thread, memberId: MEMBER.id, displayName: MEMBER.name }]);
  await f.launch();
  return f;
}

const running = (f: Fixture) => () => f.run(MEMBER.thread)?.state === "running";
const seatOwner = (f: Fixture) => f.host.seatOf(ROOM.id, MEMBER.id)?.threadId;
// The fake host's new sessions run on its synthetic model.
const noticeText = (agent: string) => `[Relay Baton] ${MEMBER.name} ran out of quota. ${agent} · synthetic-model takes over with the same name and role.`;

describe("D18 the seat follows the relay whoever delivered the turn that failed", () => {
  it.each([
    ["a child session's notification", CHILD_NOTE],
    ["a private chat", PRIVATE_CHAT],
  ])("relays a seated member whose failed turn was %s, with the seat, no replay and a notice to the group", async (_name, task) => {
    const f = h = await seatedFixture({}, task);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));

    // The seat is found for every quota failure and goes into the run with the claim.
    expect(f.host.groupListReads).toEqual([MEMBER.thread]);
    expect(f.latest.incidents).toEqual([]);
    const created = f.run(MEMBER.thread)!;
    expect(created).toMatchObject({
      state: "grace",
      group: { roomId: ROOM.id, memberId: MEMBER.id, roomTitle: ROOM.title, displayName: MEMBER.name },
    });
    expect(created.group).not.toHaveProperty("redeliverFrom");
    const claim = f.observedWrites.find((state) => claimKey in state.handled)!;
    expect(claim.runs[0]!.group).toEqual(created.group);

    await advanceUntil(f, running(f));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running", group: { seatedThreadId: SUCCESSOR } });
    // Swapped without a replay point: nothing the group sent is waiting for the new session.
    expect(f.host.rebinds).toEqual([{ roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR }]);
    expect(seatOwner(f)).toBe(SUCCESSOR);
    expect(f.host.groupNotices).toEqual([{ roomId: ROOM.id, content: noticeText("codex") }]);
    expect(await linkPairs(f)).toEqual([`${MEMBER.thread}>${SUCCESSOR}`]);

    // The task being handed over is the member's own, not "Ready": the usual rules and not the group's.
    const taskText = f.host.requests[0]!.task;
    expect(taskText).toContain("## Rules");
    expect(taskText).not.toContain("reply only \"Ready\"");
    expect(taskText).not.toContain("You are taking over the member");
  });

  it("keeps asking for the replay when the failed turn did come from the group", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)?.group).toMatchObject({ roomId: ROOM.id, redeliverFrom: 9 });
    await advanceUntil(f, running(f));
    expect(f.host.rebinds).toEqual([{ roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR, redeliverFrom: 9 }]);
    expect(f.host.requests[0]!.task).toContain("You are taking over the member Frontend");
    expect(f.host.groupNotices).toHaveLength(1);
  });

  it("moves the seat from each baton to the next, without a replay, when the batons fail one after another", async () => {
    const f = h = await seatedFixture({}, PRIVATE_CHAT);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));
    expect(seatOwner(f)).toBe(SUCCESSOR);

    // The first baton runs out of quota too, on a notification, and the seat goes on to the third session.
    f.host.threads.get(SUCCESSOR)!.task = CHILD_NOTE;
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.rebinds.length === 2 && running(f)() && f.run(MEMBER.thread)!.batons.length === 3);
    const run = f.run(MEMBER.thread)!;
    expect(run.batons.map(({ threadId }) => threadId)).toEqual([MEMBER.thread, SUCCESSOR, SECOND]);
    expect(f.host.rebinds[1]).toEqual({ roomId: ROOM.id, memberId: MEMBER.id, threadId: SECOND });
    expect(run.group).toMatchObject({ seatedThreadId: SECOND });
    expect(seatOwner(f)).toBe(SECOND);
    expect(f.host.groupNotices).toHaveLength(2);
    expect(await linkPairs(f)).toEqual([`${SUCCESSOR}>${SECOND}`, `${MEMBER.thread}>${SUCCESSOR}`]);
  });

  it("replays from the group when a later baton fails on a turn the group delivered", async () => {
    const f = h = await seatedFixture({}, PRIVATE_CHAT);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));

    f.host.threads.get(SUCCESSOR)!.task = groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [31, 30] });
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.rebinds.length === 2 && running(f)() && f.run(MEMBER.thread)!.batons.length === 3);
    expect(f.host.rebinds[1]).toEqual({ roomId: ROOM.id, memberId: MEMBER.id, threadId: SECOND, redeliverFrom: 30 });
  });

  it("treats the old session as already handed over when it is woken and fails again once the seat has moved", async () => {
    const f = h = await seatedFixture({}, CHILD_NOTE);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));
    expect(seatOwner(f)).toBe(SUCCESSOR);
    const runs = f.latest.runs.length;
    const reads = f.host.groupListReads.length;

    // The original session is woken by another notification, later than the hand-over, and runs out of quota again: it
    // sits nowhere now.
    await f.clock.advance(5_000);
    const thread = f.host.threads.get(MEMBER.thread)!;
    thread.task = CHILD_NOTE;
    thread.view = { ...thread.view, turn: { turnId: "turn-member-a-2", status: "running" } };
    f.host.status(MEMBER.thread, "failed", QUOTA);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));

    expect(f.host.groupListReads.length).toBe(reads + 1);
    expect(f.latest.runs).toHaveLength(runs);
    expect(f.latest.incidents).toEqual([
      expect.objectContaining({ rule: "alreadyHandedOff", handedOffTo: SUCCESSOR, turnId: "turn-member-a-2" }),
    ]);
    expect(f.host.rebinds).toHaveLength(1);
    expect(seatOwner(f)).toBe(SUCCESSOR);
  });
});

describe("D18 groupMembers remind: every session that sits on a seat is only reminded", () => {
  it.each([
    ["a child session's notification", CHILD_NOTE],
    ["a private chat", PRIVATE_CHAT],
  ])("records groupMember, with the group's names, for a seated member whose failed turn was %s", async (_name, task) => {
    const f = h = await seatedFixture({ settings: { groupMembers: "remind" } }, task);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));

    expect(f.latest.runs).toEqual([]);
    expect(f.latest.pools).toEqual({});
    expect(f.latest.handled).toHaveProperty(claimKey);
    expect(f.latest.incidents).toEqual([expect.objectContaining({
      threadId: MEMBER.thread, kind: "notRelayed", rule: GROUP_MEMBER_RULE, group: { room: ROOM.title, member: MEMBER.name },
    })]);
    expect(f.host.requests).toEqual([]);
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupNotices).toEqual([]);
    expect(f.notices).toEqual([{ kind: "groupMember", harnessName: "codex" }]);
    expect(f.host.groupListReads).toEqual([MEMBER.thread]);
    // Neither the room nor the member reaches the notification.
    for (const name of [ROOM.title, MEMBER.name]) expect(JSON.stringify(f.notices)).not.toContain(name);
  });

  it("names no group when the member sits on several seats, and still only reminds", async () => {
    const f = h = await seatedFixture({ settings: { groupMembers: "remind" } });
    f.host.addGroup("room-2", "Review", [{ threadId: MEMBER.thread, memberId: "member-2", displayName: "Backend" }]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.latest.runs).toEqual([]);
    expect(f.latest.incidents).toHaveLength(1);
    expect(f.latest.incidents[0]).toMatchObject({ rule: GROUP_MEMBER_RULE });
    expect(f.latest.incidents[0]).not.toHaveProperty("group");
  });

  it("relays a conversation that sits on no seat as an ordinary one", async () => {
    const f = h = await seatedFixture({ settings: { groupMembers: "remind" } });
    f.host.groups.clear();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "grace" });
    expect(f.run(MEMBER.thread)).not.toHaveProperty("group");
    expect(f.latest.incidents).toEqual([]);
  });

  it("relays as an ordinary conversation when the seat cannot be looked up", async () => {
    const f = h = await seatedFixture({ settings: { groupMembers: "remind" } });
    f.host.groupApi = "error";
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "grace" });
    expect(f.run(MEMBER.thread)).not.toHaveProperty("group");
  });
});

describe("D18 when the seat cannot be found", () => {
  it.each([
    ["the host does not know the group routes", (f: Fixture) => { f.host.groupApi = "unsupported"; }],
    ["the group list fails", (f: Fixture) => { f.host.groupApi = "error"; }],
  ])("relays as an ordinary conversation, without a seat, when %s and the turn was not the group's", async (_name, arrange) => {
    const f = h = await seatedFixture();
    arrange(f);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    // The list is asked once and not waited for; the failure is relayed all the same.
    expect(f.host.groupListReads).toEqual([MEMBER.thread]);
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "grace" });
    expect(f.run(MEMBER.thread)).not.toHaveProperty("group");
    expect(f.latest.incidents).toEqual([]);

    await advanceUntil(f, running(f));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running" });
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupNotices).toEqual([]);
    expect(seatOwner(f)).toBe(MEMBER.thread);
  });

  it("only reminds, with groupSeatUnknown, when the turn was the group's and the group list fails", async () => {
    const f = h = await memberFixture();
    f.host.groupApi = "error";
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.latest.runs).toEqual([]);
    expect(f.latest.incidents).toEqual([expect.objectContaining({ rule: GROUP_SEAT_UNKNOWN_RULE })]);
  });

  it.each([
    ["the member sits on two seats", (f: Fixture) => {
      f.host.addGroup("room-2", "Review", [{ threadId: MEMBER.thread, memberId: "member-2", displayName: "Backend" }]);
    }],
    ["the member is muted", (f: Fixture) => { f.host.groups.get(ROOM.id)!.members[0]!.status = "muted"; }],
    ["the member was removed", (f: Fixture) => { f.host.groups.get(ROOM.id)!.members[0]!.status = "removed"; }],
  ])("relays without moving any seat when it is unclear which seat is meant: %s", async (_name, arrange) => {
    const f = h = await seatedFixture();
    arrange(f);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "grace" });
    expect(f.run(MEMBER.thread)).not.toHaveProperty("group");
    await advanceUntil(f, running(f));
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "running" });
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupNotices).toEqual([]);
    expect(f.latest.incidents).toEqual([]);
  });
});

describe("D18 a seated child conversation: the relay of a child (§6.10) and the seat go together", () => {
  it("starts the new session under the parent, tells the parent, and moves the seat", async () => {
    const f = h = await fixture({ language: "zh" });
    await f.seed({ chains: [groupChain] });
    f.host.add("parent");
    f.host.complete("parent");
    f.host.add(MEMBER.thread, { harnessId: "codex", title: "Member A", task: CHILD_NOTE });
    f.host.children.set("parent", [MEMBER.thread]);
    f.host.addGroup(ROOM.id, ROOM.title, [{ threadId: MEMBER.thread, memberId: MEMBER.id, displayName: MEMBER.name }]);
    await f.launch();
    f.host.status(MEMBER.thread, "failed", QUOTA);
    await f.clock.advance(20_000);

    expect(f.run(MEMBER.thread)).toMatchObject({
      state: "grace", parentThreadId: "parent", group: { roomId: ROOM.id, memberId: MEMBER.id },
    });
    expect(f.host.mailbox).toEqual([
      { threadId: "parent", message: `[接力棒] 子对话 codex://threads/${MEMBER.thread} 额度用完。接力棒会按接力链让下一步接着做，新会话挂在你下面，不用重新派。结束时会再通知你。` },
    ]);

    await advanceUntil(f, running(f));
    expect(f.host.requests.map(({ parentThreadId }) => parentThreadId)).toEqual(["parent"]);
    expect(f.host.rebinds).toEqual([{ roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR }]);
    expect(f.host.groupNotices).toHaveLength(1);

    f.host.complete(SUCCESSOR, "Private final reply");
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "done");
    expect(f.host.mailbox.map(({ threadId }) => threadId)).toEqual(["parent", "parent"]);
    expect(f.host.mailbox[1]!.message).toContain(`codex://threads/${SUCCESSOR}`);
  });
});

describe("D18 the hand-over notes and subscriptions of a relay that is not the group's own", () => {
  it("tells the session that gave up the seat, and the group's relay leaves it alone", async () => {
    const f = h = await seatedFixture({ language: "zh" });
    f.host.add("child-1", { title: "Child task", task: "Private child task" });
    f.host.complete("child-1");
    f.host.children.set(MEMBER.thread, ["child-1"]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));
    await f.clock.advance(120_000);
    // The task is the member's own, so the old session is told what to reply when its child wakes it (§6.11).
    expect(f.host.mailbox).toEqual([
      { threadId: MEMBER.thread, message: expect.stringContaining(`codex://threads/${SUCCESSOR}`) },
    ]);
  });
});

describe("D18 ask before relaying", () => {
  it("asks first for a seated member, showing the group and the member, and moves the seat after the answer", async () => {
    const f = h = await seatedFixture({ settings: { askBeforeRelay: true } });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));

    const asking = (await f.ok(RPC.stateGet)).runs.find(({ originThreadId }) => originThreadId === MEMBER.thread)!;
    expect(asking).toMatchObject({
      state: "asking", group: { roomTitle: ROOM.title, displayName: MEMBER.name },
    });
    expect(asking.asking?.plannedStepId).toBeDefined();
    expect(f.host.requests).toEqual([]);
    expect(f.host.rebinds).toEqual([]);
    // The notification names neither the room nor the member (design §17).
    expect(f.notices).toEqual([expect.objectContaining({ kind: "asking", group: true })]);
    for (const name of [ROOM.title, MEMBER.name]) expect(JSON.stringify(f.notices)).not.toContain(name);

    await f.ok(RPC.runsAnswer, { runId: asking.id, choice: { kind: "plan" } });
    await advanceUntil(f, running(f));
    expect(f.host.rebinds).toEqual([{ roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR }]);
    expect(seatOwner(f)).toBe(SUCCESSOR);
  });

  it("leaves the seat where it is when the user chooses not to relay", async () => {
    const f = h = await seatedFixture({ settings: { askBeforeRelay: true } });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    const asking = (await f.ok(RPC.stateGet)).runs.find(({ originThreadId }) => originThreadId === MEMBER.thread)!;
    await f.ok(RPC.runsAnswer, { runId: asking.id, choice: { kind: "decline" } });
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "stopped", noteCode: "declined" });
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupNotices).toEqual([]);
    expect(seatOwner(f)).toBe(MEMBER.thread);
  });
});

describe("D18 dev.simulateFailure never replaces a group member", () => {
  it.each([
    ["a private turn", PRIVATE_CHAT],
    ["a child session's notification", CHILD_NOTE],
  ])("refuses a conversation that sits on a seat, whose latest turn was %s, and creates nothing", async (_name, task) => {
    const f = h = await seatedFixture({}, task);
    f.host.status(MEMBER.thread, "completed");
    const before = structuredClone(f.latest);

    const answer = await f.rpc(RPC.devSimulateFailure, { threadId: MEMBER.thread });
    expect(answer).toMatchObject({ error: { code: "GROUP_SEAT" } });
    expect([
      "This conversation sits on a group chat seat, so a rehearsal never replaces a group member.",
      "这个会话坐着群座位，演练不换座位。",
    ]).toContain((answer as { error: { message: string } }).error.message);
    expect(f.latest).toEqual(before);
    expect(f.latest.handled).toEqual({});
    expect(f.latest.runs).toEqual([]);
    expect(f.host.requests).toEqual([]);
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupNotices).toEqual([]);
    expect(f.host.groupLog).toEqual([`list:${MEMBER.thread}`]);
    expect(seatOwner(f)).toBe(MEMBER.thread);
  });

  it("refuses a muted member too: any seat that is not removed counts", async () => {
    const f = h = await seatedFixture();
    f.host.groups.get(ROOM.id)!.members[0]!.status = "muted";
    f.host.status(MEMBER.thread, "completed");
    expect(await f.rpc(RPC.devSimulateFailure, { threadId: MEMBER.thread })).toMatchObject({ error: { code: "GROUP_SEAT" } });
    expect(f.latest.runs).toEqual([]);
  });

  it("still simulates a conversation that sits on no seat, and one whose seat cannot be looked up: it cannot move a seat", async () => {
    const f = h = await seatedFixture();
    f.host.status(MEMBER.thread, "completed");
    f.host.groupApi = "error";
    const { runId } = await f.ok(RPC.devSimulateFailure, { threadId: MEMBER.thread });
    expect(f.run(MEMBER.thread)).toMatchObject({ id: runId, state: "grace" });
    expect(f.run(MEMBER.thread)).not.toHaveProperty("group");
    await advanceUntil(f, running(f));
    expect(f.host.rebinds).toEqual([]);
    expect(seatOwner(f)).toBe(MEMBER.thread);
  });
});
