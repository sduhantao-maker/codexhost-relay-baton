import { afterEach, describe, expect, it } from "vitest";
import { GROUP_MEMBER_RULE, GROUP_SEAT_UNKNOWN_RULE } from "../../src/core/group.js";
import { fixture, groupTurnText, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, groupChain, memberFixture, MEMBER, ROOM } from "./g2-fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const claimKey = `${MEMBER.thread}:turn-${MEMBER.thread}`;

/** What a failure that cannot be relayed leaves behind: one incident, the claim, no run, no pool, no request. */
function expectReminderOnly(f: Fixture, rule: string, group: { room?: string; member?: string } | undefined) {
  expect(f.latest.runs).toEqual([]);
  expect(f.latest.pools).toEqual({});
  expect(f.latest.handled).toHaveProperty(claimKey);
  expect(f.latest.incidents).toEqual([expect.objectContaining({ threadId: MEMBER.thread, kind: "notRelayed", rule, ...(group && { group }) })]);
  expect(f.host.requests).toEqual([]);
  expect(f.host.rebinds).toEqual([]);
  expect(f.host.groupNotices).toEqual([]);
  expect(f.notices).toEqual([{ kind: "groupMember", harnessName: "codex" }]);
}

describe("I24 finding the seat of a group member (design §6.12)", () => {
  it("builds a run that carries the seat when the thread sits in exactly one group, written with the claim", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));

    expect(f.run(MEMBER.thread)).toMatchObject({
      state: "grace",
      group: { roomId: ROOM.id, memberId: MEMBER.id, roomTitle: ROOM.title, displayName: MEMBER.name, redeliverFrom: 9 },
    });
    expect(f.latest.incidents).toEqual([]);
    expect(f.host.groupListReads).toEqual([MEMBER.thread]);
    // The seat is in the very commit that claims the failure, not in a later one.
    const claim = f.observedWrites.find((state) => claimKey in state.handled)!;
    expect(claim.runs).toHaveLength(1);
    expect(claim.runs[0]!.group).toEqual(f.run(MEMBER.thread)!.group);
    expect(f.host.rebinds).toEqual([]);
  });

  it("is reached through the monitor too: a member seen running that then fails on quota is relayed with its seat", async () => {
    const f = h = await fixture();
    await f.seed({ chains: [groupChain] });
    f.host.add(MEMBER.thread, { harnessId: "codex", task: groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [12, 9] }) });
    f.host.addGroup(ROOM.id, ROOM.title, [{ threadId: MEMBER.thread, memberId: MEMBER.id, displayName: MEMBER.name }]);
    await f.launch();
    await f.clock.advance(2_000);
    expect(f.host.resultReads).toContain(MEMBER.thread);

    f.host.status(MEMBER.thread, "failed", QUOTA);
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    expect(f.run(MEMBER.thread)).toMatchObject({
      state: "running",
      group: { roomId: ROOM.id, memberId: MEMBER.id, redeliverFrom: 9, seatedThreadId: "successor-1" },
    });
    expect(f.host.seatOf(ROOM.id, MEMBER.id)?.threadId).toBe("successor-1");
    expect(f.host.groupNotices).toHaveLength(1);
    expect(f.latest.incidents).toEqual([]);
  });

  it("takes the group whose room title and member name match the tag when the thread sits in several", async () => {
    const f = h = await memberFixture();
    f.host.addGroup("room-2", "Review", [{ threadId: MEMBER.thread, memberId: "member-2", displayName: MEMBER.name }]);
    f.host.addGroup("room-3", ROOM.title, [{ threadId: MEMBER.thread, memberId: "member-3", displayName: "Backend" }]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)?.group).toMatchObject({ roomId: ROOM.id, memberId: MEMBER.id, redeliverFrom: 9 });
  });

  it("compares the display name that the tag carries, not the handle", async () => {
    const f = h = await memberFixture({}, { you: "frontend-handle" });
    f.host.groups.get(ROOM.id)!.members[0]!.handle = "frontend-handle";
    f.host.addGroup("room-2", "Review", [{ threadId: MEMBER.thread, memberId: "member-2", displayName: "Someone" }]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expectReminderOnly(f, GROUP_SEAT_UNKNOWN_RULE, { room: ROOM.title, member: "frontend-handle" });
  });

  it.each([
    ["no group fits the tag among several", async (f: Fixture) => {
      f.host.addGroup("room-2", "Review", [{ threadId: MEMBER.thread, memberId: "member-2", displayName: MEMBER.name }]);
      f.host.groups.get(ROOM.id)!.title = "Renamed";
    }],
    ["two groups fit the tag equally", async (f: Fixture) => {
      f.host.addGroup("room-2", ROOM.title, [{ threadId: MEMBER.thread, memberId: "member-2", displayName: MEMBER.name }]);
    }],
    ["the thread holds no seat in any group", async (f: Fixture) => { f.host.groups.clear(); }],
    ["the member is muted", async (f: Fixture) => { f.host.groups.get(ROOM.id)!.members[0]!.status = "muted"; }],
    ["the room id is too long to store", async (f: Fixture) => {
      f.host.groups.clear();
      f.host.addGroup(`remote:${"x".repeat(200)}`, ROOM.title, [{ threadId: MEMBER.thread, memberId: MEMBER.id, displayName: MEMBER.name }]);
    }],
    ["the host does not know the group routes", async (f: Fixture) => { f.host.groupApi = "unsupported"; }],
    ["the group list fails", async (f: Fixture) => { f.host.groupApi = "error"; }],
  ])("only reminds, with groupSeatUnknown, when %s", async (_name, arrange) => {
    const f = h = await memberFixture();
    await arrange(f);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expectReminderOnly(f, GROUP_SEAT_UNKNOWN_RULE, { room: ROOM.title, member: MEMBER.name });
    // The list is read once, whatever came back, and a later report of the same failure does not read it again.
    expect(f.host.groupListReads).toEqual([MEMBER.thread]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.host.groupListReads).toEqual([MEMBER.thread]);
    expect(f.latest.incidents).toHaveLength(1);
  });

  it("only reminds, with groupSeatUnknown, when the turn carries no sequence number", async () => {
    const f = h = await memberFixture({}, { seqs: [] });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expectReminderOnly(f, GROUP_SEAT_UNKNOWN_RULE, { room: ROOM.title, member: MEMBER.name });
  });

  it("with groupMembers remind records groupMember as before and does not even ask the host for the seat", async () => {
    const f = h = await memberFixture({ settings: { groupMembers: "remind" } });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expectReminderOnly(f, GROUP_MEMBER_RULE, { room: ROOM.title, member: MEMBER.name });
    expect(f.host.groupListReads).toEqual([]);
    expect(f.host.groupLog).toEqual([]);
  });

  it("follows a change of the setting made before the failure is reported", async () => {
    const f = h = await memberFixture({ settings: { groupMembers: "remind" } });
    await f.ok("settings.update", { patch: { groupMembers: "relay" }, expectSettingsRevision: (await f.ok("state.get")).settingsRevision });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)?.group).toMatchObject({ roomId: ROOM.id });
    expect(f.latest.incidents).toEqual([]);
  });

  it("I17 masks the names in the incident and keeps every name out of the notification", async () => {
    const token = `chc_${"Q".repeat(43)}`;
    const f = h = await memberFixture({}, { room: `Design ${token}`, you: "Front end" });
    f.host.groupApi = "unsupported";
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.latest.incidents[0]?.group).toEqual({ room: "Design chc_***", member: "Front end" });
    const outgoing = JSON.stringify(f.notices);
    for (const secret of [token, "Front end", "Design"]) expect(outgoing).not.toContain(secret);
    expect(JSON.stringify(f.latest)).not.toContain(token);
  });
});
