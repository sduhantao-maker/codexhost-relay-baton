import { afterEach, expect, it } from "vitest";
import { SETTINGS_REVISION_FIELD } from "../../src/backend/rpc.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, terminalRun } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture | undefined;
afterEach(async () => { await h?.cleanup(); });

it("uses ink as the accent on a fresh installation", async () => {
  h = await fixture();
  await h.ctx.writeSettings({});
  await h.launch();
  expect((await h.ok(RPC.stateGet)).settings.accent).toBe("ink");
});

it.each(["cyan", "blue", "ink", "amber"] as const)("preserves the saved %s accent on startup", async accent => {
  h = await fixture({ settings: { accent } });
  await h.launch();
  expect((await h.ok(RPC.stateGet)).settings.accent).toBe(accent);
  expect(h.settings.accent).toBe(accent);
});

it("retries a failed link revision write after 30 seconds without reverting the in-memory snapshot", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.launch();
  const previous = h.settings.threadLinksRevision;
  const writes: number[] = [];
  const f = h;
  h.hooks.beforeSettingsWrite = () => {
    writes.push(f.clock.now());
    if (writes.length === 1) throw new Error("Synthetic settings failure");
  };
  await h.active.reportFailure(h.host.failure("origin"));
  for (let elapsed = 0; writes.length === 0 && elapsed < 240_000; elapsed += 500) await h.clock.advance(500);
  await eventually(() => expect(writes).toHaveLength(1));
  expect((await h.ok(RPC.threadLinksGet)).links).toHaveLength(1);
  expect(h.settings.threadLinksRevision).toBe(previous);
  await h.clock.advance(writes[0]! + 29_999 - h.clock.now());
  expect(writes).toHaveLength(1);
  await h.clock.advance(1);
  await eventually(() => expect(writes).toHaveLength(2));
  expect(writes[1]! - writes[0]!).toBe(30_000);
  expect(h.settings.threadLinksRevision).not.toBe(previous);
});

it("reports a baton waiting on the same turn once and releases the idle inhibitor when monitoring is disabled", async () => {
  h = await fixture({ settings: { keepAwake: "runs" } });
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(145_000);
  const f = h;
  await eventually(() => expect(f.run("origin")?.state).toBe("running"));
  const baton = h.run("origin")!.batons.at(-1)!;
  const { view } = h.host.threads.get(baton.threadId)!;
  view.pendingQuestions = [{ interactionId: "synthetic", kind: "requestUserInput", turnId: baton.watchedTurnId, request: {} }];
  expect(h.wake).toContain("acquire");
  await h.clock.advance(590_000);
  expect(h.notices.filter(({ kind }) => kind === "waitingForInput")).toHaveLength(0);
  await h.clock.advance(60_000);
  expect(h.notices.filter(({ kind }) => kind === "waitingForInput")).toHaveLength(1);
  await h.clock.advance(60_000);
  expect(h.notices.filter(({ kind }) => kind === "waitingForInput")).toHaveLength(1);
  expect(h.run("origin")?.state).toBe("running");
  const { settingsRevision } = await h.ok(RPC.stateGet);
  await h.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: settingsRevision });
  expect(h.wake.at(-1)).toBe("release");
  expect(h.run("origin")?.sendRevoked).toBe(true);
});

it("releases the idle inhibitor after 60 seconds continuously without a relay run", async () => {
  h = await fixture({ settings: { keepAwake: "runs" } });
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  expect(h.wake).toContain("acquire");
  await h.ok(RPC.runsCancel, { runId: h.run("origin")!.id });
  await h.clock.advance(59_999);
  expect(h.wake).not.toContain("release");
  await h.clock.advance(1);
  expect(h.wake.filter((action) => action === "release")).toHaveLength(1);
});


it("blocks dispatch after revocation reaches disk while its state write is still settling", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "failed");
  const permit = deferred<void>();
  const afterRename = deferred<void>();
  const settingsCanSettle = deferred<void>();
  const attempted = deferred<void>();
  h.host.beforePermit = () => { attempted.resolve(); return permit.promise; };
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(20_000);
  await attempted.promise;
  h.hooks.afterWrite = (committed) => {
    if (committed.runs[0]?.sendRevoked && committed.runs[0]?.state === "starting") {
      afterRename.resolve();
      return settingsCanSettle.promise;
    }
  };
  const { settingsRevision } = await h.ok(RPC.stateGet);
  const disable = h.ok(RPC.settingsUpdate, { patch: { enabled: false }, expectSettingsRevision: settingsRevision });
  await afterRename.promise;
  permit.resolve();
  await h.clock.advance();
  expect(h.host.requests).toEqual([]);
  settingsCanSettle.resolve();
  await disable;
  await h.clock.advance();
  expect(h.host.requests).toEqual([]);
});


