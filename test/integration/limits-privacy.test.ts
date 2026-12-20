import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { appendIncident, claimHandled, fitState } from "../../src/backend/persistence.js";
import {
  MAX_ACTIVE_OR_HELD_RUNS, MAX_ATTEMPTS_PER_RUN, MAX_CHAINS, MAX_CHAIN_ID_LENGTH, MAX_CHAIN_NAME_CODE_UNITS,
  MAX_HANDLED_AGE_MS, MAX_HANDLED_ENTRIES, MAX_PERSISTED_CWD_BYTES, MAX_PERSISTED_ID_CHARS, MAX_PERSISTED_NOTE_CHARS,
  MAX_PERSISTED_RULE_OR_CODE_CHARS, MAX_PERSISTED_TITLE_CODE_UNITS, MAX_POOLS, MAX_RETAINED_INCIDENTS, MAX_STATE_BYTES,
  MAX_STEPS_PER_CHAIN,
} from "../../src/core/limits.js";
import type { Attempt, Baton, Chain, PersistedState, RelayRun } from "../../src/core/model.js";
import type { ThreadMessagesView, ThreadListPage } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, NOW, QUOTA, terminalRun, WORK } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

// JSON escapes allowed control characters to six UTF-8 bytes each.
function maxString(length: number, suffix = "") {
  return "\u0000".repeat(length - suffix.length) + suffix;
}

function maximalState(): PersistedState {
  const id = maxString(MAX_PERSISTED_ID_CHARS);
  const code = maxString(MAX_PERSISTED_RULE_OR_CODE_CHARS);
  const title = maxString(MAX_PERSISTED_TITLE_CODE_UNITS);
  const cwd = "界".repeat(Math.floor(MAX_PERSISTED_CWD_BYTES / 3)) + "x";
  const chains: Chain[] = Array.from({ length: MAX_CHAINS }, (_, index) => ({
    id: maxString(MAX_CHAIN_ID_LENGTH, String(index)), name: maxString(MAX_CHAIN_NAME_CODE_UNITS), whenExhausted: "wait",
    steps: Array.from({ length: MAX_STEPS_PER_CHAIN }, (_, n) => ({
      id: maxString(MAX_PERSISTED_ID_CHARS, String(n)), harnessId: id, modelId: id, thinkingOptionId: id, pool: id, enabled: true,
    })),
  }));
  const attempts: Attempt[] = Array.from({ length: MAX_ATTEMPTS_PER_RUN }, (_, n) => ({
    n: n + 1, stepId: id, harnessId: id, modelId: id, thinkingOptionId: id, pool: id, poolVersionSeen: 1,
    packageHash: id, requestId: id, hostGeneration: id, sentAt: NOW - 1, threadId: id, errorCode: code, outcome: "unclear",
    effectiveModelId: id, confirmationRead: "missingTurnId",
  }));
  const batons: Baton[] = Array.from({ length: 13 }, (_, n) => ({
    attemptN: n || null, threadId: id, harnessId: id, modelId: id, pool: id, watchedTurnId: id,
    startedAt: NOW - 1, endedAt: NOW, outcome: "interrupted", failureRule: code,
  }));
  const runs: RelayRun[] = Array.from({ length: MAX_ACTIVE_OR_HELD_RUNS }, (_, index) => ({
    ...terminalRun(maxString(MAX_PERSISTED_ID_CHARS, String(index)), index),
    origin: { threadId: id, title, harnessId: id, failedTurnId: id }, cwd, cwdReal: cwd,
    chain: chains[index]!, maxHops: 12, batons, attempts, state: "needsUser", hold: true,
    note: maxString(MAX_PERSISTED_NOTE_CHARS), noteCode: code,
  }));
  const held = (key: string, i: number) => [maxString(MAX_PERSISTED_ID_CHARS, `${key}${i}`), NOW] as const;
  return {
    version: 1, revision: 0, chains, runs,
    pools: Object.fromEntries(Array.from({ length: MAX_POOLS }, (_, i) => [held("pool", i)[0], {
      version: i + 1, exhaustedAt: NOW, retryAt: NOW + 1_800_000, tries: 1,
    }])),
    poolCounter: MAX_POOLS,
    handled: Object.fromEntries(Array.from({ length: MAX_HANDLED_ENTRIES }, (_, i) => [`${held("thread", i)[0]}:${id}`, NOW])),
    incidents: Array.from({ length: MAX_RETAINED_INCIDENTS }, () => ({ id, title, threadId: id, turnId: id, harnessId: id, at: NOW, kind: "notRelayed", rule: code })),
  };
}

