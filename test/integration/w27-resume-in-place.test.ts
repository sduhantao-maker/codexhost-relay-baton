import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Chain, PersistedState, RelayRun } from "../../src/core/model.js";
import type { HostApi, SendTurnResult, ThreadResultView } from "../../src/core/ports.js";
import { resumeMessage } from "../../src/core/resume-message.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { formatQuotaSource, formatResume } from "../../src/ui/ask-format.js";
import { deferred, eventually, fixture, NOW, QUOTA, WORK } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { MEMBER, ROOM } from "./g2-fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  vi.restoreAllMocks();
});

const MINUTE = 60_000;
/** Long enough for the next read of the turn or the origin: its interval of 20 s, and the 5 s tick that starts it. */
const READ = 25_000;
const BACKOFF = 30 * MINUTE;
const ORIGIN = "origin-0123456789abcdef";
const TITLE = "Secret title alpha";
const TASK = "Secret first task";
/** A first task in Chinese, as the user writes to their conversations. */
const CHINESE_TASK = "保密代号甲：把这份周报整理成三段。";
const chain: Chain = {
  id: "default", name: "Main", whenExhausted: "wait",
  steps: [{ id: "step-claude", harnessId: "claude-code", enabled: true }, { id: "step-pi", harnessId: "pi", enabled: true }],
};

type Options = NonNullable<Parameters<typeof fixture>[0]>;

async function launched(options: Options = {}, seed: Partial<PersistedState> = {}): Promise<Fixture> {
  const f = h = await fixture({ language: "zh", ...options, settings: { askBeforeRelay: true, ...options.settings } });
  await f.seed({ chains: [chain], ...seed });
  await f.launch();
  return f;
}

/** A conversation whose turn has failed for quota, and the relay asking about it. */
async function fail(f: Fixture, id = ORIGIN, harnessId = "codex", task = TASK): Promise<RelayRun> {
  f.host.add(id, { harnessId, title: TITLE, task });
  f.host.status(id, "failed");
  await f.active.reportFailure(f.host.failure(id));
  return f.run(id)!;
}

const answer = (f: Fixture, id = ORIGIN) => f.ok(RPC.runsAnswer, { runId: f.run(id)!.id, choice: { kind: "resume" } });

/** Advance the virtual clock in steps the fixture can follow, up to the time (ms). */
async function advanceTo(f: Fixture, at: number): Promise<void> {
  while (f.clock.now() < at) await f.clock.advance(Math.min(10 * MINUTE, at - f.clock.now()));
}
const toRetry = async (f: Fixture, id = ORIGIN) => advanceTo(f, f.run(id)!.retryAt!);

/** The conversation is asked, told to carry on, and the message has gone. */
async function sent(f: Fixture, id = ORIGIN): Promise<void> {
  await fail(f, id);
  await answer(f, id);
  await toRetry(f, id);
}

const MODEL_POOL = "claude-code:claude-opus-5-5";
const coolingDown = (wait: string) =>
  `API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after ${wait})`;

/** The current turn fails for the rate limit of one Claude model: general words, the original in its history, the log's code. */
function rateLimit(f: Fixture, id: string, wait: string): void {
  const turnId = f.host.threads.get(id)!.view.turn!.turnId;
  f.host.status(id, "failed", "External Harness execution failed");
  f.host.threads.get(id)!.reply = coolingDown(wait);
  f.host.logEntries.set(id, { harnessId: "claude-code", threadId: id, turnId, code: "rateLimited" });
}

/** A Claude Code conversation that runs into that limit, and the relay asking about it. */
async function limited(f: Fixture, id: string, wait: string): Promise<RelayRun> {
  f.host.add(id, { harnessId: "claude-code", title: TITLE, task: TASK });
  rateLimit(f, id, wait);
  await f.active.reportFailure(f.host.failure(id));
  return f.run(id)!;
}

const kinds = (f: Fixture) => f.notices.map(({ kind }) => kind);
const logText = async (f: Fixture) => readFile(path.join(f.dataDir, "backend.log"), "utf8").catch(() => "");
/** The log is appended to without anything waiting for it, so wait for the line that is looked for. */
async function logged(f: Fixture, text: string): Promise<string> {
  await vi.waitFor(async () => { expect(await logText(f)).toContain(text); }, { timeout: 10_000 });
  return logText(f);
}

