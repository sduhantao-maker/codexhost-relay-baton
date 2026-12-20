import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import type { WatchedThread } from "../../src/core/rpc.js";
import { eventually, fixture, NOW } from "./fixture.js";
import type { Fixture } from "./fixture.js";

// W11 (§13, I28). User report 2026-12-05, after 0.2.0 was installed with the master switch off: two conversations set
// not to relay showed as "Untitled conversation" with no agent. The monitor only learned titles from the recent scan,
// which does not run with the switch off and never lists a conversation nobody touched for a long time.
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A finished conversation nobody has touched for a month: far outside the recent scan and the 12 hour window. */
function archived(id: string, patch: Parameters<Fixture["host"]["add"]>[1] = {}) {
  h.host.add(id, patch);
  h.host.complete(id);
  h.host.threads.get(id)!.updatedAt = NOW - 30 * DAY;
}

function idle(id: string, age: number, patch: Parameters<Fixture["host"]["add"]>[1] = {}) {
  h.host.add(id, patch);
  h.host.complete(id);
  h.host.threads.get(id)!.updatedAt = NOW - age;
}

const byId = (threads: WatchedThread[]) => Object.fromEntries(threads.map((thread) => [thread.threadId, thread]));
const watching = async () => (await h.ok(RPC.stateGet)).watching;
const readsOf = (id: string) => h.host.resultReads.filter((read) => read === id).length;

async function backendLog(): Promise<string> {
  const file = path.join(h.dataDir, "backend.log");
  await eventually(() => expect(statSync(file, { throwIfNoEntry: false })?.size ?? 0).toBeGreaterThan(0));
  return readFile(file, "utf8");
}

