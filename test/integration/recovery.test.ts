import { afterEach, describe, expect, it } from "vitest";
import { CONFIRMATION_TIMEOUT_MS } from "../../src/core/limits.js";
import type { PersistedState, RelayRun } from "../../src/core/model.js";
import type { DelegateStartResult, ThreadResultView } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, terminalRun } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

async function report(id = "origin") {
  h.host.add(id);
  h.host.status(id, "failed");
  const event = h.host.failure(id);
  await h.active.reportFailure(event);
  return event;
}


const durablePoints: Record<string, (run: RelayRun) => boolean> = {
  grace: (run) => run.state === "grace",
  packing: (run) => run.state === "packing",
  queued: (run) => run.state === "queued",
  startIntent: (run) => run.state === "starting" && run.attempts.at(-1)?.sentAt === undefined,
  dispatchRecorded: (run) => run.state === "starting" && run.attempts.at(-1)?.sentAt !== undefined,
  confirming: (run) => run.state === "confirming",
  running: (run) => run.state === "running",
  done: (run) => run.state === "done",
};

describe("W6 durable recovery", () => {
  for (const [point, matches] of Object.entries(durablePoints)) {
    it.each(["before", "after"] as const)(`I7/I8 crashes %s ${point} persists, then reloads the last commit without repeating a request`, async (edge) => {
      h = await fixture();
      await h.seed();
      h.host.onStart = (request) => {
        const result = h.host.accept(request);
        if (result.outcome === "accepted") h.host.status(result.threadId, "completed");
        return result;
      };
      await h.launch();
      let crashed = false;
      const inject = (state: PersistedState) => {
        const run = state.runs.find((run) => run.origin.threadId === "origin");
        if (!crashed && run && matches(run)) {
          crashed = true;
          h.active.stop();
          throw new Error("Synthetic process exit at state write");
        }
      };
      if (edge === "before") h.hooks.beforeWrite = inject;
      else h.hooks.afterWrite = inject;
      h.host.add("origin");
      h.host.status("origin", "failed");
      const failed = h.host.failure("origin");
      await Promise.resolve(h.active.reportFailure(failed)).catch(() => undefined);
      await h.clock.advance(80_000);
      await eventually(() => expect(crashed).toBe(true));
      const last = h.run("origin");
      const claim = h.latest.handled["origin:turn-origin"];
      expect(claim === undefined).toBe(last === undefined);
      delete h.hooks.beforeWrite;
      delete h.hooks.afterWrite;
      await h.launch();
      if (last?.state === "starting") {
        expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true, noteCode: "startUnrecoverable", attempts: [{ outcome: "unclear" }] });
      } else {
        await h.active.reportFailure(failed);
        await h.clock.advance(90_000);
        await eventually(() => expect(h.run("origin")?.state).toBe("done"));
      }
      expect(h.latest.runs).toHaveLength(1);
      expect(h.latest.pools.codex?.tries).toBe(1);
      expect(h.host.requests.length).toBeLessThanOrEqual(1);
    });
  }

  it("I8 a host receipt without a response commit survives as a held unclear start", async () => {
    h = await fixture();
    await h.seed();
    const pending = deferred<DelegateStartResult>();
    h.host.onStart = () => pending.promise;
    await h.launch();
    await report();
    await h.clock.advance(15_000);
    await eventually(() => {
      expect(h.host.requests).toHaveLength(1);
      expect(h.run("origin")?.attempts[0]?.sentAt).toBeDefined();
    });
    expect(h.run("origin")?.state).toBe("starting");
    await h.launch();
    pending.resolve({ outcome: "accepted", threadId: "lost-response" });
    await h.clock.advance(60_000);
    expect(h.host.requests).toHaveLength(1);
    expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true, noteCode: "startUnrecoverable" });
  });


  it("a gap preserves the retry of an accepted response after a transient commit failure without resending", async () => {
    h = await fixture();
    await h.seed();
    await h.launch();
    let failedAt: number | undefined;
    h.hooks.beforeWrite = (state) => {
      if (failedAt === undefined && state.runs.some((run) => run.origin.threadId === "origin" && run.state === "confirming")) {
        failedAt = h.clock.now();
        throw new Error("Synthetic transient confirmation commit failure");
      }
    };
    await report();
    await h.clock.advance(10_001);
    expect(failedAt).toBeDefined();
    expect(h.clock.now() - failedAt!).toBeLessThan(5_000);
    expect(h.host.requests).toHaveLength(1);
    expect(h.run("origin")?.state).toBe("starting");
    h.active.noteGap({ from: h.clock.now() - 61_000, to: h.clock.now() });
    await h.clock.advance(25_000);
    expect(h.run("origin")).toMatchObject({ state: "running", attempts: [{ outcome: "accepted" }] });
    expect(h.host.requests).toHaveLength(1);
  });

  it.each(["master switch", "thread exclusion", "real folder exclusion"] as const)(
    "I8/I12 revocation survives process exit between state and settings writes for %s",
    async (kind) => {
      h = await fixture();
      await h.seed();
      await h.launch();
      await report();
      expect(h.run("origin")?.state).toBe("grace");
      let stopped = false;
      h.hooks.beforeSettingsWrite = (replacement) => {
        const isChange = replacement.enabled === false || (replacement.excludeThreads as string[] | undefined)?.includes("origin") ||
          (replacement.excludeFolders as string[] | undefined)?.includes("/synthetic");
        if (isChange) {
          expect(h.run("origin")).toMatchObject({ state: "stopped", sendRevoked: true });
          stopped = true;
          h.active.stop();
          throw new Error("Synthetic process exit before settings write");
        }
      };
      const { settingsRevision } = await h.ok(RPC.stateGet);
      if (kind === "thread exclusion") {
        await h.rpc(RPC.threadsExclude, { threadId: "origin", excluded: true, expectSettingsRevision: settingsRevision });
      } else {
        await h.rpc(RPC.settingsUpdate, {
          patch: kind === "master switch" ? { enabled: false } : { excludeFolders: ["/synthetic"] },
          expectSettingsRevision: settingsRevision,
        });
      }
      expect(stopped).toBe(true);
      expect(h.settings.enabled).toBe(true);
      delete h.hooks.beforeSettingsWrite;
      await h.launch();
      const fresh = await h.ok(RPC.stateGet);
      await h.ok(RPC.settingsUpdate, { patch: { enabled: true, excludeThreads: [], excludeFolders: [] }, expectSettingsRevision: fresh.settingsRevision });
      await h.clock.advance(90_000);
      expect(h.run("origin")).toMatchObject({ state: "stopped", sendRevoked: true });
      expect(h.host.requests).toEqual([]);
    },
  );

  it("I12 boot applies an existing disabled setting to formerly active disk records", async () => {
    h = await fixture();
    await h.seed();
    await h.launch();
    await report();
    h.active.stop();
    await h.ctx.writeSettings({ ...h.settings, enabled: false });
    await h.launch();
    expect(h.run("origin")).toMatchObject({ state: "stopped", sendRevoked: true });
    await h.clock.advance(120_000);
    expect(h.host.requests).toEqual([]);
  });
});

