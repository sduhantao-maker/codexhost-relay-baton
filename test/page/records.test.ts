// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { RUN_NOTE_MESSAGES } from "../../src/core/machine.js";
import type { Incident } from "../../src/core/model.js";
import type { OpenThreadDetail, RunSummary, StateSnapshot } from "../../src/core/rpc.js";
import { OPEN_THREAD_EVENT } from "../../src/core/rpc.js";
import { icon } from "../../src/page/icons.js";
import { noteLabels } from "../../src/page/records.js";
import { advanceUntil, MEMBER, memberFixture } from "../integration/g2-fixture.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage>;

async function recordFor(patch: Partial<RunSummary>) {
  const snapshot = createDemoSnapshot();
  const run = { ...snapshot.runs[0]!, chainId: "default", ...patch };
  snapshot.runs = [run];
  page = mountPage({ snapshot });
  page.tab("records");
  await settle();
  page.root.querySelector<HTMLButtonElement>('[data-record="run"] button[aria-expanded="false"]')?.click();
  return { run, record: page.find('[data-record="run"]') };
}

afterEach(() => page?.close());

it("opens held, needs-review and active records by default and preserves a reader's choice", async () => {
  const snapshot = createDemoSnapshot();
  const base = snapshot.runs[0]!;
  const states = [
    ["done", true], ["needsUser", false], ["running", false], ["grace", false],
    ["done", false], ["stopped", false],
  ] as const;
  snapshot.runs = states.map(([state, hold], i) => ({ ...base, id: `example-${i}`, state, hold, sendRevoked: false }));
  page = mountPage({ snapshot });
  page.tab("records");
  await settle();
  const expanded = () => Array.from(page.root.querySelectorAll('[data-record="run"] button[aria-expanded]'),
    button => button.getAttribute("aria-expanded"));
  expect(expanded()).toEqual(["true", "true", "true", "true", "false", "false"]);
  page.find('[data-run-id="example-0"] button[aria-expanded]').click();
  page.find('[data-run-id="example-4"] button[aria-expanded]').click();
  page.setLocale("zh-CN");
  expect(expanded()).toEqual(["false", "true", "true", "true", "true", "false"]);
  expect(page.find('[data-run-id="example-0"]').querySelector('[data-focus^="release:"]')).toBeNull();
  expect(page.find('[data-run-id="example-1"]').querySelector(".rb-callout")).not.toBeNull();
  expect(page.find('[data-run-id="example-1"]').querySelector('[data-focus^="release:"]')).toBeNull();
});

it("filters the mixed feed, counts all records and groups them by local calendar day", async () => {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
  const earlier = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 8, 12);
  const snapshot = createDemoSnapshot("zh-CN", now.valueOf());
  const [one, two] = snapshot.runs;
  snapshot.runs = [{ ...one!, stateSince: yesterday.valueOf() }, { ...two!, stateSince: earlier.valueOf() }];
  snapshot.incidents[0]!.at = now.valueOf();
  page = mountPage({ snapshot, locale: "zh-CN" });
  page.tab("records");
  await settle();
  const days = () => Array.from(page.root.querySelectorAll(".rb-day"), el => el.textContent);
  const controls = () => Array.from(page.find('[role="group"][aria-label="筛选记录"]').querySelectorAll("button"));
  expect(controls().map(b => b.textContent)).toEqual(["全部3", "接力2", "没有接力1"]);
  expect(days()).toEqual(["今天", "昨天", expect.stringContaining(`${earlier.getMonth() + 1}月${earlier.getDate()}日`)]);
  controls()[1]!.click();
  expect(controls()[1]?.getAttribute("aria-pressed")).toBe("true");
  expect(days()).toHaveLength(2);
  expect(page.root.querySelector('[data-record="incident"]')).toBeNull();
  controls()[2]!.click();
  expect(days()).toEqual(["今天"]);
  expect(page.root.querySelector('[data-record="run"]')).toBeNull();
  expect(page.find('[data-record="incident"]').querySelector('[aria-expanded]')).toBeNull();
  controls()[0]!.click();
  expect(page.root.querySelectorAll("[data-record]")).toHaveLength(3);
});

it("shows only the folder name in a run summary and abbreviates the home in its tooltip", async () => {
  const cwd = ["", "home", "example", "projects", "atlas"].join("/");
  const { record } = await recordFor({
    cwd, originThreadId: "sample-origin", hold: false, state: "running", sendRevoked: false,
    batons: [
      { threadId: "sample-origin", harnessId: "claude-code", startedAt: 1000 },
      { threadId: "sample-next", harnessId: "codex", modelId: "cedar-lite", startedAt: 2000 },
    ],
  });
  const summary = record.querySelector(".rb-rec-h .rb-meta")!;
  expect(summary.textContent).toMatch(/Claude Code.*Codex.*Cedar Lite.*1 handoff.*Default chain.*atlas/u);
  expect(summary.textContent).not.toContain("/");
  expect(summary.querySelector('[title="~/projects/atlas"]')?.textContent).toBe("atlas");
  expect(record.textContent).not.toContain("sample-origin");
  expect(record.textContent).not.toContain("sample-next");
});

