// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DRY_RUN_TTL_MS } from "../../src/core/limits.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RpcReturns } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  page?.close();
  page = undefined;
  vi.useRealTimers();
});

async function setup(locale = "zh-CN") {
  const ui = page = mountPage({ locale });
  await settle();
  ui.tab("settings");
  ui.find('[data-focus="advanced-toggle"]').click();
  ui.invoke.mockClear();
  const submit = (value: string, throughForm = false) => {
    const input = ui.find<HTMLInputElement>('[data-focus="dry-run-thread"]');
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    if (throughForm) input.form!.requestSubmit();
    else ui.find('[data-focus="dry-run-submit"]').click();
  };
  const status = (value: string) => ui.root.querySelector(`[data-dry-run-status="${value}"]`);
  const dryCalls = () => ui.invoke.mock.calls.filter(([method]) =>
    method === RPC_METHODS.dryRunStart || method === RPC_METHODS.dryRunGet);
  return { ...ui, submit, status, dryCalls };
}

it.each([
  ["  codex://threads/demo-linked  ", "demo-linked"],
  ["codex://threads/run%2Fone%23a%25", "run/one#a%"],
  ["\t demo!#9;?~  ", "demo!#9;?~"],
  ["x".repeat(128), "x".repeat(128)],
])("submits a trimmed link or bare identifier %j", async (input, threadId) => {
  const ui = await setup();
  ui.invoke.mockResolvedValueOnce({ ok: { jobId: "job-input" } });
  ui.submit(input, true);
  await settle();
  expect(ui.dryCalls()).toEqual([[RPC_METHODS.dryRunStart, { threadId }]]);
});

it.each([
  "", "  ", "codex://threads/", "x".repeat(129),
  "demo:colon", "codex://threads/demo:colon", "codex://threads/demo%3Acolon", "codex://threads/demo%3acolon",
  "codex://threads/demo%22", "codex://threads/demo%5C", "codex://threads/demo%20",
  "codex://threads/demo%0A", "codex://threads/demo%00", "codex://threads/demo%zz",
  "contains space", 'contains"quote', "contains\\backslash", "包含汉字", "contains\x7fdel",
])("rejects invalid input %j without a backend call", async (invalid) => {
  const ui = await setup();
  ui.submit(invalid);
  await settle();
  expect(ui.invoke).not.toHaveBeenCalled();
  expect(ui.root.textContent).toContain("不是有效的会话链接或编号");
});

it("polls once a second with the master switch off and renders the localized, literal result", async () => {
  const ui = await setup();
  expect(ui.backend.snapshot.settings.enabled).toBe(false);
  const result = {
    status: "done",
    bytes: 12_500,
    missing: ["originalTask", "latestRequest", "progress", "conclusions", "workspace", "relayHistory", "otherSection"],
    text: "# Demo\n<strong>Example tag</strong>\n**Literal markup**",
  } as const;
  ui.invoke.mockResolvedValueOnce({ ok: { jobId: "job-complete" } })
    .mockResolvedValueOnce({ ok: { status: "running" } })
    .mockResolvedValueOnce({ ok: result });
  ui.submit("codex://threads/demo-context");
  await settle();
  expect(ui.status("running")?.textContent).toContain("进行中");
  await vi.advanceTimersByTimeAsync(999);
  expect(ui.dryCalls()).toEqual([[RPC_METHODS.dryRunStart, { threadId: "demo-context" }]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.dryCalls()).toHaveLength(2);
  expect(ui.status("running")?.textContent).toContain("进行中");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(ui.dryCalls()).toEqual([
    [RPC_METHODS.dryRunStart, { threadId: "demo-context" }],
    [RPC_METHODS.dryRunGet, { jobId: "job-complete" }],
    [RPC_METHODS.dryRunGet, { jobId: "job-complete" }],
  ]);
  expect(ui.status("done")?.textContent).toContain("完成");
  expect(ui.root.textContent).toMatch(/12,500\s*字节/);
  for (const section of ["原始任务", "最近的请求", "中断时的进度", "已有的结论", "工作区快照", "接力记录", "otherSection"]) {
    expect(ui.root.textContent).toContain(section);
  }
  const fullText = ui.find(".rb-dry-run-text");
  expect(fullText.textContent).toBe(result.text);
  expect(fullText.children).toHaveLength(0);
  expect(ui.root.textContent).toContain("结果 10 分钟后过期");
  ui.setLocale("en");
  for (const section of [
    "Original task", "Latest request", "Progress at interruption", "Previous conclusions",
    "Workspace snapshot", "Relay history", "otherSection",
  ]) {
    expect(ui.root.textContent).toContain(section);
  }
  await vi.advanceTimersByTimeAsync(3_000);
  expect(ui.dryCalls()).toHaveLength(3);
});

it("explains the conflict when the dry-run slots are full", async () => {
  const ui = await setup();
  ui.invoke.mockResolvedValueOnce({ error: { code: "CONFLICT", message: "Slots occupied" } });
  ui.submit("demo-full");
  await settle();
  expect(ui.root.textContent).toContain("演练太多，请稍后再试");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(ui.dryCalls()).toEqual([[RPC_METHODS.dryRunStart, { threadId: "demo-full" }]]);
});

it.each([
  ["LOADING", "The backend is still starting."],
  ["FROZEN", "The backend is paused."],
  ["INVALID", "This conversation is unavailable."],
])("reports the backend's %s message", async (code, message) => {
  const ui = await setup("en");
  ui.invoke.mockResolvedValueOnce({ error: { code, message } });
  ui.submit("demo-error");
  await settle();
  expect(ui.root.textContent).toContain(message);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(ui.dryCalls()).toHaveLength(1);
});

it.each([
  ["failed", "失败"],
  ["expired", "已过期"],
] as const)("stops polling after the job reports %s", async (status, label) => {
  const ui = await setup();
  ui.invoke.mockResolvedValueOnce({ ok: { jobId: "job-terminal" } })
    .mockResolvedValueOnce({ ok: { status } });
  ui.submit("demo-terminal");
  await settle();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(ui.status(status)?.textContent).toContain(label);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(ui.dryCalls()).toHaveLength(2);
});

it("removes a completed result at the ten-minute retention deadline without polling again", async () => {
  const ui = await setup();
  ui.invoke.mockResolvedValueOnce({ ok: { jobId: "job-retained" } })
    .mockResolvedValueOnce({ ok: { status: "done", text: "Retained context" } });
  ui.submit("demo-retained");
  await settle();
  await vi.advanceTimersByTimeAsync(DRY_RUN_TTL_MS - 1);
  expect(ui.find(".rb-dry-run-text").textContent).toBe("Retained context");
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.status("expired")?.textContent).toContain("已过期");
  expect(ui.root.querySelector(".rb-dry-run-text")).toBeNull();
  expect(ui.dryCalls()).toHaveLength(2);
});

