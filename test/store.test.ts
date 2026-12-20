import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MAX_STATE_BYTES } from "../src/core/limits.js";
import type { Chain, PersistedState, RelayRun } from "../src/core/model.js";
import { createStore } from "../src/node/store.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const chain: Chain = {
  id: "example",
  name: "Example",
  steps: [{ id: "first", harnessId: "example-agent", enabled: true }],
  whenExhausted: "wait",
};
const defaultChain: Chain = { id: "default", name: "", steps: [], whenExhausted: "wait" };
const run: RelayRun = {
  id: "run",
  origin: { threadId: "example", title: "Example", harnessId: "example-agent", failedTurnId: "turn" },
  cwd: "/example",
  cwdReal: "/example",
  cwdId: { dev: 1, ino: 2 },
  chain,
  maxHops: 6,
  batons: [],
  attempts: [],
  cycle: 0,
  usedSteps: [],
  deadSteps: [],
  sendRevoked: false,
  hold: false,
  state: "grace",
  stateSince: 0,
  createdAt: 0,
  updatedAt: 0,
};

let root: string;
let data: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "relay-baton-store-"));
  data = path.join(root, "data");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("writes chains and other state together at the same revision", async () => {
  const store = createStore(data);
  const empty = await store.readState();
  expect(empty).toEqual({
    version: 1, revision: 0, chains: [defaultChain], runs: [], pools: {}, poolCounter: 0, handled: {}, incidents: [],
  });

  const previous = await store.writeState(empty);
  const stateFile = path.join(data, "state.json");
  const stateInode = (await stat(stateFile, { bigint: true })).ino;

  const saved = await store.writeState({
    ...previous, chains: [defaultChain, chain], handled: { "example:turn": 42 },
  });
  expect((await stat(stateFile, { bigint: true })).ino).not.toBe(stateInode);
  expect(await readdir(data)).toEqual(["state.json"]);

  const reopened = createStore(data);
  expect(previous.revision).toBe(1);
  expect(saved.revision).toBe(2);
  expect(saved.chains).toEqual([defaultChain, chain]);
  expect(saved.handled).toEqual({ "example:turn": 42 });
  expect(await reopened.readState()).toEqual(saved);
  expect(JSON.parse(await readFile(stateFile, "utf8"))).toEqual(saved);
});

test("syncs the fully written temporary file before rename and preserves the old state if sync fails", async () => {
  const store = createStore(data);
  const stateFile = path.join(data, "state.json");
  const previous = await store.writeState(await store.readState());
  const next = { ...previous, chains: [defaultChain, chain] };
  const failure = new Error("simulated sync failure");
  const mockedOpen = vi.mocked(open);
  const realOpen = mockedOpen.getMockImplementation()!;
  const sync = vi.fn();
  let failSync = true;

  mockedOpen.mockImplementation(async (file, flags, mode) => {
    const handle = await realOpen(file, flags, mode);
    if (flags === "wx") {
      const realSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        sync();
        expect(JSON.parse(await readFile(stateFile, "utf8"))).toEqual(previous);
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ...next, revision: 2 });
        if (failSync) throw failure;
        await realSync();
      });
    }
    return handle;
  });
  try {
    await expect(store.writeState(next)).rejects.toBe(failure);
    expect(await store.readState()).toEqual(previous);
    expect(await readdir(data)).toEqual(["state.json"]);
    failSync = false;
    await expect(store.writeState(next)).resolves.toEqual({ ...next, revision: 2 });
    expect(sync).toHaveBeenCalledTimes(2);
  } finally {
    mockedOpen.mockImplementation(realOpen);
  }
});

test.skipIf(process.platform === "win32")("limits the data directory and state file to the current user", async () => {
  await mkdir(data, { mode: 0o755 });
  const store = createStore(data);
  await store.writeState(await store.readState());
  expect((await stat(data)).mode & 0o777).toBe(0o700);
  const stateFile = path.join(data, "state.json");
  expect((await stat(stateFile)).mode & 0o777).toBe(0o600);

  await chmod(stateFile, 0o644);
  await store.readState();
  expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
});