it("matches the state machine's English reason table exactly and localizes completion", async () => {
  const englishByCode = Object.fromEntries(Object.entries(noteLabels).map(([code, [, english]]) => [code, english]));
  expect(englishByCode).toStrictEqual(RUN_NOTE_MESSAGES);

  const { record } = await recordFor({ state: "done", noteCode: "completed", hold: false, sendRevoked: false });
  expect(record.querySelector(".rb-run-reason")?.textContent).toBe("Relay completed.");
  page.setLocale("zh-CN");
  expect(page.find(".rb-run-reason").textContent).toBe("接力已完成");
});

it.each([
  ["emptySession", "emptySession", "The new conversation exists, but no task was seen.", "新会话已建，但没有看到任务"],
  ["confirmationUnclear", "accepted", "The new conversation exists, but task delivery could not be confirmed.", "新会话已建，但确认不了它收到了任务"],
] as const)("localizes %s and opens the unconfirmed conversation from its reason", async (noteCode, outcome, en, zh) => {
  const { record, run } = await recordFor({
    noteCode,
    note: "Raw fallback text",
    attempts: [
      { n: 3, harnessId: "codex", outcome, threadId: "demo-unconfirmed" },
      { n: 1, harnessId: "codex", outcome: "accepted", threadId: "demo-earlier" },
      { n: 2, harnessId: "codex", outcome: "rejected" },
    ],
  });
  expect(record.textContent).toContain(en);
  expect(record.textContent).not.toContain("Raw fallback text");
  page.setLocale("zh-CN");
  const reason = page.find(".rb-run-reason");
  expect(reason.textContent).toContain(zh);
  const button = page.find<HTMLButtonElement>(`[data-focus="attempt:${run.id}:3"]`);
  expect(reason.closest("li")?.lastElementChild).toBe(button);
  expect(reason.closest("ol")?.lastElementChild).toBe(reason.closest("li"));
  expect(button.textContent).toBe("打开会话");

  const opened: string[] = [];
  window.addEventListener(OPEN_THREAD_EVENT, (event) => {
    const { detail } = event as CustomEvent<OpenThreadDetail>;
    detail.handled = true;
    opened.push(detail.threadId);
  }, { once: true });
  button.click();
  expect(opened).toEqual(["demo-unconfirmed"]);
});

it("uses a known reason without stored prose and preserves prose for an unknown reason", async () => {
  const { record } = await recordFor({ noteCode: "constructor", note: "An earlier diagnostic" });
  expect(record.querySelector(".rb-run-reason")?.textContent).toBe("An earlier diagnostic");
  page.close();

  const snapshot = createDemoSnapshot();
  const run = snapshot.runs[0]!;
  delete run.note;
  run.noteCode = "deadlineReached";
  page = mountPage({ snapshot, locale: "zh-CN" });
  page.tab("records");
  await settle();
  expect(page.find(".rb-run-reason").textContent).toBe("到了截止时间");
});

it.each([
  ["default", "Default chain", "默认链"],
  ["demo-custom", "Untitled chain", "未命名的链"],
] as const)("localizes a blank chain name for the historical chain ID %s", async (chainId, en, zh) => {
  const { record } = await recordFor({ chainName: "", chainId });
  expect(record.textContent).toContain(en);
  page.setLocale("zh-CN");
  expect(page.find('[data-record="run"]').textContent).toContain(zh);
});

it("interleaves sent attempts by time and preserves attempts without a send time", async () => {
  const originThreadId = "demo-origin";
  const { record, run } = await recordFor({
    originThreadId,
    batons: [
      { threadId: originThreadId, harnessId: "codex", startedAt: 1000, endedAt: 2000, outcome: "quota" },
      { threadId: "demo-replacement", harnessId: "codex", startedAt: 4000 },
    ],
    attempts: [
      { n: 4, harnessId: "codex", sentAt: 3500, outcome: "accepted", threadId: "demo-replacement" },
      { n: 1, harnessId: "codex", outcome: "notSent" },
      { n: 3, harnessId: "codex", sentAt: 2500, outcome: "rejected", errorCode: "UNAVAILABLE" },
    ],
  });
  const timeline = record.querySelector('ol[aria-label="Relay timeline"]')!;
  expect(Array.from(timeline.querySelectorAll("time"), (time) => Date.parse(time.dateTime))).toEqual([1000, 2000, 2500, 3500, 4000, run.stateSince]);
  expect(timeline.textContent).toContain("Start attempt #3");
  expect(timeline.textContent).toContain("UNAVAILABLE");
  expect(timeline.textContent).not.toContain("Unsent");
  expect(record.querySelector(".rb-attempt-list")?.textContent).toContain("Unsent");
});

it("orders start attempts before handoff when they share the same millisecond", async () => {
  const originThreadId = "demo-origin";
  const { record } = await recordFor({
    originThreadId,
    state: "done",
    noteCode: "completed",
    hold: false,
    sendRevoked: false,
    batons: [
      { threadId: originThreadId, harnessId: "codex", startedAt: 1000, endedAt: 1000, outcome: "quota", failureRule: "simulated" },
      { threadId: "demo-replacement", harnessId: "claude-code", modelId: "lark-mid", startedAt: 2000, endedAt: 3000, outcome: "completed" },
    ],
    attempts: [
      { n: 1, harnessId: "claude-code", modelId: "lark-mid", sentAt: 2000, outcome: "accepted", threadId: "demo-replacement" },
    ],
  });
  const enItems = Array.from(record.querySelectorAll('ol[aria-label="Relay timeline"] > li'), (item) => item.textContent ?? "");
  expect(enItems).toHaveLength(6);
  expect(enItems[0]).toContain("Origin");
  expect(enItems[1]).toContain("Quota exhausted");
  expect(enItems[1]).toContain("Simulated quota failure");
  expect(enItems[2]).toContain("Start attempt #1");
  expect(enItems[3]).toContain("Handoff");
  expect(enItems[4]).toContain("Completed");
  expect(enItems[5]).toContain("Relay completed.");

  page.setLocale("zh-CN");
  const zhItems = Array.from(page.find('[data-record="run"]').querySelectorAll('ol[aria-label="接力时间线"] > li'), (item) => item.textContent ?? "");
  expect(zhItems).toHaveLength(6);
  expect(zhItems[0]).toContain("起跑者");
  expect(zhItems[1]).toContain("额度用尽");
  expect(zhItems[1]).toContain("模拟的额度失败");
  expect(zhItems[2]).toContain("起跑尝试 #1");
  expect(zhItems[3]).toContain("接手");
  expect(zhItems[4]).toContain("已完成");
  expect(zhItems[5]).toContain("接力已完成");
});

