import { readFileSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SETTINGS_REVISION_FIELD } from "../../src/backend/rpc.js";
import type { RelayThreadLinksV1 } from "../../src/core/links.js";
import { LINKS_ENDPOINT_CHECK_INTERVAL_MS, MAX_RPC_RETURN_BYTES } from "../../src/core/limits.js";
import type { RelayRun } from "../../src/core/model.js";
import type { ThreadListPage } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, fixtureChain, NOW, terminalRun, WORK } from "./fixture.js";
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

describe("W26 link snapshots survive backend restarts and publish newly confirmed batons at once", () => {
  function completedRun(id: string, originId: string, successorId: string, startedAt = NOW - 1_000): RelayRun {
    return {
      id,
      origin: { threadId: originId, title: `Title ${originId}`, harnessId: "codex", failedTurnId: `turn-${originId}` },
      cwd: WORK, cwdReal: WORK, cwdId: { dev: 1, ino: 1 },
      chain: fixtureChain, maxHops: 6,
      batons: [
        { threadId: originId, attemptN: null, harnessId: "codex", pool: "codex", watchedTurnId: `turn-${originId}`, startedAt: startedAt - 500 },
        { threadId: successorId, attemptN: 1, harnessId: "claude-code", pool: "claude-code", watchedTurnId: `turn-${successorId}`, startedAt },
      ],
      attempts: [], cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
      state: "done", stateSince: startedAt, createdAt: startedAt - 500, updatedAt: startedAt,
      noteCode: "completed", note: "Relay completed.",
    };
  }

  async function writeSavedLinks(dir: string, content: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, "links.json"), content, { mode: 0o600 });
  }

  it("writes links.json with mode 0600 on snapshot changes and serves restored links on the first threadLinks.get after restart without any folder list", async () => {
    h = await fixture();
    await h.seed();
    h.host.add("origin", { title: "Origin task" });
    h.host.status("origin", "failed");
    await h.launch();
    await h.active.reportFailure(h.host.failure("origin"));
    await h.clock.advance(145_000);
    const f = h;
    await eventually(() => expect(f.run("origin")?.state).toBe("running"));

    const beforeRestart = await h.ok(RPC.threadLinksGet);
    expect(beforeRestart.links).toHaveLength(1);
    const link = beforeRestart.links[0]!;
    const linksPath = path.join(h.dataDir, "links.json");
    await eventually(() => {
      const text = readFileSync(linksPath, "utf8");
      expect(JSON.parse(text)).toEqual(beforeRestart);
    });
    if (process.platform !== "win32") {
      expect((await stat(linksPath)).mode & 0o777).toBe(0o600);
    }

    // Block all folder lists across restart: the very first threadLinks.get (before any background timer runs)
    // must already carry the link with preserved metadata and status "unknown".
    const neverList = deferred<ThreadListPage>();
    h.host.onFolderList = () => neverList.promise;
    await h.start().ready;

    const firstAfterRestart = await h.ok(RPC.threadLinksGet);
    expect(firstAfterRestart.links).toEqual([link]);
    expect(firstAfterRestart.endpoints[link.source]).toEqual({
      ...beforeRestart.endpoints[link.source],
      status: "unknown",
    });
    expect(firstAfterRestart.endpoints[link.target]).toEqual({
      ...beforeRestart.endpoints[link.target],
      status: "unknown",
    });
  });

  it("restores only links still generated by persisted runs, keeps unrestored startup runs waiting for a folder list, and withdraws a restored link after two missing folder lists", async () => {
    h = await fixture();
    const restoredRun = completedRun("run-restored", "origin-restored", "target-restored", NOW - 2_000);
    const unrestoredRun = completedRun("run-unrestored", "origin-unrestored", "target-unrestored", NOW - 1_000);
    await h.seed({ runs: [restoredRun, unrestoredRun] });
    h.host.add("origin-restored", { title: "Origin restored" });
    h.host.add("origin-unrestored", { title: "Origin unrestored" });
    h.host.add("target-unrestored", { title: "Target unrestored" });
    // Note: target-restored is intentionally absent from host threads so folder lists will miss it.

    const saved: RelayThreadLinksV1 = {
      version: 1, provider: "relay-baton", kind: "handoff",
      links: [
        { target: "target-restored", source: "origin-restored", createdAtMs: NOW - 2_000 },
        { target: "stale-target", source: "stale-origin", createdAtMs: NOW - 500 },
      ],
      endpoints: {
        "origin-restored": { status: "idle", harnessId: "codex", title: "Saved origin", updatedAtMs: 100 },
        "target-restored": { status: "running", harnessId: "claude-code", title: "Saved target", updatedAtMs: 200 },
        "stale-origin": { status: "idle", harnessId: "codex", title: "Stale origin" },
        "stale-target": { status: "idle", harnessId: "pi", title: "Stale target" },
      },
    };
    await writeSavedLinks(h.dataDir, JSON.stringify(saved));

    const blocked = deferred<ThreadListPage>();
    let lists = 0;
    const f = h;
    h.host.onFolderList = async (cwd) => {
      lists++;
      if (lists === 1) return blocked.promise;
      return { threads: f.host.rows(cwd), nextCursor: null };
    };

    await h.start().ready;
    // Before any folder list or monitor read completes: restored link is published (with status unknown),
    // stale link is dropped, and the startup run not present in links.json waits for the folder list.
    const immediate = await h.ok(RPC.threadLinksGet);
    expect(immediate.links).toEqual([{ target: "target-restored", source: "origin-restored", createdAtMs: NOW - 2_000 }]);
    expect(immediate.endpoints).toEqual({
      "origin-restored": { status: "unknown", harnessId: "codex", title: "Saved origin", updatedAtMs: 100 },
      "target-restored": { status: "unknown", harnessId: "claude-code", title: "Saved target", updatedAtMs: 200 },
    });
    await h.clock.advance();

    // Complete list 1 (misses target-restored once, finds unrestoredRun): both links are now present.
    blocked.resolve({ threads: h.host.rows(WORK), nextCursor: null });
    await h.clock.advance();
    expect((await h.ok(RPC.threadLinksGet)).links.map(({ target }) => target)).toEqual(["target-unrestored", "target-restored"]);

    // Complete list 2 (misses target-restored a second time): restored link is withdrawn.
    await h.clock.advance(LINKS_ENDPOINT_CHECK_INTERVAL_MS + 1_000);
    expect((await h.ok(RPC.threadLinksGet)).links.map(({ target }) => target)).toEqual(["target-unrestored"]);
  });

  it.each([
    { label: "corrupt JSON", content: "{broken" },
    { label: "invalid schema", content: JSON.stringify({ version: 1, provider: "relay-baton", kind: "handoff", links: [], endpoints: { x: { status: "idle" } } }) },
    { label: "oversized file (> 1 MiB)", content: `{"version":1,"provider":"relay-baton","kind":"handoff","links":[],"endpoints":{}}${" ".repeat(MAX_RPC_RETURN_BYTES)}` },
  ])("starts normally, logs once, and falls back to folder confirmation when links.json has $label", async ({ content }) => {
    h = await fixture();
    const persisted = completedRun("run-1", "origin-1", "target-1");
    await h.seed({ runs: [persisted] });
    h.host.add("origin-1");
    h.host.add("target-1");
    await writeSavedLinks(h.dataDir, content);

    const blocked = deferred<ThreadListPage>();
    h.host.onFolderList = () => blocked.promise;
    await h.launch();

    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect((await h.ok(RPC.threadLinksGet)).links).toEqual([]);
    const f = h;
    await eventually(() => {
      const log = readFileSync(path.join(f.dataDir, "backend.log"), "utf8");
      expect(log).toContain('"taskName":"linksSnapshotRead"');
    });

    blocked.resolve({ threads: h.host.rows(WORK), nextCursor: null });
    await h.clock.advance();
    expect((await h.ok(RPC.threadLinksGet)).links).toHaveLength(1);
  });

  it("starts normally when links.json is missing, waits for folder confirmation, and then persists links.json", async () => {
    h = await fixture();
    const persisted = completedRun("run-1", "origin-1", "target-1");
    await h.seed({ runs: [persisted] });
    h.host.add("origin-1");
    h.host.add("target-1");

    const blocked = deferred<ThreadListPage>();
    h.host.onFolderList = () => blocked.promise;
    await h.launch();

    expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect((await h.ok(RPC.threadLinksGet)).links).toEqual([]);

    blocked.resolve({ threads: h.host.rows(WORK), nextCursor: null });
    await h.clock.advance();
    const published = await h.ok(RPC.threadLinksGet);
    expect(published.links).toHaveLength(1);
    const f = h;
    await eventually(() => {
      const saved = JSON.parse(readFileSync(path.join(f.dataDir, "links.json"), "utf8")) as RelayThreadLinksV1;
      expect(saved).toEqual(published);
    });
  });

  it("publishes a newly confirmed baton immediately without waiting for any folder list", async () => {
    h = await fixture({ language: "zh" });
    await h.seed();
    h.host.add("origin", { title: "Fix sidebar links" });
    h.host.status("origin", "failed");
    const neverList = deferred<ThreadListPage>();
    const holdBatonWatch = deferred<ReturnType<typeof h.host.result>>();
    h.host.onFolderList = () => neverList.promise;
    const f = h;
    h.host.onResult = (id) => {
      if (id.startsWith("successor-")) return holdBatonWatch.promise;
      return f.host.result(id);
    };
    await h.launch();

    await h.active.reportFailure(h.host.failure("origin"));
    for (let elapsed = 0; h.run("origin")?.state !== "running" && elapsed < 30_000; elapsed += 1_000) {
      await h.clock.advance(1_000);
    }
    expect(h.run("origin")?.state).toBe("running");

    const baton = h.run("origin")!.batons.at(-1)!;
    const snapshot = await h.ok(RPC.threadLinksGet);
    expect(snapshot.links).toEqual([{ target: baton.threadId, source: "origin", createdAtMs: baton.startedAt }]);
    expect(snapshot.endpoints[baton.threadId]).toEqual({
      status: "unknown",
      harnessId: baton.harnessId,
      title: "接力 1 · Fix sidebar links",
    });
    expect(snapshot.endpoints["origin"]).toEqual({
      status: "unknown",
      harnessId: "codex",
      title: "Fix sidebar links",
    });
  });
});