test("two writers with the same base revision cannot overwrite each other", async () => {
  const store = createStore(data);
  const empty = await store.readState();
  const first = store.writeState({ ...empty, handled: { "first:turn": 1 } });
  const second = store.writeState({ ...empty, handled: { "second:turn": 2 } });
  await Promise.all([
    expect(first).resolves.toMatchObject({ revision: 1, handled: { "first:turn": 1 } }),
    expect(second).rejects.toMatchObject({ code: "STALE", file: "state.json" }),
  ]);
  expect(await store.readState()).toEqual(await first);
  await expect(store.writeState(await first)).resolves.toMatchObject({ revision: 2 });
});

test.each([
  { description: "malformed JSON", text: "{", code: "CORRUPT_FILE" },
  { description: "malformed v1 payload", text: '{"version":1}', code: "CORRUPT_FILE" },
  { description: "future version", text: '{"version":2}', code: "NEWER_VERSION" },
])("preserves $description and blocks reads and replacement across restarts", async ({ text, code }) => {
  const store = createStore(data);
  const empty = await store.readState();
  const file = path.join(data, "state.json");
  await writeFile(file, text);
  const reopened = createStore(data);
  await expect(store.readState()).rejects.toMatchObject({ code, file: "state.json" });
  await expect(reopened.writeState(empty)).rejects.toMatchObject({ code, file: "state.json" });
  expect(await readFile(file, "utf8")).toBe(text);
  expect(await readdir(data)).toEqual(["state.json"]);
});

test("rejects invalid nested state and chain data", async () => {
  const store = createStore(data);
  const state = await store.readState();
  await writeFile(path.join(data, "state.json"), JSON.stringify({ ...state, runs: [{ hold: false }] }));
  await expect(store.readState()).rejects.toMatchObject({ code: "CORRUPT_FILE", file: "state.json" });
  await writeFile(path.join(data, "state.json"), JSON.stringify({
    ...state, chains: [{ ...chain, steps: [{ ...chain.steps[0], enabled: "yes" }] }],
  }));
  await expect(store.readState()).rejects.toMatchObject({ code: "CORRUPT_FILE", file: "state.json" });
});

const stringLimitCases: { field: string; limit: number; unit?: string; patch(text: string): Partial<PersistedState> }[] = [
  { field: "origin title (UTF-16 units)", limit: 100, unit: "📋", patch: (title) => ({ runs: [{ ...run, origin: { ...run.origin, title } }] }) },
  { field: "canonical cwd (UTF-8 bytes)", limit: 1_024, unit: "📋", patch: (cwdReal) => ({ runs: [{ ...run, cwdReal }] }) },
  { field: "step id (characters)", limit: 128, unit: "📋", patch: (id) => ({
    chains: [{ ...chain, steps: [{ id, harnessId: "example-agent", enabled: true }] }],
  }) },
  { field: "pool table key", limit: 128, patch: (key) => ({
    pools: { [key]: { version: 1, exhaustedAt: 0, retryAt: 10, tries: 1 } },
  }) },
  { field: "handled round key", limit: 128, patch: (id) => ({ handled: { [`thread:${id}`]: 1 } }) },
  { field: "note (characters)", limit: 500, unit: "📋", patch: (note) => ({ runs: [{ ...run, note }] }) },
  { field: "incident rule", limit: 64, patch: (rule) => ({
    incidents: [{ id: "incident", threadId: "example", title: "", harnessId: "example-agent", turnId: "turn",
      at: 0, kind: "other", rule }],
  }) },
  { field: "incident group room (UTF-16 units)", limit: 80, unit: "📋", patch: (room) => ({
    incidents: [{ id: "incident", threadId: "example", title: "", harnessId: "example-agent", turnId: "turn",
      at: 0, kind: "notRelayed", rule: "groupMember", group: { room } }],
  }) },
  { field: "incident group member (UTF-16 units)", limit: 80, unit: "📋", patch: (member) => ({
    incidents: [{ id: "incident", threadId: "example", title: "", harnessId: "example-agent", turnId: "turn",
      at: 0, kind: "notRelayed", rule: "groupMember", group: { member } }],
  }) },
  { field: "attempt error code", limit: 64, patch: (errorCode) => ({
    runs: [{ ...run, attempts: [{ n: 1, stepId: "first", harnessId: "example-agent", pool: "example-agent",
      poolVersionSeen: 0, packageHash: "hash", requestId: "rb-run-1", hostGeneration: "generation",
      outcome: "rejected", errorCode }] }],
  }) },
  { field: "chain id", limit: 64, patch: (id) => ({ chains: [{ ...chain, id }] }) },
  { field: "chain name", limit: 80, patch: (name) => ({ chains: [{ ...chain, name }] }) },
  { field: "attempt effective model", limit: 128, unit: "📋", patch: (effectiveModelId) => ({
    runs: [{ ...run, attempts: [{ n: 1, stepId: "first", harnessId: "example-agent", pool: "example-agent",
      poolVersionSeen: 0, packageHash: "hash", requestId: "rb-run-1", hostGeneration: "generation",
      outcome: "accepted", threadId: "successor", effectiveModelId }] }],
  }) },
];