it("keeps causal order across multiple same-millisecond attempts and handoffs", async () => {
  const originThreadId = "demo-origin";
  const { record } = await recordFor({
    originThreadId,
    state: "done",
    noteCode: "completed",
    hold: false,
    sendRevoked: false,
    batons: [
      { threadId: originThreadId, harnessId: "codex", startedAt: 1000, endedAt: 1000, outcome: "quota" },
      { threadId: "hop-1", harnessId: "claude-code", startedAt: 2000, endedAt: 3000, outcome: "quota" },
      { threadId: "hop-2", harnessId: "pi", startedAt: 3000, endedAt: 3000, outcome: "completed" },
    ],
    attempts: [
      { n: 2, harnessId: "claude-code", sentAt: 2000, outcome: "accepted", threadId: "hop-1" },
      { n: 1, harnessId: "pi", sentAt: 2000, outcome: "rejected" },
      { n: 3, harnessId: "pi", sentAt: 3000, outcome: "accepted", threadId: "hop-2" },
    ],
  });
  const items = Array.from(record.querySelectorAll('ol[aria-label="Relay timeline"] > li'), (item) => item.textContent ?? "");
  expect(items).toHaveLength(10);
  expect(items[0]).toContain("Origin");
  expect(items[1]).toContain("Quota exhausted");
  expect(items[2]).toContain("Start attempt #1");
  expect(items[3]).toContain("Start attempt #2");
  expect(items[4]).toContain("Handoff · Claude Code");
  expect(items[5]).toContain("Quota exhausted");
  expect(items[6]).toContain("Start attempt #3");
  expect(items[7]).toContain("Handoff · pi");
  expect(items[8]).toContain("Completed");
  expect(items[9]).toContain("Relay completed.");
});

it("orders each instantaneous handoff between its own attempt and the next attempt", async () => {
  const { record } = await recordFor({
    originThreadId: "example-origin", state: "done", stateSince: 3000, noteCode: "completed", hold: false, sendRevoked: false,
    batons: [
      { threadId: "example-origin", harnessId: "codex", startedAt: 1000, endedAt: 2000, outcome: "quota" },
      { threadId: "example-first", harnessId: "pi", startedAt: 2000, endedAt: 2000, outcome: "quota" },
      { threadId: "example-second", harnessId: "codex", startedAt: 2000, endedAt: 3000, outcome: "completed" },
    ],
    attempts: [
      { n: 1, harnessId: "pi", sentAt: 2000, outcome: "accepted", threadId: "example-first" },
      { n: 2, harnessId: "codex", sentAt: 2000, outcome: "accepted", threadId: "example-second" },
    ],
  });
  const rows = Array.from(record.querySelectorAll('ol[aria-label="Relay timeline"] > li'), li => li.textContent);
  expect(rows).toEqual([
    "Origin", "Quota exhausted", "Start attempt #1", "Handoff · pi", "Quota exhausted",
    "Start attempt #2", "Handoff · Codex", "Relay completed.",
  ].map(label => expect.stringContaining(label)));
});

it("shows bilingual rule descriptions and keeps the original codes in tooltips", async () => {
  const rules = [
    ["antigravity-quota", "Antigravity 回复额度用完（429）", "Antigravity reply: quota exhausted (429)"],
    ["codex-usage", "Codex 用量到上限", "Codex usage limit reached"],
    ["claude-usage", "Claude 用量到上限", "Claude usage limit reached"],
    ["claude-billing", "Claude 账单或余额问题", "Claude billing issue"],
    ["claude-rate", "请求太频繁", "Rate limited"],
    ["claude-cooling-down", "请求太频繁", "Rate limited"],
    ["external-log-rate", "请求太频繁", "Rate limited"],
    ["external-log-quota", "宿主日志：额度用完", "Host log: quota exhausted"],
    ["external-log-auth", "需要登录", "Sign-in required"],
    ["external-auth", "需要登录", "Sign-in required"],
    ["external-log-other", "宿主日志里的其他错误", "Other error in the host log"],
    ["codex-message", "Codex 报错，不是额度问题", "Codex error, not quota"],
    ["codex-no-message", "Codex 失败，没有说明", "Codex failed without a message"],
    ["antigravity-refused", "Antigravity 拒绝了这条提示", "Antigravity refused the prompt"],
    ["deepseek-invalid-outcome", "DeepSeek 返回了无效结果", "DeepSeek returned an invalid outcome"],
    ["not-failed", "这一轮没有失败", "The turn did not fail"],
    ["unrecognized", "原因不明", "Unrecognized"],
    ["simulated", "模拟的额度失败", "Simulated quota failure"],
    ["invalidMetadata", "会话信息不完整", "Incomplete conversation details"],
    ["parentsUnverified", "父子关系没查清", "Parent link not verified"],
    ["runCapacity", "同时进行的接力太多", "Too many relays at once"],
    ["quotaExhausted", "其他原因", "Other reason"],
  ] as const;
  const snapshot = createDemoSnapshot();
  const incident = snapshot.incidents[0]!;
  snapshot.incidents = rules.map(([rule], i) => ({ ...incident, id: `event-${i}`, rule }));
  snapshot.runs[0]!.batons[0]!.failureRule = "quotaExhausted";
  page = mountPage({ snapshot });
  page.tab("records");
  await settle();

  for (const locale of ["zh-CN", "en"]) {
    page.setLocale(locale);
    for (const [rule, zh, en] of rules) {
      const label = page.find(`[data-record="incident"] [title="${rule}"]`);
      expect(label.textContent).toBe(locale === "en" ? en : zh);
    }
    const fallback = page.find('.rb-tl [title="quotaExhausted"]');
    expect(fallback.textContent).toBe(locale === "en" ? "Other reason" : "其他原因");
    expect(page.find(".rb-records").textContent).not.toContain("quotaExhausted");
  }
});