it("I16 measures the Cartesian limit and refuses unfit state without deleting active or held runs", () => {
  const maximum = maximalState();
  const bytes = (state: PersistedState) => Buffer.byteLength(`${JSON.stringify(state)}\n`);
  expect(bytes(maximum)).toBeGreaterThan(MAX_STATE_BYTES);
  expect(() => fitState(maximum, NOW, true)).toThrow(expect.objectContaining({ code: "STATE_FULL" }));
  const held = maximum.runs[0]!;
  const active = { ...terminalRun("active-fit", 0), state: "queued" as const };
  const compacted = fitState({ ...maximum, handled: {}, chains: [], runs: [held, active, ...maximum.runs.slice(1).map((run) => ({ ...run, hold: false }))] }, NOW, true);
  expect(compacted.runs).toEqual(expect.arrayContaining([held, active]));
  expect(compacted.runs.length).toBeLessThan(maximum.runs.length + 1);
  expect(bytes(compacted)).toBeLessThanOrEqual(MAX_STATE_BYTES);
  expect(fitState({ ...compacted, runs: compacted.runs.map((run) => run.id === active.id ? {
    ...run, state: "stopped", note: "Relay was cancelled.", noteCode: "cancelled",
  } : run) }, NOW, false).runs.find(({ id }) => id === active.id)?.state).toBe("stopped");

  // Incremental handled/incident helpers match exact JSON byte accounting including Unicode and eviction.
  let handled: Record<string, number> = {};
  let incidents: PersistedState["incidents"] = [];
  for (let i = 0; i < MAX_HANDLED_ENTRIES + 5; i++) {
    handled = claimHandled(handled, `t-${i}:u-${i}`, NOW + i, NOW + i);
  }
  for (let i = 0; i < MAX_RETAINED_INCIDENTS + 5; i++) {
    incidents = appendIncident(incidents, {
      id: `inc-${i}`, threadId: `t-${i}`, turnId: `u-${i}`, harnessId: "codex",
      title: `标题 ${i}`, at: NOW + i, kind: "other", rule: "codex-message",
    });
  }
  const incremental: PersistedState = {
    version: 1, revision: 0, chains: [], runs: [], pools: {}, poolCounter: 0, handled, incidents,
  };
  const fitted = fitState(incremental, NOW + MAX_HANDLED_ENTRIES + 5, false);
  expect(Object.keys(fitted.handled)).toHaveLength(MAX_HANDLED_ENTRIES);
  expect(fitted.incidents).toHaveLength(MAX_RETAINED_INCIDENTS);
  expect(bytes(fitted)).toBeLessThanOrEqual(MAX_STATE_BYTES);
});