describe("W6 bounded waiting and occupancy", () => {
  it.each(["unclear start", "unconfirmed turn", "unreadable baton"] as const)(
    "I11/I13 preserves %s through 300 terminal records, reboot and pagination before release",
    async (loss) => {
      h = await fixture();
      await h.seed();
      if (loss === "unclear start") h.host.onStart = () => ({ outcome: "unclear" });
      if (loss === "unconfirmed turn") {
        h.host.onStart = (request) => {
          const accepted = h.host.accept(request);
          if (accepted.outcome === "accepted") h.host.threads.get(accepted.threadId)!.hasFirstTurn = false;
          return accepted;
        };
      }
      await h.launch();
      await report();
      await h.clock.advance(21_000);
      if (loss === "unreadable baton") {
        await eventually(() => expect(h.run("origin")?.state).toBe("running"));
        h.host.quarantined.add(h.run("origin")!.batons.at(-1)!.threadId);
      }
      await h.clock.advance(650_000);
      await eventually(() => expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true,
        noteCode: loss === "unclear start" ? "startUnclear" : loss === "unconfirmed turn" ? "emptySession" : "batonUnreadable" }));
      const held = h.run("origin")!;
      h.active.stop();
      const terminalHistory = Array.from({ length: 300 }, (_, i) => terminalRun(`historical-${i}`, i));
      await h.seed({ runs: [held, ...terminalHistory] });
      await h.launch();
      h.host.onStart = (request) => h.host.accept(request);
      await report("queued-origin");
      await h.clock.advance(50_000);
      expect(h.latest.runs.filter((run) => !run.hold && run.state === "stopped")).toHaveLength(200);
      const snapshot = await h.ok(RPC.stateGet);
      expect(snapshot.runs).toHaveLength(52);
      expect(snapshot.runs.find(({ id }) => id === held.id)).toMatchObject({ hold: true, state: "needsUser", noteCode: held.noteCode });
      expect(h.run("origin")).toEqual(held);
      expect(h.run("queued-origin")?.state).toBe("queued");
      expect(h.host.requests).toHaveLength(1);
      expect(await h.rpc(RPC.runsCancel, { runId: held.id })).toMatchObject({ error: { code: "CONFLICT" } });
      await h.ok(RPC.runsRelease, { runId: held.id });
      await h.clock.advance(25_000);
      await eventually(() => expect(h.host.requests).toHaveLength(2));
      expect(h.run("origin")).toEqual({ ...held, hold: false });
    },
  );

  it("I14 confirmation deadline survives alternating empty and failed reads and a restart", async () => {
    h = await fixture();
    await h.seed();
    let reads = 0;
    h.host.onStart = (request) => {
      const response = h.host.accept(request);
      if (response.outcome === "accepted") h.host.threads.get(response.threadId)!.hasFirstTurn = false;
      return response;
    };
    h.host.onMessages = (id) => {
      if (id.startsWith("successor") && ++reads % 2 === 0) throw new Error("Synthetic read timeout");
      return h.host.messages(id);
    };
    await h.launch();
    await report();
    await h.clock.advance(15_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("confirming"));
    const deadline = h.run("origin")!.stateSince + CONFIRMATION_TIMEOUT_MS;
    await h.clock.advance(370_000);
    await h.launch();
    await h.clock.advance(deadline - h.clock.now() - 1);
    expect(h.run("origin")?.state).toBe("confirming");
    await h.clock.advance(1);
    await eventually(() => expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true, stateSince: deadline }));
    expect(h.host.requests).toHaveLength(1);
    expect(reads).toBeGreaterThan(20);
  });

  it("I14 expired queue entries stop and gap reconciliation uses targeted reads even when the directory is unavailable", async () => {
    h = await fixture();
    const hold = { ...terminalRun("held-origin", 100), state: "needsUser" as const, hold: true, noteCode: "startUnclear" };
    await h.seed({ runs: [hold] });
    await h.launch();
    await report("deadline-origin");
    const original = h.run("deadline-origin")!;
    h.active.stop();
    await h.seed({ ...h.latest, revision: h.latest.revision, runs: [hold, { ...original, deadlineAt: h.clock.now() + 55_000 }] });
    await h.launch();
    await h.clock.advance(36_000);
    await eventually(() => expect(h.run("deadline-origin")?.state).toBe("queued"));
    const reread = deferred<ThreadResultView>();
    h.host.onResult = (id) => id === "deadline-origin" ? reread.promise : h.host.result(id);
    h.host.listError = true;
    const before = h.clock.now();
    h.clock.jump(70_000);
    await h.clock.advance();
    expect((await h.ok(RPC.stateGet)).watching.lastGap).toMatchObject({ to: h.clock.now() });
    expect(h.host.requests).toEqual([]);
    expect(h.clock.now() - before).toBe(70_000);
    reread.resolve(h.host.result("deadline-origin"));
    await h.clock.advance(30_000);
    await eventually(() => expect(h.run("deadline-origin")).toMatchObject({ state: "needsUser", noteCode: "deadlineReached", hold: false }));
    expect(h.host.resultReads.filter((id) => id === "deadline-origin").length).toBeGreaterThan(1);
    expect(h.host.requests).toHaveLength(0);
  });

  it("I14 a gap blocks an otherwise eligible queue entry until its own read succeeds despite broken directory scans", async () => {
    h = await fixture();
    const hold = { ...terminalRun("held-origin", 100), state: "needsUser" as const, hold: true };
    await h.seed({ runs: [hold] });
    await h.launch();
    await report("queued-origin");
    await h.clock.advance(15_000);
    expect(h.run("queued-origin")?.state).toBe("queued");
    const read = deferred<ThreadResultView>();
    h.host.onResult = (id) => id === "queued-origin" ? read.promise : h.host.result(id);
    h.host.listError = true;
    h.clock.jump(70_000);
    await h.clock.advance();
    expect((await h.ok(RPC.stateGet)).watching.reconciling).toBe(true);
    await h.ok(RPC.runsRelease, { runId: hold.id });
    await h.clock.advance(10_000);
    expect(h.host.requests).toEqual([]);
    expect(h.run("queued-origin")?.state).toBe("queued");
    read.resolve(h.host.result("queued-origin"));
    await h.clock.advance(22_000);
    expect(h.host.requests).toHaveLength(1);
    expect((await h.ok(RPC.stateGet)).watching.reconciling).toBe(false);
    expect(h.run("queued-origin")?.state).toBe("running");
  });
});

