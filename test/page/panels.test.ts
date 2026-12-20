// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { Settings } from "../../src/core/model.js";
import type { OpenThreadDetail, RpcParams, StateSnapshot, WatchedThread } from "../../src/core/rpc.js";
import { OPEN_THREAD_EVENT } from "../../src/core/rpc.js";
import { fixture } from "../integration/fixture.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage>;

async function setup(tab: "records" | "settings", snapshot: StateSnapshot, locale = "en") {
  page = mountPage({ snapshot, locale });
  page.tab(tab);
  await settle();
  return page;
}

function control<T extends HTMLElement = HTMLButtonElement>(key: string): T {
  return page.find<T>(`[data-focus="${key}"]`);
}

async function untilIdle() {
  await vi.waitFor(() => expect(page.find('[role="tabpanel"]').getAttribute("aria-busy")).toBe("false"));
}

afterEach(() => page?.close());

it("keeps an old held run visible among 300 completed runs and releases it only after confirmation", async () => {
  const snapshot = createDemoSnapshot();
  const held = snapshot.runs.find((run) => run.hold)!;
  const completed = Array.from({ length: 300 }, (_, i) => ({
    ...held, id: `completed-${i}`, state: "done" as const, stateSince: held.stateSince + (i + 1) * 1000,
    hold: false, batons: [], attempts: [], originTitle: `Completed run ${i}`,
  }));
  snapshot.runs = [held, ...completed];
  const { backend, invoke, root } = await setup("records", snapshot);
  const heldRow = root.querySelector('[data-hold="true"]');
  expect(heldRow).not.toBeNull();
  expect(heldRow?.textContent).toContain(held.originTitle);
  expect(Array.from(root.querySelectorAll("[data-record]")).at(-1)).toBe(heldRow);
  const key = `release:${held.id}`;
  expect(control(key).textContent).toBe("Checked, release");
  control(key).click();
  expect(invoke).not.toHaveBeenCalledWith("runs.release", expect.anything());
  expect(control(key).textContent).toBe("Confirm release");
  control(key).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("runs.release", { runId: held.id });
  expect(backend.snapshot.runs.find((run) => run.id === held.id)?.hold).toBe(false);
  expect(root.querySelector(`[data-focus="${key}"]`)).toBeNull();
});

it("mixes runs and incidents by time and shows handoff, rule and attempt details", async () => {
  const snapshot = createDemoSnapshot();
  const { root } = await setup("records", snapshot);
  const titles = [...root.querySelectorAll("[data-record] .rb-title")].map((title) => title.textContent);
  expect(titles).toEqual([
    snapshot.runs[2]?.originTitle, snapshot.incidents[0]?.title, snapshot.runs[1]?.originTitle, snapshot.runs[0]?.originTitle,
  ]);
  const running = root.querySelector(`[data-focus="origin:${snapshot.runs[1]?.id}"]`)?.closest("article");
  expect(running?.textContent).toContain("Handoff · Codex / Cedar Lite");
  expect(running?.querySelector('[title="external-log-quota"]')?.textContent).toBe("Host log: quota exhausted");
  expect(running?.textContent).toContain("Host accepted");
  const events: OpenThreadDetail[] = [];
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<OpenThreadDetail>).detail;
    detail.handled = true;
    detail.result = Promise.resolve();
    events.push(detail);
  };
  window.addEventListener(OPEN_THREAD_EVENT, listener, { once: true });
  const nextBaton = snapshot.runs[1]!.batons[1]!;
  control(`baton:${snapshot.runs[1]!.id}:${nextBaton.threadId}`).click();
  expect(events).toEqual([expect.objectContaining({ threadId: nextBaton.threadId })]);
});

it("cancels only after confirmation during grace and omits cancellation while a baton runs", async () => {
  const snapshot = createDemoSnapshot();
  const { backend, invoke, root } = await setup("records", snapshot);
  const grace = snapshot.runs.find(({ state }) => state === "grace")!;
  const running = snapshot.runs.find(({ state }) => state === "running")!;
  expect(root.querySelector(`[data-focus="cancel:${running.id}"]`)).toBeNull();
  control(`cancel:${grace.id}`).click();
  expect(invoke).not.toHaveBeenCalledWith("runs.cancel", expect.anything());
  expect(control(`cancel:${grace.id}`).textContent).toBe("Confirm cancellation");
  control(`cancel:${grace.id}`).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("runs.cancel", { runId: grace.id });
  expect(backend.snapshot.runs.find(({ id }) => id === grace.id)?.state).toBe("stopped");
});

