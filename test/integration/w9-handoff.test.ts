import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HANDOFF_WINDOW_MS, HOST_READ_TIMEOUT_MS } from "../../src/core/limits.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, NOW, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";

// I22 (W9, §6.11): a conversation that has handed its task to the next baton of a relay run (the origin, or a middle
// baton) can be woken again, for example by the child conversations it delegated. If it then runs out of quota again
// within 24 hours of that hand-over, it is not relayed a second time.
const HOUR = 60 * 60_000;
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

/** The origin fails on quota and its run gets as far as a running successor. `prepare` sets the host up before that. */
async function handedOff(options: Parameters<typeof fixture>[0] = {}, prepare: () => void = () => {}) {
  h = await fixture(options);
  await h.seed();
  h.host.add("origin", { task: "Finish the quarterly report." });
  prepare();
  await h.launch();
  await h.clock.advance(5_000);
  h.host.status("origin", "failed");
  await h.clock.advance(20_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
  await h.clock.advance(25_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
}

/**
 * A conversation's new turn fails on quota. Reported directly so the observation time is exact. A Codex thread says so
 * in its message; an external harness's quota failure is only recognized by the host log's error code (needs readHostLog).
 */
async function wakeAndFail(turnId: string, observedAt: number, id = "origin") {
  const thread = h.host.threads.get(id)!;
  const external = thread.view.harnessId !== "codex";
  thread.view = {
    ...thread.view, status: "failed", turn: { turnId, status: "failed" }, progress: [],
    result: { availability: "unavailable", message: external ? "External Harness failed during execution" : QUOTA },
  };
  if (external) h.host.logEntries.set(id, { harnessId: thread.view.harnessId, threadId: id, turnId, code: "quotaExhausted" });
  thread.updatedAt = observedAt;
  await h.active.reportFailure(h.host.failure(id, { observedAt }));
}

/** origin (codex) → first baton (pi) → second baton (claude-code): a running run with three batons. */
async function threeBatons() {
  await handedOff({ settings: { readHostLog: true } });
  const first = firstRun().batons[1]!;
  h.host.logEntries.set(first.threadId, { harnessId: first.harnessId, threadId: first.threadId, turnId: first.watchedTurnId, code: "quotaExhausted" });
  h.host.status(first.threadId, "failed", "External Harness failed during execution");
  await h.clock.advance(30_000);
  await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
  const [a, b, c] = firstRun().batons;
  return { a: a!, b: b!, c: c! };
}

const firstRun = () => h.latest.runs[0]!;
const handoffAt = () => firstRun().batons[1]!.startedAt;
const lastBaton = () => firstRun().batons.at(-1)!.threadId;
const handedOffIncidents = () => h.latest.incidents.filter(({ rule }) => rule === "alreadyHandedOff");

describe("I22 an origin whose task has moved on is not relayed again within 24 hours", () => {
  it("records the incident with the last baton and creates no second run when the woken origin fails", async () => {
    await handedOff();
    const origin = h.host.threads.get("origin")!;
    // A child's notice wakes the origin: it starts a new turn, the monitor sees it running, then it fails on quota.
    origin.view = { ...origin.view, status: "running", turn: { turnId: "turn-woken", status: "running" }, result: { availability: "pending" }, progress: [] };
    origin.updatedAt = h.clock.now();
    await h.clock.advance(20_000);
    h.host.status("origin", "failed");
    await h.clock.advance(20_000);
    await eventually(() => expect(handedOffIncidents()).toHaveLength(1));

    expect(handedOffIncidents()[0]).toMatchObject({
      kind: "notRelayed", rule: "alreadyHandedOff", threadId: "origin", turnId: "turn-woken", harnessId: "codex",
      handedOffTo: lastBaton(),
    });
    expect(h.latest.runs).toHaveLength(1);
    expect(h.host.requests).toHaveLength(1);
    expect(h.latest.handled["origin:turn-woken"]).toBeDefined();
    expect(h.notices.at(-1)).toMatchObject({ kind: "incident", harnessName: "codex" });
    expect((await h.ok(RPC.stateGet)).incidents[0]).toMatchObject({ rule: "alreadyHandedOff", handedOffTo: lastBaton() });
  });

  it("treats exactly 24 hours after the hand-over as still inside, and relays normally one millisecond later", async () => {
    await handedOff();
    await wakeAndFail("turn-inside", handoffAt() + HANDOFF_WINDOW_MS);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(1);

    await wakeAndFail("turn-outside", handoffAt() + HANDOFF_WINDOW_MS + 1);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(2);
    expect(h.latest.runs[1]).toMatchObject({ state: "grace", origin: { threadId: "origin", failedTurnId: "turn-outside" } });
  });

  it("names the last baton of a run that went on to a second hop", async () => {
    await handedOff({ settings: { readHostLog: true } });
    const first = firstRun().batons.at(-1)!;
    h.host.logEntries.set(first.threadId, { harnessId: first.harnessId, threadId: first.threadId, turnId: first.watchedTurnId, code: "quotaExhausted" });
    h.host.status(first.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.batons).toHaveLength(3));
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    expect(lastBaton()).not.toBe(first.threadId);

    await wakeAndFail("turn-woken", handoffAt() + HOUR);
    expect(handedOffIncidents()).toEqual([expect.objectContaining({ handedOffTo: lastBaton() })]);
    expect(handedOffIncidents()[0]!.handedOffTo).not.toBe(first.threadId);
  });

  it("still applies after the run has finished", async () => {
    await handedOff();
    h.host.complete(lastBaton(), "All done.");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("done"));
    await wakeAndFail("turn-woken", handoffAt() + HOUR);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(1);
  });

  it("does not apply to a run that never got a successor running", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    await h.launch();
    await h.clock.advance(5_000);
    h.host.status("origin", "failed");
    await h.clock.advance(20_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
    await h.ok(RPC.runsCancel, { runId: firstRun().id });
    expect(firstRun()).toMatchObject({ state: "stopped" });

    await wakeAndFail("turn-again", h.clock.now() + 1_000);
    expect(handedOffIncidents()).toEqual([]);
    expect(h.latest.runs).toHaveLength(2);
    expect(h.latest.runs[1]).toMatchObject({ state: "grace", origin: { threadId: "origin", failedTurnId: "turn-again" } });
  });

  it("does not apply to another conversation", async () => {
    await handedOff();
    h.host.add("bystander");
    await wakeAndFail("turn-bystander", handoffAt() + HOUR, "bystander");
    expect(handedOffIncidents()).toEqual([]);
    expect(h.latest.runs.map(({ origin }) => origin.threadId)).toEqual(["origin", "bystander"]);
  });

  it("leaves an explicit dev.simulateFailure alone", async () => {
    await handedOff();
    h.host.complete(lastBaton(), "All done.");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("done"));
    const origin = h.host.threads.get("origin")!;
    origin.view = { ...origin.view, status: "completed", turn: { turnId: "turn-simulated", status: "completed" }, result: { availability: "unavailable" }, progress: [] };
    const { runId } = await h.ok(RPC.devSimulateFailure, { threadId: "origin" });
    expect(h.latest.runs.find(({ id }) => id === runId)).toMatchObject({ state: "grace", origin: { failedTurnId: "turn-simulated" } });
    expect(handedOffIncidents()).toEqual([]);
  });

  it("stores the field and reads it back after a restart", async () => {
    await handedOff();
    await wakeAndFail("turn-woken", handoffAt() + HOUR);
    const expected = { rule: "alreadyHandedOff", kind: "notRelayed", handedOffTo: lastBaton() };
    expect(handedOffIncidents()).toEqual([expect.objectContaining(expected)]);
    await h.launch();
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect((await h.ok(RPC.stateGet)).incidents).toEqual([expect.objectContaining(expected)]);
  });
});

