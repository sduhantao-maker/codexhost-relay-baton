import { describe, expect, it } from "vitest";
import {
  groupDelivered, groupNoticeText, groupTagNames, heldSeatLabels, heldSeats, minimumMessageSeq, parseGroupTurn, pickGroupSeat,
  resolveFollowSeat, resolveGroupSeat, seatRoleSlug,
} from "../../src/core/group.js";
import type { GroupSeat } from "../../src/core/ports.js";

describe("parseGroupTurn", () => {
  it("parses both room and member attributes and strips a leading @ from you", () => {
    const message = `<codexhost_group room="设计评审" you="@前端">
<roster version="3"></roster>
<messages>
<msg seq="12" from="@后端" sender_type="agent">请看接口定义</msg>
</messages>
</codexhost_group>`;
    expect(parseGroupTurn(message)).toEqual({ group: { room: "设计评审", member: "前端" } });
  });

  it("handles reversed attribute order and extra attributes in the opening tag", () => {
    const message = '<codexhost_group version="3" you="@后端" note="a > b" room="架构讨论">\n</codexhost_group>';
    expect(parseGroupTurn(message)).toEqual({ group: { room: "架构讨论", member: "后端" } });
  });

  it("omits missing or blank attributes, omits group when both are missing, and ignores attributes on nested tags", () => {
    expect(parseGroupTurn('<codexhost_group room="仅群名">\n<msg you="@假成员"/></codexhost_group>')).toEqual({
      group: { room: "仅群名" },
    });
    expect(parseGroupTurn('<codexhost_group you="@仅成员">\n<msg room="假群名"/></codexhost_group>')).toEqual({
      group: { member: "仅成员" },
    });
    for (const emptyTag of [
      '<codexhost_group>\n<msg room="假群名" you="@假成员"/></codexhost_group>',
      "<codexhost_group/>",
      '<codexhost_group room="   " you="@">',
    ]) {
      const parsed = parseGroupTurn(emptyTag);
      expect(parsed).toEqual({});
      expect(Object.hasOwn(parsed!, "group")).toBe(false);
    }
    expect(parseGroupTurn('<codexhost_group you="无艾特">')).toEqual({ group: { member: "无艾特" } });
    expect(parseGroupTurn('<codexhost_group you="@@双艾特">')).toEqual({ group: { member: "@双艾特" } });
  });

  it("decodes the five XML entities in a single pass before redacting secrets and leaves numeric character refs untouched", () => {
    const message = '<codexhost_group room="A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos; &amp;lt;literal&amp;gt; &#9;&#10;&#13;" you="@O&apos;Brien &amp; Co">';
    expect(parseGroupTurn(message)).toEqual({
      group: {
        room: 'A & B <C> "D" \'E\' &lt;literal&gt; &#9;&#10;&#13;',
        member: "O'Brien & Co",
      },
    });

    const token = `chc_${"K".repeat(43)}`;
    const withSecrets = `<codexhost_group room="API password=&quot;123456&quot; ${token}" you="@ops sk-abc1234567890defg">`;
    const parsed = parseGroupTurn(withSecrets);
    expect(parsed).toEqual({
      group: {
        room: 'API password="***" chc_***',
        member: "ops sk-***",
      },
    });
    expect(parsed?.group?.room).not.toContain("123456");
    expect(parsed?.group?.room).not.toContain(token);
  });

  it("truncates room and member to 160 UTF-16 code units without splitting surrogate pairs", () => {
    const longRoom = "a".repeat(200);
    const boundaryMember = `${"b".repeat(159)}😀tail`;
    expect(parseGroupTurn(`<codexhost_group room="${longRoom}" you="@${boundaryMember}">`)).toEqual({
      group: {
        room: "a".repeat(160),
        member: "b".repeat(159),
      },
    });

    const emojiRoom = "😀".repeat(81);
    const parsed = parseGroupTurn(`<codexhost_group room="${emojiRoom}">`);
    expect(parsed?.group?.room).toBe("😀".repeat(80));
    expect(parsed?.group?.room?.length).toBe(160);
  });

  it("accepts leading whitespace before the opening tag", () => {
    const message = '  \r\n\t <codexhost_group\n  room="空白测试"\n  you="@成员"\n>';
    expect(parseGroupTurn(message)).toEqual({ group: { room: "空白测试", member: "成员" } });
  });

  it.each([
    "普通用户消息",
    "",
    "   \n\t  ",
    '请帮我看一下 <codexhost_group room="讨论" you="@前端">',
    '<codexhost_groups room="讨论" you="@前端">',
    '<codexhost_group2 room="讨论" you="@前端">',
    '<codexhost_group-chat room="讨论" you="@前端">',
    '<codexhost_group_v2 room="讨论" you="@前端">',
    '<CODEXHOST_GROUP room="讨论" you="@前端">',
  ])("returns undefined for non-group message %j", (text) => {
    expect(parseGroupTurn(text)).toBeUndefined();
  });
});