it("shows the disclosures before every enable and turns off in one click", async () => {
  const snapshot = createDemoSnapshot();
  const { backend, invoke, root } = await setup("settings", snapshot);
  const folderDisclosure = "Only one conversation per working folder can relay at a time.";
  const successorDisclosure = "The successor follows the original task’s confirmation requirements";
  const settingsText = () => root.querySelector(".rb-settings")?.textContent;
  expect(settingsText()).not.toContain(folderDisclosure);
  expect(settingsText()).not.toContain(successorDisclosure);
  control("enable-relay").click();
  expect(invoke).not.toHaveBeenCalledWith("settings.update", expect.anything());
  const dialog = page.find('[role="dialog"][aria-modal="true"]');
  expect(dialog.contains(control("confirm-enable"))).toBe(true);
  expect(dialog.querySelectorAll("li")).toHaveLength(11);
  const disclosures = dialog.textContent;
  expect(disclosures).toContain("Background commands");
  expect(disclosures).toContain(folderDisclosure);
  expect(disclosures).toContain(successorDisclosure);
  control("confirm-enable").click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("settings.update", { patch: { enabled: true }, expectSettingsRevision: snapshot.settingsRevision });
  expect(backend.snapshot.settings.enabled).toBe(true);
  expect(settingsText()).not.toContain(folderDisclosure);
  expect(settingsText()).not.toContain(successorDisclosure);

  control("enable-relay").click();
  await untilIdle();
  expect(backend.snapshot.settings.enabled).toBe(false);
  control("enable-relay").click();
  expect(backend.snapshot.settings.enabled).toBe(false);
  expect(page.find('[role="dialog"]').textContent).toContain(folderDisclosure);
  expect(invoke).not.toHaveBeenCalledWith("settings.update", {
    patch: { enabled: true }, expectSettingsRevision: snapshot.settingsRevision + 2,
  });
  control("confirm-enable").click();
  await untilIdle();
  expect(backend.snapshot.settings.enabled).toBe(true);
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { enabled: true }, expectSettingsRevision: snapshot.settingsRevision + 2,
  });
  expect(root.querySelector('[role="dialog"]')).toBeNull();
});

it("rejects enabling relay without an enabled step and shows the reason in Chinese", async () => {
  const snapshot = createDemoSnapshot("zh-CN");
  for (const chain of snapshot.chains) for (const step of chain.steps) step.enabled = false;
  const { backend, invoke, root } = await setup("settings", snapshot, "zh-CN");
  expect(control("enable-relay").disabled).toBe(true);
  expect(control("enable-relay").title).toContain("请先给接力链加一个已启用的步骤");
  control("enable-relay").click();
  expect(root.querySelector('[role="dialog"]')).toBeNull();
  expect(backend.snapshot.settings.enabled).toBe(false);
  expect(invoke).not.toHaveBeenCalledWith("settings.update", expect.anything());
});

it.each([
  ["zh-CN", "运行中的对话多于 200 个，有的没有被监视", (shown: number) => `共 200 个对话，显示 ${shown} 个。`],
  ["en", "More than 200 conversations are running. Some are not being monitored.", (shown: number) => `Showing ${shown} of 200 conversations.`],
])("uses the capacity flag to show the monitoring warning in %s", async (locale, message, sampleCount) => {
  const snapshot = createDemoSnapshot(locale);
  snapshot.watching.count = 200;
  snapshot.watching.atCapacity = true;
  const atCapacity = await setup("settings", snapshot, locale);
  const monitoring = atCapacity.root.querySelector(".rb-stats")?.closest("section");
  expect(monitoring?.querySelectorAll(".rb-stat")).toHaveLength(3);
  expect(monitoring?.textContent).toContain(message);
  expect(monitoring?.textContent).toContain(sampleCount(snapshot.watching.threads.length));
  atCapacity.close();

  snapshot.watching.atCapacity = false;
  const belowCapacity = await setup("settings", snapshot, locale);
  expect(belowCapacity.root.querySelector(".rb-settings")?.textContent).not.toContain(message);
});

it.each([
  ["en", /deadline|stop starting conversations/iu],
  ["zh-CN", /截止时间|不再开新会话/u],
])("has no deadline row in %s even for a snapshot that still carries one, and never writes a deadline", async (locale, deadlineText) => {
  const snapshot = createDemoSnapshot(locale);
  snapshot.settings.deadline = "20:00";
  const { backend, invoke, root } = await setup("settings", snapshot, locale);
  expect(root.querySelector('[data-focus="deadline"], [data-focus="clear-deadline"], input[type="time"]')).toBeNull();
  expect(root.querySelector(".rb-settings")?.textContent).not.toMatch(deadlineText);

  control("graceMs:inc").click();
  await untilIdle();
  control("relayChildren").click();
  await untilIdle();
  const keepAwake = control<HTMLSelectElement>("keep-awake");
  keepAwake.value = "off";
  keepAwake.dispatchEvent(new Event("change", { bubbles: true }));
  await untilIdle();

  const patches = invoke.mock.calls.filter(([method]) => method === "settings.update")
    .map(([, params]) => (params as RpcParams["settings.update"]).patch);
  expect(patches).toHaveLength(3);
  for (const patch of patches) expect(patch).not.toHaveProperty("deadline");
  expect(backend.snapshot.settings.keepAwake).toBe("off");
  expect(root.querySelector(".rb-notice")?.textContent ?? "").toBe("");
});

