import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HOST_READ_TIMEOUT_MS, LINKS_ENDPOINT_CHECK_INTERVAL_MS } from "../../src/core/limits.js";
import { RUN_NOTE_MESSAGES } from "../../src/core/machine.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, NOW } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, groupChain, linkPairs, MEMBER, memberFixture } from "./g2-fixture.js";

// Work package R (design §6.4, §11.6, §13, invariants I29 and I30): the relay registers each hand-over with the host,
// withdraws what its own link list withdraws, and stops before a start when the host says the task has moved away.
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

const DAY_MS = 24 * 60 * 60 * 1_000;
const PASS_MS = LINKS_ENDPOINT_CHECK_INTERVAL_MS;
const outage = () => Object.assign(new Error("Synthetic outage"), { code: "HTTP_ERROR", status: 500 });
const pairs = (f: Fixture) => f.host.linkCalls.map(({ sourceThreadId, targetThreadId }) => `${sourceThreadId}>${targetThreadId}`);

/** The origin fails on quota and the relay reaches its grace period: the successor does not exist yet. */
async function failOrigin() {
  await h.launch();
  await h.clock.advance(5_000);
  h.host.status("origin", "failed");
  await h.clock.advance(20_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
}

/** The grace period ends and the successor starts: the run is running with it. Returns its thread. */
async function confirmSuccessor(): Promise<string> {
  await h.clock.advance(25_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
  return h.run("origin")!.batons.at(-1)!.threadId;
}

/** A plain origin with the default chain, failed, and confirmed on its successor. */
async function singleHop(): Promise<string> {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  await failOrigin();
  return confirmSuccessor();
}

/** An origin on the two-step codex chain, so that the run can hand the task on twice. Fails the origin, starts the first. */
async function twoStepRun(prepare: () => void = () => {}): Promise<string> {
  h = await fixture();
  await h.seed({ chains: [groupChain] });
  h.host.add("origin");
  prepare();
  await failOrigin();
  return confirmSuccessor();
}

/** The backend log's lines for a task name. It waits for the log's own writes: for `expected` lines, or a moment if none. */
async function logLines(name: string, expected: number): Promise<string[]> {
  const read = async () => (await readFile(join(h.dataDir, "backend.log"), "utf8").catch(() => "")).split("\n").filter((line) => line.includes(name));
  for (let attempt = 0; attempt < (expected > 0 ? 50 : 5); attempt++) {
    const lines = await read();
    if (expected > 0 && lines.length >= expected) return lines;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  return read();
}

describe("I29 a hand-over is registered with the host once its commit is on disk (design §11.6)", () => {
  it("registers the confirmed baton with the confirmation time and the plugin as provider, and leaves the page list as it was", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    const batonsOnDisk: number[] = [];
    h.host.onLink = () => { batonsOnDisk.push(h.latest.runs[0]?.batons.length ?? 0); };
    await failOrigin();
    // The relay has not made a baton yet, so nothing is registered: only a hand-over that is committed counts.
    expect(h.host.linkCalls).toEqual([]);

    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.linkCalls).toHaveLength(1));
    expect(h.host.linkCalls).toEqual([{
      sourceThreadId: "origin", targetThreadId: successor, createdAtMs: h.run("origin")!.stateSince, provider: "relay-baton",
    }]);
    // After the commit, not before it: the baton was already on disk when the host heard of it.
    expect(batonsOnDisk).toEqual([2]);
    expect(h.host.chainOf("origin").headThreadId).toBe(successor);
    // The page event's link list is the same as before (design §11.1).
    await eventually(async () => expect(await linkPairs(h)).toEqual([`origin>${successor}`]));
    await h.clock.advance(150_000);
    expect(h.host.linkCalls).toHaveLength(1);
  });

  it("registers each later baton with the baton that handed the task over as its source", async () => {
    const first = await twoStepRun();
    await eventually(() => expect(h.host.handoffs.has(first)).toBe(true));
    h.host.status(first, "failed");
    await advanceUntil(h, () => h.run("origin")?.batons.length === 3);
    const second = h.run("origin")!.batons.at(-1)!.threadId;
    await eventually(() => expect(pairs(h)).toEqual([`origin>${first}`, `${first}>${second}`]));
    expect(h.host.chainOf("origin").headThreadId).toBe(second);
    expect(h.host.unlinkCalls).toEqual([]);
  });

  it("registers a group member's replacement like any other hand-over, once the seat has moved", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    const successor = f.run(MEMBER.thread)!.batons.at(-1)!.threadId;
    await eventually(() => expect(pairs(f)).toEqual([`${MEMBER.thread}>${successor}`]));
    expect(f.host.seatOf("room-1", MEMBER.id)?.threadId).toBe(successor);
  });

  it("registers nothing for a start the host rejected: no baton was made", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.onStart = async () => ({ outcome: "rejected", errorCode: "INVALID_ARGUMENT" });
    await failOrigin();
    await h.clock.advance(25_000 + 120_000);
    expect(h.run("origin")!.batons).toHaveLength(1);
    expect(h.host.linkCalls).toEqual([]);
  });

  it("registers nothing for a drill: it packs a context and starts nothing", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    await h.launch();
    await h.clock.advance(2_000);
    const job = await h.ok(RPC.dryRunStart, { threadId: "origin" });
    await h.clock.advance(1_000);
    expect(await h.ok(RPC.dryRunGet, job)).toMatchObject({ status: "done" });
    await h.clock.advance(3 * PASS_MS);
    expect(h.host.handoffLog).toEqual([]);
    expect(h.host.requests).toEqual([]);
  });

  it("registers a simulated failure's baton: it is a real new conversation that took the task", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.status("origin", "completed");
    await h.launch();
    await h.ok(RPC.devSimulateFailure, { threadId: "origin" });
    await h.clock.advance(25_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    const successor = h.run("origin")!.batons.at(-1)!.threadId;
    await eventually(() => expect(pairs(h)).toEqual([`origin>${successor}`]));
  });
});