describe("I22 a middle baton that handed the task on is not relayed again either (W9 round 3)", () => {
  it("covers the origin and the middle baton, each naming the last baton, and creates no second run", async () => {
    const { a, b, c } = await threeBatons();
    expect([a.harnessId, b.harnessId, c.harnessId]).toEqual(["codex", "pi", "claude-code"]);
    // The origin handed over to b, b handed over to c: each is woken by a child's notice and fails again within a day.
    await wakeAndFail("turn-woken-a", b.startedAt + HOUR, a.threadId);
    await wakeAndFail("turn-woken-b", c.startedAt + HOUR, b.threadId);

    expect(handedOffIncidents().map(({ threadId, turnId, handedOffTo }) => ({ threadId, turnId, handedOffTo }))).toEqual([
      { threadId: a.threadId, turnId: "turn-woken-a", handedOffTo: c.threadId },
      { threadId: b.threadId, turnId: "turn-woken-b", handedOffTo: c.threadId },
    ]);
    expect(h.latest.runs).toHaveLength(1);
    expect(h.host.requests).toHaveLength(2);
    expect(h.latest.handled[`${b.threadId}:turn-woken-b`]).toBeDefined();
  });

  it("gives each baton its own 24-hour window, counted from the start of the baton that took over from it", async () => {
    const { a, b, c } = await threeBatons();
    expect(c.startedAt).toBeGreaterThan(b.startedAt);
    // b: exactly 24 hours after c started is inside; one millisecond later b is relayed as a conversation of its own.
    await wakeAndFail("turn-b-inside", c.startedAt + HANDOFF_WINDOW_MS, b.threadId);
    expect(handedOffIncidents().map(({ threadId }) => threadId)).toEqual([b.threadId]);
    expect(h.latest.runs).toHaveLength(1);
    await wakeAndFail("turn-b-outside", c.startedAt + HANDOFF_WINDOW_MS + 1, b.threadId);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(2);
    expect(h.latest.runs[1]).toMatchObject({ state: "grace", origin: { threadId: b.threadId, failedTurnId: "turn-b-outside" } });

    // a handed over earlier, to b, so its window closed before b's did: past it, a is relayed too.
    await wakeAndFail("turn-a-outside", b.startedAt + HANDOFF_WINDOW_MS + 1, a.threadId);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(3);
    expect(h.latest.runs[2]).toMatchObject({ state: "grace", origin: { threadId: a.threadId, failedTurnId: "turn-a-outside" } });
  });

  it("does not cover the last baton of a run that has finished", async () => {
    const { b, c } = await threeBatons();
    h.host.complete(c.threadId, "All done.");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("done"));
    // c took the task and finished it: nothing was handed on from c, so a later quota failure of c is a new case.
    await wakeAndFail("turn-c-woken", c.startedAt + HOUR, c.threadId);
    expect(handedOffIncidents()).toEqual([]);
    expect(h.latest.runs).toHaveLength(2);
    expect(h.latest.runs[1]).toMatchObject({ state: "grace", origin: { threadId: c.threadId, failedTurnId: "turn-c-woken" } });
    // b, which handed over to c, is still covered.
    await wakeAndFail("turn-b-woken", c.startedAt + HOUR, b.threadId);
    expect(handedOffIncidents().map(({ threadId }) => threadId)).toEqual([b.threadId]);
  });

  it("covers the middle baton also when the monitor finds it, not only when a failure is reported directly", async () => {
    const { b } = await threeBatons();
    const thread = h.host.threads.get(b.threadId)!;
    // b is woken by its own child: a new turn that the monitor sees running, and then failing.
    thread.view = { ...thread.view, status: "running", turn: { turnId: "turn-b-woken", status: "running" }, result: { availability: "pending" }, progress: [] };
    thread.updatedAt = h.clock.now();
    await h.clock.advance(20_000);
    h.host.logEntries.set(b.threadId, { harnessId: b.harnessId, threadId: b.threadId, turnId: "turn-b-woken", code: "quotaExhausted" });
    h.host.status(b.threadId, "failed", "External Harness failed during execution");
    await h.clock.advance(20_000);
    await eventually(() => expect(handedOffIncidents()).toHaveLength(1));
    expect(handedOffIncidents()[0]).toMatchObject({ threadId: b.threadId, turnId: "turn-b-woken", handedOffTo: firstRun().batons.at(-1)!.threadId });
    expect(h.latest.runs).toHaveLength(1);
  });
});