it("shows chain origins and next steps and changes a conversation override and exclusion with revisions", async () => {
  const snapshot = createDemoSnapshot();
  snapshot.watching.threads[0]!.next = { kind: "step", harnessId: "claude-code" };
  const { backend, invoke, root } = await setup("settings", snapshot);
  const watched = root.querySelector(".rb-stats")?.closest("section")?.textContent;
  expect(watched).toContain("Default chain (By agent)");
  expect(watched).toContain("Quick review (Conversation override)");
  expect(watched).toContain("Default chain (Default)");
  expect(watched).toContain("Claude Code · Lark Mid");
  expect(root.querySelector(".rb-watch-next b")?.textContent).toBe("Claude Code · Lark Mid");
  expect(watched).toContain("Wait until");
  const first = snapshot.watching.threads[0]!;
  const select = control<HTMLSelectElement>(`watch-chain:${first.threadId}`);
  select.value = snapshot.chains[1]!.id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("threads.setChain", {
    threadId: first.threadId, chainId: select.value, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(backend.snapshot.watching.threads[0]?.chainSource).toBe("thread");
  const menu = `watch-menu:${first.threadId}`;
  const item = `watch-exclude:${first.threadId}`;
  control(menu).click();
  expect(control(item).textContent).toBe("Don't relay this conversation");
  control(item).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("threads.exclude", {
    threadId: first.threadId, excluded: true, expectSettingsRevision: snapshot.settingsRevision + 1,
  });
  expect(backend.snapshot.watching.threads[0]?.excluded).toBe(true);
  expect(control(menu).closest(".rb-watch")?.classList.contains("rb-watch-excluded")).toBe(true);
  control(menu).click();
  expect(control(item).textContent).toBe("Relay again");
  control(item).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("threads.exclude", {
    threadId: first.threadId, excluded: false, expectSettingsRevision: snapshot.settingsRevision + 2,
  });
  expect(control(menu).closest(".rb-watch")?.classList.contains("rb-watch-excluded")).toBe(false);
});

const MINUTE = 60_000;

function watchRows(): HTMLElement[] {
  return Array.from(page.root.querySelectorAll<HTMLElement>(".rb-watch"));
}

function watchTitles(): (string | null)[] {
  return watchRows().map((row) => row.querySelector(".rb-label")?.textContent ?? null);
}

function watchRow(title: string): HTMLElement {
  const row = watchRows().find((entry) => entry.querySelector(".rb-label")?.textContent === title);
  expect(row, title).toBeDefined();
  return row!;
}

it.each([
  ["en", "Recent conversations", "Not relayed", "Running"],
  ["zh-CN", "最近的对话", "不接力", "运行中"],
])("lists running, idle and not-relayed conversations in %s, running first, with a dot on running ones only", async (locale, heading, tag, running) => {
  const snapshot = createDemoSnapshot(locale);
  const [one, two, three, idle, off] = snapshot.watching.threads;
  const recentIdle: WatchedThread = {
    ...idle!, threadId: "demo-draft-2", title: `${idle!.title} 2`, lastActiveAt: idle!.lastActiveAt! + 30 * MINUTE,
  };
  // Scramble the rows. The page keeps running conversations first and orders the rest by last activity.
  snapshot.watching.threads = [off!, idle!, one!, recentIdle, two!, three!];
  await setup("settings", snapshot, locale);

  expect(page.find(".rb-list-h").textContent).toBe(heading);
  expect(watchTitles()).toEqual([one, two, three, recentIdle, idle, off].map((thread) => thread!.title));
  for (const thread of [one, two, three]) {
    expect(watchRow(thread!.title).querySelector('.rb-dot.ok[role="img"]')?.getAttribute("aria-label")).toBe(running);
  }
  for (const thread of [recentIdle, idle, off]) expect(watchRow(thread!.title).querySelector(".rb-dot")).toBeNull();
  const dimmed = watchRows().filter((row) => row.classList.contains("rb-watch-excluded"));
  expect(dimmed.map((row) => row.querySelector(".rb-label")?.textContent)).toEqual([off!.title]);
  expect(watchRows().flatMap((row) => Array.from(row.querySelectorAll(".rb-chip"), (chip) => chip.textContent))).toEqual([tag]);
  expect(watchRow(off!.title).querySelector(".rb-chip")?.textContent).toBe(tag);
});

it("aligns the second line of idle rows with the rows that show a dot, and leaves no gap when no row has one", async () => {
  const snapshot = createDemoSnapshot();
  await setup("settings", snapshot);
  for (const row of watchRows()) {
    const hasDot = row.querySelector(".rb-dot") !== null;
    expect(row.querySelector(".rb-watch-gap") !== null, row.textContent ?? "").toBe(!hasDot);
  }
  page.close();

  for (const thread of snapshot.watching.threads) thread.running = false;
  await setup("settings", snapshot);
  expect(watchRows()).toHaveLength(snapshot.watching.threads.length);
  for (const row of watchRows()) {
    expect(row.querySelector(".rb-dot")).toBeNull();
    expect(row.querySelector(".rb-watch-gap")).toBeNull();
  }
});

it("keeps an idle conversation listed when it is set to not relay, dims it with a tag, and undims it when relay resumes", async () => {
  const snapshot = createDemoSnapshot();
  const { invoke } = await setup("settings", snapshot);
  const idle = snapshot.watching.threads.find(({ threadId }) => threadId === "demo-draft")!;
  const menu = `watch-menu:${idle.threadId}`;
  const item = `watch-exclude:${idle.threadId}`;
  const row = () => control(menu).closest<HTMLElement>(".rb-watch")!;
  const listed = watchTitles();
  expect(row().classList.contains("rb-watch-excluded")).toBe(false);
  expect(row().querySelector(".rb-chip")).toBeNull();

  control(menu).click();
  expect(control(item).textContent).toBe("Don't relay this conversation");
  control(item).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("threads.exclude", {
    threadId: idle.threadId, excluded: true, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(watchTitles()).toEqual(listed);
  expect(row().classList.contains("rb-watch-excluded")).toBe(true);
  expect(row().querySelector(".rb-chip")?.textContent).toBe("Not relayed");
  expect(row().querySelector(".rb-dot")).toBeNull();

  control(menu).click();
  expect(control(item).textContent).toBe("Relay again");
  control(item).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("threads.exclude", {
    threadId: idle.threadId, excluded: false, expectSettingsRevision: snapshot.settingsRevision + 1,
  });
  expect(watchTitles()).toEqual(listed);
  expect(row().classList.contains("rb-watch-excluded")).toBe(false);
  expect(row().querySelector(".rb-chip")).toBeNull();
});

it("restores relay for a conversation that is already listed as not relayed", async () => {
  const snapshot = createDemoSnapshot("zh-CN");
  const { invoke } = await setup("settings", snapshot, "zh-CN");
  const off = snapshot.watching.threads.find(({ excluded }) => excluded)!;
  const menu = `watch-menu:${off.threadId}`;
  const item = `watch-exclude:${off.threadId}`;
  const row = () => control(menu).closest<HTMLElement>(".rb-watch")!;
  expect(row().querySelector(".rb-chip")?.textContent).toBe("不接力");
  control(menu).click();
  expect(control(item).textContent).toBe("恢复接力");
  control(item).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("threads.exclude", {
    threadId: off.threadId, excluded: false, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(row().classList.contains("rb-watch-excluded")).toBe(false);
  expect(row().querySelector(".rb-chip")).toBeNull();
});

it("treats a conversation without the running flag as running, as a backend older than the page would send it", async () => {
  const snapshot = createDemoSnapshot();
  for (const thread of snapshot.watching.threads) {
    // The core type requires the flag, so it is removed without the type checker.
    delete (thread as Partial<WatchedThread>).running;
    delete thread.lastActiveAt;
  }
  const { root } = await setup("settings", snapshot);
  expect(watchTitles()).toEqual(snapshot.watching.threads.map(({ title }) => title));
  for (const row of watchRows()) expect(row.querySelector('.rb-dot.ok[role="img"]')).not.toBeNull();
  expect(root.querySelector(".rb-notice")?.textContent ?? "").toBe("");
});

it.each([
  ["en", "Untitled conversation", "Default chain (Default)"],
  ["zh-CN", "未命名的对话", "默认链 (默认)"],
])("lists a conversation known only from the exclusion list without a blank title or a leading separator in %s", async (locale, untitled, meta) => {
  const snapshot = createDemoSnapshot(locale);
  const { lastActiveAt: _unknown, ...known } = snapshot.watching.threads.at(-1)!;
  snapshot.watching.threads = [...snapshot.watching.threads, { ...known, threadId: "demo-unseen", title: "", harnessId: "", excluded: true }];
  await setup("settings", snapshot, locale);
  const row = watchRows().at(-1)!;
  expect(row.querySelector(".rb-label")?.textContent).toBe(untitled);
  expect(row.querySelector(".rb-watch-meta")?.textContent).toBe(meta);
  expect(row.querySelector(".rb-chip")).not.toBeNull();
});

// W11 (§13): the backend now reads such a conversation once and fills in its title, agent and folder. The page needs no
// change: the title is the label, the agent's name leads the meta line, and the row still has no activity time.
it.each([
  ["en", "Old finished task", "Codex · Default chain (Default)"],
  ["zh-CN", "已结束的旧任务", "Codex · 默认链 (默认)"],
])("lists a conversation known only from the exclusion list with the title and agent the backend read for it in %s", async (locale, title, meta) => {
  const snapshot = createDemoSnapshot(locale);
  const { lastActiveAt: _unknown, ...known } = snapshot.watching.threads.at(-1)!;
  snapshot.watching.threads = [
    ...snapshot.watching.threads,
    { ...known, threadId: "demo-read", title, harnessId: "codex", cwd: "~/example/old-task", excluded: true },
  ];
  await setup("settings", snapshot, locale);
  const row = watchRows().at(-1)!;
  expect(row.querySelector(".rb-label")?.textContent).toBe(title);
  expect(row.querySelector(".rb-watch-meta")?.textContent).toBe(meta);
  expect(row.querySelector(".rb-chip")).not.toBeNull();
});

it.each([
  ["en", "No conversations to show."],
  ["zh-CN", "目前没有对话。"],
])("shows the empty state in %s when there are no recent conversations", async (locale, empty) => {
  const snapshot = createDemoSnapshot(locale);
  snapshot.watching.threads = [];
  snapshot.watching.count = 0;
  const { root } = await setup("settings", snapshot, locale);
  expect(watchRows()).toHaveLength(0);
  expect(root.querySelector(".rb-empty")?.textContent).toBe(empty);
});

it("shows the running count in the monitoring cell and no truncation note when idle rows outnumber it", async () => {
  const snapshot = createDemoSnapshot();
  const { root } = await setup("settings", snapshot);
  const running = snapshot.watching.threads.filter((thread) => thread.running);
  expect(running.length).toBeLessThan(snapshot.watching.threads.length);
  expect(root.querySelector(".rb-stat .rb-v")?.textContent).toBe(String(snapshot.watching.count));
  expect(snapshot.watching.count).toBe(running.length);
  expect(watchRows()).toHaveLength(snapshot.watching.threads.length);
  expect(root.querySelector(".rb-card-f-note")).toBeNull();
});

it("shows watching.count in the monitoring cell and the header, not the number of listed rows: 9 rows, count 2", async () => {
  const snapshot = createDemoSnapshot();
  snapshot.settings.enabled = true;
  const [one, two, three, idle, off] = snapshot.watching.threads;
  const variant = (thread: WatchedThread, threadId: string, patch: Partial<WatchedThread> = {}): WatchedThread =>
    ({ ...thread, threadId, title: `${thread.title} ${threadId}`, ...patch });
  snapshot.watching.threads = [
    one!, two!, // two running conversations that relay: the only ones the backend counts
    variant(three!, "demo-running-off", { excluded: true }), // running, but set to not relay
    idle!, variant(idle!, "demo-idle-2"), variant(idle!, "demo-idle-3"), // idle
    off!, variant(off!, "demo-off-2"), variant(off!, "demo-off-3"), // idle and set to not relay
  ];
  snapshot.watching.count = 2;
  const { root } = await setup("settings", snapshot);

  expect(watchRows()).toHaveLength(9);
  expect(root.querySelector(".rb-stat .rb-v")?.textContent).toBe("2");
  expect(root.querySelector(".rb-status")?.textContent).toContain("Watching 2 conversations");
  expect(root.querySelector(".rb-card-f-note")).toBeNull();
});

it("clears only the selected quota pool using its version after confirmation", async () => {
  const snapshot = createDemoSnapshot();
  const { backend, invoke } = await setup("settings", snapshot);
  const pool = "weekend";
  const key = `clear-pool:${pool}`;
  expect(control(key).closest(".rb-row")?.textContent).toContain("Manual clear only");
  control(key).click();
  expect(invoke).not.toHaveBeenCalledWith("pools.clear", expect.anything());
  expect(control(key).textContent).toBe("Confirm clear");
  control(key).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("pools.clear", { pool, expectVersion: snapshot.pools[pool]!.version });
  expect(backend.snapshot.pools).toEqual({ codex: snapshot.pools.codex });
});

it.each([
  ["en", "Recovered", "Wait until", "Manual clear only", "2 failures", "Clear"],
  ["zh-CN", "已恢复", "等到", "只能手动清除", "2 次", "清除"],
])("writes a pool whose recovery time has passed as recovered in %s, in the same secondary style, and leaves the count and the clear button as they were", async (locale, recovered, waiting, manual, count, clear) => {
  const now = Date.parse("2026-12-03T16:40:00+08:00");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const snapshot = createDemoSnapshot(locale, now);
    snapshot.pools = {
      early: { version: 3, tries: 2, exhaustedAt: now - 3_600_000, retryAt: now - 60_000 },
      exact: { version: 4, tries: 1, exhaustedAt: now - 1_800_000, retryAt: now },
      later: { version: 5, tries: 1, exhaustedAt: now - 60_000, retryAt: now + 1 },
      manual: { version: 6, tries: 1, exhaustedAt: now - 7_200_000, retryAt: now - 3_600_000, noAutoRecovery: true },
    };
    await setup("settings", snapshot, locale);
    const row = (pool: string) => control(`clear-pool:${pool}`).closest<HTMLElement>(".rb-row")!;
    const recovery = (pool: string) => row(pool).querySelector<HTMLElement>(".rb-row-main .rb-desc")!;
    expect(recovery("early").textContent).toBe(recovered);
    // The pool is usable again from the instant its time has come (design §6.4), and not a millisecond before.
    expect(recovery("exact").textContent).toBe(recovered);
    expect(recovery("later").textContent).toContain(waiting);
    expect(recovery("later").textContent).not.toContain(recovered);
    expect(recovery("early").textContent).not.toContain(waiting);
    // A pool that only a person can clear is not recovered, whatever its time says.
    expect(recovery("manual").textContent).toBe(manual);
    // Same element and class as the text it replaces, so the same secondary color. The count and the button stay.
    expect(recovery("early").className).toBe(recovery("later").className);
    expect(recovery("early").children).toHaveLength(0);
    expect(row("early").querySelector(".rb-num")?.textContent).toBe(count);
    expect(control("clear-pool:early").textContent).toBe(clear);
  } finally {
    clock.mockRestore();
  }
});

it("clears a recovered pool after two clicks, with the pool's version", async () => {
  const snapshot = createDemoSnapshot();
  snapshot.pools = { done: { version: 11, tries: 1, exhaustedAt: Date.now() - 3_600_000, retryAt: Date.now() - 60_000 } };
  const { backend, invoke } = await setup("settings", snapshot);
  const key = "clear-pool:done";
  expect(control(key).closest(".rb-row")?.textContent).toContain("Recovered");
  control(key).click();
  expect(invoke).not.toHaveBeenCalledWith("pools.clear", expect.anything());
  expect(control(key).textContent).toBe("Confirm clear");
  control(key).click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("pools.clear", { pool: "done", expectVersion: 11 });
  expect(backend.snapshot.pools).toEqual({});
});

it("keeps the relay-children switch consistent with the backend across an INVALID reply and a versioned write", async () => {
  const snapshot = createDemoSnapshot();
  const { invoke, find } = await setup("settings", snapshot);
  const toggle = () => find<HTMLButtonElement>('[role="switch"][data-focus="relayChildren"]');
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  invoke.mockResolvedValueOnce({ error: { code: "INVALID", message: "Invalid setting" } });
  toggle().click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { relayChildren: false }, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(find(".rb-notice").textContent).toBe("Invalid setting");
  expect(toggle().getAttribute("aria-checked")).toBe("true");

  toggle().click();
  await untilIdle();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  toggle().click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { relayChildren: true }, expectSettingsRevision: snapshot.settingsRevision + 1,
  });
});

it("reads the W8 default and round-trips relayChildren through the real settings RPC across restart", async () => {
  const backend = await fixture();
  const openSettings = async () => {
    await backend.launch();
    page = mountPage({ invoke: backend.rpc, locale: "zh-CN" });
    page.tab("settings");
    await settle();
  };
  const toggle = () => control("relayChildren");
  try {
    await backend.ctx.writeSettings({});
    await openSettings();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    toggle().click();
    await untilIdle();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect((await backend.ctx.readSettings()).relayChildren).toBe(false);

    page.close();
    await openSettings();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    toggle().click();
    await untilIdle();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect((await backend.ctx.readSettings()).relayChildren).toBe(true);
    expect((await backend.ok("state.get")).settings.relayChildren).toBe(true);
  } finally {
    page?.close();
    await backend.cleanup();
  }
});

it("preserves millisecond precision for direct grace entry and step buttons and rejects out-of-range handoffs", async () => {
  const snapshot = createDemoSnapshot();
  const { backend, invoke } = await setup("settings", snapshot);
  const input = control<HTMLInputElement>("graceMs");
  input.value = "42.125";
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await untilIdle();
  expect(backend.snapshot.settings.graceMs).toBe(42125);
  control("graceMs:inc").click();
  await untilIdle();
  expect(backend.snapshot.settings.graceMs).toBe(43125);

  const hops = control<HTMLInputElement>("maxHops");
  hops.value = String(Number(hops.max) + 1);
  invoke.mockClear();
  hops.dispatchEvent(new Event("change", { bubbles: true }));
  expect(hops.value).toBe(String(snapshot.settings.maxHops));
  expect(invoke).not.toHaveBeenCalled();
  expect(page.find(".rb-notice").textContent).toContain("Max handoffs");
});

it("abbreviates excluded folders and edits them without changing the paths sent for storage", async () => {
  const snapshot = createDemoSnapshot();
  const exampleHome = ["", "Users", "sample"].join("/");
  const folder = exampleHome + "/Library/Notes";
  snapshot.settings.excludeFolders = [folder, "/srv/data/Survey"];
  const { root, invoke } = await setup("settings", snapshot);
  const excluded = () => control("show-folder-form").closest("section")!;
  expect(excluded().textContent).toContain("Notes");
  expect(excluded().textContent).toContain("~/Library/Notes");
  expect(excluded().outerHTML).not.toContain(exampleHome);
  expect(excluded().textContent).toContain("Survey");
  expect(excluded().textContent).not.toContain("/srv/data/Survey");
  expect(excluded().querySelector('[title="/srv/data/Survey"]')).not.toBeNull();
  expect(root.querySelector('[data-focus="excluded-folder"]')).toBeNull();

  control("show-folder-form").click();
  expect(document.activeElement).toBe(control("excluded-folder"));
  control("cancel-folder").click();
  expect(document.activeElement).toBe(control("show-folder-form"));
  expect(invoke).not.toHaveBeenCalledWith("settings.update", expect.anything());

  control("show-folder-form").click();
  const input = control<HTMLInputElement>("excluded-folder");
  const other = "/tmp/second-folder";
  input.value = other;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.form!.requestSubmit();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { excludeFolders: [folder, "/srv/data/Survey", other] }, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(root.querySelector('[data-focus="excluded-folder"]')).toBeNull();
  control("remove-folder:0").click();
  await untilIdle();
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { excludeFolders: ["/srv/data/Survey", other] }, expectSettingsRevision: snapshot.settingsRevision + 1,
  });
});

it("supports keyboard color selection and updates the card surface when frosted glass is toggled", async () => {
  const snapshot = createDemoSnapshot();
  const { root, find } = await setup("settings", snapshot);
  expect(find('[role="radiogroup"]').querySelectorAll('[role="radio"]')).toHaveLength(4);
  const cyan = control("accent:cyan");
  cyan.focus();
  cyan.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await untilIdle();
  expect(control("accent:blue").getAttribute("aria-checked")).toBe("true");
  expect(control("accent:blue").tabIndex).toBe(0);

  const shell = find(".relay-baton-page");
  const surface = () => getComputedStyle(shell).getPropertyValue("--rb-surface").trim();
  const solid = surface();
  expect(solid).toContain("--cx-page-surface");
  const glass = () => find('[role="switch"][data-focus="glass"]');
  expect(glass().getAttribute("aria-checked")).toBe("false");
  glass().dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
  await untilIdle();
  expect(glass().getAttribute("aria-checked")).toBe("true");
  expect(surface()).not.toBe(solid);
  expect(surface()).toContain("rgba");
  expect(root.querySelector("style")?.textContent).toMatch(/\.rb-card\s*\{[^}]*background:\s*var\(--rb-surface\)/u);
  glass().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await untilIdle();
  expect(surface()).toBe(solid);
});

// The group members setting (design §6.12, ui-v2 §7).
const groupMembersSelect = () => control<HTMLSelectElement>("groupMembers");
const storedGroupMembers = (settings: Settings) => settings.groupMembers;

async function chooseGroupMembers(value: string) {
  const select = groupMembersSelect();
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await untilIdle();
}

it.each([
  ["en", "Relay behavior", "Group members", ["Take over and tell the group", "Only remind me"],
    "When a member runs out of quota, another agent takes its seat and the group gets a notice.",
    "The name and role stay the same. Needs codexhost 0.34.0 or later; otherwise you are only reminded."],
  ["zh-CN", "接力行为", "群聊成员", ["接替并在群里说一声", "只提醒我"],
    "成员额度用完时，换一个智能体坐它的位置，名字和角色不变，并在群里说一声",
    "需要 codexhost 0.34.0 或更新的版本，否则只提醒。"],
])("puts the group members row last in the relay behavior card in %s, set to take over by default, with the version requirement as the hover text of the description and of the select", async (locale, card, label, options, description, hover) => {
  await setup("settings", createDemoSnapshot(locale), locale);
  const row = groupMembersSelect().closest(".rb-row")!;
  const section = row.closest("section")!;
  const rows = Array.from(section.children).filter((child) => child.classList.contains("rb-row"));
  expect(section.getAttribute("aria-label")).toBe(card);
  expect(rows.at(-1)).toBe(row);
  expect(rows.at(-2)!.querySelector('[data-focus="relayChildren"]')).not.toBeNull();
  expect(row.querySelector(".rb-label")?.textContent).toBe(label);
  // The description is the one short line the other rows have. What does not fit on it is the hover text.
  const text = row.querySelector(".rb-desc")!;
  expect(text.textContent).toBe(description);
  expect(text.getAttribute("title")).toBe(hover);
  expect(text.textContent).not.toContain("0.34.0");
  expect(section.querySelectorAll(".rb-desc[title]")).toHaveLength(1);
  // The select carries the same text, so that a screen reader gives it as the control's description. No other select does.
  expect(groupMembersSelect().getAttribute("title")).toBe(hover);
  expect(section.querySelectorAll("select[title]")).toHaveLength(1);
  expect(groupMembersSelect().getAttribute("aria-label")).toBe(label);
  expect(Array.from(groupMembersSelect().options, (option) => [option.value, option.textContent])).toEqual([
    ["relay", options[0]], ["remind", options[1]],
  ]);
  expect(groupMembersSelect().value).toBe("relay");
});

it("writes groupMembers, and only that key, with the settings revision, and shows what the backend stored", async () => {
  const snapshot = createDemoSnapshot();
  const { backend, invoke } = await setup("settings", snapshot);
  await chooseGroupMembers("remind");
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { groupMembers: "remind" }, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(storedGroupMembers(backend.snapshot.settings)).toBe("remind");
  expect(groupMembersSelect().value).toBe("remind");

  await chooseGroupMembers("relay");
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { groupMembers: "relay" }, expectSettingsRevision: snapshot.settingsRevision + 1,
  });
  expect(storedGroupMembers(backend.snapshot.settings)).toBe("relay");
  expect(groupMembersSelect().value).toBe("relay");
  expect(backend.snapshot.settings.relayChildren).toBe(true);
});