describe("W6 rejection and recovery-wait crash points", () => {
  it.each(["before", "after"] as const)("I8 crashes %s the explicit rejection commits", async (edge) => {
    h = await fixture();
    await h.seed();
    h.host.onStart = (request) => request.harnessId === "pi"
      ? { outcome: "rejected", errorCode: "HARNESS_NOT_FOUND" }
      : h.host.accept(request);
    await h.launch();
    let crashed = false;
    h.hooks[edge === "before" ? "beforeWrite" : "afterWrite"] = (next) => {
      if (crashed || next.runs[0]?.attempts.at(-1)?.outcome !== "rejected") return;
      crashed = true;
      h.active.stop();
      throw new Error("Synthetic crash at rejection commit");
    };
    await report();
    await h.clock.advance(30_000);
    expect(crashed).toBe(true);
    expect(h.host.requests.map(({ harnessId }) => harnessId)).toEqual(["pi"]);
    delete h.hooks.beforeWrite;
    delete h.hooks.afterWrite;
    await h.launch();
    await h.clock.advance(30_000);
    if (edge === "before") {
      expect(h.run("origin")).toMatchObject({ state: "needsUser", hold: true, noteCode: "startUnrecoverable" });
      expect(h.host.requests.map(({ harnessId }) => harnessId)).toEqual(["pi"]);
    } else {
      await eventually(() => expect(h.run("origin")).toMatchObject({ state: "running", deadSteps: ["reject-first"] }));
      expect(h.host.requests.map(({ harnessId }) => harnessId)).toEqual(["pi", "claude-code"]);
    }
  });

  it.each(["before", "after"] as const)("I8 crashes %s recovery waiting commits, then sends only after quota reset", async (edge) => {
    h = await fixture();
    await h.seed({ chains: [{ id: "default", name: "", whenExhausted: "wait", steps: [{ id: "reset", harnessId: "codex", enabled: true }] }] });
    await h.launch();
    let crashed = false;
    h.hooks[edge === "before" ? "beforeWrite" : "afterWrite"] = (next) => {
      if (crashed || next.runs[0]?.state !== "waitingReset") return;
      crashed = true;
      h.active.stop();
      throw new Error("Synthetic crash at recovery wait commit");
    };
    await report();
    await h.clock.advance(30_000);
    expect(crashed).toBe(true);
    expect(h.host.requests).toHaveLength(0);
    const retry = h.latest.pools.codex!.retryAt;
    delete h.hooks.beforeWrite;
    delete h.hooks.afterWrite;
    await h.launch();
    await h.clock.advance(retry - h.clock.now() - 1);
    expect(h.host.requests).toHaveLength(0);
    expect(h.run("origin")).toMatchObject({ state: "waitingReset", retryAt: retry });
    await h.clock.advance(20_000);
    expect(h.host.requests).toHaveLength(1);
    expect(h.run("origin")).toMatchObject({ state: "running", cycle: 1 });
  });
});
