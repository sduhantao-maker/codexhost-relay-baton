import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCredentialsReader } from "../../src/node/credentials.js";

const fixture = {
  schemaVersion: 1,
  endpoint: `http://127.0.0.1:${2 ** 15}`,
  token: `chc_${"x".repeat(43)}`,
  pid: 42,
  startedAt: "2026-01-01T00:00:00.000Z",
};
const noCredentials = { connection: { health: "noCredentials" } };
let homeDir: string;
let credentialPath: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "relay-baton-host-"));
  await mkdir(join(homeDir, ".codexhost"), { mode: 0o700 });
  credentialPath = join(homeDir, ".codexhost", "cli-credentials.json");
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

function writeCredentials(changes: Partial<typeof fixture> = {}) {
  return writeFile(credentialPath, JSON.stringify({ ...fixture, ...changes }), { mode: 0o600 });
}

function reader(isProcessAlive = vi.fn((_pid: number) => true)) {
  return createCredentialsReader({ homeDir, isProcessAlive });
}

test("keeps credentials separate from the public connection and refreshes the generation", async () => {
  const isProcessAlive = vi.fn((_pid: number) => true);
  const read = reader(isProcessAlive);
  await writeCredentials();
  const initial = await read();
  expect(initial.connection).toEqual({
    health: "ok",
    host: { pid: fixture.pid, startedAt: fixture.startedAt, hostGeneration: expect.any(String) },
  });
  expect("endpoint" in initial && initial.endpoint.href === `${fixture.endpoint}/`).toBe(true);
  expect("token" in initial && initial.token === fixture.token).toBe(true);
  await writeCredentials({ endpoint: `${fixture.endpoint}/` });
  expect((await read()).connection).toEqual(initial.connection);
  await writeCredentials({ startedAt: "2026-01-01T00:00:01.000Z" });
  const restarted = (await read()).connection;
  expect(initial.connection.health === "ok" && restarted.health === "ok" &&
    restarted.host.hostGeneration !== initial.connection.host.hostGeneration).toBe(true);
  await writeCredentials({ pid: fixture.pid + 1 });
  const moved = (await read()).connection;
  expect(initial.connection.health === "ok" && moved.health === "ok" &&
    moved.host.hostGeneration !== initial.connection.host.hostGeneration).toBe(true);
  expect(isProcessAlive.mock.calls).toEqual([[fixture.pid], [fixture.pid], [fixture.pid], [fixture.pid + 1]]);
});

test("returns noCredentials for a missing path or non-regular file", async () => {
  const read = reader();
  expect(await read()).toEqual(noCredentials);
  await mkdir(credentialPath);
  expect(await read()).toEqual(noCredentials);
});

test.skipIf(process.platform === "win32")("rejects a symlink to an otherwise valid credential file", async () => {
  const target = join(homeDir, "target.json");
  await writeFile(target, JSON.stringify(fixture), { mode: 0o600 });
  await symlink(target, credentialPath);
  expect(await reader()()).toEqual(noCredentials);
});

test.skipIf(process.platform === "win32").each([0o640, 0o604])(
  "rejects group or other-user permissions (%i)", async (mode) => {
    await writeCredentials();
    await chmod(credentialPath, mode);
    expect(await reader()()).toEqual(noCredentials);
  },
);

test.skipIf(process.getuid === undefined)("rejects a credential owned by a different user", async () => {
  await writeCredentials();
  const ownUid = process.getuid!();
  const getuid = vi.spyOn(process, "getuid").mockReturnValue(ownUid + 1);
  try {
    expect(await reader()()).toEqual(noCredentials);
  } finally {
    getuid.mockRestore();
  }
});

test("enforces the 4096-byte ceiling for UTF-8", async () => {
  const content = JSON.stringify({ ...fixture, padding: "中" });
  const exactSize = content + " ".repeat(4096 - Buffer.byteLength(content));
  const read = reader();
  await writeFile(credentialPath, exactSize, { mode: 0o600 });
  expect((await read()).connection.health).toBe("ok");
  await writeFile(credentialPath, `${exactSize} `);
  expect(await read()).toEqual(noCredentials);
});

test.each([
  ["schema", { schemaVersion: 2 }],
  ["token length", { token: fixture.token.slice(0, -1) }],
  ["token alphabet", { token: `${fixture.token.slice(0, -1)}+` }],
  ["invalid PID", { pid: 0 }],
  ["fractional PID", { pid: 1.5 }],
  ["unsafe PID", { pid: Number.MAX_SAFE_INTEGER + 1 }],
  ["non-timestamp metadata", { startedAt: `${fixture.endpoint} ${fixture.token}` }],
  ["invalid timestamp", { startedAt: "2026-01-32T00:00:00.000Z" }],
  ["missing port", { endpoint: "http://127.0.0.1/" }],
  ["zero port", { endpoint: "http://127.0.0.1:0/" }],
  ["out-of-range port", { endpoint: `http://127.0.0.1:${2 ** 16}/` }],
  ["HTTPS", { endpoint: fixture.endpoint.replace("http:", "https:") }],
  ["external host", { endpoint: fixture.endpoint.replace("127.0.0.1", "example.test") }],
  ["localhost address", { endpoint: `${fixture.endpoint.replace("127.0.0.1", "localhost")}/` }],
  ["IPv6 loopback address", { endpoint: `${fixture.endpoint.replace("127.0.0.1", "[::1]")}/` }],
  ["alternate loopback spelling", { endpoint: fixture.endpoint.replace("127.0.0.1", "127.1") }],
  ["userinfo", { endpoint: fixture.endpoint.replace("//", "//user:pass@") }],
  ["path", { endpoint: `${fixture.endpoint}/private` }],
  ["query", { endpoint: `${fixture.endpoint}/?` }],
  ["fragment", { endpoint: `${fixture.endpoint}/#` }],
] as const)("rejects invalid %s without exposing input", async (_name, changes) => {
  await writeCredentials(changes);
  const result = await reader()();
  expect(result.connection.health).toBe("noCredentials");
  expect(Object.keys(result)).toEqual(["connection"]);
});

test("returns noCredentials for invalid JSON and unavailable processes", async () => {
  const read = reader();
  await writeFile(credentialPath, "invalid json", { mode: 0o600 });
  expect(await read()).toEqual(noCredentials);
  await writeCredentials();
  expect(await createCredentialsReader({ homeDir, isProcessAlive: () => false })()).toEqual(noCredentials);
  const failedProbe = createCredentialsReader({
    homeDir,
    isProcessAlive: () => { throw new Error(`${fixture.endpoint} ${fixture.token}`); },
  });
  expect(await failedProbe()).toEqual(noCredentials);
});