it("I16 admits 20 UUID-shaped processes with a three-step chain and both histories full", async () => {
  h = await fixture();
  const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  const chain: Chain = {
    id: "default", name: "Overnight relay", whenExhausted: "wait",
    steps: [
      { id: uuid(1), harnessId: "codex", modelId: "codex-model", thinkingOptionId: "medium", enabled: true },
      { id: uuid(2), harnessId: "claude-code", modelId: "claude-model", thinkingOptionId: "high", enabled: true },
      { id: uuid(3), harnessId: "pi", modelId: "pi-model", enabled: true },
    ],
  };
  await h.seed({
    chains: [chain],
    handled: Object.fromEntries(Array.from({ length: MAX_HANDLED_ENTRIES }, (_, i) => [`${uuid(i + 10)}:${uuid(i + 3_000)}`, NOW - 1])),
    incidents: Array.from({ length: MAX_RETAINED_INCIDENTS }, (_, i) => ({
      id: uuid(i + 6_000), threadId: uuid(i + 7_000), turnId: uuid(i + 8_000), title: "Synthetic historical failure",
      harnessId: "codex", at: NOW - 1, kind: "other", rule: "codex-message",
    })),
  });
  await h.launch();
  const origins = Array.from({ length: MAX_ACTIVE_OR_HELD_RUNS }, (_, i) => uuid(i + 9_000));
  for (const [i, threadId] of origins.entries()) {
    const thread = h.host.add(threadId, { cwd: `${WORK}/workspace-${i}` });
    thread.view.turn!.turnId = uuid(i + 10_000);
    h.host.status(threadId, "failed");
    await h.active.reportFailure(h.host.failure(threadId));
  }
  expect(h.latest.runs.map(({ origin }) => origin.threadId)).toEqual(origins);
  expect(h.latest.runs.every((run) => run.state === "grace" && run.chain.steps.length === 3 && run.maxHops === 6)).toBe(true);
  expect(Object.keys(h.latest.handled)).toHaveLength(MAX_HANDLED_ENTRIES);
  expect(h.latest.incidents).toHaveLength(MAX_RETAINED_INCIDENTS);
  expect(Buffer.byteLength(await readFile(path.join(h.dataDir, "state.json")))).toBeLessThanOrEqual(MAX_STATE_BYTES);
  expect(h.host.requests).toEqual([]);
});

it.each([
  { name: "a thread ID with a newline", threadId: "successor\n", turnId: "turn-successor", modelId: "model", phase: "needsUser" },
  { name: "a thread ID with a quote", threadId: 'successor"', turnId: "turn-successor", modelId: "model", phase: "needsUser" },
  { name: "a thread ID with a synthetic credential", threadId: `chc_${"M".repeat(43)}`, turnId: "turn-successor", modelId: "model", phase: "needsUser" },
  { name: "a first-turn ID with a backslash", threadId: "successor", turnId: "turn\\successor", modelId: "model", phase: "confirming" },
  { name: "a first-turn ID with 129 bytes", threadId: "successor", turnId: "~".repeat(MAX_PERSISTED_ID_CHARS + 1), modelId: "model", phase: "confirming" },
  { name: "a first-turn ID with non-ASCII text", threadId: "successor", turnId: "turn-界", modelId: "model", phase: "confirming" },
  { name: "an actual model ID with a space", threadId: "successor", turnId: "turn-successor", modelId: "actual model", phase: "running" },
  { name: "an actual model ID with DEL", threadId: "successor", turnId: "turn-successor", modelId: "model\x7f", phase: "running" },
])("§10 handles $name before it enters the relay record", async ({ threadId, turnId, modelId, phase }) => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "failed");
  h.host.onStart = (request) => {
    const accepted = h.host.accept(request, threadId);
    h.host.threads.get(threadId)!.view.turn!.turnId = turnId;
    return { ...accepted, configuration: { effective: { effectiveModel: { id: modelId } } } };
  };
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(30_000);
  const run = h.run("origin")!;
  const attempt = run.attempts.at(-1)!;
  expect(h.host.requests).toHaveLength(1);
  expect(run.state).toBe(phase);
  if (phase === "needsUser") {
    expect(run).toMatchObject({ hold: true, noteCode: "startUnclear" });
    expect(attempt.outcome).toBe("unclear");
    expect(attempt.threadId).toBeUndefined();
  } else if (phase === "confirming") {
    expect(attempt).toMatchObject({ outcome: "accepted", threadId, confirmationRead: "missingTurnId" });
    expect(run.batons).toHaveLength(1);
  } else {
    expect(attempt.effectiveModelId).toBeUndefined();
    expect(run.batons.at(-1)!.modelId).toBeUndefined();
  }
});

it("§10 preserves one- and 128-byte IDs and printable punctuation that JSON does not escape", async () => {
  h = await fixture();
  await h.seed();
  const threadId = "!";
  const turnId = "~".repeat(MAX_PERSISTED_ID_CHARS);
  const modelId = "model:name/@[]^{}|~-+.";
  h.host.add("origin");
  h.host.status("origin", "failed");
  h.host.onStart = (request) => {
    const accepted = h.host.accept(request, threadId);
    h.host.threads.get(threadId)!.view.turn!.turnId = turnId;
    return { ...accepted, configuration: { effective: { effectiveModel: { id: modelId } } } };
  };
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(30_000);
  const run = h.run("origin")!;
  expect(run.state).toBe("running");
  expect(run.attempts.at(-1)).toMatchObject({ threadId, effectiveModelId: modelId });
  expect(run.batons.at(-1)).toMatchObject({ threadId, watchedTurnId: turnId, modelId });
});