describe("I29 a host that does not have the routes is asked once for its whole run, and the relay goes on as before", () => {
  it("asks each route once and logs one line apiece, while the relay starts both batons and the page list is complete", async () => {
    const first = await twoStepRun(() => { h.host.handoffApi = "unsupported"; });
    await eventually(() => expect(h.host.linkCalls).toHaveLength(1));
    h.host.status(first, "failed");
    await advanceUntil(h, () => h.run("origin")?.batons.length === 3);
    await h.clock.advance(10 * PASS_MS);

    expect(h.host.requests).toHaveLength(2);
    expect(h.host.linkCalls).toHaveLength(1);
    expect(h.host.unlinkCalls).toEqual([]);
    // The chain route is another route: it too is asked once, at the first review, and never again.
    expect(h.host.chainReads).toHaveLength(1);
    expect(await logLines("handoffLinkUnsupported", 1)).toHaveLength(1);
    expect(await logLines("handoffChainUnsupported", 1)).toHaveLength(1);
    const second = h.run("origin")!.batons.at(-1)!.threadId;
    expect(await linkPairs(h)).toEqual([`${first}>${second}`, `origin>${first}`]);
  });

  it("asks once even when several links wait for a registration: the requests go one after the other", async () => {
    h = await fixture();
    await h.seed();
    await h.launch();
    // Three finished relays in one folder, each with a confirmed baton: three links the host should know of.
    for (const id of ["a", "b", "c"]) {
      h.host.add(id);
      h.host.status(id, "failed");
      await h.active.reportFailure(h.host.failure(id));
      await h.clock.advance(25_000);
      await eventually(() => expect(h.run(id)?.state).toBe("running"));
      h.host.status(h.run(id)!.batons.at(-1)!.threadId, "completed");
      await h.clock.advance(25_000);
      await eventually(() => expect(h.run(id)?.state).toBe("done"));
    }
    await eventually(() => expect(h.host.handoffs.size).toBe(3));

    // A new run of the backend, on a host without the routes, finds all three missing from its memory.
    h.host.handoffApi = "unsupported";
    const before = h.host.linkCalls.length;
    await h.launch();
    await h.clock.advance(PASS_MS + 5_000);
    await eventually(() => expect(h.host.linkCalls).toHaveLength(before + 1));
    await h.clock.advance(5 * PASS_MS);
    expect(h.host.linkCalls).toHaveLength(before + 1);
    expect(await logLines("handoffLinkUnsupported", 1)).toHaveLength(1);
  });

  it("tries again once the host has restarted, and registers what it never accepted", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.handoffApi = "unsupported";
    await failOrigin();
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.linkCalls).toHaveLength(1));
    await h.clock.advance(2 * PASS_MS);
    expect(h.host.linkCalls).toHaveLength(1);

    h.host.handoffApi = "ok";
    h.host.generation = "second-generation";
    await h.clock.advance(40_000 + PASS_MS);
    await eventually(() => expect(h.host.handoffs.get(successor)).toMatchObject({ sourceThreadId: "origin", provider: "relay-baton" }));
    expect(h.host.linkCalls).toHaveLength(2);
  });
});