// Work package R (design §6.11, I22): the hand-over that stops a failure may have been undone. The user hands the work
// back to the conversation in the host (contract C2), and then the conversation is the head of the host's chain again.
describe("I22 a hand-over that the user undid with a hand-back no longer stops the conversation (work package R)", () => {
  const DAY = 24 * HOUR;
  const outage = () => Object.assign(new Error("Synthetic outage"), { code: "HTTP_ERROR", status: 500 });
  const skippedLines = async (expected: number): Promise<string[]> => {
    const read = async () => (await readFile(join(h.dataDir, "backend.log"), "utf8").catch(() => ""))
      .split("\n").filter((line) => line.includes("relayHandBackCheckSkipped"));
    for (let attempt = 0; attempt < (expected > 0 ? 50 : 5); attempt++) {
      const lines = await read();
      if (expected > 0 && lines.length >= expected) return lines;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    return read();
  };

  /** The run has handed over and its baton has finished: the user can hand the work back from it. */
  async function finishedHandOver() {
    await handedOff();
    const first = lastBaton();
    await eventually(() => expect(h.host.handoffs.has(first)).toBe(true));
    h.host.complete(first, "Done for now.");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("done"));
    return first;
  }

  it("relays again from the origin the task was handed back to, after one question to the host, and the new run goes on to a baton", async () => {
    const first = await finishedHandOver();
    h.host.handBack(first, "origin");
    const reads = h.host.chainReads.length;
    await wakeAndFail("turn-after-hand-back", h.clock.now() + 1_000);

    expect(handedOffIncidents()).toEqual([]);
    expect(h.host.chainReads.slice(reads)).toEqual(["origin"]);
    expect(h.latest.runs).toHaveLength(2);
    expect(h.latest.runs[1]).toMatchObject({ state: "grace", origin: { threadId: "origin", failedTurnId: "turn-after-hand-back" } });
    await h.clock.advance(40_000);
    await eventually(() => expect(h.latest.runs[1]?.state).toBe("running"));
    expect(h.host.requests).toHaveLength(2);
    expect(h.latest.handled["origin:turn-after-hand-back"]).toBeDefined();
  });

  it("keeps stopping a failure while the host's chain still ends in the baton, after one question to the host", async () => {
    await handedOff();
    const reads = h.host.chainReads.length;
    await wakeAndFail("turn-woken", handoffAt() + HOUR);
    expect(handedOffIncidents()).toEqual([expect.objectContaining({ handedOffTo: lastBaton(), turnId: "turn-woken" })]);
    expect(h.host.chainReads.slice(reads)).toEqual(["origin"]);
    expect(h.latest.runs).toHaveLength(1);
  });

  it("keeps stopping a failure when the work was handed back and then passed on again: another conversation heads the chain", async () => {
    const first = await finishedHandOver();
    h.host.add("elsewhere");
    h.host.handBack(first, "origin");
    // After the hand-back the user gives the work to yet another conversation with the host's own hand-over.
    h.host.handoffs.set("elsewhere", { sourceThreadId: "origin", createdAtMs: h.clock.now() + 500, provider: "native" });
    expect(h.host.chainOf("origin").headThreadId).toBe("elsewhere");

    await wakeAndFail("turn-woken", h.clock.now() + 1_000);
    expect(handedOffIncidents()).toEqual([expect.objectContaining({ turnId: "turn-woken" })]);
    expect(h.latest.runs).toHaveLength(1);
  });

  it("does not take a receipt older than the hand-over for a hand-back: the origin heads a chain that never learned of it", async () => {
    await handedOff({}, () => {
      h.host.add("earlier");
      // The origin once received context, long ago. The relay's own registration does not get through, so the chain
      // still ends at the origin, with a time that is older than the hand-over.
      h.host.handoffs.set("origin", { sourceThreadId: "earlier", createdAtMs: NOW - 2 * DAY, provider: "native" });
      h.host.onLink = () => { throw outage(); };
    });
    await wakeAndFail("turn-woken", handoffAt() + HOUR);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(1);
  });

  it("relays a middle baton again when the work was handed back to it, and keeps the origin stopped: the head is the baton", async () => {
    const { a, b, c } = await threeBatons();
    await eventually(() => expect(h.host.handoffs.has(c.threadId)).toBe(true));
    h.host.complete(c.threadId, "Done for now.");
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("done"));
    h.host.handBack(c.threadId, b.threadId);

    await wakeAndFail("turn-b-after-hand-back", h.clock.now() + 1_000, b.threadId);
    expect(handedOffIncidents()).toEqual([]);
    expect(h.latest.runs).toHaveLength(2);
    expect(h.latest.runs[1]).toMatchObject({ state: "grace", origin: { threadId: b.threadId, failedTurnId: "turn-b-after-hand-back" } });

    // The origin handed over too, but the chain's head is the middle baton now, not the origin.
    await wakeAndFail("turn-a-woken", h.clock.now() + 2_000, a.threadId);
    expect(handedOffIncidents()).toEqual([expect.objectContaining({ threadId: a.threadId, handedOffTo: c.threadId })]);
    expect(h.latest.runs).toHaveLength(2);
  });

  it("asks the host only when the earlier hand-over would stop the failure", async () => {
    await handedOff();
    h.host.add("bystander");
    const reads = h.host.chainReads.length;
    await wakeAndFail("turn-bystander", handoffAt() + HOUR, "bystander");
    expect(handedOffIncidents()).toEqual([]);
    expect(h.latest.runs).toHaveLength(2);
    expect(h.host.chainReads.slice(reads)).toEqual([]);
  });

  it("asks nothing for the very first failure of a conversation, which has no hand-over behind it", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin");
    await h.launch();
    await h.clock.advance(5_000);
    h.host.status("origin", "failed");
    await h.active.reportFailure(h.host.failure("origin"));
    expect(h.latest.runs).toHaveLength(1);
    expect(h.host.chainReads).toEqual([]);
  });

  it("keeps the old decision, with one line in the log, when the host does not have the chain route", async () => {
    await handedOff({}, () => { h.host.handoffApi = "unsupported"; });
    const reads = h.host.chainReads.length;
    await wakeAndFail("turn-woken", handoffAt() + HOUR);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(1);
    // The route is known to be missing in this host run: nothing is asked again.
    expect(h.host.chainReads.slice(reads)).toEqual([]);
    expect(await skippedLines(1)).toHaveLength(1);
  });

  it("keeps the old decision, with one line in the log and no second try, when the chain cannot be read", async () => {
    await handedOff();
    h.host.onChain = () => { throw outage(); };
    const reads = h.host.chainReads.length;
    await wakeAndFail("turn-woken", handoffAt() + HOUR);
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(1);
    expect(h.host.chainReads.slice(reads)).toEqual(["origin"]);
    expect(await skippedLines(1)).toHaveLength(1);
    await h.clock.advance(300_000);
    expect(h.host.chainReads.slice(reads)).toEqual(["origin"]);
    expect(h.latest.runs).toHaveLength(1);
  });

  it("keeps the old decision, with one line in the log, when the host does not answer within the time a read is given", async () => {
    await handedOff();
    const silence = deferred<void>();
    h.host.onChain = () => silence.promise;
    const reporting = wakeAndFail("turn-woken", handoffAt() + HOUR);
    await h.clock.advance(HOST_READ_TIMEOUT_MS + 1_000);
    await reporting;
    expect(handedOffIncidents()).toHaveLength(1);
    expect(h.latest.runs).toHaveLength(1);
    expect(await skippedLines(1)).toHaveLength(1);
    silence.resolve();
  });
});