describe("W11 excluded conversations show their title, agent and folder", () => {
  it("with the master switch off: filled in from one read each, and nothing else happens", async () => {
    h = await fixture({ settings: { enabled: false, excludeThreads: ["old-one", "old-two"] } });
    await h.seed();
    archived("old-one", { title: "Quarterly report draft", harnessId: "claude-code", cwd: "/synthetic/report" });
    archived("old-two", { title: "Sampling table check", harnessId: "pi", cwd: "/synthetic/samples" });
    h.host.add("busy-other", { title: "Running, but nothing is being watched" });
    await h.launch();
    await h.clock.advance(1_000);

    const state = await h.ok(RPC.stateGet);
    const threads = byId(state.watching.threads);
    expect(Object.keys(threads).sort()).toEqual(["old-one", "old-two"]);
    expect(threads["old-one"]).toMatchObject({
      title: "Quarterly report draft", harnessId: "claude-code", cwd: "/synthetic/report",
      excluded: true, running: false, topLevel: "unknown",
    });
    expect(threads["old-two"]).toMatchObject({
      title: "Sampling table check", harnessId: "pi", cwd: "/synthetic/samples", excluded: true, running: false,
    });
    expect(threads["old-one"]).not.toHaveProperty("lastActiveAt");
    // The agent is known now, so the "next on quota exhaustion" cell follows the chain from that agent: pi then
    // claude-code. Before, an empty agent was not on the chain and every such row pointed at its first step.
    expect(threads["old-one"]!.next).toEqual({ kind: "step", harnessId: "pi" });
    expect(threads["old-two"]!.next).toEqual({ kind: "step", harnessId: "claude-code" });

    // Display only: not counted, no relay process, no handled record, no scan, no message read, nothing sent.
    expect(state.watching.count).toBe(0);
    expect(h.latest.runs).toEqual([]);
    expect(h.latest.handled).toEqual({});
    expect(await h.ok(RPC.healthGet)).toMatchObject({ monitoring: false, lastScanAt: 0 });
    expect([...h.host.resultReads].sort()).toEqual(["old-one", "old-two"]);
    expect(h.host.catalogReads).toBe(0);
    expect(h.host.messageReads).toEqual([]);
    expect(h.host.requests).toEqual([]);
  });

  it("with the switch on: fills in a conversation the first 50 rows of the recent scan do not reach", async () => {
    h = await fixture({ settings: { excludeThreads: ["old-excluded"] } });
    await h.seed();
    for (let index = 0; index < 60; index++) idle(`filler-${index}`, (index + 1) * 1_000);
    archived("old-excluded", { title: "Archived long ago", harnessId: "claude-code", cwd: "/synthetic/archive" });
    h.host.add("live-one", { title: "Live" });
    await h.launch();
    await h.clock.advance(5_000);

    const state = await h.ok(RPC.stateGet);
    expect(byId(state.watching.threads)["old-excluded"]).toMatchObject({
      title: "Archived long ago", harnessId: "claude-code", cwd: "/synthetic/archive", excluded: true, running: false,
    });
    expect(readsOf("old-excluded")).toBe(1);
    // The running one that is not excluded is the only one counted, and the excluded read made nothing of the other.
    expect(state.watching.count).toBe(1);
    expect(byId(state.watching.threads)["live-one"]).toMatchObject({ running: true, excluded: false });
    expect(h.latest.runs).toEqual([]);
  });

  it("with the switch on: does not read a conversation the recent scan lists", async () => {
    h = await fixture({ settings: { excludeThreads: ["recent-excluded"] } });
    await h.seed();
    idle("recent-excluded", 5 * MINUTE, { title: "Used a few minutes ago", harnessId: "pi", cwd: "/synthetic/recent" });
    h.host.add("live-one");
    await h.launch();
    await h.clock.advance(5_000);
    const threads = byId((await h.ok(RPC.stateGet)).watching.threads);
    expect(threads["recent-excluded"]).toMatchObject({
      title: "Used a few minutes ago", harnessId: "pi", cwd: "/synthetic/recent", excluded: true, running: false,
    });
    expect(threads["recent-excluded"]).toHaveProperty("lastActiveAt", NOW - 5 * MINUTE);
    expect(readsOf("recent-excluded")).toBe(0);
  });

  it("reads each one once: neither more snapshots nor more time ask the host again", async () => {
    h = await fixture({ settings: { enabled: false, excludeThreads: ["old-one", "old-two"] } });
    await h.seed();
    archived("old-one", { title: "One" });
    archived("old-two", { title: "Two" });
    await h.launch();
    await h.clock.advance(1_000);
    expect([...h.host.resultReads].sort()).toEqual(["old-one", "old-two"]);
    const connections = h.host.connectionChecks.length;

    for (let index = 0; index < 20; index++) {
      expect(byId((await watching()).threads)["old-one"]).toMatchObject({ title: "One" });
      await h.ok(RPC.healthGet);
    }
    expect(h.host.resultReads).toHaveLength(2);
    expect(h.host.connectionChecks).toHaveLength(connections);

    await h.clock.advance(30 * MINUTE);
    expect(h.host.resultReads).toHaveLength(2);
    expect(byId((await watching()).threads)["old-two"]).toMatchObject({ title: "Two" });
    expect(h.host.catalogReads).toBe(0);
  });

  it.each([false, true])("leaves a conversation the host cannot read as it was, logs one line with only the task name, and tries again when the list changes, master switch on: %s", async (enabled) => {
    h = await fixture({ settings: { enabled, excludeThreads: ["unreadable"] } });
    await h.seed();
    archived("unreadable", { title: "Private plans for next quarter", harnessId: "pi", cwd: "/synthetic/private" });
    archived("another", { title: "Another" });
    // With the switch on the recent scan lists the newest 50 rows. Fill them, so that these two fall outside the scan.
    if (enabled) for (let index = 0; index < 60; index++) idle(`filler-${index}`, (index + 1) * 1_000);
    h.host.quarantined.add("unreadable");
    await h.launch();
    await h.clock.advance(1_000);
    expect(byId((await watching()).threads)["unreadable"]).toMatchObject({
      title: "", harnessId: "", cwd: "", excluded: true, running: false, topLevel: "unknown",
    });
    expect(h.host.resultReads).toEqual(["unreadable"]);

    // No retry on a timer.
    await h.clock.advance(30 * MINUTE);
    expect(h.host.resultReads).toEqual(["unreadable"]);
    const lines = (await backendLog()).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([{ taskName: "monitorExcludedInfo", errorClass: "Error", errorCode: "TIMEOUT" }]);
    const raw = await backendLog();
    for (const text of ["unreadable", "Private plans", "/synthetic/private", "Synthetic read timeout"]) expect(raw).not.toContain(text);

    // The host can read it now. The next change of the list is the occasion to ask again.
    h.host.quarantined.delete("unreadable");
    const { settingsRevision } = await h.ok(RPC.stateGet);
    await h.ok(RPC.threadsExclude, { threadId: "another", excluded: true, expectSettingsRevision: settingsRevision });
    await h.clock.advance(1_000);
    const threads = byId((await watching()).threads);
    expect(threads["unreadable"]).toMatchObject({ title: "Private plans for next quarter", harnessId: "pi", cwd: "/synthetic/private" });
    expect(threads["another"]).toMatchObject({ title: "Another" });
    expect(h.host.resultReads).toEqual(["unreadable", "unreadable", "another"]);
  });

  // Starting the backend writes the settings once more in the usual case (the thread-link revision), and that write also
  // hands the list to the monitor. Refuse every settings write, so that only the hand-over at start can do it.
  it("hands the list to the monitor at start, without any settings write", async () => {
    h = await fixture({ settings: { enabled: false, excludeThreads: ["old-one"] } });
    await h.seed();
    archived("old-one", { title: "Old one", harnessId: "claude-code", cwd: "/synthetic/old" });
    h.hooks.beforeSettingsWrite = () => { throw new Error("Synthetic: no settings write"); };
    await h.launch();
    await h.clock.advance(1_000);
    expect(byId((await watching()).threads)["old-one"]).toMatchObject({ title: "Old one", harnessId: "claude-code", cwd: "/synthetic/old" });
    expect(h.host.resultReads).toEqual(["old-one"]);
  });

  it("keeps an excluded conversation on the list when the host reports an agent id too long for the list to carry", async () => {
    h = await fixture({ settings: { enabled: false, excludeThreads: ["odd-agent"] } });
    await h.seed();
    archived("odd-agent", { title: "Reported by an odd agent", harnessId: "x".repeat(300), cwd: "/synthetic/odd" });
    await h.launch();
    await h.clock.advance(1_000);
    // The list drops a row with an agent id over 256 characters. This row must stay, or it could not be restored.
    expect(byId((await watching()).threads)["odd-agent"]).toMatchObject({
      title: "Reported by an odd agent", harnessId: "", cwd: "/synthetic/odd", excluded: true,
    });
  });

  it("follows the list: reads a conversation when it is excluded, forgets it when it is restored, reads it again when it is excluded again", async () => {
    h = await fixture({ settings: { enabled: false } });
    await h.seed();
    archived("old-one", { title: "Old one" });
    await h.launch();
    await h.clock.advance(1_000);
    expect((await watching()).threads).toEqual([]);
    expect(h.host.resultReads).toEqual([]);

    const exclude = async (excluded: boolean) => {
      const { settingsRevision } = await h.ok(RPC.stateGet);
      await h.ok(RPC.threadsExclude, { threadId: "old-one", excluded, expectSettingsRevision: settingsRevision });
      await h.clock.advance(1_000);
    };
    await exclude(true);
    expect(byId((await watching()).threads)["old-one"]).toMatchObject({ title: "Old one", excluded: true });
    expect(h.host.resultReads).toEqual(["old-one"]);

    await exclude(false);
    expect((await watching()).threads).toEqual([]);
    h.host.threads.get("old-one")!.view.title = "Old one, renamed";
    await exclude(true);
    expect(byId((await watching()).threads)["old-one"]).toMatchObject({ title: "Old one, renamed", excluded: true });
    expect(h.host.resultReads).toEqual(["old-one", "old-one"]);
  });

  it("clears what it read when the host restarts and reads again, with the switch off", async () => {
    h = await fixture({ settings: { enabled: false, excludeThreads: ["old-one"] } });
    await h.seed();
    archived("old-one", { title: "Before the restart" });
    await h.launch();
    await h.clock.advance(1_000);
    expect(byId((await watching()).threads)["old-one"]).toMatchObject({ title: "Before the restart" });
    expect(h.host.resultReads).toEqual(["old-one"]);

    h.host.threads.get("old-one")!.view.title = "After the restart";
    h.host.generation = "synthetic-generation-2";
    await h.clock.advance(60_000);
    expect(h.host.resultReads).toEqual(["old-one", "old-one"]);
    expect(byId((await watching()).threads)["old-one"]).toMatchObject({ title: "After the restart" });
    expect(h.latest.runs).toEqual([]);
    await h.clock.advance(30 * MINUTE);
    expect(h.host.resultReads).toEqual(["old-one", "old-one"]);
  });

  it("reads with the switch off, and again once it is turned on, without reading what it already has", async () => {
    h = await fixture({ settings: { enabled: false, excludeThreads: ["old-one"] } });
    await h.seed();
    archived("old-one", { title: "Old one" });
    h.host.add("live-one");
    await h.launch();
    await h.clock.advance(1_000);
    let state = await h.ok(RPC.stateGet);
    expect(byId(state.watching.threads)["old-one"]).toMatchObject({ title: "Old one" });
    expect(state.watching.count).toBe(0);

    await h.ok(RPC.settingsUpdate, { patch: { enabled: true }, expectSettingsRevision: state.settingsRevision });
    await h.clock.advance(30_000);
    state = await h.ok(RPC.stateGet);
    expect(byId(state.watching.threads)["old-one"]).toMatchObject({ title: "Old one", harnessId: "codex", excluded: true, running: false });
    expect(byId(state.watching.threads)["live-one"]).toMatchObject({ running: true });
    expect(state.watching.count).toBe(1);
    expect(readsOf("old-one")).toBe(1);
  });
});

