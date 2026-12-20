import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CATALOG_SWEEP_INTERVAL_MS, CATALOG_SWEEP_PAGE_SIZE, FAST_FAILURE_WINDOW_MS } from "../../src/core/limits.js";
import type { Baton } from "../../src/core/model.js";
import type { ThreadListQuery } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { eventually, fixture } from "./fixture.js";
import type { Fixture } from "./fixture.js";

// W9 round 4 (§6.11): every packing reads the direct children of the baton that just failed, once, and the relation
// table takes the result. The table is otherwise only updated by the ten-minute sweep and by the recheck before an
// ordinary failure is classified, so a child delegated since then would be missing from the package and from the note.
const HEADING = "## Existing child conversations";
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

/** The origin (codex) failed on quota and was relayed to a first baton (pi) that is running now. */
async function firstBatonRunning(options: Parameters<typeof fixture>[0] = {}): Promise<Baton> {
  h = await fixture({ settings: { readHostLog: true }, ...options });
  await h.seed();
  h.host.add("origin", { task: "Finish the quarterly report." });
  await h.launch();
  await h.clock.advance(5_000);
  h.host.status("origin", "failed");
  await h.clock.advance(20_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
  await h.clock.advance(25_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
  return h.run("origin")!.batons.at(-1)!;
}

/** The host starts listing a child under a parent. No sweep has run since, so the relation table does not know it. */
function delegate(parent: string, id: string, title: string) {
  h.host.add(id, { title });
  h.host.complete(id);
  h.host.children.set(parent, [...(h.host.children.get(parent) ?? []), id]);
}

/** Records every directory listing of children from now on, and can make the listing of chosen parents fail. */
function watchListings() {
  const reads: { threadId: string; limit: number | undefined }[] = [];
  const failing = new Set<string>();
  const list = h.host.listChildren.bind(h.host);
  h.host.listChildren = async (threadId: string, query?: ThreadListQuery) => {
    reads.push({ threadId, limit: query?.limit });
    if (failing.has(threadId)) throw new Error("Private listing failure");
    return list(threadId);
  };
  return { reads, failing };
}

function failBaton(baton: Baton) {
  h.host.logEntries.set(baton.threadId, { harnessId: baton.harnessId, threadId: baton.threadId, turnId: baton.watchedTurnId, code: "quotaExhausted" });
  h.host.status(baton.threadId, "failed", "External Harness failed during execution");
}

/** A baton that delegated and then worked a while has run longer than the fast-failure window when it hands over. */
async function workedAWhile() {
  await h.clock.advance(FAST_FAILURE_WINDOW_MS + 30_000);
}

async function secondBatonRunning() {
  await h.clock.advance(30_000);
  await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
}

const section = (task: string) => task.split(`\n${HEADING}\n`)[1]?.split("\n\n")[0]?.split("\n");
const lines = (task: string) => section(task)!;
const toThread = (id: string) => h.host.mailbox.filter(({ threadId }) => threadId === id);
const readsOf = (reads: { threadId: string }[], id: string) => reads.filter(({ threadId }) => threadId === id);

describe("W9 round 4 the children of the baton that failed are read once when a package is made", () => {
  it("puts a child delegated since the last sweep into the package and gives the baton that hands over its note", async () => {
    const first = await firstBatonRunning();
    delegate(first.threadId, "late-child", "Late child");
    await workedAWhile();
    const listings = watchListings();
    failBaton(first);
    await secondBatonRunning();

    expect(lines(h.host.requests[1]!.task)).toEqual(["- Late child (codex, idle) codex://threads/late-child"]);
    // Exactly one listing in the whole hand-over: the baton that failed, one page of the sweep's size.
    expect(listings.reads).toEqual([{ threadId: first.threadId, limit: CATALOG_SWEEP_PAGE_SIZE }]);
    const second = h.run("origin")!.batons[2]!;
    await eventually(() => expect(toThread(first.threadId)).toHaveLength(1));
    expect(toThread(first.threadId)[0]!.message).toContain(`codex://threads/${second.threadId}.`);
    // The origin has no children, so it gets no note.
    expect(toThread("origin")).toEqual([]);
  });

  it("makes the package from what the table already has when the read fails, does not retry it and does not hold the package up", async () => {
    const first = await firstBatonRunning();
    delegate(first.threadId, "known-child", "Known child");
    // The ten-minute sweep puts the child it can see into the table.
    await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    delegate(first.threadId, "late-child", "Late child");
    const listings = watchListings();
    listings.failing.add(first.threadId);
    failBaton(first);
    await secondBatonRunning();

    expect(lines(h.host.requests[1]!.task)).toEqual(["- Known child (codex, idle) codex://threads/known-child"]);
    expect(listings.reads).toEqual([{ threadId: first.threadId, limit: CATALOG_SWEEP_PAGE_SIZE }]);
    // The baton still gets its note, because the table knows it has a child.
    await eventually(() => expect(toThread(first.threadId)).toHaveLength(1));
    // One line in the log, with the task name only.
    const log = await readFile(join(h.dataDir, "backend.log"), "utf8");
    expect(log.match(/"taskName":"relayChildrenReadFailed"/g)).toHaveLength(1);
    expect(log).not.toContain("Private");
  });

  it.each([
    { label: "fast", runningFor: Math.floor(FAST_FAILURE_WINDOW_MS / 4), reads: 0 },
    { label: "slow", runningFor: FAST_FAILURE_WINDOW_MS + 30_000, reads: 1 },
  ])("a $label failure of the first baton makes $reads read(s) of its children: a repack that reuses the earlier content reads nothing", async ({ runningFor, reads: expected }) => {
    const first = await firstBatonRunning();
    delegate(first.threadId, "late-child", "Late child");
    await h.clock.advance(runningFor);
    const listings = watchListings();
    failBaton(first);
    await secondBatonRunning();

    expect(readsOf(listings.reads, first.threadId)).toHaveLength(expected);
    // The package and the note come from the table either way, so the late child is only there when it was read.
    expect(h.host.requests[1]!.task.includes("late-child")).toBe(expected === 1);
    await h.clock.advance(5_000);
    expect(toThread(first.threadId)).toHaveLength(expected);
  });

  it("reads once for a packing even when that packing is retried", async () => {
    const first = await firstBatonRunning();
    delegate(first.threadId, "late-child", "Late child");
    await workedAWhile();
    const listings = watchListings();
    // The commit that ends the packing fails once; the guard retries the whole packing after its first backoff.
    let failedOnce = false;
    h.hooks.beforeWrite = (next) => {
      if (failedOnce || next.runs[0]?.state !== "queued") return;
      failedOnce = true;
      throw new Error("Synthetic write failure");
    };
    failBaton(first);
    await h.clock.advance(45_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));

    expect(failedOnce).toBe(true);
    expect(readsOf(listings.reads, first.threadId)).toHaveLength(1);
    expect(h.host.requests[1]!.task).toContain("late-child");
  });

  it("treats the relation the read merged as seen when it was merged: one later sweep may miss it, the second removes it", async () => {
    const first = await firstBatonRunning();
    delegate(first.threadId, "late-child", "Late child");
    await workedAWhile();
    failBaton(first);
    await secondBatonRunning();
    expect(lines(h.host.requests[1]!.task)).toEqual(["- Late child (codex, idle) codex://threads/late-child"]);

    // The child is deleted from the host. The sweep after the merge misses it once and the relation stays; the one after
    // that misses it twice and takes it away: a merged relation ages like any other, not faster. (A sweep that still
    // sees the child thread in the directory does not count it as missed, wherever it is listed.)
    const known = async () => {
      const job = await h.ok(RPC.dryRunStart, { threadId: first.threadId });
      await h.clock.advance(1_000);
      return section((await h.ok(RPC.dryRunGet, job)).text!);
    };
    expect(await known()).toEqual(["- Late child (codex, idle) codex://threads/late-child"]);
    h.host.threads.delete("late-child");
    h.host.children.set(first.threadId, []);
    await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    expect(await known()).toEqual(["- Late child (codex, idle) codex://threads/late-child"]);
    await h.clock.advance(CATALOG_SWEEP_INTERVAL_MS);
    expect(await known()).toBeUndefined();
  });

  it("keeps the relation the read merged when the next sweep lists the child", async () => {
    const first = await firstBatonRunning();
    delegate(first.threadId, "late-child", "Late child");
    await workedAWhile();
    failBaton(first);
    await secondBatonRunning();
    // The host still lists the child: the sweeps that follow see it again and the relation stays, however many pass.
    await h.clock.advance(3 * CATALOG_SWEEP_INTERVAL_MS);
    const job = await h.ok(RPC.dryRunStart, { threadId: first.threadId });
    await h.clock.advance(1_000);
    expect(section((await h.ok(RPC.dryRunGet, job)).text!)).toEqual(["- Late child (codex, idle) codex://threads/late-child"]);
  });
});