describe("I29 a registration that failed is logged, not retried at once, and filled in once at the next pass", () => {
  it("fills the gap at the next pass, then leaves a registered link alone", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    let down = true;
    h.host.onLink = () => { if (down) throw outage(); };
    await failOrigin();
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.linkCalls).toHaveLength(1));
    expect(await logLines("handoffLinkFailed", 1)).toHaveLength(1);
    // The link list confirmed both ends at the commit, and still the host is not asked again before the next pass.
    await h.clock.advance(30_000);
    expect(h.host.linkCalls).toHaveLength(1);
    expect(h.host.handoffs.size).toBe(0);

    down = false;
    await h.clock.advance(PASS_MS + 5_000);
    await eventually(() => expect(h.host.handoffs.get(successor)).toMatchObject({ sourceThreadId: "origin" }));
    expect(h.host.linkCalls).toHaveLength(2);
    await h.clock.advance(10 * PASS_MS);
    expect(h.host.linkCalls).toHaveLength(2);
    expect(h.host.handoffs.size).toBe(1);
  });

  it("gives up on a link the host keeps refusing after that one back-fill", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.onLink = () => { throw outage(); };
    await failOrigin();
    await confirmSuccessor();
    await eventually(() => expect(h.host.linkCalls).toHaveLength(1));
    await h.clock.advance(10 * PASS_MS);
    expect(h.host.linkCalls).toHaveLength(2);
    expect(await logLines("handoffLinkFailed", 2)).toHaveLength(2);
    expect(h.host.handoffs.size).toBe(0);
    // The relay itself is not affected by it.
    expect(h.run("origin")?.state).toBe("running");
  });

  it("registers a link again after a restart of the backend: the same pair is accepted once and kept once", async () => {
    const successor = await singleHop();
    await eventually(() => expect(h.host.handoffs.has(successor)).toBe(true));
    expect(h.host.linkCalls).toHaveLength(1);
    const before = structuredClone([...h.host.handoffs]);

    await h.launch();
    await h.clock.advance(PASS_MS + 5_000);
    await eventually(() => expect(h.host.linkCalls).toHaveLength(2));
    expect([...h.host.handoffs]).toEqual(before);
    await h.clock.advance(10 * PASS_MS);
    expect(h.host.linkCalls).toHaveLength(2);
  });

  it("does not take a registration for another source for its own: a conflict is logged and left alone", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    const taken = { sourceThreadId: "someone-else", createdAtMs: NOW - 1_000, provider: "native" };
    h.host.onLink = (request) => { h.host.handoffs.set(request.targetThreadId, taken); };
    await failOrigin();
    await confirmSuccessor();
    await eventually(() => expect(h.host.linkCalls).toHaveLength(1));
    await h.clock.advance(10 * PASS_MS);
    expect(h.host.linkCalls).toHaveLength(2);
    expect([...h.host.handoffs.values()]).toEqual([taken]);
    expect(h.host.unlinkCalls).toEqual([]);
    expect(h.run("origin")?.state).toBe("running");
  });
});