it("puts the group members choice back and shows the backend's message when the write is refused", async () => {
  const snapshot = createDemoSnapshot();
  const { backend, invoke, find } = await setup("settings", snapshot);
  invoke.mockResolvedValueOnce({ error: { code: "INVALID", message: "Invalid setting" } });
  await chooseGroupMembers("remind");
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { groupMembers: "remind" }, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(find(".rb-notice").textContent).toBe("Invalid setting");
  expect(groupMembersSelect().value).toBe("relay");
  expect(storedGroupMembers(backend.snapshot.settings)).toBe("relay");
});

it.each([
  ["en", "Take over and tell the group"],
  ["zh-CN", "接替并在群里说一声"],
])("shows %s's take-over choice for a backend that sends no groupMembers, without an error, and the first change writes the key", async (locale, shown) => {
  const snapshot = createDemoSnapshot(locale);
  // The core type requires the key, so it is removed without the type checker, as a backend older than the page would send it.
  delete (snapshot.settings as Partial<Settings>).groupMembers;
  const { backend, invoke, root } = await setup("settings", snapshot, locale);
  expect(groupMembersSelect().value).toBe("relay");
  expect(groupMembersSelect().selectedOptions[0]?.textContent).toBe(shown);
  expect(root.querySelector(".rb-notice")?.textContent ?? "").toBe("");
  expect(storedGroupMembers(backend.snapshot.settings)).toBeUndefined();

  await chooseGroupMembers("remind");
  expect(invoke).toHaveBeenCalledWith("settings.update", {
    patch: { groupMembers: "remind" }, expectSettingsRevision: snapshot.settingsRevision,
  });
  expect(storedGroupMembers(backend.snapshot.settings)).toBe("remind");
});

it("reads the default and round-trips groupMembers through the real settings RPC across restart", async () => {
  const backend = await fixture();
  const openSettings = async () => {
    await backend.launch();
    page = mountPage({ invoke: backend.rpc, locale: "zh-CN" });
    page.tab("settings");
    await settle();
  };
  try {
    await backend.ctx.writeSettings({});
    await openSettings();
    expect(groupMembersSelect().value).toBe("relay");
    await chooseGroupMembers("remind");
    expect(groupMembersSelect().value).toBe("remind");
    expect((await backend.ctx.readSettings()).groupMembers).toBe("remind");

    page.close();
    await openSettings();
    expect(groupMembersSelect().value).toBe("remind");
    await chooseGroupMembers("relay");
    expect(groupMembersSelect().value).toBe("relay");
    expect((await backend.ctx.readSettings()).groupMembers).toBe("relay");
    expect((await backend.ok("state.get")).settings.groupMembers).toBe("relay");
  } finally {
    page?.close();
    await backend.cleanup();
  }
});