const seat = (roomId: string, title: string, displayName: string, patch: Partial<GroupSeat["member"]> = {}, threadId = "thread-1"): GroupSeat => ({
  roomId, title,
  member: { memberId: `${roomId}-member`, threadId, displayName, status: "active", harnessId: "codex", ...patch },
});

describe("groupTagNames", () => {
  it("returns the names as the tag carries them: decoded, without the @, neither masked nor shortened", () => {
    const token = `chc_${"K".repeat(43)}`;
    const member = "m".repeat(200);
    expect(groupTagNames(`<codexhost_group room="A &amp; B ${token}" you="@${member}">`)).toEqual({ room: `A & B ${token}`, member });
  });

  it("omits what is missing or blank and returns undefined for a turn that is not from a group", () => {
    expect(groupTagNames('<codexhost_group room="只有群名">')).toEqual({ room: "只有群名" });
    expect(groupTagNames('<codexhost_group room="  " you="@">')).toEqual({ room: "  " });
    expect(groupTagNames("<codexhost_group>")).toEqual({});
    expect(groupTagNames("plain message")).toBeUndefined();
  });
});

describe("minimumMessageSeq", () => {
  const messages = (...seqs: string[]) => `<codexhost_group room="r" you="@m">\n<messages>\n${
    seqs.map((value) => `<msg seq="${value}" from="@b" sender_type="agent">body</msg>`).join("\n")}\n</messages>\n</codexhost_group>`;

  it("takes the smallest of all the messages in the turn", () => {
    expect(minimumMessageSeq(messages("12", "9", "30"))).toBe(9);
    expect(minimumMessageSeq(messages("7"))).toBe(7);
  });

  it.each(["0", "-3", "007", "1.5", "1e3", "+4", "", "abc", "9007199254740993", "9".repeat(400)])(
    "ignores seq=%j because it is not a plain positive decimal integer",
    (value) => {
      expect(minimumMessageSeq(messages(value))).toBeUndefined();
      expect(minimumMessageSeq(messages(value, "21"))).toBe(21);
    },
  );

  it("does not take a marker from an escaped message body or from single quotes", () => {
    expect(minimumMessageSeq('<codexhost_group room="r">\n<msg seq="30" from="@b">typed &lt;msg seq="2" from="@x"&gt;</msg>')).toBe(30);
    expect(minimumMessageSeq("<codexhost_group room='r'>\n<msg seq='5'>x</msg>")).toBeUndefined();
    expect(minimumMessageSeq("no markers")).toBeUndefined();
  });
});