// W11 round 2 (§13). User report 2026-12-05, question 4: "the conversations I set not to relay are gone". With a full list
// the cut used to be made in display order, and an excluded conversation the scan never listed has no activity time, so it
// sorted last and was the first to go. What goes first now is an ordinary idle row.
describe("W11 round 2: a full list keeps the conversations set not to relay", () => {
  it("drops the oldest idle conversations first, keeps the excluded ones and the running ones, and keeps the order", async () => {
    h = await fixture({ settings: { excludeThreads: ["archived-excluded"] } });
    await h.seed();
    for (let index = 0; index < 5; index++) h.host.add(`running-${index}`);
    // Fifty rows newer than the archived one fill the first page of the recent scan, so the scan never lists it.
    for (let index = 0; index < 50; index++) idle(`filler-${index}`, (index + 1) * 1_000);
    archived("archived-excluded", { title: "Archived and not relayed", harnessId: "claude-code", cwd: "/synthetic/archive" });
    await h.launch();
    await h.clock.advance(1_000);
    // The recent scan reads one page of 50 at first and afterwards pages through what changed since its boundary (§9.3),
    // and the list uses only those rows. So make 230 conversations change after the first scan.
    for (let index = 0; index < 230; index++) {
      const id = `flood-${String(index).padStart(3, "0")}`;
      h.host.add(id);
      h.host.complete(id);
      h.host.threads.get(id)!.updatedAt = NOW + 2_000 + (230 - index) * 10;
    }
    await h.clock.advance(25_000);
    // The oldest of the flood is set not to relay as well: a row with an activity time, and the first idle row to go.
    const { settingsRevision } = await h.ok(RPC.stateGet);
    await h.ok(RPC.threadsExclude, { threadId: "flood-229", excluded: true, expectSettingsRevision: settingsRevision });
    const state = await h.ok(RPC.stateGet);
    const ids = state.watching.threads.map(({ threadId }) => threadId);

    // 5 running + 275 idle + the archived one = 281 rows, 81 too many: the 81 oldest idle rows go and nothing else does.
    expect(ids).toEqual([
      ...Array.from({ length: 5 }, (_, index) => `running-${index}`),
      ...Array.from({ length: 193 }, (_, index) => `flood-${String(index).padStart(3, "0")}`),
      "flood-229", "archived-excluded",
    ]);
    const threads = byId(state.watching.threads);
    expect(threads["archived-excluded"]).toMatchObject({
      title: "Archived and not relayed", harnessId: "claude-code", cwd: "/synthetic/archive", excluded: true, running: false,
    });
    expect(threads["archived-excluded"]).not.toHaveProperty("lastActiveAt");
    expect(threads["flood-229"]).toMatchObject({ excluded: true, running: false });
    expect(threads["running-0"]).toMatchObject({ running: true, excluded: false });
    expect(state.watching.count).toBe(5);
    expect(ids).not.toContain("flood-193");
    expect(ids).not.toContain("filler-0");
  });
});
