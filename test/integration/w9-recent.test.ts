import { afterEach, describe, expect, it } from "vitest";
import { MAX_WATCHED_THREADS, RECENT_THREADS_WINDOW_MS } from "../../src/core/limits.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import type { WatchedThread } from "../../src/core/rpc.js";
import { fixture, NOW } from "./fixture.js";
import type { Fixture } from "./fixture.js";

// W9 (§13): the settings list is "recent conversations": the running ones, the ones updated in the last 12 hours,
// and the ones the user excluded. User report 2026-12-05: after two running conversations were excluded the list
// went empty, and then others that were not on it were relayed.
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

const MINUTE = 60_000;
const ago = (ms: number) => NOW - ms;

/** An idle conversation last updated `age` ms before the fixture's start time. */
function idle(id: string, age: number, patch: Parameters<Fixture["host"]["add"]>[1] = {}) {
  h.host.add(id, patch);
  h.host.complete(id);
  h.host.threads.get(id)!.updatedAt = ago(age);
}

async function listed(options: { settleMs?: number } = {}): Promise<WatchedThread[]> {
  await h.launch();
  await h.clock.advance(options.settleMs ?? 1_000);
  return (await h.ok(RPC.stateGet)).watching.threads;
}

const byId = (threads: WatchedThread[]) => Object.fromEntries(threads.map((thread) => [thread.threadId, thread]));