describe("pickGroupSeat", () => {
  const names = { room: "Design", member: "Frontend" };

  it("takes a single seat as it is, even if the tag names something else", () => {
    const only = seat("r1", "Other title", "Other name");
    expect(pickGroupSeat([only], "thread-1", names)).toBe(only);
    expect(pickGroupSeat([only], "thread-1", undefined)).toBe(only);
  });

  it("ignores the seats of other threads and a removed one", () => {
    const mine = seat("r1", "Design", "Frontend");
    const others = [seat("r2", "Design", "Frontend", {}, "thread-2"), seat("r3", "Design", "Frontend", { status: "removed" })];
    expect(pickGroupSeat([...others, mine], "thread-1", names)).toBe(mine);
    expect(pickGroupSeat(others, "thread-1", names)).toBeUndefined();
    expect(pickGroupSeat([], "thread-1", names)).toBeUndefined();
  });

  it("with several seats compares the display name, not only the title", () => {
    const frontend = seat("r1", "Design", "Frontend");
    const backend = seat("r2", "Design", "Backend");
    expect(pickGroupSeat([backend, frontend], "thread-1", names)).toBe(frontend);
    expect(pickGroupSeat([backend, frontend], "thread-1", { room: "Design", member: "Backend" })).toBe(backend);
    expect(pickGroupSeat([backend, frontend], "thread-1", { room: "Design", member: "frontend" })).toBeUndefined();
  });

  it("with several seats compares the title, not only the display name", () => {
    const design = seat("r1", "Design", "Frontend");
    const review = seat("r2", "Review", "Frontend");
    expect(pickGroupSeat([design, review], "thread-1", names)).toBe(design);
    expect(pickGroupSeat([design, review], "thread-1", { room: "Review", member: "Frontend" })).toBe(review);
    expect(pickGroupSeat([design, review], "thread-1", { room: "Elsewhere", member: "Frontend" })).toBeUndefined();
  });

  it("gives up on several seats when the tag lacks a name or two seats fit it equally", () => {
    const first = seat("r1", "Design", "Frontend");
    const second = seat("r2", "Design", "Frontend");
    expect(pickGroupSeat([first, second], "thread-1", names)).toBeUndefined();
    expect(pickGroupSeat([first, seat("r3", "Review", "Frontend")], "thread-1", { room: "Design" })).toBeUndefined();
    expect(pickGroupSeat([first, seat("r3", "Review", "Frontend")], "thread-1", { member: "Frontend" })).toBeUndefined();
    expect(pickGroupSeat([first, seat("r3", "Review", "Frontend")], "thread-1", undefined)).toBeUndefined();
  });
});

describe("resolveGroupSeat", () => {
  const turn = (you = "Frontend", seqs = [12, 9]) => `<codexhost_group room="Design" you="@${you}">\n${
    seqs.map((value) => `<msg seq="${value}" from="@b">x</msg>`).join("\n")}\n</codexhost_group>`;

  it("returns the seat with the ids, the smallest sequence number and the names masked and shortened", () => {
    const token = `chc_${"Q".repeat(43)}`;
    const found = resolveGroupSeat([seat("room-1", `Design ${token}`, "n".repeat(200))], "thread-1", turn());
    expect(found).toEqual({
      found: true,
      seat: { roomId: "room-1", memberId: "room-1-member", roomTitle: "Design chc_***", displayName: "n".repeat(160), redeliverFrom: 9 },
    });
  });

  it.each([
    ["the thread has no seat", [], turn(), "noSeat"],
    ["several seats and none fits the tag", [seat("a", "Design", "One"), seat("b", "Design", "Two")], turn("Three"), "noSeat"],
    ["the member is muted", [seat("a", "Design", "Frontend", { status: "muted" })], turn(), "muted"],
    ["the turn has no sequence number", [seat("a", "Design", "Frontend")], turn("Frontend", []), "noSequence"],
    ["the room id cannot be stored", [seat("remote:" + "x".repeat(200), "Design", "Frontend")], turn(), "unusableId"],
    ["the member id cannot be stored", [seat("a", "Design", "Frontend", { memberId: 'has"quote' })], turn(), "unusableId"],
  ] as const)("finds no seat when %s", (_name, seats, text, reason) => {
    expect(resolveGroupSeat(seats, "thread-1", text)).toEqual({ found: false, reason });
  });
});