test("keeps an attempt's confirmation read and accepts only its two kinds", async () => {
  const store = createStore(data);
  const attempt = { n: 1, stepId: "first", harnessId: "example-agent", pool: "example-agent",
    poolVersionSeen: 0, packageHash: "hash", requestId: "rb-run-1", hostGeneration: "generation",
    outcome: "accepted" as const, threadId: "successor" };
  for (const confirmationRead of ["empty", "missingTurnId"] as const) {
    await store.writeState({ ...await store.readState(), runs: [{ ...run, attempts: [{ ...attempt, confirmationRead }] }] });
    expect((await store.readState()).runs[0]?.attempts[0]?.confirmationRead).toBe(confirmationRead);
  }
  const state = await store.readState();
  await writeFile(path.join(data, "state.json"), JSON.stringify({
    ...state, runs: [{ ...run, attempts: [{ ...attempt, confirmationRead: "firstTurn" }] }],
  }));
  await expect(store.readState()).rejects.toMatchObject({ code: "CORRUPT_FILE", file: "state.json" });
});

test("accepts valid incident group shapes and rejects malformed or unknown-field group objects", async () => {
  const store = createStore(data);
  const baseIncident = {
    id: "incident-group",
    threadId: "example",
    title: "Group title",
    harnessId: "codex",
    turnId: "turn-1",
    at: 42,
    kind: "notRelayed" as const,
    rule: "groupMember",
  };
  for (const group of [
    undefined,
    {},
    { room: "设计评审" },
    { member: "前端" },
    { room: "设计评审", member: "前端" },
  ]) {
    const incident = group === undefined ? baseIncident : { ...baseIncident, group };
    await store.writeState({ ...await store.readState(), incidents: [incident] });
    expect((await store.readState()).incidents).toEqual([incident]);
  }

  const validState = await store.readState();
  for (const badGroup of [
    null,
    "设计评审",
    [],
    { room: 123 },
    { member: null },
    { room: "设计评审", extra: "disallowed" },
    { room: "a".repeat(161) },
    { member: "a".repeat(161) },
  ]) {
    const malformed = { ...validState, incidents: [{ ...baseIncident, group: badGroup }] };
    await expect(store.writeState(malformed as unknown as PersistedState)).rejects.toMatchObject({ code: "INVALID_DATA" });
  }
  for (const badGroup of [
    null,
    "设计评审",
    [],
    { room: 123 },
    { member: null },
    { room: "设计评审", extra: "disallowed" },
    { room: "a".repeat(161) },
    { member: "a".repeat(161) },
  ]) {
    const malformed = { ...validState, incidents: [{ ...baseIncident, group: badGroup }] };
    await writeFile(path.join(data, "state.json"), JSON.stringify(malformed));
    await expect(store.readState()).rejects.toMatchObject({ code: "CORRUPT_FILE", file: "state.json" });
  }
});

test.each(stringLimitCases)("checks the persisted limit for $field", async ({ limit, unit = "a", patch }) => {
  const store = createStore(data);
  const content = unit.repeat(limit);
  const saved = await store.writeState({ ...await store.readState(), ...patch(content) });
  const overflow = { ...saved, ...patch(content + "a") };
  await expect(store.writeState(overflow)).rejects.toMatchObject({ code: "INVALID_DATA" });
  expect(await store.readState()).toEqual(saved);

  await writeFile(path.join(data, "state.json"), JSON.stringify(overflow));
  await expect(store.readState()).rejects.toMatchObject({ code: "CORRUPT_FILE" });
});

