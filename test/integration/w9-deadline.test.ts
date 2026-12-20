import { afterEach, describe, expect, it } from "vitest";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { eventually, fixture } from "./fixture.js";
import type { Fixture } from "./fixture.js";

// I23 (W9, §6.3): the deadline setting is retired. Settings written by an older version lose it on read,
// writes that carry it are refused, new runs never get a deadlineAt, and runs that already have one keep it.
let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

async function failOrigin(id = "origin") {
  h.host.add(id);
  h.host.status(id, "failed");
  await h.active.reportFailure(h.host.failure(id));
}

describe("I23 the deadline setting is retired", () => {
  it("drops a stored deadline on read, keeps the backend healthy, and the next write no longer stores it", async () => {
    h = await fixture({ settings: { deadline: "12:30" } });
    await h.seed();
    await h.launch();
    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    const loaded = await h.ok(RPC.stateGet);
    expect(loaded.health).toBe("ok");
    expect(loaded.settings).not.toHaveProperty("deadline");
    expect(loaded.settings).toMatchObject({ enabled: true, graceMs: 10_000 });

    await h.ok(RPC.settingsUpdate, { patch: { glass: false }, expectSettingsRevision: loaded.settingsRevision });
    expect(h.settings).not.toHaveProperty("deadline");
    await h.launch();
    expect((await h.ok(RPC.stateGet)).settings).not.toHaveProperty("deadline");
  });

  it("answers INVALID to a patch that carries a deadline, whatever its value, and changes nothing", async () => {
    h = await fixture({ settings: { deadline: "12:30" } });
    await h.seed();
    await h.launch();
    const before = await h.ok(RPC.stateGet);
    // `deadline` is no longer in the patch type, so these patches are built without the type checker, as a stale page would send them.
    const withDeadline = (patch: Record<string, unknown>) => JSON.parse(JSON.stringify(patch));
    for (const deadline of ["20:00", "12:30", "", null]) {
      expect(await h.rpc(RPC.settingsUpdate, { patch: withDeadline({ deadline }), expectSettingsRevision: before.settingsRevision }))
        .toMatchObject({ error: { code: "INVALID" } });
    }
    // A valid change next to it is refused as a whole.
    expect(await h.rpc(RPC.settingsUpdate, { patch: withDeadline({ glass: false, deadline: "20:00" }), expectSettingsRevision: before.settingsRevision }))
      .toMatchObject({ error: { code: "INVALID" } });
    const after = await h.ok(RPC.stateGet);
    expect(after.settingsRevision).toBe(before.settingsRevision);
    expect(after.settings).toEqual(before.settings);
    expect(after.settings).not.toHaveProperty("deadline");
  });

  it("creates new runs without a deadlineAt even when the stored settings still carry a deadline", async () => {
    // The fixture clock starts at 00:00 UTC. If the stored deadline were honored, this run would stop at 00:01.
    h = await fixture({ settings: { deadline: "00:01" } });
    await h.seed();
    await h.launch();
    await failOrigin();
    await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
    expect(h.run("origin")).not.toHaveProperty("deadlineAt");
    await h.clock.advance(45_000);
    await eventually(() => expect(h.run("origin")?.state).toBe("running"));
    await h.clock.advance(5 * 60_000);
    expect(h.run("origin")).toMatchObject({ state: "running" });
    expect(h.run("origin")).not.toHaveProperty("deadlineAt");
    expect((await h.ok(RPC.stateGet)).runs[0]).not.toHaveProperty("deadlineAt");
  });

  it("still honors a deadlineAt that an older version stored on a run", async () => {
    h = await fixture();
    await h.seed();
    await h.launch();
    await failOrigin();
    await eventually(() => expect(h.run("origin")?.state).toBe("grace"));
    const original = h.run("origin")!;
    const storedDeadline = h.clock.now() + 12_000;
    h.active.stop();
    await h.seed({ ...h.latest, revision: h.latest.revision, runs: [{ ...original, deadlineAt: storedDeadline }] });
    await h.launch();
    // Grace ends 30 seconds after the restart; by then the stored deadline has passed, so the run stops instead of starting.
    await h.clock.advance(60_000);
    await eventually(() => expect(h.run("origin")).toMatchObject({
      state: "needsUser", noteCode: "deadlineReached", deadlineAt: storedDeadline,
    }));
    expect(h.host.requests).toEqual([]);
    expect((await h.ok(RPC.stateGet)).runs.find(({ id }) => id === original.id)).toMatchObject({
      state: "needsUser", noteCode: "deadlineReached", deadlineAt: storedDeadline,
    });
  });
});