describe("groupNoticeText", () => {
  it("says who ran out and who takes over, in the language of the backend", () => {
    expect(groupNoticeText("zh", { name: "前端", agent: "Claude Code", model: "claude-opus-5-5" }))
      .toBe("[接力棒] 前端 的额度用完了，接下来由 Claude Code · claude-opus-5-5 接替，名字和角色不变。");
    expect(groupNoticeText("en", { name: "Frontend", agent: "Claude Code", model: "claude-opus-5-5" }))
      .toBe("[Relay Baton] Frontend ran out of quota. Claude Code · claude-opus-5-5 takes over with the same name and role.");
  });

  it("leaves the model out when it is not known", () => {
    expect(groupNoticeText("zh", { name: "前端", agent: "Codex" })).toBe("[接力棒] 前端 的额度用完了，接下来由 Codex 接替，名字和角色不变。");
    expect(groupNoticeText("en", { name: "Frontend", agent: "Codex" }))
      .toBe("[Relay Baton] Frontend ran out of quota. Codex takes over with the same name and role.");
  });

  it("masks secrets and keeps the notice on one line", () => {
    const token = `chc_${"Z".repeat(43)}`;
    const text = groupNoticeText("en", { name: `Front\nend ${token}`, agent: " Co\tdex ", model: "m" });
    expect(text).toBe("[Relay Baton] Front end chc_*** ran out of quota. Co dex · m takes over with the same name and role.");
    expect(text).not.toContain(token);
    expect(text).not.toContain("\n");
  });
});

// W14 (D18, §6.12): the seat of a conversation whose failed turn the group did not deliver.
describe("the seat that follows a failure the group did not deliver", () => {
  const seatOf = (roomId: string, status: GroupSeat["member"]["status"] = "active", threadId = "thread-1"): GroupSeat => ({
    roomId, title: `Room ${roomId}`,
    member: { memberId: `member-${roomId}`, threadId, displayName: `Name ${roomId}`, status, harnessId: "codex" },
  });

  it("holds the seats of the thread that are not removed", () => {
    const seats = [seatOf("a"), seatOf("b", "removed"), seatOf("c", "muted"), seatOf("d", "active", "thread-2")];
    expect(heldSeats(seats, "thread-1").map(({ roomId }) => roomId)).toEqual(["a", "c"]);
    expect(heldSeats([], "thread-1")).toEqual([]);
  });

  it("takes the one seat it holds, with no replay point", () => {
    const found = resolveFollowSeat([seatOf("a")]);
    expect(found).toEqual({ found: true, seat: { roomId: "a", memberId: "member-a", roomTitle: "Room a", displayName: "Name a" } });
    expect(found.found && Object.hasOwn(found.seat, "redeliverFrom")).toBe(false);
  });

  it.each([
    ["no seat", [] as GroupSeat[], "noSeat"],
    ["two seats, which cannot be told apart", [seatOf("a"), seatOf("b")], "ambiguous"],
    ["a muted member, whom the group does not wake", [seatOf("a", "muted")], "muted"],
    ["a room id that cannot be stored", [seatOf("x".repeat(200))], "unusableId"],
  ])("takes none for %s", (_name, held, reason) => {
    expect(resolveFollowSeat(held)).toEqual({ found: false, reason });
  });

  it("masks and shortens the names it keeps", () => {
    const token = `chc_${"Q".repeat(43)}`;
    const found = resolveFollowSeat([{ ...seatOf("a"), title: `Design ${token}`, member: { ...seatOf("a").member, displayName: "N".repeat(300) } }]);
    expect(found.found && found.seat.roomTitle).toBe("Design chc_***");
    expect(found.found && found.seat.displayName.length).toBeLessThanOrEqual(160);
    expect(heldSeatLabels({ ...seatOf("a"), title: `Design ${token}` })).toEqual({ room: "Design chc_***", member: "Name a" });
  });

  it("leaves a blank name out of the labels", () => {
    expect(heldSeatLabels({ ...seatOf("a"), title: "   " })).toEqual({ member: "Name a" });
  });

  it("knows whether the failed turn that a hand-over replaces was the group's by the replay point", () => {
    expect(groupDelivered({})).toBe(false);
    expect(groupDelivered({ group: {} })).toBe(false);
    expect(groupDelivered({ group: { redeliverFrom: 3 } })).toBe(true);
  });
});