it("localizes the simulated failure rule on both runs and incidents in Chinese and English", async () => {
  const snapshot = createDemoSnapshot("zh-CN");
  snapshot.runs = [{
    ...snapshot.runs[2]!,
    id: "demo-sim-run",
    batons: [{
      threadId: "demo-table",
      harnessId: "codex",
      startedAt: 1000,
      endedAt: 2000,
      outcome: "quota",
      failureRule: "simulated",
    }],
  }];
  snapshot.incidents = [{
    ...snapshot.incidents[0]!,
    id: "demo-sim-incident",
    rule: "simulated",
  }];
  page = mountPage({ snapshot, locale: "zh-CN" });
  page.tab("records");
  await settle();

  const runRecord = page.find('[data-run-id="demo-sim-run"]');
  const incidentRecord = page.find('[data-record="incident"]');
  expect(runRecord.getAttribute("data-highlighted")).toBeNull();
  expect(runRecord.textContent).toContain("模拟的额度失败");
  expect(runRecord.textContent).not.toContain("simulated");
  expect(incidentRecord.textContent).toContain("模拟的额度失败");
  expect(incidentRecord.textContent).not.toContain("simulated");

  page.setLocale("en");
  expect(page.find('[data-run-id="demo-sim-run"]').textContent).toContain("Simulated quota failure");
  expect(page.find('[data-run-id="demo-sim-run"]').textContent).not.toContain("simulated");
  expect(page.find('[data-record="incident"]').textContent).toContain("Simulated quota failure");
  expect(page.find('[data-record="incident"]').textContent).not.toContain("simulated");
});

// Why a group chat member was only reminded: the setting says so (groupMember), or its seat could not be found.
const groupReminders = [
  { rule: "groupMember", reason: { zh: "设置为只提醒", en: "Set to remind only" } },
  {
    rule: "groupSeatUnknown",
    reason: {
      zh: "没找到这个成员在群里的座位，只提醒你",
      en: "Couldn't find this member's seat in the group, so you were only reminded.",
    },
  },
] as const;
const groupTitles = [
  {
    label: "both room and member",
    group: { room: "设计评审", member: "前端" },
    title: { zh: "群聊「设计评审」的成员「前端」额度用完了。", en: "A group chat member ran out of quota (设计评审 · 前端)." },
  },
  {
    label: "room only",
    group: { room: "设计评审" },
    title: { zh: "群聊「设计评审」的成员额度用完了。", en: "A group chat member ran out of quota (设计评审)." },
  },
  {
    label: "member only",
    group: { member: "前端" },
    title: { zh: "群聊成员「前端」额度用完了。", en: "A group chat member ran out of quota (前端)." },
  },
  {
    label: "neither room nor member",
    group: {},
    title: { zh: "群聊成员额度用完了。", en: "A group chat member ran out of quota." },
  },
  {
    label: "omitted group field",
    group: undefined,
    title: { zh: "群聊成员额度用完了。", en: "A group chat member ran out of quota." },
  },
] as const;

it.each(groupReminders.flatMap((reminder) => groupTitles.map((variant) => ({ ...reminder, ...variant }))))(
  "localizes the $rule incident with $label: people icon, the title and the reason, in Chinese and English",
  async ({ rule, reason, group, title }) => {
    const snapshot = createDemoSnapshot("zh-CN");
    snapshot.runs = [];
    snapshot.incidents = [{
      ...snapshot.incidents[0]!,
      id: "demo-group-incident",
      kind: "notRelayed",
      rule,
      ...(group === undefined ? {} : { group }),
    }];
    page = mountPage({ snapshot, locale: "zh-CN" });
    page.tab("records");
    await settle();

    for (const [locale, lang] of [["zh-CN", "zh"], ["en", "en"]] as const) {
      page.setLocale(locale);
      const record = page.find('[data-record="incident"]');
      const text = record.textContent ?? "";
      expect(record.querySelector(".rb-title")?.textContent).toBe(title[lang]);
      // The reason is followed by the agent's name, and the rule is only in the tooltip.
      expect(record.querySelector(".rb-meta")?.textContent).toBe(`${reason[lang]} · pi`);
      expect(record.querySelector(`.rb-meta [title="${rule}"]`)?.textContent).toBe(reason[lang]);
      expect(record.querySelector(".rb-st svg")?.outerHTML).toBe(icon(document, "users").outerHTML);
      expect(text).not.toContain(rule);
      for (const artifact of ["「」", "()", "( ·", "· )", "Extensions cannot", "插件还不能"]) expect(text).not.toContain(artifact);
    }
  });

