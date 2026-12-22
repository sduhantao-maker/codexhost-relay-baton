import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RelayThreadLinksV1 } from "../../src/core/links.js";
import { MAX_RPC_RETURN_BYTES } from "../../src/core/limits.js";
import { createLinksStore } from "../../src/node/links-store.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const sample: RelayThreadLinksV1 = {
  version: 1,
  provider: "relay-baton",
  kind: "handoff",
  links: [{ target: "successor", source: "origin", createdAtMs: 42 }],
  endpoints: {
    origin: { status: "idle", harnessId: "codex", title: "Origin title", updatedAtMs: 10 },
    successor: { status: "running", harnessId: "claude-code", title: "Relay 1 · Origin title", updatedAtMs: 42 },
  },
};

const empty: RelayThreadLinksV1 = {
  version: 1,
  provider: "relay-baton",
  kind: "handoff",
  links: [],
  endpoints: {},
};

let root: string;
let data: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "relay-baton-links-store-"));
  data = path.join(root, "data");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("returns undefined when links.json does not exist yet", async () => {
  const store = createLinksStore(data);
  await expect(store.readLinks()).resolves.toBeUndefined();
});

test("writes atomically via temp file + sync + rename, reads back normalized snapshot, and leaves no temp files", async () => {
  const store = createLinksStore(data);
  await store.writeLinks(sample);
  const file = path.join(data, "links.json");
  const firstInode = (await stat(file, { bigint: true })).ino;
  expect(await readdir(data)).toEqual(["links.json"]);
  expect(await store.readLinks()).toEqual(sample);

  const updated: RelayThreadLinksV1 = {
    ...sample,
    endpoints: { ...sample.endpoints, successor: { ...sample.endpoints.successor!, status: "waiting" } },
  };
  await store.writeLinks(updated);
  expect((await stat(file, { bigint: true })).ino).not.toBe(firstInode);
  expect(await readdir(data)).toEqual(["links.json"]);
  expect(await store.readLinks()).toEqual(updated);
});

test("syncs the temp file before rename and preserves the previous snapshot if sync fails", async () => {
  const store = createLinksStore(data);
  await store.writeLinks(sample);
  const file = path.join(data, "links.json");
  const failure = new Error("simulated links sync failure");
  const mockedOpen = vi.mocked(open);
  const realOpen = mockedOpen.getMockImplementation()!;
  let failSync = true;
  let syncCalls = 0;

  mockedOpen.mockImplementation(async (target, flags, mode) => {
    const handle = await realOpen(target, flags, mode);
    if (flags === "wx") {
      const realSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        syncCalls++;
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual(sample);
        expect(JSON.parse(await readFile(target, "utf8"))).toEqual(empty);
        if (failSync) throw failure;
        await realSync();
      });
    }
    return handle;
  });
  try {
    await expect(store.writeLinks(empty)).rejects.toBe(failure);
    expect(await store.readLinks()).toEqual(sample);
    expect(await readdir(data)).toEqual(["links.json"]);
    failSync = false;
    await expect(store.writeLinks(empty)).resolves.toBeUndefined();
    expect(await store.readLinks()).toEqual(empty);
    expect(syncCalls).toBe(2);
  } finally {
    mockedOpen.mockImplementation(realOpen);
  }
});

test.skipIf(process.platform === "win32")("restricts data directory to 0700 and links.json to 0600", async () => {
  await mkdir(data, { mode: 0o755 });
  const store = createLinksStore(data);
  await store.writeLinks(sample);
  expect((await stat(data)).mode & 0o777).toBe(0o700);
  const file = path.join(data, "links.json");
  expect((await stat(file)).mode & 0o777).toBe(0o600);

  await chmod(file, 0o644);
  await expect(store.readLinks()).resolves.toEqual(sample);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

test.each([
  { label: "malformed JSON", text: "{", code: "CORRUPT_FILE" },
  { label: "wrong version", text: JSON.stringify({ ...sample, version: 2 }), code: "CORRUPT_FILE" },
  { label: "wrong provider", text: JSON.stringify({ ...sample, provider: "other" }), code: "CORRUPT_FILE" },
  { label: "empty links with leftover endpoints", text: JSON.stringify({ ...empty, endpoints: { a: { status: "idle" } } }), code: "CORRUPT_FILE" },
  { label: "missing endpoint summary", text: JSON.stringify({ ...sample, endpoints: { origin: { status: "idle" } } }), code: "CORRUPT_FILE" },
])("rejects $label with $code", async ({ text, code }) => {
  await mkdir(data, { recursive: true, mode: 0o700 });
  await writeFile(path.join(data, "links.json"), text, { mode: 0o600 });
  const store = createLinksStore(data);
  await expect(store.readLinks()).rejects.toMatchObject({ code });
});

test("rejects a links.json file larger than 1 MiB", async () => {
  await mkdir(data, { recursive: true, mode: 0o700 });
  const oversized = `${JSON.stringify(empty)}${" ".repeat(MAX_RPC_RETURN_BYTES)}`;
  expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_RPC_RETURN_BYTES);
  await writeFile(path.join(data, "links.json"), oversized, { mode: 0o600 });
  const store = createLinksStore(data);
  await expect(store.readLinks()).rejects.toMatchObject({ code: "TOO_LARGE" });
});

test.skipIf(process.platform === "win32")("refuses to follow a symlink at links.json", async () => {
  await mkdir(data, { recursive: true, mode: 0o700 });
  const target = path.join(root, "outside.json");
  await writeFile(target, JSON.stringify(sample), { mode: 0o600 });
  await symlink(target, path.join(data, "links.json"));
  const store = createLinksStore(data);
  await expect(store.readLinks()).rejects.toMatchObject({ code: "ELOOP" });
});

test("serializes concurrent writes in submission order", async () => {
  const store = createLinksStore(data);
  const second: RelayThreadLinksV1 = {
    ...sample,
    links: [{ target: "second", source: "origin", createdAtMs: 99 }],
    endpoints: {
      origin: { status: "idle", title: "Origin" },
      second: { status: "running", title: "Relay 2 · Origin" },
    },
  };
  await Promise.all([store.writeLinks(sample), store.writeLinks(second)]);
  expect(await store.readLinks()).toEqual(second);
});
