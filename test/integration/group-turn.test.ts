import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GROUP_MEMBER_RULE } from "../../src/core/group.js";
import { GROUP_TURN_READ_TIMEOUT_MS } from "../../src/core/limits.js";
import type { Chain } from "../../src/core/model.js";
import { eventually, fixture, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";

const GROUP_MESSAGE = `<codexhost_group room="设计评审 &amp; 架构" you="@前端">
<roster version="3"></roster>
<messages>
<msg seq="12" from="@后端" sender_type="agent">Synthetic private group body sentinel gamma</msg>
</messages>
</codexhost_group>`;

const ORDINARY_MESSAGE = "Continue the synthetic ordinary conversation.";

const AGY_QUOTA = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 42m31s.";

const overnightChain: Chain = {
  id: "default",
  name: "Overnight chain",
  whenExhausted: "wait",
  steps: [
    { id: "step-claude", harnessId: "claude-code", enabled: true },
    { id: "step-agy", harnessId: "antigravity", enabled: true },
    { id: "step-codex", harnessId: "codex", enabled: true },
  ],
};

// §6.9 is what happens when the user chose to be only reminded (groupMembers: "remind", G2 §6.12). The default,
// which replaces the member, is covered in g2-seat.test.ts and g2-rebind.test.ts.
const remind = { settings: { groupMembers: "remind" as const } };

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

describe("G1 group chat turn handling (groupMembers: remind)", () => {
  it("records a groupMember incident with handled claim and notification without creating a relay run", async () => {
    const f = h = await fixture(remind);
    await f.seed();
    const token = `chc_${"Q".repeat(43)}`;
    f.host.add("group-member", {
      harnessId: "codex",
      title: "群成员标题不应进通知",
      task: `<codexhost_group room="设计评审 &amp; ${token}" you="@前端">\n<messages><msg seq="1" from="@后端" sender_type="agent">Synthetic private group body sentinel alpha</msg></messages>\n</codexhost_group>`,
    });
    f.host.status("group-member", "failed", QUOTA);
    await f.launch();

    const report = f.host.failure("group-member");
    await f.active.reportFailure(report);

    expect(f.latest.runs).toEqual([]);
    expect(f.latest.pools).toEqual({});
    expect(f.latest.handled).toHaveProperty("group-member:turn-group-member");
    expect(f.latest.incidents).toEqual([
      expect.objectContaining({
        threadId: "group-member",
        turnId: "turn-group-member",
        harnessId: "codex",
        kind: "notRelayed",
        rule: GROUP_MEMBER_RULE,
        group: { room: "设计评审 & chc_***", member: "前端" },
      }),
    ]);
    expect(f.observedWrites).toHaveLength(1);
    expect(f.host.requests).toEqual([]);
    expect(f.notices).toEqual([{ kind: "groupMember", harnessName: "codex" }]);

    // I17: secrets, body text, and group labels never leak where forbidden.
    const noticeJson = JSON.stringify(f.notices);
    expect(noticeJson).not.toContain("设计评审");
    expect(noticeJson).not.toContain("前端");
    expect(noticeJson).not.toContain("群成员标题");
    expect(noticeJson).not.toContain(token);
    expect(noticeJson).not.toContain("Synthetic private group body sentinel alpha");

    const files = (await readdir(f.dataDir)).filter((name) => name === "state.json" || name.startsWith("backend.log"));
    for (const file of files) {
      const content = await readFile(path.join(f.dataDir, file), "utf8");
      expect(content).not.toContain(token);
      expect(content).not.toContain("Synthetic private group body sentinel alpha");
    }

    // Re-reporting the same handled turn is a no-op.
    await f.active.reportFailure(report);
    expect(f.latest.incidents).toHaveLength(1);
    expect(f.notices).toHaveLength(1);
  });

  it("starts a normal relay run for an ordinary conversation after reading its first user message", async () => {
    const f = h = await fixture(remind);
    await f.seed();
    f.host.add("ordinary-origin", { task: ORDINARY_MESSAGE });
    f.host.status("ordinary-origin", "failed", QUOTA);
    await f.launch();

    await f.active.reportFailure(f.host.failure("ordinary-origin"));

    expect(f.run("ordinary-origin")).toMatchObject({ state: "grace" });
    expect(f.latest.handled).toHaveProperty("ordinary-origin:turn-ordinary-origin");
    expect(f.latest.incidents).toEqual([]);
  });

  it("omits the group field on a groupMember incident when both room and you attributes are missing", async () => {
    const f = h = await fixture(remind);
    await f.seed();
    f.host.add("group-no-attrs", {
      task: '<codexhost_group>\n<messages><msg seq="1" from="@后端" sender_type="agent">hi</msg></messages>\n</codexhost_group>',
    });
    f.host.status("group-no-attrs", "failed", QUOTA);
    await f.launch();

    await f.active.reportFailure(f.host.failure("group-no-attrs"));

    expect(f.latest.runs).toEqual([]);
    expect(f.latest.handled).toHaveProperty("group-no-attrs:turn-group-no-attrs");
    expect(f.latest.incidents).toHaveLength(1);
    const incident = f.latest.incidents[0]!;
    expect(incident).toMatchObject({
      threadId: "group-no-attrs",
      turnId: "turn-group-no-attrs",
      kind: "notRelayed",
      rule: GROUP_MEMBER_RULE,
    });
    expect(Object.hasOwn(incident, "group")).toBe(false);
    expect(incident.group).toBeUndefined();

    const persisted = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8")) as {
      incidents: Record<string, unknown>[];
    };
    expect(Object.hasOwn(persisted.incidents[0]!, "group")).toBe(false);
    expect(f.notices).toEqual([{ kind: "groupMember", harnessName: "codex" }]);
  });

  it.each(["emptyMessages", "agentOnly"] as const)(
    "immediately starts a relay run without waiting 2 minutes when the matched turn has no text user message (%s)",
    async (shape) => {
      const f = h = await fixture(remind);
      await f.seed();
      f.host.add("image-only-origin");
      f.host.status("image-only-origin", "failed", QUOTA);
      f.host.onMessages = (id) => {
        const view = f.host.messages(id);
        if (id !== "image-only-origin") return view;
        return {
          ...view,
          turns: [{
            ...view.turns[0]!,
            messages: shape === "emptyMessages"
              ? []
              : [{ id: "agent-final", role: "agent", phase: "final", text: "Image received." }],
          }],
        };
      };
      await f.launch();

      const observedAt = f.clock.now();
      await f.active.reportFailure(f.host.failure("image-only-origin", { observedAt }));

      expect(f.clock.now()).toBe(observedAt);
      expect(f.run("image-only-origin")).toMatchObject({ state: "grace" });
      expect(f.latest.handled).toHaveProperty("image-only-origin:turn-image-only-origin");
      expect(f.latest.incidents).toEqual([]);
    },
  );

  it("leaves the failure unclaimed when reading turn messages fails, then handles it once a later report succeeds", async () => {
    const f = h = await fixture(remind);
    await f.seed();
    f.host.add("group-retry", { task: GROUP_MESSAGE });
    f.host.status("group-retry", "failed", QUOTA);
    let failReads = true;
    f.host.onMessages = (id) => {
      if (id === "group-retry" && failReads) throw new Error("Synthetic temporary read error");
      return f.host.messages(id);
    };
    await f.launch();

    const report = f.host.failure("group-retry");
    await f.active.reportFailure(report);
    expect(f.latest.runs).toEqual([]);
    expect(f.latest.incidents).toEqual([]);
    expect(f.latest.handled).toEqual({});
    expect(f.notices).toEqual([]);

    await f.clock.advance(40_000);
    failReads = false;
    await f.active.reportFailure(report);
    expect(f.latest.runs).toEqual([]);
    expect(f.latest.handled).toHaveProperty("group-retry:turn-group-retry");
    expect(f.latest.incidents).toEqual([
      expect.objectContaining({
        threadId: "group-retry",
        kind: "notRelayed",
        rule: GROUP_MEMBER_RULE,
        group: { room: "设计评审 & 架构", member: "前端" },
      }),
    ]);
    expect(f.notices).toEqual([{ kind: "groupMember", harnessName: "codex" }]);
  });

  it("falls back to an ordinary relay run if the turn remains unreadable for 2 minutes", async () => {
    const f = h = await fixture(remind);
    await f.seed();
    f.host.add("unreadable-origin", { task: GROUP_MESSAGE });
    f.host.status("unreadable-origin", "failed", QUOTA);
    f.host.onMessages = (id) => {
      if (id === "unreadable-origin") {
        const view = f.host.messages(id);
        return { ...view, turns: [] };
      }
      return f.host.messages(id);
    };
    await f.launch();

    const report = f.host.failure("unreadable-origin");
    await f.active.reportFailure(report);
    expect(f.latest.handled).toEqual({});
    expect(f.latest.runs).toEqual([]);

    await f.clock.advance(GROUP_TURN_READ_TIMEOUT_MS - 1);
    await f.active.reportFailure(report);
    expect(f.latest.handled).toEqual({});
    expect(f.latest.runs).toEqual([]);

    await f.clock.advance(1);
    await f.active.reportFailure(report);
    expect(f.run("unreadable-origin")).toMatchObject({ state: "grace" });
    expect(f.latest.handled).toHaveProperty("unreadable-origin:turn-unreadable-origin");
    expect(f.latest.incidents).toEqual([]);
  });

  it("handles Antigravity rule-0 completed 429 on a group turn through Monitor and Orchestrator as a groupMember incident", async () => {
    const f = h = await fixture({ settings: { readHostLog: true, groupMembers: "remind" } });
    await f.seed({ chains: [overnightChain] });
    f.host.add("agy-group", {
      harnessId: "antigravity",
      title: "Antigravity group member",
      task: GROUP_MESSAGE,
    });
    await f.launch();
    await f.clock.advance(2_000);
    expect(f.host.resultReads).toContain("agy-group");

    f.host.complete("agy-group", AGY_QUOTA, { progress: "Group turn progress" });
    await f.clock.advance(20_000);
    await eventually(() => expect(f.latest.incidents).toHaveLength(1));

    expect(f.latest.runs).toEqual([]);
    expect(f.latest.pools).toEqual({});
    expect(f.latest.handled).toHaveProperty("agy-group:turn-agy-group");
    expect(f.latest.incidents).toEqual([
      expect.objectContaining({
        threadId: "agy-group",
        turnId: "turn-agy-group",
        harnessId: "antigravity",
        kind: "notRelayed",
        rule: GROUP_MEMBER_RULE,
        group: { room: "设计评审 & 架构", member: "前端" },
      }),
    ]);
    expect(f.notices).toEqual([{ kind: "groupMember", harnessName: "Antigravity" }]);
    expect(f.host.requests).toEqual([]);
  });

  it("paginates readThreadMessages to inspect the matching turn when newer turns exist", async () => {
    const f = h = await fixture(remind);
    await f.seed();
    const thread = f.host.add("multi-turn", { task: "older turn" });
    thread.view.turn = { turnId: "turn-3", status: "failed" };
    f.host.status("multi-turn", "failed", QUOTA);
    const seenRanges: Array<{ from?: number; to?: number } | undefined> = [];
    f.host.onMessages = (id, range) => {
      if (id !== "multi-turn") return f.host.messages(id);
      seenRanges.push(range);
      const base = f.host.result(id);
      if (range === undefined) {
        return {
          ...base,
          totalTurns: 15,
          from: 6,
          to: 15,
          turns: [{
            turnId: "turn-15",
            turnNumber: 15,
            status: "completed",
            messages: [{ id: "u15", role: "user", text: ORDINARY_MESSAGE }],
          }],
        };
      }
      return {
        ...base,
        totalTurns: 15,
        from: 1,
        to: 5,
        turns: [{
          turnId: "turn-3",
          turnNumber: 3,
          status: "failed",
          messages: [{ id: "u3", role: "user", text: GROUP_MESSAGE }],
        }],
      };
    };
    await f.launch();

    await f.active.reportFailure(f.host.failure("multi-turn"));
    expect(seenRanges).toEqual([undefined, { from: 1, to: 5 }]);
    expect(f.latest.runs).toEqual([]);
    expect(f.latest.incidents).toEqual([
      expect.objectContaining({
        threadId: "multi-turn",
        turnId: "turn-3",
        kind: "notRelayed",
        rule: GROUP_MEMBER_RULE,
        group: { room: "设计评审 & 架构", member: "前端" },
      }),
    ]);
  });

  it.each([
    { kind: "group", task: GROUP_MESSAGE },
    { kind: "ordinary", task: ORDINARY_MESSAGE },
  ] as const)("I18 checks $kind turns across read success, temporary failure, and failure past 2 minutes", async ({ kind, task }) => {
    const f = h = await fixture(remind);
    await f.seed();

    // Case 1: read succeeds immediately.
    f.host.add(`${kind}-immediate`, { task });
    f.host.status(`${kind}-immediate`, "failed", QUOTA);

    // Case 2: read fails within 2 minutes, then succeeds before 2 minutes.
    f.host.add(`${kind}-retry`, { task });
    f.host.status(`${kind}-retry`, "failed", QUOTA);

    // Case 3: read fails for 2 full minutes (falls back to ordinary), then read later succeeds.
    f.host.add(`${kind}-fallback`, { task });
    f.host.status(`${kind}-fallback`, "failed", QUOTA);

    // Case 4: read fails at T0, then succeeds on a report arriving after 2 minutes.
    f.host.add(`${kind}-late-success`, { task });
    f.host.status(`${kind}-late-success`, "failed", QUOTA);

    const unreadable = new Set<string>([`${kind}-retry`, `${kind}-fallback`, `${kind}-late-success`]);
    f.host.onMessages = (id) => {
      if (unreadable.has(id)) throw new Error("Synthetic message read unavailable");
      return f.host.messages(id);
    };
    await f.launch();

    // 1. Read succeeds immediately.
    await f.active.reportFailure(f.host.failure(`${kind}-immediate`));
    expect(f.latest.handled).toHaveProperty(`${kind}-immediate:turn-${kind}-immediate`);
    if (kind === "group") {
      expect(f.run(`${kind}-immediate`)).toBeUndefined();
      expect(f.latest.incidents.some((item) => item.threadId === `${kind}-immediate` && item.rule === GROUP_MEMBER_RULE)).toBe(true);
    } else {
      expect(f.run(`${kind}-immediate`)?.state).toBe("grace");
      expect(f.latest.incidents).toEqual([]);
    }

    // 2. Read fails initially -> unclaimed; recovers within 2 minutes -> handled according to message.
    const retryReport = f.host.failure(`${kind}-retry`);
    await f.active.reportFailure(retryReport);
    expect(f.latest.handled[`${kind}-retry:turn-${kind}-retry`]).toBeUndefined();
    expect(f.run(`${kind}-retry`)).toBeUndefined();
    await f.clock.advance(30_000);
    unreadable.delete(`${kind}-retry`);
    await f.active.reportFailure(retryReport);
    expect(f.latest.handled).toHaveProperty(`${kind}-retry:turn-${kind}-retry`);
    if (kind === "group") {
      expect(f.run(`${kind}-retry`)).toBeUndefined();
      expect(f.latest.incidents.some((item) => item.threadId === `${kind}-retry` && item.rule === GROUP_MEMBER_RULE)).toBe(true);
    } else {
      expect(f.run(`${kind}-retry`)?.state).toBe("grace");
    }

    // 3. Read fails for 2 minutes -> unclaimed before 2 min, falls back to ordinary run at 2 min; later success stays claimed.
    const fallbackReport = f.host.failure(`${kind}-fallback`);
    const lateReport = f.host.failure(`${kind}-late-success`);
    await f.active.reportFailure(fallbackReport);
    await f.active.reportFailure(lateReport);
    expect(f.latest.handled[`${kind}-fallback:turn-${kind}-fallback`]).toBeUndefined();
    expect(f.latest.handled[`${kind}-late-success:turn-${kind}-late-success`]).toBeUndefined();

    await f.clock.advance(GROUP_TURN_READ_TIMEOUT_MS - 1);
    await f.active.reportFailure(fallbackReport);
    expect(f.latest.handled[`${kind}-fallback:turn-${kind}-fallback`]).toBeUndefined();
    expect(f.run(`${kind}-fallback`)).toBeUndefined();

    await f.clock.advance(1);
    await f.active.reportFailure(fallbackReport);
    expect(f.latest.handled).toHaveProperty(`${kind}-fallback:turn-${kind}-fallback`);
    expect(f.run(`${kind}-fallback`)?.state).toBe("grace");

    // Once claimed by the 2-minute fallback, a subsequent successful read does not create a groupMember incident or duplicate run.
    unreadable.delete(`${kind}-fallback`);
    const incidentCountBefore = f.latest.incidents.length;
    await f.active.reportFailure(fallbackReport);
    expect(f.latest.incidents).toHaveLength(incidentCountBefore);

    // 4. Read failed at T0, no claim yet, and succeeds at > 2 minutes -> still uses the actual message.
    unreadable.delete(`${kind}-late-success`);
    await f.active.reportFailure(lateReport);
    expect(f.latest.handled).toHaveProperty(`${kind}-late-success:turn-${kind}-late-success`);
    if (kind === "group") {
      expect(f.run(`${kind}-late-success`)).toBeUndefined();
      expect(f.latest.incidents.some((item) => item.threadId === `${kind}-late-success` && item.rule === GROUP_MEMBER_RULE)).toBe(true);
    } else {
      expect(f.run(`${kind}-late-success`)?.state).toBe("grace");
    }
  });
});