function handedOffIncident(patch: Partial<Incident> = {}): Incident {
  return {
    id: "demo-handed-off", threadId: "demo-guide", title: "Revise the legend guide", harnessId: "claude-code",
    turnId: "demo-turn", at: 0, kind: "notRelayed", rule: "alreadyHandedOff", ...patch,
  };
}

function openedThreads(click: () => void): string[] {
  const opened: string[] = [];
  const listener = (event: Event) => {
    const { detail } = event as CustomEvent<OpenThreadDetail>;
    detail.handled = true;
    opened.push(detail.threadId);
  };
  window.addEventListener(OPEN_THREAD_EVENT, listener);
  try {
    click();
  } finally {
    window.removeEventListener(OPEN_THREAD_EVENT, listener);
  }
  return opened;
}

async function openRecords(snapshot: StateSnapshot, locale: string): Promise<HTMLElement> {
  page = mountPage({ snapshot, locale });
  page.tab("records");
  await settle();
  return page.find('[data-record="incident"]');
}

const openHandedOff = () => page.find<HTMLButtonElement>('[data-focus="incident:demo-handed-off"]');
const named = {
  en: "This conversation was already handed off to Codex / Cedar Lite, so it was not relayed again.",
  zh: "这个对话已经转交给 Codex / Cedar Lite，没有再接力。",
};
const unnamed = {
  en: "This conversation was already handed off to the conversation that took over, so it was not relayed again.",
  zh: "这个对话已经转交给接手的会话，没有再接力。",
};

it.each([
  ["en", named.en, "Open conversation"],
  ["zh-CN", named.zh, "打开会话"],
])("says in %s that a conversation was already handed off and opens the baton the event names", async (locale, sentence, openLabel) => {
  const snapshot = createDemoSnapshot(locale);
  // The demo's running relay moved the conversation "demo-guide" to a Codex / Cedar Lite successor.
  const run = snapshot.runs.find(({ originThreadId }) => originThreadId === "demo-guide")!;
  const successor = run.batons.at(-1)!;
  snapshot.incidents = [handedOffIncident({ title: run.originTitle, at: successor.startedAt + 4 * 60_000, handedOffTo: successor.threadId })];
  const row = await openRecords(snapshot, locale);

  expect(row.querySelector(".rb-title")?.textContent).toBe(run.originTitle);
  expect(row.querySelector(".rb-meta")?.textContent).toContain(sentence);
  expect(row.textContent).not.toContain("alreadyHandedOff");
  expect(openHandedOff().textContent).toBe(openLabel);
  expect(openedThreads(() => openHandedOff().click())).toEqual([successor.threadId]);
  expect(successor.threadId).not.toBe("demo-guide");
});

it("finds the baton in any run, so a middle baton that failed again names the last baton", async () => {
  const snapshot = createDemoSnapshot();
  snapshot.runs = [{
    ...snapshot.runs[1]!, id: "run-three", originThreadId: "demo-origin", attempts: [],
    batons: [
      { threadId: "demo-origin", harnessId: "claude-code", startedAt: 100 },
      { threadId: "demo-middle", harnessId: "pi", startedAt: 200 },
      { threadId: "demo-last", harnessId: "codex", modelId: "cedar-lite", startedAt: 300 },
    ],
  }];
  // "demo-middle" handed the task on and then failed again. It is not the origin of any run.
  snapshot.incidents = [handedOffIncident({ threadId: "demo-middle", title: "A middle baton", at: 400, handedOffTo: "demo-last" })];
  const row = await openRecords(snapshot, "en");

  expect(row.querySelector(".rb-meta")?.textContent).toContain(named.en);
  expect(openedThreads(() => openHandedOff().click())).toEqual(["demo-last"]);
});

it.each([
  ["en", unnamed.en],
  ["zh-CN", unnamed.zh],
])("names no agent in %s when the baton has left the records, and still opens the conversation", async (locale, sentence) => {
  const snapshot = createDemoSnapshot(locale);
  snapshot.incidents = [handedOffIncident({ at: Date.now(), handedOffTo: "demo-unlisted-baton" })];
  const row = await openRecords(snapshot, locale);

  expect(row.querySelector(".rb-meta")?.textContent).toContain(sentence);
  expect(openedThreads(() => openHandedOff().click())).toEqual(["demo-unlisted-baton"]);
});

it.each([
  ["en", unnamed.en, undefined],
  ["zh-CN", unnamed.zh, ""],
])("leaves out the button in %s when the event names no baton (%j)", async (locale, sentence, handedOffTo) => {
  const snapshot = createDemoSnapshot(locale);
  snapshot.incidents = [handedOffIncident({ at: Date.now(), ...(handedOffTo === undefined ? {} : { handedOffTo }) })];
  const row = await openRecords(snapshot, locale);

  expect(row.querySelector(".rb-meta")?.textContent).toContain(sentence);
  expect(row.querySelector("button")).toBeNull();
  expect(row.querySelector("time")).not.toBeNull();
});