it("retries an unreadable dequeue review without leaving the exclusive review slot stuck", async () => {
  h = await fixture();
  const held = { ...terminalRun("held", 100), state: "needsUser" as const, hold: true };
  await h.seed({ runs: [held] });
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(14_000);
  expect(h.run("origin")?.state).toBe("queued");
  const f = h;
  let reviewed = false;
  h.host.onResult = (id) => {
    if (id === "origin" && !reviewed) {
      reviewed = true;
      throw new Error("Synthetic dequeue read failure");
    }
    return f.host.result(id);
  };
  await h.ok(RPC.runsRelease, { runId: held.id });
  await h.clock.advance(1);
  expect(reviewed).toBe(true);
  expect(h.run("origin")?.state).toBe("queued");
  expect(h.host.requests).toHaveLength(0);
  await h.clock.advance(40_000);
  expect(h.run("origin")?.state).toBe("running");
  expect(h.host.requests).toHaveLength(1);
});


it("does not dequeue using an origin review from a previous host generation", async () => {
  h = await fixture();
  const held = { ...terminalRun("held", 100), state: "needsUser" as const, hold: true };
  await h.seed({ runs: [held] });
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(14_000);
  expect(h.run("origin")?.state).toBe("queued");
  const checkedWorkspace = deferred<void>();
  const resumeWorkspace = deferred<void>();
  const resolve = h.workspace.resolve.bind(h.workspace);
  h.workspace.resolve = async (cwd) => {
    checkedWorkspace.resolve();
    await resumeWorkspace.promise;
    return resolve(cwd);
  };
  await h.ok(RPC.runsRelease, { runId: held.id });
  await checkedWorkspace.promise;
  h.host.generation = "replacement-generation";
  h.host.status("origin", "running");
  h.host.add("health-probe");
  const f = h;
  await h.ok(RPC.dryRunStart, { threadId: "health-probe" });
  await eventually(() => expect(f.host.messageReads).toContain("health-probe"));
  resumeWorkspace.resolve();
  await h.clock.advance(5_000);
  expect(h.host.requests).toHaveLength(0);
  await h.clock.advance(45_000);
  expect(h.run("origin")).toMatchObject({ state: "stopped", noteCode: "originContinued" });
});