describe("W9 the settings list shows running, recently active and excluded conversations", () => {
  it("lists all three kinds, running first, each with running and lastActiveAt", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("running-one", { title: "Running one" });
    idle("idle-newer", 5 * MINUTE, { title: "Idle newer" });
    idle("idle-older", 3 * 60 * MINUTE, { title: "Idle older" });
    idle("excluded-one", 90 * MINUTE, { title: "Excluded one" });
    await h.launch();
    const { settingsRevision } = await h.ok(RPC.stateGet);
    await h.ok(RPC.threadsExclude, { threadId: "excluded-one", excluded: true, expectSettingsRevision: settingsRevision });
    await h.clock.advance(1_000);
    const state = await h.ok(RPC.stateGet);
    const threads = state.watching.threads;

    expect(threads.map(({ threadId }) => threadId)).toEqual(["running-one", "idle-newer", "excluded-one", "idle-older"]);
    expect(byId(threads)["running-one"]).toMatchObject({ running: true, excluded: false, title: "Running one", harnessId: "codex" });
    expect(byId(threads)["idle-newer"]).toMatchObject({ running: false, excluded: false, lastActiveAt: ago(5 * MINUTE) });
    expect(byId(threads)["idle-older"]).toMatchObject({ running: false, excluded: false, lastActiveAt: ago(180 * MINUTE) });
    expect(byId(threads)["excluded-one"]).toMatchObject({ running: false, excluded: true, title: "Excluded one", lastActiveAt: ago(90 * MINUTE) });
    for (const thread of threads) {
      expect(thread).toMatchObject({ chainId: "default", chainSource: "default", topLevel: expect.anything() });
      expect(thread.next).toBeDefined();
    }
    // "Watching" still counts the running conversations that are not excluded, nothing else.
    expect(state.watching.count).toBe(1);
  });

  it("keeps two excluded running conversations on the list instead of letting it go empty", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("first");
    h.host.add("second");
    h.host.add("third");
    await h.launch();
    await h.clock.advance(1_000);
    let state = await h.ok(RPC.stateGet);
    expect(state.watching.threads.map(({ threadId, running }) => [threadId, running]).sort()).toEqual([["first", true], ["second", true], ["third", true]]);
    expect(state.watching.count).toBe(3);

    for (const threadId of ["first", "second"]) {
      state = await h.ok(RPC.stateGet);
      await h.ok(RPC.threadsExclude, { threadId, excluded: true, expectSettingsRevision: state.settingsRevision });
    }
    await h.clock.advance(25_000);
    state = await h.ok(RPC.stateGet);
    expect(state.watching.count).toBe(1);
    const threads = byId(state.watching.threads);
    expect(Object.keys(threads).sort()).toEqual(["first", "second", "third"]);
    expect(threads["first"]).toMatchObject({ excluded: true, running: false });
    expect(threads["second"]).toMatchObject({ excluded: true, running: false });
    expect(threads["third"]).toMatchObject({ excluded: false, running: true });
    // The running one is ahead of the excluded ones, which are not being watched.
    expect(state.watching.threads[0]?.threadId).toBe("third");

    // Restoring one puts it back among the watched.
    await h.ok(RPC.threadsExclude, { threadId: "first", excluded: false, expectSettingsRevision: state.settingsRevision });
    await h.clock.advance(25_000);
    const restored = byId((await h.ok(RPC.stateGet)).watching.threads);
    expect(restored["first"]).toMatchObject({ excluded: false, running: true });
  });

  it("drops conversations idle for more than twelve hours, exactly at the window's edge", async () => {
    h = await fixture();
    await h.seed();
    idle("inside", RECENT_THREADS_WINDOW_MS - 1_000);
    idle("edge", RECENT_THREADS_WINDOW_MS);
    idle("outside", RECENT_THREADS_WINDOW_MS + 1_000);
    const threads = await listed({ settleMs: 0 });
    expect(threads.map(({ threadId }) => threadId)).toEqual(["inside", "edge"]);
  });

  it("sorts the rest newest first and never lists more than 200, running ones kept ahead", async () => {
    h = await fixture();
    await h.seed();
    for (let index = 0; index < 5; index++) h.host.add(`running-${index}`);
    await h.launch();
    await h.clock.advance(1_000);
    // The recent scan reads one page of 50 at first and afterwards pages through whatever changed since its boundary
    // (§9.3), and the list uses only those rows. So make 230 conversations change after the first scan.
    for (let index = 0; index < 230; index++) {
      const id = `idle-${String(index).padStart(3, "0")}`;
      h.host.add(id);
      h.host.complete(id);
      h.host.threads.get(id)!.updatedAt = NOW + 2_000 + (230 - index) * 10;
    }
    await h.clock.advance(25_000);
    const threads = (await h.ok(RPC.stateGet)).watching.threads;
    expect(threads).toHaveLength(MAX_WATCHED_THREADS);
    expect(threads.slice(0, 5).every(({ running }) => running)).toBe(true);
    expect(threads.slice(5).every(({ running }) => !running)).toBe(true);
    const idleIds = threads.slice(5).map(({ threadId }) => threadId);
    // idle-000 is the newest; the cut falls on the oldest.
    expect(idleIds[0]).toBe("idle-000");
    expect(idleIds).toEqual(Array.from({ length: MAX_WATCHED_THREADS - 5 }, (_, index) => `idle-${String(index).padStart(3, "0")}`));
    const times = threads.slice(5).map(({ lastActiveAt }) => lastActiveAt!);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("leaves idle child conversations out when child relay is off, but never a running or an excluded one", async () => {
    h = await fixture();
    await h.seed();
    idle("parent", 10 * MINUTE);
    idle("idle-child", 5 * MINUTE);
    idle("excluded-child", 6 * MINUTE);
    h.host.add("running-child");
    h.host.children.set("parent", ["idle-child", "excluded-child", "running-child"]);
    await h.launch();
    // The first full sweep builds the parent table; until then nothing is known to be a child.
    await h.clock.advance(5_000);
    let state = await h.ok(RPC.stateGet);
    await h.ok(RPC.threadsExclude, { threadId: "excluded-child", excluded: true, expectSettingsRevision: state.settingsRevision });
    state = await h.ok(RPC.stateGet);
    expect(state.watching.threads.map(({ threadId }) => threadId).sort()).toEqual(["excluded-child", "idle-child", "parent", "running-child"]);
    expect(byId(state.watching.threads)["idle-child"]).toMatchObject({ topLevel: false });

    await h.ok(RPC.settingsUpdate, { patch: { relayChildren: false }, expectSettingsRevision: state.settingsRevision });
    const off = byId((await h.ok(RPC.stateGet)).watching.threads);
    expect(Object.keys(off).sort()).toEqual(["excluded-child", "parent", "running-child"]);
    expect(off["running-child"]).toMatchObject({ running: true });
    expect(off["excluded-child"]).toMatchObject({ excluded: true });
  });

  it("lists an excluded conversation the monitor never saw, with an empty title and no activity time", async () => {
    h = await fixture({ settings: { excludeThreads: ["ghost"] } });
    await h.seed();
    idle("seen-excluded", 20 * MINUTE, { title: "Last seen title" });
    h.host.add("running-one");
    await h.launch();
    const { settingsRevision } = await h.ok(RPC.stateGet);
    await h.ok(RPC.threadsExclude, { threadId: "seen-excluded", excluded: true, expectSettingsRevision: settingsRevision });
    await h.clock.advance(1_000);
    const threads = byId((await h.ok(RPC.stateGet)).watching.threads);
    expect(threads["ghost"]).toMatchObject({ title: "", harnessId: "", cwd: "", excluded: true, running: false, topLevel: "unknown" });
    expect(threads["ghost"]).not.toHaveProperty("lastActiveAt");
    expect(threads["seen-excluded"]).toMatchObject({ title: "Last seen title", excluded: true, running: false });
    expect(threads["running-one"]).toMatchObject({ running: true });
  });

  it("shows only the excluded conversations while the master switch is off, since nothing is being scanned", async () => {
    h = await fixture({ settings: { enabled: false, excludeThreads: ["ghost"] } });
    await h.seed();
    idle("idle-one", 5 * MINUTE);
    h.host.add("running-one");
    const threads = await listed();
    expect(threads.map(({ threadId }) => threadId)).toEqual(["ghost"]);
    expect(threads[0]).toMatchObject({ excluded: true, running: false });
  });

  it("makes no request of its own: reading the state any number of times asks the host for nothing", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("running-one");
    idle("idle-one", 5 * MINUTE);
    idle("excluded-one", 5 * MINUTE);
    await h.launch();
    await h.clock.advance(1_000);
    const { settingsRevision } = await h.ok(RPC.stateGet);
    await h.ok(RPC.threadsExclude, { threadId: "excluded-one", excluded: true, expectSettingsRevision: settingsRevision });
    await h.clock.advance(1_000);
    let childListings = 0;
    const list = h.host.listChildren.bind(h.host);
    h.host.listChildren = async (threadId) => { childListings++; return list(threadId); };
    const before = {
      catalog: h.host.catalogReads, results: h.host.resultReads.length, messages: h.host.messageReads.length,
      connections: h.host.connectionChecks.length,
    };
    for (let index = 0; index < 20; index++) {
      const threads = (await h.ok(RPC.stateGet)).watching.threads;
      expect(threads.map(({ threadId }) => threadId).sort()).toEqual(["excluded-one", "idle-one", "running-one"]);
      await h.ok(RPC.healthGet);
    }
    expect({
      catalog: h.host.catalogReads, results: h.host.resultReads.length, messages: h.host.messageReads.length,
      connections: h.host.connectionChecks.length,
    }).toEqual(before);
    expect(childListings).toBe(0);
  });

  // The settings page's "watching" cell reads watching.count. The list now also holds idle and excluded rows, and
  // the count must not move because of them: it is the number of conversations being watched while they run.
  it("counts only the watched running conversations, whatever idle, excluded or never-seen rows the list holds", async () => {
    h = await fixture({ settings: { excludeThreads: ["ghost"] } });
    await h.seed();
    h.host.add("run-a");
    h.host.add("run-b");
    h.host.add("run-excluded");
    idle("parent", 9 * MINUTE);
    idle("idle-child", 8 * MINUTE);
    idle("idle-one", 7 * MINUTE);
    idle("idle-two", 6 * MINUTE);
    idle("idle-excluded", 5 * MINUTE);
    h.host.children.set("parent", ["idle-child"]);
    await h.launch();
    await h.clock.advance(5_000);
    const revision = async () => (await h.ok(RPC.stateGet)).settingsRevision;
    for (const threadId of ["run-excluded", "idle-excluded"]) {
      await h.ok(RPC.threadsExclude, { threadId, excluded: true, expectSettingsRevision: await revision() });
    }
    await h.clock.advance(25_000);
    const watching = async () => (await h.ok(RPC.stateGet)).watching;
    const ids = (threads: WatchedThread[]) => threads.map(({ threadId }) => threadId).sort();

    // Nine rows: two watched and running, one running but excluded (not watched), five idle (one a child, one excluded),
    // and one excluded conversation the monitor never saw. Only the first two count.
    let now = await watching();
    expect(ids(now.threads)).toEqual(["ghost", "idle-child", "idle-excluded", "idle-one", "idle-two", "parent", "run-a", "run-b", "run-excluded"]);
    expect(now.threads.filter(({ running }) => !running)).toHaveLength(7);
    expect(now.count).toBe(2);
    expect(now.count).toBe(now.threads.filter(({ running }) => running).length);
    expect(now.count).toBeLessThan(now.threads.length);

    // Turning child relay off takes the idle child off the list. The count does not move.
    await h.ok(RPC.settingsUpdate, { patch: { relayChildren: false }, expectSettingsRevision: await revision() });
    now = await watching();
    expect(now.threads).toHaveLength(8);
    expect(ids(now.threads)).not.toContain("idle-child");
    expect(now.count).toBe(2);
    await h.ok(RPC.settingsUpdate, { patch: { relayChildren: true }, expectSettingsRevision: await revision() });

    // A running conversation that finishes leaves the count and becomes an idle row at the same time.
    h.host.complete("run-a", "All done.");
    await h.clock.advance(25_000);
    now = await watching();
    expect(now.count).toBe(1);
    expect(now.threads).toHaveLength(9);
    expect(now.threads.find(({ threadId }) => threadId === "run-a")).toMatchObject({ running: false, excluded: false });

    // Twelve hours later the idle rows have aged off the list; the excluded ones stay. The count only follows the running one.
    h.clock.jump(RECENT_THREADS_WINDOW_MS + 1_000);
    now = await watching();
    expect(ids(now.threads)).toEqual(["ghost", "idle-excluded", "run-b", "run-excluded"]);
    expect(now.count).toBe(1);
  });

  // §13: `running` means watched and running. Excluding a conversation saves the setting at once, but the monitor's read
  // queue only drops it from the candidates at its next turn. In between, the list must already say it is not running.
  it("shows a conversation as not running from the moment it is excluded, before the monitor has dropped it", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("watched");
    h.host.add("just-excluded");
    await h.launch();
    await h.clock.advance(1_000);
    let state = await h.ok(RPC.stateGet);
    expect(byId(state.watching.threads)["just-excluded"]).toMatchObject({ running: true, excluded: false });
    expect(state.watching.count).toBe(2);

    // No clock advance between the exclusion and the read: the candidate has not been dropped yet.
    await h.ok(RPC.threadsExclude, { threadId: "just-excluded", excluded: true, expectSettingsRevision: state.settingsRevision });
    state = await h.ok(RPC.stateGet);
    expect(byId(state.watching.threads)["just-excluded"]).toMatchObject({ running: false, excluded: true });
    expect(byId(state.watching.threads)["watched"]).toMatchObject({ running: true, excluded: false });
    expect(state.watching.count).toBe(1);
    expect(state.watching.count).toBe(state.watching.threads.filter(({ running }) => running).length);
    // The watched one is listed first; the excluded one sorts with the rest.
    expect(state.watching.threads.map(({ threadId }) => threadId)).toEqual(["watched", "just-excluded"]);

    // Once the read queue has run, nothing changes in what the page sees.
    await h.clock.advance(25_000);
    const later = (await h.ok(RPC.stateGet)).watching;
    expect(later.threads.map(({ threadId, running, excluded }) => [threadId, running, excluded])).toEqual([
      ["watched", true, false], ["just-excluded", false, true],
    ]);
    expect(later.count).toBe(1);
  });
});