it("I16 replays 25,000 distinct ordinary failures, caps histories and still commits an existing run's terminal state", async () => {
  h = await fixture({ memoryStore: true });
  const old: RelayRun = { ...terminalRun("old-origin", 0), state: "grace", graceUntil: NOW + 10_000 };
  h.host.add("old-origin");
  h.host.status("old-origin", "failed");
  await h.seed({ runs: [old], handled: { "old:expired": NOW - MAX_HANDLED_AGE_MS - 1 } });
  await h.launch();
  for (let i = 0; i < 25_000; i++) {
    const threadId = `replay-${i}`;
    const turnId = `turn-${i}`;
    const at = h.clock.now();
    await h.active.reportFailure({
      source: "ordinary", observedAt: at, firstSeenAt: at, cwd: WORK, title: "Synthetic history", topLevel: true, progress: [],
      running: { threadId, turnId, hostGeneration: h.host.generation, observedAt: at - 1 },
      evidence: { threadId, turnId, harnessId: "codex", turnStatus: "failed", message: "Synthetic non-quota failure", hostGeneration: h.host.generation },
    });
    h.clock.jump(1);
  }
  expect(Object.keys(h.latest.handled)).toHaveLength(MAX_HANDLED_ENTRIES);
  expect(h.latest.handled["old:expired"]).toBeUndefined();
  expect(h.latest.handled["replay-24999:turn-24999"]).toBeDefined();
  expect(h.latest.incidents).toHaveLength(MAX_RETAINED_INCIDENTS);
  expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
  expect(await h.ok(RPC.runsCancel, { runId: old.id })).toMatchObject({ state: "stopped", noteCode: "cancelled" });
  expect(h.host.requests).toEqual([]);
}, 90_000);