describe("I29 a link the page list withdraws is withdrawn from the host too, and only if the relay registered it", () => {
  const hideFromLists = (successor: string, counter: { lists: number }) => {
    h.host.onFolderList = async (cwd) => {
      counter.lists++;
      return { threads: h.host.rows(cwd).filter((row) => row.threadId !== successor), nextCursor: null };
    };
  };

  it("unlinks after two complete lists without an end, once, and registers it again when the end is back", async () => {
    const successor = await singleHop();
    await eventually(() => expect(h.host.handoffs.has(successor)).toBe(true));
    await eventually(async () => expect(await linkPairs(h)).toEqual([`origin>${successor}`]));

    const counter = { lists: 0 };
    hideFromLists(successor, counter);
    await advanceUntil(h, () => counter.lists >= 1, 3 * PASS_MS);
    await h.clock.advance(1_000);
    expect(h.host.unlinkCalls).toEqual([]);
    await advanceUntil(h, () => counter.lists >= 2, 3 * PASS_MS);
    await eventually(() => expect(h.host.unlinkCalls).toEqual([{ targetThreadId: successor, provider: "relay-baton" }]));
    expect(h.host.handoffs.has(successor)).toBe(false);
    expect(await linkPairs(h)).toEqual([]);
    await h.clock.advance(5 * PASS_MS);
    expect(h.host.unlinkCalls).toHaveLength(1);

    delete h.host.onFolderList;
    await h.clock.advance(PASS_MS + 5_000);
    await eventually(() => expect(h.host.handoffs.get(successor)).toMatchObject({ sourceThreadId: "origin", provider: "relay-baton" }));
    expect(await linkPairs(h)).toEqual([`origin>${successor}`]);
    expect(h.host.unlinkCalls).toHaveLength(1);
  });

  it("unlinks at once when the host answers that the conversation is not found", async () => {
    const successor = await singleHop();
    await eventually(() => expect(h.host.handoffs.has(successor)).toBe(true));
    h.host.threads.delete(successor);
    await h.clock.advance(25_000);
    await eventually(() => expect(h.host.unlinkCalls).toEqual([{ targetThreadId: successor, provider: "relay-baton" }]));
    expect(h.run("origin")).toMatchObject({ state: "needsUser", noteCode: "batonMissing" });
  });

  it("does not unlink a link it never registered", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.onLink = () => { throw outage(); };
    await failOrigin();
    const successor = await confirmSuccessor();
    await eventually(() => expect(h.host.linkCalls).toHaveLength(1));
    await eventually(async () => expect(await linkPairs(h)).toEqual([`origin>${successor}`]));
    const counter = { lists: 0 };
    hideFromLists(successor, counter);
    await advanceUntil(h, () => counter.lists >= 2, 4 * PASS_MS);
    await eventually(async () => expect(await linkPairs(h)).toEqual([]));
    expect(h.host.unlinkCalls).toEqual([]);
  });

  it("logs an unlink the host refuses and does not repeat it", async () => {
    const successor = await singleHop();
    await eventually(() => expect(h.host.handoffs.has(successor)).toBe(true));
    // The host would not withdraw a record that is another provider's.
    h.host.handoffs.set(successor, { ...h.host.handoffs.get(successor)!, provider: "native" });
    const counter = { lists: 0 };
    hideFromLists(successor, counter);
    await advanceUntil(h, () => counter.lists >= 2, 4 * PASS_MS);
    await eventually(() => expect(h.host.unlinkCalls).toHaveLength(1));
    await h.clock.advance(5 * PASS_MS);
    expect(h.host.unlinkCalls).toHaveLength(1);
    expect(h.host.handoffs.get(successor)?.provider).toBe("native");
    expect(await logLines("handoffUnlinkFailed", 1)).toHaveLength(1);
    expect(h.run("origin")?.state).toBe("running");
  });
});