// Relay runs that take over a group chat seat (design §6.12, ui-v2 §6).
function groupRun(patch: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "demo-group-run", state: "running", stateSince: 9000, hold: false, sendRevoked: false,
    originThreadId: "demo-member", originTitle: "Reply to the design question", cwd: "~/example/design-review",
    chainName: "", chainId: "default",
    batons: [
      { threadId: "demo-member", harnessId: "claude-code", startedAt: 1000, endedAt: 2000, outcome: "quota", failureRule: "claude-usage" },
      { threadId: "demo-seat", harnessId: "codex", modelId: "cedar-lite", startedAt: 3000 },
    ],
    attempts: [{ n: 1, harnessId: "codex", modelId: "cedar-lite", outcome: "accepted", threadId: "demo-seat", sentAt: 3000 }],
    group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 4000, seatedThreadId: "demo-seat" },
    ...patch,
  };
}

async function openGroupRun(run: RunSummary, locale: string): Promise<HTMLElement> {
  const snapshot = createDemoSnapshot(locale);
  snapshot.runs = [run];
  snapshot.incidents = [];
  page = mountPage({ snapshot, locale });
  page.tab("records");
  await settle();
  // A finished run starts folded. The reader opens it.
  page.root.querySelector<HTMLButtonElement>('[data-record="run"] button[aria-expanded="false"]')?.click();
  return page.find('[data-record="run"]');
}

function timelineRows(record: HTMLElement): string[] {
  return Array.from(record.querySelectorAll(".rb-tl:not(.rb-attempt-list) > li"), (item) => item.textContent ?? "");
}

const usersIcon = () => icon(document, "users").outerHTML;

it.each([
  ["en", "Member “前端” of group chat “设计评审”", ["Origin", "Quota exhausted", "Start attempt #1", "Handoff", "Took the group seat · Codex / Cedar Lite"]],
  ["zh-CN", "群聊「设计评审」的成员「前端」", ["起跑者", "额度用尽", "起跑尝试 #1", "接手", "换上了群座位 · Codex / Cedar Lite"]],
])("shows a group seat relay in %s with the group's title, the people icon and the seat taken after the handoff", async (locale, title, rows) => {
  const record = await openGroupRun(groupRun(), locale);
  expect(record.querySelector(".rb-title")?.textContent).toBe(title);
  expect(record.textContent).not.toContain("Reply to the design question");
  expect(record.querySelector(".rb-rec-h .rb-st svg")?.outerHTML).toBe(usersIcon());
  expect(timelineRows(record)).toEqual(rows.map((row) => expect.stringContaining(row)));
  // The seat row names the agent and model that sit in the seat. It is not a second way to open the conversation.
  const seat = record.querySelector(".rb-tl:not(.rb-attempt-list) > li:last-child")!;
  expect(Date.parse(seat.querySelector("time")!.dateTime)).toBe(4000);
  expect(seat.querySelector("button")).toBeNull();
  expect(record.querySelector(".rb-rec-h .rb-meta")?.textContent).toContain("Claude Code");
  expect(record.querySelector(".rb-rec-h .rb-meta")?.textContent).toContain("Codex");
});

it.each([
  ["running", "accent", "Running"],
  ["done", "ok", "Completed"],
  ["needsUser", "warn", "Needs review"],
  ["stopped", "muted", "Stopped"],
] as const)("keeps the %s state's color and label on the people icon of a group seat relay", async (state, tone, label) => {
  const record = await openGroupRun(groupRun({ state }), "en");
  const status = record.querySelector<HTMLElement>(".rb-rec-h .rb-st")!;
  expect(status.querySelector("svg")?.outerHTML).toBe(usersIcon());
  expect(status.classList.contains(tone)).toBe(true);
  expect(status.getAttribute("aria-label")).toBe(label);
});