test("measures the state byte limit in UTF-8 and preserves the previous revision on overflow", async () => {
  const store = createStore(data);
  const empty = await store.readState();
  const handled = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [
    `${index}${"📋".repeat(124)}:${"📋".repeat(128)}`, 1,
  ]));
  const full = await store.writeState({ ...empty, handled });
  expect((await stat(path.join(data, "state.json"))).size).toBeLessThanOrEqual(MAX_STATE_BYTES);
  const runs = Array.from({ length: 20 }, (_, index) => ({
    ...run, id: `run-${index}`, cwd: "文".repeat(1_024), cwdReal: "文".repeat(1_024),
  }));
  expect(JSON.stringify({ ...full, runs }).length).toBeLessThan(MAX_STATE_BYTES);
  await expect(store.writeState({ ...full, runs }))
    .rejects.toMatchObject({ code: "STATE_FULL", file: "state.json" });
  expect(await store.readState()).toEqual(full);
  expect(await readdir(data)).toEqual(["state.json"]);
});

test("keeps a run's group seat and rejects a malformed, unknown-field or oversized one (G2, design §5)", async () => {
  const store = createStore(data);
  const seat = { roomId: "room-1", memberId: "member-1", roomTitle: "设计评审", displayName: "前端" };
  for (const group of [
    seat,
    { ...seat, redeliverFrom: 1 },
    { ...seat, redeliverFrom: 9, seatedThreadId: "successor", seatedAt: 42 },
    { ...seat, roomTitle: "a".repeat(160), displayName: "b".repeat(160) },
  ]) {
    await store.writeState({ ...await store.readState(), runs: [{ ...run, group }] });
    expect((await store.readState()).runs[0]?.group).toEqual(group);
  }

  const validState = await store.readState();
  const badGroups = [
    null, "设计评审", [], {},
    { ...seat, roomId: undefined }, { ...seat, memberId: 7 },
    { ...seat, roomId: "r".repeat(129) }, { ...seat, memberId: "m".repeat(129) },
    { ...seat, extra: "disallowed" },
    { ...seat, roomTitle: "a".repeat(161) }, { ...seat, displayName: "a".repeat(161) },
    { ...seat, redeliverFrom: 0 }, { ...seat, redeliverFrom: -3 }, { ...seat, redeliverFrom: 1.5 }, { ...seat, redeliverFrom: "9" },
    { ...seat, seatedThreadId: "has:colon" }, { ...seat, seatedThreadId: "" }, { ...seat, seatedAt: "now" },
  ];
  for (const badGroup of badGroups) {
    const malformed = { ...validState, runs: [{ ...run, group: badGroup }] };
    await expect(store.writeState(malformed as unknown as PersistedState)).rejects.toMatchObject({ code: "INVALID_DATA" });
  }
  for (const badGroup of badGroups) {
    await writeFile(path.join(data, "state.json"), JSON.stringify({ ...validState, runs: [{ ...run, group: badGroup }] }));
    await expect(store.readState()).rejects.toMatchObject({ code: "CORRUPT_FILE", file: "state.json" });
  }
});

test("keeps a run in asking state with askReminderAt and chosenStepId, and rejects malformed ones (W13, design §5)", async () => {
  const store = createStore(data);
  const askingRun: RelayRun = { ...run, state: "asking", askReminderAt: 600_000, chosenStepId: "first" };
  await store.writeState({ ...await store.readState(), runs: [askingRun] });
  expect((await store.readState()).runs[0]).toEqual(askingRun);

  const validState = await store.readState();
  for (const bad of [
    { ...askingRun, askReminderAt: "later" },
    { ...askingRun, askReminderAt: Number.NaN },
    { ...askingRun, chosenStepId: "s".repeat(129) },
    { ...askingRun, chosenStepId: 123 },
  ]) {
    await expect(store.writeState({ ...validState, runs: [bad] } as unknown as PersistedState))
      .rejects.toMatchObject({ code: "INVALID_DATA" });
  }
});