describe("I30 a task that has moved away in the host is not handed on again (design §6.4, contract C4)", () => {
  it("stops a run that waits for its quota when the user handed the task elsewhere, before it starts anything", async () => {
    h = await fixture();
    const future = NOW + 1_800_000;
    await h.seed({
      chains: [{ id: "default", name: "Waiting", whenExhausted: "wait", steps: [{ id: "only", harnessId: "pi", enabled: true }] }],
      pools: { pi: { version: 1, exhaustedAt: NOW, retryAt: future, tries: 1 } }, poolCounter: 1,
    });
    h.host.add("origin");
    h.host.add("elsewhere");
    await h.launch();
    await h.clock.advance(2_000);
    h.host.status("origin", "failed");
    await advanceUntil(h, () => h.run("origin")?.state === "waitingReset");
    expect(h.run("origin")).toMatchObject({ state: "waitingReset", retryAt: future });

    // The user takes the task into another conversation with the host's own hand-over while the relay waits.
    h.host.handoffs.set("elsewhere", { sourceThreadId: "origin", createdAtMs: h.clock.now(), provider: "native" });
    await h.clock.advance(future - h.clock.now() + 60_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("stopped"));

    expect(h.run("origin")).toMatchObject({ state: "stopped", noteCode: "handedBack", note: RUN_NOTE_MESSAGES.handedBack, hold: false });
    expect(h.host.requests).toEqual([]);
    expect(h.host.chainReads).toContain("origin");
    expect(h.notices.filter(({ kind }) => kind === "handedBack")).toEqual([{ kind: "handedBack", harnessName: "codex" }]);
    // The folder is free again, and the stopped run stays as it is.
    await h.clock.advance(5 * PASS_MS);
    expect(h.run("origin")?.state).toBe("stopped");
    expect(h.host.requests).toEqual([]);
  });

  it("stops after a baton failed when the user handed the task back to the origin, and starts no third baton", async () => {
    const first = await twoStepRun();
    await eventually(() => expect(h.host.handoffs.has(first)).toBe(true));
    h.host.status(first, "failed");
    // The user, in the origin, takes the progress of the failed baton back before the relay has reacted.
    h.host.handBack(first, "origin");
    await advanceUntil(h, () => h.run("origin")?.state === "stopped", 180_000);

    expect(h.run("origin")).toMatchObject({ state: "stopped", noteCode: "handedBack", hold: false });
    expect(h.run("origin")!.batons).toHaveLength(2);
    expect(h.run("origin")!.batons.at(-1)).toMatchObject({ threadId: first, outcome: "quota" });
    expect(h.host.requests).toHaveLength(1);
    // The question was asked about the baton that holds the task, and the answer named another head.
    expect(h.host.chainReads.at(-1)).toBe(first);
    expect(h.host.chainOf(first).headThreadId).toBe("origin");
    expect(h.notices.filter(({ kind }) => kind === "handedBack")).toEqual([{ kind: "handedBack", harnessName: "codex" }]);
  });

  it("asks about the baton that holds the task, and goes on while the head is that baton", async () => {
    const first = await twoStepRun();
    await eventually(() => expect(h.host.handoffs.has(first)).toBe(true));
    h.host.status(first, "failed");
    await advanceUntil(h, () => h.run("origin")?.batons.length === 3);
    // Design §6.4: the first start has two reviews (the end of grace, then the turn in the queue) and both ask about the
    // origin; the review before the second start asks once, about the baton that had failed.
    expect(h.host.chainReads).toEqual(["origin", "origin", first]);
    expect(h.run("origin")?.state).toBe("running");
    expect(h.host.requests).toHaveLength(2);
  });

  it("does not start while the host cannot say, asks again on the review cadence, and starts once it answers", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.onChain = () => { throw outage(); };
    await failOrigin();
    await h.clock.advance(60_000);
    expect(h.run("origin")?.state).toBe("grace");
    expect(h.host.requests).toEqual([]);
    expect(h.host.chainReads.length).toBeGreaterThanOrEqual(2);
    expect(h.host.chainReads.length).toBeLessThanOrEqual(5);

    delete h.host.onChain;
    await h.clock.advance(25_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    expect(h.host.requests).toHaveLength(1);
  });

  it("does not start on a question that goes unanswered for the eight seconds a read is allowed", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    const silence = deferred<void>();
    h.host.onChain = () => silence.promise;
    await failOrigin();
    await h.clock.advance(20_000);
    expect(h.host.chainReads.length).toBeGreaterThanOrEqual(1);
    await h.clock.advance(HOST_READ_TIMEOUT_MS + 1_000);
    expect(h.host.requests).toEqual([]);
    expect(h.run("origin")?.state).toBe("grace");

    silence.resolve();
    await h.clock.advance(40_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    expect(h.host.requests).toHaveLength(1);
  });

  it("does not stop for a head that took its context before the failed work began: a conversation continued after a hand-over", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.add("old-baton");
    // An earlier relay handed the origin's task on two days ago; the user went back to the origin and carried on.
    h.host.handoffs.set("old-baton", { sourceThreadId: "origin", createdAtMs: NOW - 2 * DAY_MS, provider: "relay-baton" });
    await failOrigin();
    const successor = await confirmSuccessor();
    expect(h.host.chainReads).toContain("origin");
    expect(h.host.requests).toHaveLength(1);
    expect(h.run("origin")).toMatchObject({ state: "running", batons: [{ threadId: "origin" }, { threadId: successor }] });
    expect(h.notices.some(({ kind }) => kind === "handedBack")).toBe(false);
  });

  it("goes on exactly as before on a host without the chain route", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    h.host.handoffApi = "unsupported";
    await failOrigin();
    await confirmSuccessor();
    expect(h.host.requests).toHaveLength(1);
    expect(h.host.chainReads).toEqual(["origin"]);
    expect(h.run("origin")?.state).toBe("running");
  });
});