// Each step of the virtual clock waits for the state to reach the disk, and these runs wait for hours of it: slower under a full run.
describe("W27: carry on in the original conversation once its quota is back", { timeout: 30_000 }, () => {
  it("waits, reviews, sends once, runs and is done, without ever starting a conversation", async () => {
    const f = await launched();
    await fail(f);
    const observedAt = f.clock.now();
    const answered = await answer(f);
    expect(answered).toMatchObject({ state: "waitingReset", inPlace: true, retryAt: observedAt + BACKOFF });
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", chosenStepId: "in-place" });
    // The user is at the screen: nothing but the question itself has been told.
    expect(kinds(f)).toEqual(["asking"]);

    await advanceTo(f, observedAt + BACKOFF - 1);
    expect(f.host.sends).toEqual([]);
    await advanceTo(f, observedAt + BACKOFF + 1);
    // In the conversation's language, which is English here, whatever the backend's is.
    expect(f.host.sends).toEqual([{ threadId: ORIGIN, message: resumeMessage("en"), at: expect.any(Number) }]);
    expect(f.run(ORIGIN)).toMatchObject({
      state: "running", batons: [{ threadId: ORIGIN, attemptN: null, watchedTurnId: `turn-${ORIGIN}-2` }],
      origin: { failedTurnId: `turn-${ORIGIN}` },
    });
    expect(f.run(ORIGIN)!.batons[0]).not.toHaveProperty("endedAt");
    expect(f.run(ORIGIN)).not.toHaveProperty("chosenStepId");
    expect(kinds(f)).toEqual(["asking", "resumed"]);
    expect((await f.ok(RPC.stateGet)).runs[0]).toMatchObject({ state: "running", inPlace: true });
    expect((await f.ok(RPC.threadLinksGet)).links).toEqual([]);

    f.host.complete(ORIGIN, "Done.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "done", noteCode: "resumed" });
    expect(kinds(f)).toEqual(["asking", "resumed", "resumedDone"]);
    expect(f.latest.pools).toEqual({});
    expect(f.host.requests).toEqual([]);
    expect(f.host.sends).toHaveLength(1);
    expect(f.host.mailbox).toEqual([]);
  });

  it("is refused when the conversation cannot carry on, and the question stays", async () => {
    const f = await launched({}, { pools: { codex: { version: 1, exhaustedAt: NOW - 10, retryAt: NOW - 5, tries: 1, noAutoRecovery: true } }, poolCounter: 1 });
    await fail(f);
    expect((await f.ok(RPC.stateGet)).runs[0]!.asking).not.toHaveProperty("resume");
    expect(await f.rpc(RPC.runsAnswer, { runId: f.run(ORIGIN)!.id, choice: { kind: "resume" } })).toMatchObject({ error: { code: "CONFLICT" } });
    expect(await f.rpc(RPC.runsAnswer, { runId: f.run(ORIGIN)!.id, choice: { kind: "resume", stepId: "a" } as never }))
      .toMatchObject({ error: { code: "INVALID" } });
    expect(f.run(ORIGIN)?.state).toBe("asking");
  });

  it("tells the page what the question offers", async () => {
    const f = await launched();
    await fail(f);
    expect((await f.ok(RPC.stateGet)).runs[0]!.asking?.resume).toEqual({ retryAt: f.clock.now() + BACKOFF });
  });

  it("sends at once for a simulated failure, which marks no pool", async () => {
    const f = await launched();
    f.host.add(ORIGIN, { title: TITLE, task: TASK });
    f.host.complete(ORIGIN, "Earlier reply.");
    await f.ok(RPC.devSimulateFailure, { threadId: ORIGIN });
    expect((await f.ok(RPC.stateGet)).runs[0]!.asking?.resume).toEqual({});
    await answer(f);
    await f.clock.advance(5_000);
    expect(f.host.sends).toHaveLength(1);
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("waits again, without asking and without relaying, when the quota runs out again, and sends again when it is back", async () => {
    const f = await launched();
    await sent(f);
    f.host.status(ORIGIN, "failed");
    await f.clock.advance(READ);
    const failedAt = f.clock.now();
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", chosenStepId: "in-place", cycle: 1 });
    // The second mark is the next backoff: sixty minutes.
    expect(f.run(ORIGIN)!.retryAt).toBeGreaterThanOrEqual(failedAt - 20_000 + 2 * BACKOFF);
    expect(kinds(f)).toEqual(["asking", "resumed", "waitingReset"]);
    await toRetry(f);
    expect(f.host.sends).toHaveLength(2);
    expect(f.run(ORIGIN)).toMatchObject({ state: "running", batons: [{ watchedTurnId: `turn-${ORIGIN}-3` }] });
    f.host.complete(ORIGIN, "Done.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "done", noteCode: "resumed" });
    expect(f.host.requests).toEqual([]);
    expect(f.latest.runs).toHaveLength(1);
  });

  it("keeps waiting in place with the question turned off since", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    const snapshot = await f.ok(RPC.stateGet);
    await f.ok(RPC.settingsUpdate, { patch: { askBeforeRelay: false }, expectSettingsRevision: snapshot.settingsRevision });
    await toRetry(f);
    f.host.status(ORIGIN, "failed");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", chosenStepId: "in-place" });
    expect(f.host.requests).toEqual([]);
  });

  it("does not send when the user has carried on themselves", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.startTurn(ORIGIN, "The user's own message.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "originContinued" });
    await advanceTo(f, NOW + 2 * 60 * MINUTE);
    expect(f.host.sends).toEqual([]);
  });

  it("is cancelled like any waiting run, and nothing is sent", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    expect(await f.ok(RPC.runsCancel, { runId: f.run(ORIGIN)!.id })).toMatchObject({ state: "stopped", noteCode: "cancelled" });
    await advanceTo(f, NOW + 2 * 60 * MINUTE);
    expect(f.host.sends).toEqual([]);
  });

  it("is not cancelled once it is running: the conversation is the user's own", async () => {
    const f = await launched();
    await sent(f);
    expect(await f.rpc(RPC.runsCancel, { runId: f.run(ORIGIN)!.id })).toMatchObject({ error: { code: "CONFLICT" } });
  });

  it("leaves a run cancelled when it is cancelled while the message is out", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    const reply = deferred<SendTurnResult>();
    f.host.onSend = () => reply.promise;
    await toRetry(f);
    await f.ok(RPC.runsCancel, { runId: f.run(ORIGIN)!.id });
    reply.resolve({ outcome: "accepted", turnId: "turn-late" });
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "cancelled", batons: [{ watchedTurnId: `turn-${ORIGIN}` }] });
    expect(f.host.sends).toHaveLength(1);
  });

  it("does not send again when the host took a message that seemed to time out", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = (threadId, message) => {
      f.host.applySend(threadId, message);
      return { outcome: "failed", errorCode: "TIMEOUT" };
    };
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    await f.clock.advance(3 * MINUTE);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "originContinued" });
    expect(f.host.sends).toHaveLength(1);
  });

  it("sends again a minute after a message that did not arrive, and gives up after the tenth", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = () => ({ outcome: "failed", errorCode: "HTTP_ERROR" });
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", retryAt: f.host.sends[0]!.at + MINUTE });
    await f.clock.advance(MINUTE - 1_000);
    expect(f.host.sends).toHaveLength(1);
    await f.clock.advance(2_000);
    expect(f.host.sends).toHaveLength(2);
    await advanceTo(f, f.clock.now() + 30 * MINUTE);
    expect(f.host.sends).toHaveLength(10);
    expect(f.run(ORIGIN)).toMatchObject({ state: "needsUser", noteCode: "resumeFailed", hold: false });
    expect(kinds(f)).toEqual(["asking", "needsUser"]);
    expect(await logged(f, "resumeSendFailed")).toContain("HTTP_ERROR");
  });

  it("does not send sooner than a minute after a failed message, whatever else wakes the run", async () => {
    const f = await launched({}, { pools: { unrelated: { version: 1, exhaustedAt: NOW - 1, retryAt: NOW + 600 * MINUTE, tries: 1 } }, poolCounter: 1 });
    await fail(f);
    await answer(f);
    f.host.onSend = () => ({ outcome: "failed", errorCode: "HTTP_ERROR" });
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    // A change of the pool table, here an unrelated one cleared by hand, wakes every run that waits.
    await f.ok(RPC.poolsClear, { pool: "unrelated", expectVersion: 1 });
    await f.clock.advance(MINUTE - 5_000);
    expect(f.host.sends).toHaveLength(1);
    await f.clock.advance(10_000);
    expect(f.host.sends).toHaveLength(2);
  });

  it("counts the messages that did not go through in a row, not all of them", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    let left = 9;
    f.host.onSend = (threadId, message): SendTurnResult => (left-- > 0
      ? { outcome: "failed", errorCode: "HTTP_ERROR" } : f.host.applySend(threadId, message));
    await toRetry(f);
    await advanceTo(f, f.clock.now() + 20 * MINUTE);
    expect(f.run(ORIGIN)?.state).toBe("running");
    f.host.status(ORIGIN, "failed", QUOTA);
    await f.clock.advance(READ);
    left = 9;
    await toRetry(f);
    await advanceTo(f, f.clock.now() + 20 * MINUTE);
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("ignores a read of the origin that began before the message went out", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    const held = deferred<ThreadResultView>();
    let hold = false;
    let holding = false;
    f.host.onResult = (id) => {
      if (!hold || holding || id !== ORIGIN) return f.host.result(id);
      holding = true;
      return held.promise;
    };
    await advanceTo(f, f.run(ORIGIN)!.retryAt! - 40_000);
    hold = true;
    await f.clock.advance(25_000);
    expect(holding).toBe(true);
    const reply = deferred<SendTurnResult>();
    let accepted: SendTurnResult | undefined;
    f.host.onSend = (threadId, message) => {
      accepted = f.host.applySend(threadId, message);
      return reply.promise;
    };
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    // The read that was out while the message went now shows the turn that it started.
    held.resolve(f.host.result(ORIGIN));
    await f.clock.advance();
    expect(f.run(ORIGIN)?.state).toBe("waitingReset");
    reply.resolve(accepted!);
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("takes the host's refusal of the credentials as it does for a start", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = () => {
      // The next look at the connection would set it right again, so none is answered from here on.
      vi.spyOn(f.host, "getConnection").mockReturnValue(new Promise(() => {}));
      return { outcome: "failed", errorCode: "CREDENTIALS_REJECTED" };
    };
    await toRetry(f);
    expect((await f.ok(RPC.healthGet)).health).toBe("credentialsRejected");
  });

  it("does not send again after THREAD_BUSY: the next read finds the turn that is running", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = (threadId): SendTurnResult => {
      f.host.startTurn(threadId, "A queued follow-up of the user.");
      return { outcome: "busy" };
    };
    await toRetry(f);
    await f.clock.advance(5 * MINUTE);
    expect(f.host.sends).toHaveLength(1);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "originContinued" });
  });

  it("waits a minute before trying a conversation that says it is busy but shows no new turn", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = () => ({ outcome: "busy" });
    await toRetry(f);
    await f.clock.advance(MINUTE - 1_000);
    expect(f.host.sends).toHaveLength(1);
    await f.clock.advance(2_000);
    expect(f.host.sends).toHaveLength(2);
  });

  it("sends one at a time, and does not take the turn it started for the user's own", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    const reply = deferred<SendTurnResult>();
    let accepted: SendTurnResult | undefined;
    f.host.onSend = (threadId, message) => {
      accepted = f.host.applySend(threadId, message);
      return reply.promise;
    };
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    // The reads of the origin go on while the answer is out, and see the new turn.
    await f.clock.advance(2 * MINUTE);
    expect(f.run(ORIGIN)?.state).toBe("waitingReset");
    expect(f.host.sends).toHaveLength(1);
    reply.resolve(accepted!);
    await f.clock.advance();
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("does not take a failure of the turn it is starting for a new failure of the conversation", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = async (threadId, message) => {
      const accepted = f.host.applySend(threadId, message);
      // The turn fails at once, and the monitor reports it before the answer of the send arrives.
      f.host.status(threadId, "failed", QUOTA);
      await f.active.reportFailure(f.host.failure(threadId));
      return accepted;
    };
    await toRetry(f);
    await f.clock.advance(30_000);
    expect(f.latest.runs).toHaveLength(1);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", chosenStepId: "in-place", cycle: 1 });
  });

  it("does not take a renumbered turn of its own for a new failure either", async () => {
    const f = await launched();
    await sent(f);
    f.host.renumberTurn(ORIGIN, "turn-renumbered");
    f.host.status(ORIGIN, "failed", QUOTA);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await f.clock.advance(30_000);
    expect(f.latest.runs).toHaveLength(1);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", cycle: 1, batons: [{ watchedTurnId: "turn-renumbered" }] });
  });

  it("follows the watched turn when the host gives it another id, and does not call it lost", async () => {
    const f = await launched();
    await sent(f);
    f.host.renumberTurn(ORIGIN, "turn-renumbered");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "running", batons: [{ watchedTurnId: "turn-renumbered" }] });
    await logged(f, "batonTurnReanchored");
    // And once more, from the id it has now.
    f.host.renumberTurn(ORIGIN, "turn-renumbered-again");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "running", batons: [{ watchedTurnId: "turn-renumbered-again" }] });
    f.host.complete(ORIGIN, "Done.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "done", noteCode: "resumed" });
  });

  it("goes on reading the turn it sent when the user has written after it", async () => {
    const f = await launched();
    await sent(f);
    f.host.complete(ORIGIN, "Done.");
    f.host.startTurn(ORIGIN, "A message of the user, after the turn ended.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "done", noteCode: "resumed" });
  });

  it("follows the turn that failed again when the host renumbers it while waiting", async () => {
    const f = await launched();
    await sent(f);
    f.host.status(ORIGIN, "failed", QUOTA);
    await f.clock.advance(READ);
    f.host.renumberTurn(ORIGIN, "turn-again");
    await f.clock.advance(MINUTE);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", batons: [{ watchedTurnId: "turn-again" }] });
    await toRetry(f);
    expect(f.host.sends).toHaveLength(2);
  });

  it("needs the user when the turn fails for something else", async () => {
    const f = await launched();
    await sent(f);
    f.host.status(ORIGIN, "failed", "Something else went wrong.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "needsUser", noteCode: "batonFailed", hold: false });
  });

  it("goes on after a restart while waiting", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    const retryAt = f.run(ORIGIN)!.retryAt;
    await f.launch();
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", retryAt });
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("reviews first after a restart during a send, so a message the host took is not sent twice", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = (threadId, message) => {
      f.host.applySend(threadId, message);
      return deferred<SendTurnResult>().promise;
    };
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    await f.launch();
    await f.clock.advance(3 * MINUTE);
    expect(f.host.sends).toHaveLength(1);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "originContinued" });
  });

  it("sends again after a restart during a send that never reached the host", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.onSend = () => deferred<SendTurnResult>().promise;
    await toRetry(f);
    f.host.onSend = (threadId, message) => f.host.applySend(threadId, message);
    await f.launch();
    await f.clock.advance(5_000);
    expect(f.host.sends).toHaveLength(2);
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("goes on watching the turn after a restart while running", async () => {
    const f = await launched();
    await sent(f);
    await f.launch();
    f.host.complete(ORIGIN, "Done.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "done", noteCode: "resumed" });
  });

  it("does not send while the backend has lost track of time, and checks first", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.beforeSendPermit = async () => {
      f.host.beforeSendPermit = () => {};
      // Everything that was on its way is done first, so that no tick is left to notice the sleep before the gate does.
      for (let turn = 0; turn < 20; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
      // The machine slept right before the request went out, and the user carried on in the meantime.
      f.clock.jump(2 * MINUTE);
      f.host.startTurn(ORIGIN, "A message of the user from another device.");
    };
    await toRetry(f);
    await f.clock.advance(MINUTE);
    expect(f.host.sends).toEqual([]);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "originContinued" });
  });

  it("does not send with the host's generation of an earlier review", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.beforeSendPermit = async () => {
      f.host.beforeSendPermit = () => {};
      f.host.generation = "restarted-host";
      // Anything that asks the host who it is tells the backend about the restart, after the review was made.
      expect(await f.rpc(RPC.devSimulateFailure, { threadId: "nobody" })).toMatchObject({ error: { code: "NOT_FOUND" } });
    };
    await toRetry(f);
    expect(f.host.sends).toEqual([]);
    await f.clock.advance(2 * MINUTE);
    expect(f.host.sends).toHaveLength(1);
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("does not send once the switch is off", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.beforeSendPermit = async () => {
      const snapshot = await f.ok(RPC.stateGet);
      await f.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: snapshot.settingsRevision });
    };
    await toRetry(f);
    await f.clock.advance(5 * MINUTE);
    expect(f.host.sends).toEqual([]);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "disabled" });
  });

  it("does not send while the switch is being turned off and the state is still to be written", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    const write = deferred<void>();
    let entered = false;
    f.host.beforeSendPermit = async () => {
      f.host.beforeSendPermit = () => {};
      f.hooks.beforeWrite = () => { entered = true; return write.promise; };
      const { settingsRevision } = await f.ok(RPC.stateGet);
      void f.rpc(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: settingsRevision });
      await eventually(() => expect(entered).toBe(true));
    };
    await toRetry(f);
    expect(f.host.sends).toEqual([]);
    delete f.hooks.beforeWrite;
    write.resolve();
    await f.clock.advance(5 * MINUTE);
    expect(f.host.sends).toEqual([]);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode: "disabled" });
  });

  it("does not send once the run is cancelled or the backend frozen, right before the request goes out", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    f.host.beforeSendPermit = async () => { await f.ok(RPC.runsCancel, { runId: f.run(ORIGIN)!.id }); };
    await toRetry(f);
    await fail(f, "second");
    await answer(f, "second");
    f.host.beforeSendPermit = () => { f.active.freeze(); };
    await toRetry(f, "second");
    await f.clock.advance(5 * MINUTE);
    expect(f.host.sends).toEqual([]);
  });

  it("does not take the former id of a renumbered turn of its own for a new failure later", async () => {
    const f = await launched();
    await sent(f);
    f.host.status(ORIGIN, "failed", QUOTA);
    // The monitor saw the turn fail under the id it had then; the host gives it another before the run reads it.
    const seen = f.host.failure(ORIGIN);
    f.host.renumberTurn(ORIGIN, "turn-renumbered");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", cycle: 1 });
    // The old report is made again, as the monitor does until it is claimed; a turn that cannot be read is waited for two minutes.
    await f.active.reportFailure(seen);
    await f.clock.advance(3 * MINUTE);
    await f.active.reportFailure(seen);
    expect(f.latest.runs).toHaveLength(1);
  });

  it("finds a quota failure that the host calls completed in the reply of the turn it sent", async () => {
    const reply = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 42m31s.";
    const f = await launched();
    f.host.add(ORIGIN, { harnessId: "antigravity", title: TITLE, task: TASK });
    f.host.status(ORIGIN, "failed", reply);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await answer(f);
    await toRetry(f);
    expect(f.host.sends).toHaveLength(1);
    // The turn that was sent ends as "completed", and the public result has no text: the reply is in the history, and is the last turn's.
    f.host.complete(ORIGIN, reply, { unavailableResult: true });
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", cycle: 1 });
  });

  it("leaves the folder to other runs, and does not wait for them either", async () => {
    const f = await launched();
    await sent(f);
    expect(f.run(ORIGIN)?.state).toBe("running");
    // Another conversation of the same folder fails and is relayed while the first one carries on.
    await fail(f, "second");
    await f.ok(RPC.runsAnswer, { runId: f.run("second")!.id, choice: { kind: "step", stepId: "step-claude" } });
    await f.clock.advance(30_000);
    expect(f.host.requests).toHaveLength(1);
    expect(f.run("second")?.state).toBe("running");
    expect(f.run(ORIGIN)?.state).toBe("running");
    expect(f.run("second")?.cwdReal).toBe(WORK);
    // And a conversation that waits to carry on is sent its message while another run holds the folder.
    await fail(f, "third");
    await answer(f, "third");
    await toRetry(f, "third");
    expect(f.host.sends.map(({ threadId }) => threadId)).toEqual([ORIGIN, "third"]);
  });

  it("waits for the pool of the model that the failure named", async () => {
    const SAMPLE = "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 2h13m42s)";
    const SHORT = "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 5m)";
    const POOL = "claude-code:claude-opus-5-5";
    const f = await launched({ settings: { readHostLog: true } });
    vi.spyOn(f.host as HostApi, "inspectHarness").mockImplementation(async (harnessId) => ({
      harnessId,
      inspection: { status: "ready", catalog: { thinkingOptions: [], models: [] } },
    }));
    const log = (turnId: string) => f.host.logEntries.set(ORIGIN, { harnessId: "claude-code", threadId: ORIGIN, turnId, code: "rateLimited" });
    f.host.add(ORIGIN, { harnessId: "claude-code", title: TITLE, task: TASK });
    f.host.status(ORIGIN, "failed", "External Harness execution failed");
    f.host.threads.get(ORIGIN)!.reply = SAMPLE;
    log(`turn-${ORIGIN}`);
    const observedAt = f.clock.now();
    await f.active.reportFailure(f.host.failure(ORIGIN));
    expect(Object.keys(f.latest.pools)).toEqual([POOL]);
    expect(f.run(ORIGIN)!.batons[0]).toMatchObject({ modelId: "claude-opus-5-5" });
    await answer(f);
    const retryAt = observedAt + ((2 * 60 + 13) * 60 + 42) * 1_000;
    expect(f.run(ORIGIN)?.retryAt).toBe(retryAt);
    await advanceTo(f, retryAt - MINUTE);
    expect(f.host.sends).toEqual([]);
    await advanceTo(f, retryAt);
    expect(f.host.sends).toHaveLength(1);

    // The next failure of the same conversation names the same model, on a turn that is not its first: the model's pool is marked again.
    f.host.status(ORIGIN, "failed", "External Harness execution failed");
    f.host.threads.get(ORIGIN)!.reply = SHORT;
    log(`turn-${ORIGIN}-2`);
    await f.clock.advance(READ);
    expect(Object.keys(f.latest.pools)).toEqual([POOL]);
    expect(f.run(ORIGIN)).toMatchObject({ state: "waitingReset", cycle: 1, batons: [{ modelId: "claude-opus-5-5" }] });
    expect(f.run(ORIGIN)!.retryAt! - f.clock.now()).toBeLessThanOrEqual(5 * MINUTE);

    // Done after the next message: the model pool it waited for is cleared.
    await toRetry(f);
    expect(f.host.sends).toHaveLength(2);
    f.host.complete(ORIGIN, "Done.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "done", noteCode: "resumed" });
    expect(f.latest.pools).toEqual({});
  });

  it("waits for a model that two conversations share without one waking the other, and each sends once when it is back", async () => {
    const f = await launched({ settings: { readHostLog: true } });
    const [first, second] = ["first-0123456789abcdef", "second-0123456789abcdef"];
    await limited(f, first, "3h");
    await answer(f, first);
    const due = f.run(first)!.retryAt!;
    await f.clock.advance(5 * MINUTE);
    // The second marks the pool of the same model again, to the same end.
    await limited(f, second, "2h55m");
    await answer(f, second);
    expect(f.run(second)!.retryAt).toBe(due);
    // Until the limit ends, a message would fail within seconds, as it does for real.
    while (f.clock.now() < due - MINUTE) {
      await f.clock.advance(MINUTE);
      for (const id of [first, second]) if (f.host.threads.get(id)!.view.status === "running") rateLimit(f, id, "2h50m");
    }
    expect(f.host.sends).toEqual([]);
    await advanceTo(f, due);
    await f.clock.advance(READ);
    expect(f.host.sends.map(({ threadId }) => threadId).sort()).toEqual([first, second]);
    f.host.complete(first, "Done.");
    f.host.complete(second, "Done.");
    await f.clock.advance(READ);
    expect([f.run(first)!.state, f.run(second)!.state]).toEqual(["done", "done"]);
    expect(f.latest.pools).toEqual({});
  });

  it("still says when the model is back after another conversation marked it again, and sends nothing before then", async () => {
    const f = await launched({ settings: { readHostLog: true } });
    await limited(f, ORIGIN, "3h");
    const named = f.clock.now() + 180 * MINUTE;
    await f.clock.advance(5 * MINUTE);
    // Another conversation runs into the limit of the same model before the user has answered, and is told a later time.
    await limited(f, "other-0123456789abcdef", "4h");
    const later = f.clock.now() + 240 * MINUTE;
    const asked = (await f.ok(RPC.stateGet)).runs.find(({ originThreadId }) => originThreadId === ORIGIN)!;
    expect(asked.asking!.resume).toEqual({ retryAt: later });
    await answer(f);
    expect(f.run(ORIGIN)!.retryAt).toBe(later);
    await advanceTo(f, named + MINUTE);
    expect(f.host.sends).toEqual([]);
    await advanceTo(f, later);
    await f.clock.advance(READ);
    expect(f.host.sends.map(({ threadId }) => threadId)).toEqual([ORIGIN]);
  });

  it("clears the model's pool when the turn ends after a restart", async () => {
    const f = await launched({ settings: { readHostLog: true } });
    await limited(f, ORIGIN, "2h");
    await answer(f);
    await toRetry(f);
    expect(f.run(ORIGIN)?.state).toBe("running");
    expect(Object.keys(f.latest.pools)).toEqual([MODEL_POOL]);
    await f.launch();
    f.host.complete(ORIGIN, "Done.");
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "done", noteCode: "resumed" });
    expect(f.latest.pools).toEqual({});
  });

  it("tells the parent once it has carried on in a child conversation", async () => {
    const f = h = await fixture({ language: "zh", settings: { askBeforeRelay: true } });
    await f.seed({ chains: [chain] });
    f.host.add("parent");
    f.host.complete("parent");
    f.host.add(ORIGIN, { title: TITLE, task: TASK });
    f.host.children.set("parent", [ORIGIN]);
    await f.launch();
    f.host.status(ORIGIN, "failed", QUOTA);
    await f.clock.advance(READ);
    expect(f.run(ORIGIN)).toMatchObject({ state: "asking", parentThreadId: "parent" });
    await answer(f);
    await toRetry(f);
    f.host.complete(ORIGIN, "Done.");
    await f.clock.advance(READ);
    expect(f.host.mailbox.map(({ threadId }) => threadId)).toEqual(["parent", "parent"]);
    expect(f.host.mailbox[1]!.message).toBe(`[接力棒] 子对话 codex://threads/${ORIGIN} 已在原对话里接着做完。请读它的结果再继续。`);
    expect(f.host.requests).toEqual([]);
  });

  it("leaves a group seat where it is", async () => {
    const f = await launched();
    f.host.add(MEMBER.thread, { title: TITLE, task: TASK });
    f.host.status(MEMBER.thread, "failed", QUOTA);
    f.host.addGroup(ROOM.id, ROOM.title, [{ threadId: MEMBER.thread, memberId: MEMBER.id, displayName: MEMBER.name }]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)?.group).toMatchObject({ memberId: MEMBER.id });
    await sentFrom(f, MEMBER.thread);
    f.host.complete(MEMBER.thread, "Done.");
    await f.clock.advance(READ);
    expect(f.run(MEMBER.thread)).toMatchObject({ state: "done", noteCode: "resumed" });
    expect(f.host.rebinds).toEqual([]);
    expect(f.host.groupNotices).toEqual([]);
  });

  it.each([["en", CHINESE_TASK, "Sure.", "zh"], ["zh", TASK, "好的，我来整理。", "en"]] as const)(
    "writes to the conversation in the language its user writes, with the backend's being %s", async (backend, task, reply, language) => {
      const f = await launched({ language: backend });
      f.host.add(ORIGIN, { title: TITLE, task });
      f.host.status(ORIGIN, "failed");
      // What the agent said is not what the user writes.
      f.host.threads.get(ORIGIN)!.reply = reply;
      await f.active.reportFailure(f.host.failure(ORIGIN));
      await sentFrom(f, ORIGIN);
      expect(f.host.sends.map(({ message }) => message)).toEqual([resumeMessage(language)]);
    });

  it("goes by what the user wrote over the latest turns, not by the last message alone", async () => {
    const f = await launched({ language: "en" });
    f.host.add(ORIGIN, { title: TITLE, task: CHINESE_TASK });
    f.host.complete(ORIGIN, "Done.");
    f.host.startTurn(ORIGIN, "go on");
    f.host.status(ORIGIN, "failed");
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await sentFrom(f, ORIGIN);
    expect(f.host.sends.map(({ message }) => message)).toEqual([resumeMessage("zh")]);
  });

  it("writes in the backend's language when the conversation cannot be read, and still sends once", async () => {
    const f = await launched();
    await fail(f);
    await answer(f);
    let refused = 0;
    f.host.onMessages = (id, range) => {
      if (range === undefined && f.host.sends.length === 0) { refused++; throw new Error("Synthetic read failure"); }
      return f.host.messages(id, range);
    };
    await toRetry(f);
    expect(refused).toBe(1);
    expect(f.host.sends.map(({ message }) => message)).toEqual([resumeMessage("zh")]);
    expect(f.run(ORIGIN)?.state).toBe("running");
  });

  it("does not wait for a read of the conversation that never answers", async () => {
    const f = await launched({ language: "en" });
    await fail(f, ORIGIN, "codex", CHINESE_TASK);
    await answer(f);
    f.host.onMessages = (id, range) => (range === undefined && f.host.sends.length === 0
      ? new Promise<never>(() => {}) : f.host.messages(id, range));
    await toRetry(f);
    expect(f.host.sends).toEqual([]);
    await f.clock.advance(READ);
    expect(f.host.sends.map(({ message }) => message)).toEqual([resumeMessage("en")]);
  });

  it.each<[string, (f: Fixture) => Promise<unknown>, string]>([
    ["the switch is turned off", async (f) => {
      const { settingsRevision } = await f.ok(RPC.stateGet);
      await f.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: settingsRevision });
    }, "disabled"],
    ["the user cancels", (f) => f.ok(RPC.runsCancel, { runId: f.run(ORIGIN)!.id }), "cancelled"],
  ])("sends nothing when %s while the conversation is being read", async (_name, change, noteCode) => {
    const f = await launched();
    await fail(f);
    await answer(f);
    let changed = false;
    f.host.onMessages = async (id, range) => {
      if (range === undefined && !changed) { changed = true; await change(f); }
      return f.host.messages(id, range);
    };
    await toRetry(f);
    await f.clock.advance(5 * MINUTE);
    expect(changed).toBe(true);
    expect(f.host.sends).toEqual([]);
    expect(f.run(ORIGIN)).toMatchObject({ state: "stopped", noteCode });
  });

  it("names the same time in the reason line and on the button after another conversation marked the model again", async () => {
    const f = await launched({ settings: { readHostLog: true } });
    await limited(f, ORIGIN, "3h");
    await f.clock.advance(5 * MINUTE);
    await limited(f, "other-0123456789abcdef", "4h");
    const { runs, pools, harnesses } = await f.ok(RPC.stateGet);
    const first = runs.find(({ originThreadId }) => originThreadId === ORIGIN)!;
    const button = formatResume(first.asking!.resume!, f.clock.now(), "zh").when;
    expect(button).toMatch(/^约 /);
    expect(formatQuotaSource(harnesses, first, "zh", pools, f.clock.now())).toContain(`claude-opus-5-5 限流，${button} 恢复`);
  });

  it("writes no title, message text or whole thread id into its log or its notices", async () => {
    // The backend's language is English and the conversation is Chinese: the message goes in Chinese, so its words were read.
    const f = await launched({ language: "en" });
    await fail(f, ORIGIN, "codex", CHINESE_TASK);
    await answer(f);
    let tries = 0;
    f.host.onSend = (threadId, message): SendTurnResult => (tries++ === 0
      ? { outcome: "failed", errorCode: "RESPONSE_INTERRUPTED" } : f.host.applySend(threadId, message));
    await toRetry(f);
    await f.clock.advance(2 * MINUTE);
    f.host.renumberTurn(ORIGIN, "turn-renumbered-abcdefgh");
    await f.clock.advance(MINUTE);
    f.host.complete(ORIGIN, "Secret reply text.");
    await f.clock.advance(READ);
    // The last line expected: the lines are appended in order, so those before it are there as well.
    const everything = `${await logged(f, "batonTurnReanchored")}\n${JSON.stringify(f.notices)}`;
    expect(f.host.sends.map(({ message }) => message)).toEqual([resumeMessage("zh"), resumeMessage("zh")]);
    for (const secret of [ORIGIN, TITLE, CHINESE_TASK, "Secret reply text.", resumeMessage("zh"), "turn-renumbered-abcdefgh"]) {
      expect(everything).not.toContain(secret);
    }
    expect(everything).toContain("resumeSendFailed");
  });
});

/** From a question to the message sent, for a conversation that has already failed. */
async function sentFrom(f: Fixture, id: string): Promise<void> {
  await answer(f, id);
  await toRetry(f, id);
}
