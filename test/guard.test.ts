import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { expect, test, vi } from "vitest";
import { guard } from "../src/node/guard.js";

test("catches synchronous throws and logs only the task name, class and code", async () => {
  const log = vi.fn();
  const error = Object.assign(new TypeError("sample private text"), { code: "E_TEST" });
  const run = guard("scan", () => { throw error; }, { log });

  await expect(run()).resolves.toBeUndefined();
  expect(log.mock.calls).toEqual([[{ taskName: "scan", errorClass: "TypeError", errorCode: "E_TEST" }]]);
  expect(JSON.stringify(log.mock.calls)).not.toContain(error.message);
});

test("catches asynchronous rejections and keeps accepting later runs", async () => {
  const log = vi.fn();
  const task = vi.fn<(count: number) => Promise<number>>()
    .mockRejectedValueOnce(new Error("sample private text"))
    .mockImplementation((count) => Promise.resolve(count));
  const run = guard("read", task, { log });

  await expect(run(1)).resolves.toBeUndefined();
  await expect(run(2)).resolves.toBe(2);
  expect(log.mock.calls).toEqual([[{ taskName: "read", errorClass: "Error" }]]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("sample private text");
});

test.each([
  { mode: "default", delaysMs: undefined, expected: [5_000, 15_000, 60_000, 300_000, 300_000, 5_000] },
  { mode: "override", delaysMs: [10, 20, 40, 80] as const, expected: [10, 20, 40, 80, 80, 10] },
])("uses $mode backoff, holds the last delay and resets on success", async ({ delaysMs, expected }) => {
  const schedule = vi.fn();
  const task = vi.fn<() => Promise<number>>().mockRejectedValue(new Error());
  const run = guard("scan", task, { log: vi.fn(), retry: { schedule, ...(delaysMs ? { delaysMs } : {}) } });

  for (let index = 0; index < 5; index += 1) await run();
  task.mockResolvedValueOnce(1);
  await run();
  await run();

  expect(schedule.mock.calls).toEqual(expected.map((delay) => [delay]));
});

test("does not copy a raw rejection or message-like code into the log", async () => {
  const log = vi.fn();
  const task = vi.fn()
    .mockRejectedValueOnce("sample private text")
    .mockRejectedValueOnce(Object.assign(new Error("sample private text"), { code: "sample private text" }));
  const run = guard("scan", task, { log });
  await run();
  await run();
  expect(log.mock.calls).toEqual([
    [{ taskName: "scan", errorClass: "UnknownError" }],
    [{ taskName: "scan", errorClass: "Error" }],
  ]);
});

test("a rejected logger or retry scheduler cannot escape the task guard", async () => {
  const log = vi.fn().mockRejectedValue(new Error());
  const schedule = vi.fn().mockRejectedValue(new Error());
  const run = guard(
    "scan",
    () => Promise.reject(new Error()),
    { log, retry: { delaysMs: [10], schedule } },
  );

  await expect(run()).resolves.toBeUndefined();
  expect(log.mock.calls).toEqual([
    [{ taskName: "scan", errorClass: "Error" }],
    [{ taskName: "scan", errorClass: "Error" }],
  ]);
});

test.each([
  { origin: "uncaughtException", trigger: "queueMicrotask(() => { throw new Error('sample private text'); });" },
  { origin: "unhandledRejection", trigger: "void Promise.reject(new Error('sample private text'));" },
])("freezes synchronously once for $origin in a strict Node process", ({ origin, trigger }) => {
  const { outputFiles: [output] } = buildSync({
    entryPoints: [fileURLToPath(new URL("../src/node/guard.ts", import.meta.url))],
    bundle: true, platform: "node", format: "esm", write: false,
  });
  if (!output) throw new Error("Missing guard bundle");
  const child = spawnSync(process.execPath, ["--unhandled-rejections=strict", "--input-type=module", "-e", `
    ${output.text}
    const events = [];
    let closed = false;
    const dispose = registerProcessGuards((fault) => {
      closed = true;
      events.push(["freeze", fault]);
    }, (event) => { events.push(["log", event]); });
    process.once("uncaughtException", () => events.push(["closed", closed]));
    ${trigger}
    setImmediate(() => {
      dispose();
      console.log(JSON.stringify({ events, listeners: [
        process.listenerCount("uncaughtException"), process.listenerCount("unhandledRejection")
      ] }));
    });
  `], { encoding: "utf8", timeout: 5_000 });

  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr).toBe("");
  expect(JSON.parse(child.stdout)).toEqual({
    events: [["freeze", origin], ["log", { taskName: origin, errorClass: "Error" }], ["closed", true]],
    listeners: [0, 0],
  });
});
