import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Clock, HostIdentity } from "../../src/core/ports.js";
import { createHostLogReader } from "../../src/node/host-log.js";

const host: HostIdentity = { hostGeneration: "generation-example", pid: 731, startedAt: "2026-01-01T00:00:00.000Z" };
const query = { harnessId: "claude-code", threadId: "thread-example", turnId: "turn-example" };
const logLine = ({ harnessId, threadId, turnId, code }: typeof query & { code: string }) =>
  `${host.startedAt} [${host.pid}] codexhost Host Runtime: External Turn failed (harnessId=${harnessId}, threadId=${threadId}, turnId=${turnId}, phase=execute, code=${code})`;

let homeDir: string;
let logDir: string;
let current: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "relay-baton-host-log-"));
  logDir = join(homeDir, ".codexhost", "logs");
  current = join(logDir, `host-runtime-${host.pid}.log`);
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

function reader(onRetry?: (attempt: number) => void) {
  let retries = 0;
  const setTimeout = vi.fn<Clock["setTimeout"]>((task) => {
    onRetry?.(++retries);
    queueMicrotask(task);
    return () => {};
  });
  const clock: Clock = { now: () => 0, setTimeout };
  return { hostLog: createHostLogReader({ homeDir, clock }), setTimeout };
}

test("returns only four fields of the newest exact failure for the requested host, harness, thread and turn", async () => {
  const good = logLine({ ...query, code: "rateLimited" });
  await mkdir(logDir, { recursive: true });
  await writeFile(current, [
    logLine({ ...query, code: "nativeFailure" }),
    good,
    logLine({ ...query, harnessId: "pi", code: "quotaExhausted" }),
    logLine({ ...query, threadId: "different-thread", code: "quotaExhausted" }),
    logLine({ ...query, turnId: "different-turn", code: "quotaExhausted" }),
    `Unrelated diagnostic with a private excerpt: ${good}`,
    `${good} unexpected private text`,
    good.replace("phase=execute, ", ""),
    "",
  ].join("\n"));
  await writeFile(`${current}.1`, logLine({ ...query, code: "internalError" }) + "\n");
  await writeFile(join(logDir, `host-runtime-${host.pid + 1}.log`), logLine({ ...query, code: "quotaExhausted" }) + "\n");
  const { hostLog, setTimeout } = reader();

  await expect(hostLog.findFailure(query, host)).resolves.toEqual({ status: "ok", entry: { ...query, code: "rateLimited" } });
  expect(setTimeout).not.toHaveBeenCalled();
});

test("finds a matching rotated failure when the current log is missing", async () => {
  await mkdir(logDir, { recursive: true });
  await writeFile(`${current}.1`, logLine({ ...query, code: "quotaExhausted" }) + "\n");
  const { hostLog, setTimeout } = reader();

  await expect(hostLog.findFailure(query, host)).resolves.toEqual({ status: "ok", entry: { ...query, code: "quotaExhausted" } });
  expect(setTimeout).not.toHaveBeenCalled();
});

test("limits each tail to 512000 bytes and skips a clipped first line", async () => {
  await mkdir(logDir, { recursive: true });
  const failure = logLine({ ...query, code: "rateLimited" }) + "\n";
  await writeFile(current, failure + "字".repeat(170_667));
  await writeFile(`${current}.1`, "private text " + failure + "x".repeat(512_000 - Buffer.byteLength(failure)));
  const { hostLog, setTimeout } = reader();

  await expect(hostLog.findFailure(query, host)).resolves.toEqual({ status: "ok" });
  expect(setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([2_000, 2_000]);
});

test("does three reads two seconds apart on the injected clock and sees a late failure", async () => {
  await mkdir(logDir, { recursive: true });
  const { hostLog, setTimeout } = reader((attempt) => {
    if (attempt === 2) writeFileSync(current, logLine({ ...query, code: "rateLimited" }) + "\n");
  });

  await expect(hostLog.findFailure(query, host)).resolves.toEqual({ status: "ok", entry: { ...query, code: "rateLimited" } });
  expect(setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([2_000, 2_000]);
});

test.each([false, true])("returns unavailable for a missing or unreadable logs directory (create a file: %s)", async (createFile) => {
  if (createFile) {
    await mkdir(join(homeDir, ".codexhost"));
    await writeFile(logDir, "unrelated private text");
  }
  const { hostLog, setTimeout } = reader();

  await expect(hostLog.findFailure(query, host)).resolves.toEqual({ status: "unavailable" });
  expect(setTimeout).not.toHaveBeenCalled();
});

test.skipIf(process.platform === "win32")("rejects symbolic log files without reading their target", async () => {
  await mkdir(logDir, { recursive: true });
  const unrelated = join(homeDir, "unrelated.txt");
  await writeFile(unrelated, logLine({ ...query, code: "quotaExhausted" }) + "\n");
  await symlink(unrelated, current);

  await expect(reader().hostLog.findFailure(query, host)).resolves.toEqual({ status: "unavailable" });
});

test("W16: matches pre-reanchor alternateTurnIds without retrying, while preferring an exact turnId match", async () => {
  await mkdir(logDir, { recursive: true });
  const oldTurn = "turn-before-reanchor";
  const newTurn = "turn-after-reanchor";
  await writeFile(current, logLine({ ...query, turnId: oldTurn, code: "quotaExhausted" }) + "\n");
  const first = reader();
  await expect(first.hostLog.findFailure({ ...query, turnId: newTurn, alternateTurnIds: [oldTurn] }, host))
    .resolves.toEqual({ status: "ok", entry: { ...query, turnId: oldTurn, code: "quotaExhausted" } });
  expect(first.setTimeout).not.toHaveBeenCalled();

  // Exact match in rotated log wins over alternate match in current log.
  await writeFile(`${current}.1`, logLine({ ...query, turnId: newTurn, code: "rateLimited" }) + "\n");
  const second = reader();
  await expect(second.hostLog.findFailure({ ...query, turnId: newTurn, alternateTurnIds: [oldTurn] }, host))
    .resolves.toEqual({ status: "ok", entry: { ...query, turnId: newTurn, code: "rateLimited" } });
  expect(second.setTimeout).not.toHaveBeenCalled();
});