it("stops the timer on page unload", async () => {
  const ui = await setup();
  ui.invoke.mockResolvedValueOnce({ ok: { jobId: "job-unload" } });
  ui.submit("demo-unload");
  await settle();
  ui.close();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(ui.dryCalls()).toEqual([[RPC_METHODS.dryRunStart, { threadId: "demo-unload" }]]);
});

it("cancels the pending poll when a new dry run starts", async () => {
  const ui = await setup();
  ui.invoke.mockResolvedValueOnce({ ok: { jobId: "job-first" } })
    .mockResolvedValueOnce({ ok: { jobId: "job-second" } })
    .mockResolvedValueOnce({ ok: { status: "done", text: "Second job result" } });
  ui.submit("demo-first");
  await settle();
  await vi.advanceTimersByTimeAsync(500);
  ui.submit("demo-second");
  await settle();
  await vi.advanceTimersByTimeAsync(500);
  expect(ui.dryCalls()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(500);
  expect(ui.dryCalls()).toEqual([
    [RPC_METHODS.dryRunStart, { threadId: "demo-first" }],
    [RPC_METHODS.dryRunStart, { threadId: "demo-second" }],
    [RPC_METHODS.dryRunGet, { jobId: "job-second" }],
  ]);
  expect(ui.find(".rb-dry-run-text").textContent).toBe("Second job result");
});

it("does not start polling a superseded start response", async () => {
  const ui = await setup();
  const earlier = Promise.withResolvers<RpcReturns["dryRun.start"]>();
  ui.invoke.mockReturnValueOnce(earlier.promise)
    .mockResolvedValueOnce({ ok: { jobId: "job-current" } })
    .mockResolvedValueOnce({ ok: { status: "done", text: "Current result" } });
  ui.submit("demo-first");
  await settle();
  ui.submit("demo-current");
  await settle();
  earlier.resolve({ ok: { jobId: "job-first" } });
  await settle();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(ui.dryCalls()).toEqual([
    [RPC_METHODS.dryRunStart, { threadId: "demo-first" }],
    [RPC_METHODS.dryRunStart, { threadId: "demo-current" }],
    [RPC_METHODS.dryRunGet, { jobId: "job-current" }],
  ]);
  expect(ui.find(".rb-dry-run-text").textContent).toBe("Current result");
});

it("ignores an in-flight poll result from the previous dry run", async () => {
  const ui = await setup();
  const earlier = Promise.withResolvers<RpcReturns["dryRun.get"]>();
  ui.invoke.mockResolvedValueOnce({ ok: { jobId: "job-first" } })
    .mockReturnValueOnce(earlier.promise)
    .mockResolvedValueOnce({ ok: { jobId: "job-second" } })
    .mockResolvedValueOnce({ ok: { status: "done", text: "Current result" } });
  ui.submit("demo-first");
  await settle();
  await vi.advanceTimersByTimeAsync(1_000);
  ui.submit("demo-second");
  await settle();
  await vi.advanceTimersByTimeAsync(1_000);
  earlier.resolve({ ok: { status: "running" } });
  await settle();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(ui.dryCalls()).toEqual([
    [RPC_METHODS.dryRunStart, { threadId: "demo-first" }],
    [RPC_METHODS.dryRunGet, { jobId: "job-first" }],
    [RPC_METHODS.dryRunStart, { threadId: "demo-second" }],
    [RPC_METHODS.dryRunGet, { jobId: "job-second" }],
  ]);
  expect(ui.status("done")).not.toBeNull();
  expect(ui.find(".rb-dry-run-text").textContent).toBe("Current result");
});