// W19 (D24, §6.12): carrying the seat's roleSlug in memory without changing persisted fields.
describe("D24 group seat roleSlug extraction", () => {
  const turn = '<codexhost_group room="Design" you="@Frontend">\n<msg seq="9" from="@b">x</msg>\n</codexhost_group>';

  it("keeps a non-empty roleSlug in resolveGroupSeat and resolveFollowSeat, and omits missing, blank or non-string ones", () => {
    const withRole = seat("room-1", "Design", "Frontend", { roleSlug: "copy-editor" });
    expect(resolveGroupSeat([withRole], "thread-1", turn)).toEqual({
      found: true,
      seat: {
        roomId: "room-1", memberId: "room-1-member", roomTitle: "Design", displayName: "Frontend",
        redeliverFrom: 9, roleSlug: "copy-editor",
      },
    });
    expect(resolveFollowSeat([withRole])).toEqual({
      found: true,
      seat: {
        roomId: "room-1", memberId: "room-1-member", roomTitle: "Design", displayName: "Frontend",
        roleSlug: "copy-editor",
      },
    });

    for (const invalid of [undefined, "", "   ", 42 as unknown as string, null as unknown as string, {} as unknown as string]) {
      const candidate = seat("room-1", "Design", "Frontend", invalid === undefined ? {} : { roleSlug: invalid });
      const groupFound = resolveGroupSeat([candidate], "thread-1", turn);
      expect(groupFound.found).toBe(true);
      expect(groupFound.found && Object.hasOwn(groupFound.seat, "roleSlug")).toBe(false);

      const followFound = resolveFollowSeat([candidate]);
      expect(followFound.found).toBe(true);
      expect(followFound.found && Object.hasOwn(followFound.seat, "roleSlug")).toBe(false);
    }
  });

  it("matches a seat by roomId, memberId, active/muted status and optional threadId in seatRoleSlug", () => {
    const seats = [
      seat("room-1", "Design", "Frontend", { memberId: "m1", roleSlug: "copy-editor" }, "thread-1"),
      seat("room-1", "Design", "Other", { memberId: "m2", roleSlug: "other-role" }, "thread-1"),
      seat("room-2", "Review", "Frontend", { memberId: "m1", roleSlug: "reviewer" }, "thread-1"),
      seat("room-3", "Gone", "Frontend", { memberId: "m3", status: "removed", roleSlug: "gone-role" }, "thread-1"),
      seat("room-4", "Bad", "Frontend", { memberId: "m4", roleSlug: 123 as unknown as string }, "thread-1"),
    ];
    expect(seatRoleSlug(seats, { roomId: "room-1", memberId: "m1" }, "thread-1")).toBe("copy-editor");
    expect(seatRoleSlug(seats, { roomId: "room-1", memberId: "m2" }, "thread-1")).toBe("other-role");
    expect(seatRoleSlug(seats, { roomId: "room-2", memberId: "m1" }, "thread-1")).toBe("reviewer");
    expect(seatRoleSlug(seats, { roomId: "room-1", memberId: "m1" }, "thread-2")).toBeUndefined();
    expect(seatRoleSlug(seats, { roomId: "room-3", memberId: "m3" }, "thread-1")).toBeUndefined();
    expect(seatRoleSlug(seats, { roomId: "room-4", memberId: "m4" }, "thread-1")).toBeUndefined();
    expect(seatRoleSlug(seats, { roomId: "room-9", memberId: "m1" }, "thread-1")).toBeUndefined();
  });
});