it.each([
  ["groupRebindFailed", "en", "Couldn't move the group seat to the new session. Replace the member in the group yourself."],
  ["groupRebindFailed", "zh-CN", "没能把群座位换给接手的会话，请到群里手动更换成员"],
  ["groupSeatChanged", "en", "The member was already replaced in the group, so the relay stopped."],
  ["groupSeatChanged", "zh-CN", "群里已经换掉了这个成员，接力停下了"],
])("explains %s in %s on the last line, never from the stored prose, with no seat row when no seat was taken", async (noteCode, locale, reason) => {
  // Neither stop gives the new session a baton or the seat (design §6.12). Only its start attempt is on record.
  const record = await openGroupRun(groupRun({
    state: "stopped", sendRevoked: true, noteCode, note: "Raw fallback text",
    batons: [{ threadId: "demo-member", harnessId: "claude-code", startedAt: 1000, endedAt: 2000, outcome: "quota", failureRule: "claude-usage" }],
    group: { roomTitle: "设计评审", displayName: "前端" },
  }), locale);
  const line = record.querySelector(".rb-run-reason")!;
  expect(line.textContent).toBe(reason);
  expect(record.querySelector(".rb-tl:not(.rb-attempt-list)")?.lastElementChild).toBe(line.closest("li"));
  expect(record.textContent).not.toContain("Raw fallback text");
  expect(record.textContent).not.toContain(noteCode);
  expect(record.textContent).not.toMatch(/Took the group seat|换上了群座位/u);
  // Without the reason line (the Chinese reason itself says "接手"): the new session has a start attempt but no handoff row.
  const events = timelineRows(record).slice(0, -1).join("\n");
  expect(events).toMatch(/Start attempt #1|起跑尝试 #1/u);
  expect(events).not.toMatch(/Handoff|接手/u);
  expect(record.querySelector(".rb-rec-h .rb-st")?.classList.contains("muted")).toBe(true);
});

it.each([
  ["both blank", { roomTitle: "", displayName: "" }, "群聊成员", "Group chat member"],
  ["blank but for spaces", { roomTitle: "  ", displayName: " " }, "群聊成员", "Group chat member"],
  ["a room only", { roomTitle: "设计评审", displayName: "" }, "群聊「设计评审」的成员", "Member of group chat “设计评审”"],
  ["a member only", { roomTitle: "", displayName: "前端" }, "群聊成员「前端」", "Member “前端” of a group chat"],
] as const)("titles a group seat relay with %s without empty quotes", async (_label, group, zh, en) => {
  const record = await openGroupRun(groupRun({ group }), "zh-CN");
  expect(record.querySelector(".rb-title")?.textContent).toBe(zh);
  page.setLocale("en");
  expect(page.find('[data-record="run"] .rb-title').textContent).toBe(en);
  expect(page.find('[data-record="run"]').textContent).not.toMatch(/「」|“”/u);
});

it.each([
  ["has no group field", (run: RunSummary) => { delete run.group; }],
  ["has a null group", (run: RunSummary) => { (run as { group?: unknown }).group = null; }],
])("shows a run that %s as an ordinary relay without an error", async (_label, change) => {
  const run = groupRun();
  change(run);
  const record = await openGroupRun(run, "en");
  expect(record.querySelector(".rb-title")?.textContent).toBe("Reply to the design question");
  const status = record.querySelector(".rb-rec-h .rb-st")!;
  expect(status.querySelector("svg")).toBeNull();
  expect(status.querySelector(".rb-dot.accent")).not.toBeNull();
  expect(timelineRows(record).join("\n")).not.toContain("Took the group seat");
  expect(page.find(".rb-notice").textContent).toBe("");
});

// Where the seat row hangs. The run names the baton by seatedThreadId, and a backend without that field leaves the page to
// find it by time. A new baton only enters `batons` once it has the seat (design §6.12), so a failed move leaves it in the attempts.
type SeatBaton = RunSummary["batons"][number];
const seatOrigin: SeatBaton = { threadId: "demo-member", harnessId: "claude-code", startedAt: 1000, endedAt: 2000, outcome: "quota" };
const seatFirst: SeatBaton = { threadId: "demo-seat", harnessId: "codex", modelId: "cedar-lite", startedAt: 3000, endedAt: 6000, outcome: "quota" };
const seatSecond: SeatBaton = { threadId: "demo-late", harnessId: "claude-code", modelId: "lark-mid", startedAt: 7000 };
const seatAttempt = (n: number, baton: SeatBaton): RunSummary["attempts"][number] => ({
  n, harnessId: baton.harnessId, ...(baton.modelId === undefined ? {} : { modelId: baton.modelId }),
  outcome: "accepted", threadId: baton.threadId, sentAt: baton.startedAt,
});
const seatRow = (record: HTMLElement) => timelineRows(record).find((row) => row.includes("Took the group seat"));

it.each([
  ["names it by seatedThreadId", "demo-late"],
  ["finds it by time", undefined],
] as const)("puts the seat row on the second hop's baton, which %s", async (_label, seatedThreadId) => {
  const record = await openGroupRun(groupRun({
    batons: [seatOrigin, seatFirst, seatSecond], attempts: [seatAttempt(1, seatFirst), seatAttempt(2, seatSecond)],
    group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 8000, ...(seatedThreadId === undefined ? {} : { seatedThreadId }) },
  }), "en");
  expect(timelineRows(record)).toEqual([
    "Origin", "Quota exhausted", "Start attempt #1", "Handoff · Codex / Cedar Lite", "Quota exhausted",
    "Start attempt #2", "Handoff · Claude Code / Lark Mid", "Took the group seat · Claude Code / Lark Mid",
  ].map((row) => expect.stringContaining(row)));
});

it.each([
  ["names it by seatedThreadId", "demo-seat"],
  ["finds it by time", undefined],
] as const)("keeps the seat row on the first hop's baton when the second hop could not get the seat, which %s", async (_label, seatedThreadId) => {
  const record = await openGroupRun(groupRun({
    state: "stopped", sendRevoked: true, noteCode: "groupRebindFailed",
    batons: [seatOrigin, seatFirst], attempts: [seatAttempt(1, seatFirst), seatAttempt(2, seatSecond)],
    group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 4000, ...(seatedThreadId === undefined ? {} : { seatedThreadId }) },
  }), "en");
  const rows = timelineRows(record);
  expect(rows).toEqual([
    "Origin", "Quota exhausted", "Start attempt #1", "Handoff · Codex / Cedar Lite",
    "Took the group seat · Codex / Cedar Lite", "Quota exhausted", "Start attempt #2 · Claude Code / Lark Mid",
    "Couldn't move the group seat",
  ].map((row) => expect.stringContaining(row)));
  expect(rows.join("\n")).not.toContain("Handoff · Claude Code");
});