it("I16 counts held processes at the admission limit, records refusal without freezing and still allows release", async () => {
  h = await fixture();
  const all = Array.from({ length: MAX_ACTIVE_OR_HELD_RUNS }, (_, i) => ({ ...terminalRun(`held-${i}`, i), hold: true }));
  await h.seed({ runs: all });
  await h.launch();
  h.host.add("extra");
  h.host.status("extra", "failed");
  await h.active.reportFailure(h.host.failure("extra"));
  expect(h.latest.runs).toEqual(all);
  expect(h.latest.incidents).toEqual([expect.objectContaining({ threadId: "extra", kind: "notRelayed" })]);
  expect(await h.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
  expect(await h.ok(RPC.runsRelease, { runId: all[0]!.id })).toMatchObject({ hold: false });
  expect(h.latest.runs.slice(1)).toEqual(all.slice(1));
});

it("I17 strips synthetic credentials from the sent package, titles and links, and keeps body text out of durable outputs", async () => {
  h = await fixture({ settings: { readHostLog: true } });
  await h.seed();
  const token = `chc_${"Z".repeat(43)}`;
  const pin = ["7654", "3210"].join("");
  const secretFields = `authorization: Bearer ${token} password: ${pin}`;
  const privateText = "Synthetic private body sentinel alpha nine";
  h.host.add("origin", { task: `${privateText}\n${secretFields}`, title: `Synthetic ${secretFields}` });
  h.host.status("origin", "failed", QUOTA, `${privateText}\n${secretFields}`);
  h.host.onStart = (request) => {
    const result = h.host.accept(request);
    if (result.outcome === "accepted") h.host.threads.get(result.threadId)!.view.title = secretFields;
    return result;
  };
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(160_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
  expect(h.host.requests).toHaveLength(1);
  const [sent] = h.host.requests;
  expect(sent?.task).toContain(privateText);
  expect(JSON.stringify(sent)).not.toContain(token);
  expect(JSON.stringify(sent)).not.toContain(pin);
  const links = await h.ok(RPC.threadLinksGet);
  expect(links.links).toHaveLength(1);
  const preview = await h.ok(RPC.stateGet);
  expect(preview.threadLinksRevision).not.toBe("");
  expect(h.settings.threadLinksRevision).toBe(preview.threadLinksRevision);
  const durable = (await readdir(h.dataDir)).filter((name) => name === "state.json" || name.startsWith("backend.log"));
  expect(durable).toContain("state.json");
  for (const output of [JSON.stringify(links), JSON.stringify(h.notices), ...await Promise.all(durable.map((file) => readFile(path.join(h.dataDir, file), "utf8")))]) {
    for (const marker of [token, pin, privateText]) expect(output).not.toContain(marker);
  }
});

it("I17 cancellation discards a late raw context read and leaves no body-bearing data file", async () => {
  h = await fixture();
  await h.seed();
  const privateText = "Synthetic private body sentinel beta ten";
  h.host.add("origin", { task: privateText });
  h.host.status("origin", "failed", QUOTA, privateText);
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  const read = deferred<ThreadMessagesView>();
  const readsBeforePack = h.host.messageReads.length;
  h.host.onMessages = () => read.promise;
  await h.clock.advance(13_000);
  await eventually(() => expect(h.host.messageReads.slice(readsBeforePack)).toContain("origin"));
  await h.ok(RPC.runsCancel, { runId: h.run("origin")!.id });
  read.resolve(h.host.messages("origin"));
  await h.clock.advance(140_000);
  expect(h.host.requests).toEqual([]);
  expect(h.run("origin")).toMatchObject({ state: "stopped", noteCode: "cancelled" });
  const files = await readdir(h.dataDir);
  expect(files.filter((name) => name !== "state.json")).toEqual(files.filter((name) => name.startsWith("backend.log")));
  for (const file of files) expect(await readFile(path.join(h.dataDir, file), "utf8")).not.toContain(privateText);
});

it("dry runs stay in memory for ten minutes, redact the package and make no start request", async () => {
  h = await fixture();
  await h.seed();
  const token = `chc_${"R".repeat(43)}`;
  h.host.add("origin", { task: `Synthetic task with token ${token}` });
  await h.launch();
  const jobs = await Promise.all(Array.from({ length: 3 }, () => h.ok(RPC.dryRunStart, { threadId: "origin" })));
  expect(await h.rpc(RPC.dryRunStart, { threadId: "origin" })).toMatchObject({ error: { code: "CONFLICT" } });
  await h.clock.advance(1_000);
  const result = await h.ok(RPC.dryRunGet, jobs[0]);
  expect(result.status).toBe("done");
  expect(result.text).not.toContain(token);
  expect(result.text).toContain("Synthetic task");
  expect(h.host.requests).toHaveLength(0);
  await h.clock.advance(601_000);
  expect(await h.ok(RPC.dryRunGet, jobs[0])).toMatchObject({ status: "expired" });
  expect(h.host.requests).toHaveLength(0);
});

it("a delayed folder list cannot resurrect an endpoint after a definitive missing read", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("origin");
  h.host.status("origin", "failed");
  await h.launch();
  await h.active.reportFailure(h.host.failure("origin"));
  await h.clock.advance(145_000);
  await eventually(() => expect(h.run("origin")?.state).toBe("running"));
  const visible = await h.ok(RPC.threadLinksGet);
  expect(visible.links).toHaveLength(1);
  const staleRows = h.host.rows(WORK);
  const deferredPage = deferred<ThreadListPage>();
  let listStarted = false;
  h.host.onFolderList = () => { listStarted = true; return deferredPage.promise; };
  await h.clock.advance(120_000);
  expect(listStarted).toBe(true);
  h.host.threads.delete(h.run("origin")!.batons.at(-1)!.threadId);
  await h.clock.advance(22_000);
  await eventually(() => expect(h.run("origin")).toMatchObject({ state: "needsUser", noteCode: "batonMissing" }));
  expect((await h.ok(RPC.threadLinksGet)).links).toHaveLength(0);
  deferredPage.resolve({ threads: staleRows, nextCursor: null });
  await h.clock.advance();
  expect((await h.ok(RPC.threadLinksGet)).links).toHaveLength(0);
});