it("keeps settingsRevision unchanged on internal threadLinksRevision writes while preserving concurrency checks and restart persistence", async () => {
  h = await fixture();
  await h.seed();
  const writtenPayloads: Record<string, unknown>[] = [];
  h.hooks.beforeSettingsWrite = (values) => { writtenPayloads.push(structuredClone(values)); };
  await h.start().ready;

  // Initial automatic threadLinksRevision write must not bump settingsRevision from 0.
  const beforeStartupLinks = await h.ok(RPC.stateGet);
  expect(beforeStartupLinks.settingsRevision).toBe(0);
  await h.clock.advance();
  expect(typeof h.settings.threadLinksRevision).toBe("string");
  expect(h.settings.threadLinksRevision).not.toBe("");
  const afterStartupLinks = await h.ok(RPC.stateGet);
  expect(afterStartupLinks.threadLinksRevision).toBe(h.settings.threadLinksRevision);
  expect(afterStartupLinks.settingsRevision).toBe(0);

  // User write with initial revision 0 succeeds and bumps settingsRevision to 1.
  const firstUserWrite = await h.ok(RPC.settingsUpdate, {
    patch: { accent: "blue" },
    expectSettingsRevision: beforeStartupLinks.settingsRevision,
  });
  const revR = firstUserWrite.settingsRevision;
  expect(revR).toBe(1);
  const linkRevBeforeRelay = h.settings.threadLinksRevision;
  writtenPayloads.length = 0;

  // Trigger a relay so LinkService publishes a new link and writes a new threadLinksRevision.
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(145_000);
  const f = h;
  await eventually(() => {
    expect(f.settings.threadLinksRevision).not.toBe(linkRevBeforeRelay);
  });
  const linkRevAfterRelay = h.settings.threadLinksRevision as string;
  expect((await h.ok(RPC.threadLinksGet)).links).toHaveLength(1);
  expect(writtenPayloads.some((payload) =>
    payload.threadLinksRevision === linkRevAfterRelay && payload[SETTINGS_REVISION_FIELD] === revR,
  )).toBe(true);

  const afterLinkWrite = await h.ok(RPC.stateGet);
  expect(afterLinkWrite.threadLinksRevision).toBe(linkRevAfterRelay);
  expect(afterLinkWrite.settingsRevision).toBe(revR);

  // Two writers using the same R sequentially: first succeeds and keeps the new link revision; second gets STALE.
  const writer1 = await h.ok(RPC.settingsUpdate, { patch: { accent: "amber" }, expectSettingsRevision: revR });
  expect(writer1.settingsRevision).toBe(revR + 1);
  expect(writer1.settings).toMatchObject({ accent: "amber", threadLinksRevision: linkRevAfterRelay });
  const writer2 = await h.rpc(RPC.settingsUpdate, { patch: { glass: false }, expectSettingsRevision: revR });
  expect(writer2).toMatchObject({ error: { code: "STALE" } });
  expect(h.settings.glass).toBe(true);

  // Another internal threadLinksRevision update (withdrawing the link) still leaves settingsRevision at R + 1.
  const batonId = h.run("origin")!.batons.at(-1)!.threadId;
  h.host.threads.delete(batonId);
  await h.clock.advance(25_000);
  await eventually(() => {
    expect(f.settings.threadLinksRevision).not.toBe(linkRevAfterRelay);
  });
  const linkRevAfterWithdraw = h.settings.threadLinksRevision as string;
  expect((await h.ok(RPC.threadLinksGet)).links).toHaveLength(0);
  expect((await h.ok(RPC.stateGet)).settingsRevision).toBe(revR + 1);

  // Restart reads back both the persisted settingsRevision and the latest threadLinksRevision.
  await h.launch();
  const afterRestart = await h.ok(RPC.stateGet);
  expect(afterRestart.settingsRevision).toBe(revR + 1);
  expect(afterRestart.threadLinksRevision).toBe(linkRevAfterWithdraw);
  expect(await h.rpc(RPC.settingsUpdate, { patch: { glass: false }, expectSettingsRevision: revR }))
    .toMatchObject({ error: { code: "STALE" } });
  const afterRestartWrite = await h.ok(RPC.settingsUpdate, { patch: { glass: false }, expectSettingsRevision: revR + 1 });
  expect(afterRestartWrite.settingsRevision).toBe(revR + 2);
  expect(afterRestartWrite.settings.threadLinksRevision).toBe(linkRevAfterWithdraw);
});

it("keeps settingsRevision unchanged when an internal threadLinksRevision write runs after a timed-out user write", async () => {
  h = await fixture();
  await h.seed();
  await h.launch();
  const initial = await h.ok(RPC.settingsUpdate, { patch: { accent: "blue" }, expectSettingsRevision: 0 });
  const revR = initial.settingsRevision;
  const linkRevBefore = h.settings.threadLinksRevision;

  const hung = deferred<void>();
  let writes = 0;
  h.hooks.beforeSettingsWrite = () => {
    if (++writes === 1) return hung.promise;
  };
  const timedOut = h.rpc(RPC.settingsUpdate, { patch: { glass: false }, expectSettingsRevision: revR });
  await eventually(() => expect(writes).toBe(1));
  await h.clock.advance(3_000);
  expect(await timedOut).toMatchObject({ error: { code: "TIMEOUT" } });

  // While the timed-out write is still unresolved, LinkService publishes a new link revision.
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(145_000);
  const f = h;
  await eventually(() => {
    expect(f.settings.threadLinksRevision).not.toBe(linkRevBefore);
  });
  const linkRevAfter = h.settings.threadLinksRevision as string;
  expect((await h.ok(RPC.stateGet)).settingsRevision).toBe(revR);

  // Retrying with R succeeds and allocates a revision strictly above the timed-out attempt while keeping link revision.
  const retry = await h.ok(RPC.settingsUpdate, { patch: { accent: "ink" }, expectSettingsRevision: revR });
  expect(retry.settingsRevision).toBeGreaterThan(revR + 1);
  expect(retry.settings).toMatchObject({ accent: "ink", glass: true, threadLinksRevision: linkRevAfter });

  hung.resolve();
  await h.clock.advance();
  const settled = await h.ok(RPC.stateGet);
  expect(settled.settingsRevision).toBe(retry.settingsRevision);
  expect(settled.settings).toMatchObject({ accent: "ink", glass: true, threadLinksRevision: linkRevAfter });
});