it("prefers the baton the run names over the latest baton by time", async () => {
  // Contrived: the later baton's start request went out before the seat was taken, so the time rule alone would pick it.
  const batons = [seatOrigin, seatFirst, { ...seatSecond, startedAt: 3500 }];
  const named = groupRun({
    batons, attempts: [seatAttempt(1, seatFirst), seatAttempt(2, batons[2]!)],
    group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 4000, seatedThreadId: "demo-seat" },
  });
  expect(seatRow(await openGroupRun(named, "en"))).toContain("Took the group seat · Codex / Cedar Lite");
  page.close();

  const unnamed = groupRun({ batons, attempts: named.attempts, group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 4000 } });
  expect(seatRow(await openGroupRun(unnamed, "en"))).toContain("Took the group seat · Claude Code / Lark Mid");
});

it("shows the seat row without an agent, and does not guess a baton, when the baton the run names has left the snapshot", async () => {
  // By time the first baton would fit, so naming nobody proves the page did not fall back to the time rule.
  const record = await openGroupRun(groupRun({
    group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 4000, seatedThreadId: "demo-gone" },
  }), "en");
  const row = seatRow(record);
  expect(row).toBeDefined();
  expect(row).not.toContain(" · ");
  expect(timelineRows(record).indexOf(row!)).toBe(timelineRows(record).length - 1);
});

it("ignores an empty seatedThreadId and finds the baton by time", async () => {
  const record = await openGroupRun(groupRun({ group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 4000, seatedThreadId: "" } }), "en");
  expect(seatRow(record)).toContain("Took the group seat · Codex / Cedar Lite");
});

it("shows no seat row for a seatedThreadId without the time the seat was taken", async () => {
  const record = await openGroupRun(groupRun({ group: { roomTitle: "设计评审", displayName: "前端", seatedThreadId: "demo-seat" } }), "en");
  expect(seatRow(record)).toBeUndefined();
  expect(timelineRows(record)).toHaveLength(4);
});

it.each([
  ["names the baton by seatedThreadId", "demo-seat"],
  ["finds the baton by time", undefined],
] as const)("lists the seat after the handoff and before the end of that baton when they share the same millisecond, and %s", async (_label, seatedThreadId) => {
  const record = await openGroupRun(groupRun({
    state: "done", noteCode: "completed",
    batons: [seatOrigin, { ...seatFirst, endedAt: 3000 }],
    group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 3000, ...(seatedThreadId === undefined ? {} : { seatedThreadId }) },
  }), "en");
  expect(timelineRows(record).slice(0, 6)).toEqual([
    "Origin", "Quota exhausted", "Start attempt #1", "Handoff · Codex / Cedar Lite", "Took the group seat", "Quota exhausted",
  ].map((row) => expect.stringContaining(row)));
});

it("keeps the seat row, without an agent, when no baton had been sent by the time of the seat and the run names none", async () => {
  const record = await openGroupRun(groupRun({ group: { roomTitle: "设计评审", displayName: "前端", seatedAt: 500 } }), "en");
  const rows = timelineRows(record);
  expect(rows[0]).toContain("Took the group seat");
  expect(rows[0]).not.toContain(" · ");
  expect(rows[1]).toContain("Origin");
});

it("shows the group seat relay that the real backend builds: its title, the people icon, and the seat on the successor's baton", async () => {
  const f = await memberFixture();
  try {
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "running");
    // What the page reads is the backend's own summary, which names the baton that took the seat.
    const summary = (await f.ok("state.get")).runs[0]!;
    expect(summary.group).toMatchObject({ roomTitle: "Design", displayName: "Frontend", seatedThreadId: "successor-1" });
    expect(summary.group?.seatedAt).toBeGreaterThan(0);
    expect(summary.batons.map(({ threadId }) => threadId)).toEqual([MEMBER.thread, "successor-1"]);

    page = mountPage({ invoke: f.rpc, locale: "en" });
    page.tab("records");
    await settle();
    const record = page.find('[data-record="run"]');
    expect(record.querySelector(".rb-title")?.textContent).toBe("Member “Frontend” of group chat “Design”");
    expect(record.querySelector(".rb-rec-h .rb-st svg")?.outerHTML).toBe(usersIcon());
    // The seat row follows the successor's handoff row and names the same agent and model.
    const rows = timelineRows(record);
    const handoff = rows.findIndex((row) => row.includes("Handoff"));
    expect(handoff).toBeGreaterThan(-1);
    expect(rows[handoff + 1]).toContain("Took the group seat");
    expect(rows[handoff + 1]!.split(" · ").slice(1).join(" · ")).toBe(rows[handoff]!.replace(/Open conversation$/u, "").split(" · ").slice(1).join(" · "));
  } finally {
    page?.close();
    await f.cleanup();
  }
});

it.each([
  ["en", "The task was handed back to another conversation."],
  ["zh-CN", "任务已交回其他会话"],
] as const)("explains a task handed back to another conversation in %s, never from the stored prose", async (locale, reason) => {
  const snapshot = createDemoSnapshot();
  snapshot.runs = [{
    ...snapshot.runs[0]!, chainId: "default", state: "stopped", noteCode: "handedBack", note: "Raw fallback text",
    hold: false, sendRevoked: false,
  }];
  page = mountPage({ snapshot, locale });
  page.tab("records");
  await settle();
  page.root.querySelector<HTMLButtonElement>('[data-record="run"] button[aria-expanded="false"]')?.click();
  const record = page.find('[data-record="run"]');
  expect(record.querySelector(".rb-run-reason")?.textContent).toBe(reason);
  expect(record.textContent).not.toContain("Raw fallback text");
  expect(record.textContent).not.toContain("handedBack");
});
