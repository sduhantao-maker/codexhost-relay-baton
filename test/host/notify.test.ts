import { ChildProcess } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import type { RelayNotification } from "../../src/core/ports.js";
import { createNotifier } from "../../src/node/notify.js";

test("passes notification text as data to a fixed script with a three-second timeout", () => {
  const child = new ChildProcess();
  const unref = vi.spyOn(child, "unref");
  const spawnProcess = vi.fn().mockReturnValue(child);
  const notifier = createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } });
  const harnessName = 'Example "Harness"';

  expect(notifier.notify({ kind: "grace", harnessName, nextHarnessName: "Second Harness", graceMs: 90_000 }))
    .toBeUndefined();
  notifier.notify({ kind: "faulted" });

  const script = expect.stringMatching(/^on run argv\n\s+display notification \(item 2 of argv\) with title \(item 1 of argv\)\nend run$/);
  const options = { stdio: "ignore", timeout: 3_000, killSignal: "SIGKILL" };
  expect(spawnProcess).toHaveBeenNthCalledWith(1, "/usr/bin/osascript", [
    "-e", script, "--", "接力棒",
    `${harnessName} 已达到用量限制，90 秒后尝试接力给 Second Harness。`,
  ], options);
  expect(spawnProcess).toHaveBeenNthCalledWith(2, "/usr/bin/osascript", [
    "-e", spawnProcess.mock.calls[0]?.[1][1], "--", "接力棒",
    "接力棒已冻结，请查看记录。",
  ], options);
  expect(unref).toHaveBeenCalledTimes(2);
});

test.each([
  { env: { LC_ALL: "zh_CN.UTF-8", LC_MESSAGES: "en_US.UTF-8", LANG: "en_US.UTF-8" }, zh: true },
  { env: { LC_ALL: "C", LC_MESSAGES: "zh_CN.UTF-8", LANG: "zh_CN.UTF-8" }, zh: false },
  { env: { LC_ALL: "", LC_MESSAGES: "zh_TW.UTF-8", LANG: "en_US.UTF-8" }, zh: true },
  { env: { LC_MESSAGES: "fr_FR.UTF-8", LANG: "zh_CN.UTF-8" }, zh: false },
  { env: { LC_ALL: "", LC_MESSAGES: "", LANG: "zh-Hant" }, zh: true },
  { env: {}, zh: false },
])("selects one language for the title and body from $env", ({ env, zh }) => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  createNotifier({ platform: "darwin", spawnProcess, env }).notify({ kind: "faulted" });
  expect(spawnProcess.mock.calls[0]?.[1].slice(3)).toEqual(zh
    ? ["接力棒", "接力棒已冻结，请查看记录。"]
    : ["Relay Baton", "Relay Baton is frozen. Check the activity log."]);
});

test.each<[RelayNotification, string, string]>([
  [{ kind: "grace", harnessName: "Agent", graceMs: 1_001 }, "2 秒后尝试接力", "in 2 seconds"],
  [{ kind: "startAccepted", harnessName: "Agent" }, "已启动 Agent 接力", "started a relay"],
  [{ kind: "startRejected", harnessName: "Agent" }, "将尝试下一步", "will try the next step"],
  [{ kind: "waitingReset", harnessName: "Agent" }, "等待 Agent 的额度恢复", "usage limits to reset"],
  [{ kind: "needsUser", harnessName: "Agent" }, "需要你处理", "needs your attention"],
  [{ kind: "done", harnessName: "Agent" }, "已完成接力", "completed the relay"],
  [{ kind: "waitingForInput", harnessName: "Agent" }, "等待你的操作超过 10 分钟", "waiting for your input"],
  [{ kind: "incident", harnessName: "Agent" }, "一次执行失败", "turn failed"],
  [{ kind: "handedBack", harnessName: "Agent" }, "任务已交回其他会话", "handed back to another conversation"],
  [{ kind: "groupMember", harnessName: "Agent" }, "一个群聊成员（Agent）额度用尽，没有接力", "A group chat member (Agent) ran out of quota and was not relayed."],
])("renders only the selected language for %o", (notification, zh, en) => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } }).notify(notification);
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } }).notify(notification);
  const chineseBody = spawnProcess.mock.calls[0]?.[1][4];
  const englishBody = spawnProcess.mock.calls[1]?.[1][4];
  expect(chineseBody).toContain(zh);
  expect(chineseBody).not.toContain(en);
  expect(englishBody).toContain(en);
  expect(englishBody).not.toContain(zh);
});

test("I17 keeps conversation text, titles and credentials out of notification arguments", () => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  const notifier = createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } });
  const zhNotifier = createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } });
  const privateFields = {
    title: "synthetic private title",
    text: "synthetic private message body",
    progress: "synthetic private progress",
    token: `chc_${"A".repeat(43)}`,
    endpoint: "http://127.0.0.1:<synthetic-port>/",
  };

  const notification = { kind: "incident", harnessName: "Example Harness", ...privateFields } as const;
  notifier.notify(notification);

  const groupFields = {
    room: "设计评审群",
    member: "前端成员",
    title: "群成员会话标题",
  };
  notifier.notify({ kind: "groupMember", harnessName: "Codex", ...groupFields } as RelayNotification);
  zhNotifier.notify({ kind: "groupMember", harnessName: "Codex", ...groupFields } as RelayNotification);

  expect(spawnProcess).toHaveBeenCalledTimes(3);
  const outgoing = JSON.stringify(spawnProcess.mock.calls[0]);
  for (const value of Object.values(privateFields)) expect(outgoing).not.toContain(value);
  expect(outgoing).toContain(notification.harnessName);

  const enGroupOutgoing = JSON.stringify(spawnProcess.mock.calls[1]);
  const zhGroupOutgoing = JSON.stringify(spawnProcess.mock.calls[2]);
  for (const outgoingGroup of [enGroupOutgoing, zhGroupOutgoing]) {
    for (const value of Object.values(groupFields)) expect(outgoingGroup).not.toContain(value);
  }
  expect(enGroupOutgoing).toContain("A group chat member (Codex) ran out of quota and was not relayed.");
  expect(zhGroupOutgoing).toContain("一个群聊成员（Codex）额度用尽，没有接力");
});

test("ignores spawn errors and does not retry delivery", () => {
  const child = new ChildProcess();
  const spawnProcess = vi.fn().mockReturnValue(child).mockImplementationOnce(() => { throw new Error(); });
  const notifier = createNotifier({ platform: "darwin", spawnProcess });

  expect(() => notifier.notify({ kind: "faulted" })).not.toThrow();
  expect(spawnProcess).toHaveBeenCalledOnce();
  notifier.notify({ kind: "faulted" });
  expect(() => child.emit("error", new Error())).not.toThrow();
  expect(spawnProcess).toHaveBeenCalledTimes(2);
});

test("does not start a notifier on other platforms", () => {
  const spawnProcess = vi.fn();
  createNotifier({ platform: "win32", spawnProcess }).notify({ kind: "faulted" });

  expect(spawnProcess).not.toHaveBeenCalled();
});

test.each<[RelayNotification, string, string]>([
  [
    { kind: "grace", harnessName: "Agent", nextHarnessName: "Next", graceMs: 90_000, group: true },
    "群聊成员（Agent）已达到用量限制，90 秒后尝试接力给 Next。",
    "Group chat member (Agent) reached a usage limit. Relay to Next in 90 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Agent", graceMs: 10_000, group: true },
    "群聊成员（Agent）已达到用量限制，10 秒后尝试接力。",
    "Group chat member (Agent) reached a usage limit. Relay will be attempted in 10 seconds.",
  ],
  [
    { kind: "waitingReset", harnessName: "Agent", group: true },
    "正在等待群聊成员（Agent）的额度恢复。",
    "Waiting for the usage limits of group chat member (Agent) to reset.",
  ],
  [
    { kind: "needsUser", harnessName: "Agent", group: true },
    "群聊成员（Agent）的接力需要你处理，请查看记录。",
    "The relay for group chat member (Agent) needs your attention. Check the activity log.",
  ],
  [
    { kind: "done", harnessName: "Agent", group: true },
    "群聊成员（Agent）的接力已完成。",
    "The relay for group chat member (Agent) is complete.",
  ],
  [
    { kind: "groupRebindFailed", harnessName: "Agent" },
    "没能把群聊成员的座位换给接手的会话（Agent），请查看记录。",
    "Could not move the group chat member's seat to the new session (Agent). Check the activity log.",
  ],
  [
    { kind: "groupSeatChanged", harnessName: "Agent", group: true },
    "一个群聊成员（Agent）已在群里被换掉，接力停下。",
    "A group chat member (Agent) was already replaced in the group, so the relay stopped.",
  ],
])("says group chat member for a run that replaces a group member: %o", (notification, zh, en) => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } }).notify(notification);
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } }).notify(notification);
  expect(spawnProcess.mock.calls[0]?.[1][4]).toBe(zh);
  expect(spawnProcess.mock.calls[1]?.[1][4]).toBe(en);
});

test("an ordinary run's notifications are not reworded, and group names never reach a notification", () => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  const notifier = createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } });
  notifier.notify({ kind: "needsUser", harnessName: "Agent" });
  for (const kind of ["groupRebindFailed", "groupSeatChanged"] as const) {
    notifier.notify({ kind, harnessName: "Agent", room: "Private room name", member: "Private member name" } as RelayNotification);
  }
  expect(spawnProcess.mock.calls[0]?.[1][4]).toBe("The Agent relay needs your attention. Check the activity log.");
  for (const call of [1, 2]) {
    const outgoing = JSON.stringify(spawnProcess.mock.calls[call]);
    expect(outgoing).not.toContain("Private room name");
    expect(outgoing).not.toContain("Private member name");
  }
});

test.each<[RelayNotification, string, string]>([
  [
    { kind: "handedBack", harnessName: "Agent" },
    "Agent 的任务已交回其他会话，接力停下。",
    "The Agent task was handed back to another conversation, so the relay stopped.",
  ],
  [
    { kind: "handedBack", harnessName: "Agent", group: true },
    "群聊成员（Agent）的任务已交回其他会话，接力停下。",
    "The task of group chat member (Agent) was handed back to another conversation, so the relay stopped.",
  ],
])("says in one sentence that the task went back to another conversation: %o", (notification, zh, en) => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } }).notify(notification);
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } }).notify(notification);
  expect(spawnProcess.mock.calls[0]?.[1][4]).toBe(zh);
  expect(spawnProcess.mock.calls[1]?.[1][4]).toBe(en);
});

test.each<[RelayNotification, string, string]>([
  [
    { kind: "asking", harnessName: "Codex", nextHarnessName: "Claude Code" },
    "Codex 已达到用量限制，请确认是否接力给 Claude Code。",
    "Codex reached a usage limit. Confirm whether to relay to Claude Code.",
  ],
  [
    { kind: "asking", harnessName: "Codex" },
    "Codex 已达到用量限制，请确认接力目标。",
    "Codex reached a usage limit. Confirm the relay target.",
  ],
  [
    { kind: "asking", harnessName: "Codex", nextHarnessName: "Claude Code", group: true },
    "群聊成员（Codex）已达到用量限制，请确认是否接力给 Claude Code。",
    "Group chat member (Codex) reached a usage limit. Confirm whether to relay to Claude Code.",
  ],
  [
    { kind: "asking", harnessName: "Codex", group: true },
    "群聊成员（Codex）已达到用量限制，请确认接力目标。",
    "Group chat member (Codex) reached a usage limit. Confirm the relay target.",
  ],
])("formats asking notifications without titles or conversation text: %o", (notification, zh, en) => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  const withPrivate = { ...notification, title: "Private Title", text: "Private Body" } as unknown as RelayNotification;
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } }).notify(withPrivate);
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } }).notify(withPrivate);
  expect(spawnProcess.mock.calls[0]?.[1][4]).toBe(zh);
  expect(spawnProcess.mock.calls[1]?.[1][4]).toBe(en);
  for (const call of spawnProcess.mock.calls) {
    const outgoing = JSON.stringify(call);
    expect(outgoing).not.toContain("Private Title");
    expect(outgoing).not.toContain("Private Body");
  }
});

// W22 part A (D27, §15): the notice says why it asks. A rate limit or a simulation is not "reached a usage limit".
test.each<[RelayNotification, string, string]>([
  [
    { kind: "asking", harnessName: "Claude Code", nextHarnessName: "Codex", cause: "rateLimit" },
    "Claude Code 请求太频繁，请确认是否接力给 Codex。",
    "Claude Code was rate limited. Confirm whether to relay to Codex.",
  ],
  [
    { kind: "asking", harnessName: "Claude Code", cause: "rateLimit" },
    "Claude Code 请求太频繁，请确认接力目标。",
    "Claude Code was rate limited. Confirm the relay target.",
  ],
  [
    { kind: "asking", harnessName: "Claude Code", nextHarnessName: "Codex", cause: "simulated" },
    "Claude Code 模拟了一次额度失败，请确认是否接力给 Codex。",
    "Claude Code simulated a quota failure. Confirm whether to relay to Codex.",
  ],
  [
    { kind: "asking", harnessName: "Claude Code", cause: "simulated" },
    "Claude Code 模拟了一次额度失败，请确认接力目标。",
    "Claude Code simulated a quota failure. Confirm the relay target.",
  ],
  [
    { kind: "asking", harnessName: "Claude Code", nextHarnessName: "Codex", group: true, cause: "rateLimit" },
    "群聊成员（Claude Code）请求太频繁，请确认是否接力给 Codex。",
    "Group chat member (Claude Code) was rate limited. Confirm whether to relay to Codex.",
  ],
  [
    { kind: "asking", harnessName: "Claude Code", nextHarnessName: "Codex", group: true, cause: "simulated" },
    "群聊成员（Claude Code）模拟了一次额度失败，请确认是否接力给 Codex。",
    "Group chat member (Claude Code) simulated a quota failure. Confirm whether to relay to Codex.",
  ],
])("says the real reason in an asking notification, without titles or conversation text: %o", (notification, zh, en) => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  const withPrivate = { ...notification, title: "Private Title", text: "Private Body", model: "claude-sonnet-5-5" } as unknown as RelayNotification;
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } }).notify(withPrivate);
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } }).notify(withPrivate);
  expect(spawnProcess.mock.calls[0]?.[1][4]).toBe(zh);
  expect(spawnProcess.mock.calls[1]?.[1][4]).toBe(en);
  for (const call of spawnProcess.mock.calls) {
    const outgoing = JSON.stringify(call);
    expect(outgoing).not.toContain("Private Title");
    expect(outgoing).not.toContain("Private Body");
    expect(outgoing).not.toContain("claude-sonnet-5-5");
    expect(outgoing).not.toContain("已达到用量限制");
    expect(outgoing).not.toContain("reached a usage limit");
  }
});

// W22, the review (D27, §15): the notice that the relay goes ahead in a while says why, as the one that asks does. When the failure marked
// the pool of one model, it names the model and the time it comes back too. Nothing else about the failure goes in: no title, no text.
afterEach(() => {
  vi.useRealTimers();
});
const at = (day: number, hours: number, minutes: number) => new Date(2026, 11, day, hours, minutes, 0).valueOf();
const SONNET = "claude-sonnet-5-5";

test.each<[RelayNotification, string, string]>([
  [
    { kind: "grace", harnessName: "Claude Code", nextHarnessName: "Codex", graceMs: 90_000, cause: "rateLimit" },
    "Claude Code 请求太频繁，90 秒后尝试接力给 Codex。",
    "Claude Code was rate limited. Relay to Codex in 90 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Claude Code", graceMs: 90_000, cause: "rateLimit" },
    "Claude Code 请求太频繁，90 秒后尝试接力。",
    "Claude Code was rate limited. Relay will be attempted in 90 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Claude Code", nextHarnessName: "Codex", graceMs: 90_000, cause: "simulated" },
    "Claude Code 模拟了一次额度失败，90 秒后尝试接力给 Codex。",
    "Claude Code simulated a quota failure. Relay to Codex in 90 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Claude Code", graceMs: 10_000, cause: "simulated" },
    "Claude Code 模拟了一次额度失败，10 秒后尝试接力。",
    "Claude Code simulated a quota failure. Relay will be attempted in 10 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Claude Code", nextHarnessName: "Codex", graceMs: 90_000, group: true, cause: "rateLimit" },
    "群聊成员（Claude Code）请求太频繁，90 秒后尝试接力给 Codex。",
    "Group chat member (Claude Code) was rate limited. Relay to Codex in 90 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Claude Code", nextHarnessName: "Codex", graceMs: 90_000, group: true, cause: "simulated" },
    "群聊成员（Claude Code）模拟了一次额度失败，90 秒后尝试接力给 Codex。",
    "Group chat member (Claude Code) simulated a quota failure. Relay to Codex in 90 seconds.",
  ],
  // The failure marked the pool of one model: the model and the time it comes back are told too.
  [
    { kind: "grace", harnessName: "Claude Code", nextHarnessName: "Codex", graceMs: 90_000, cause: "rateLimit", modelLimit: { modelId: SONNET, retryAt: at(16, 14, 19) } },
    "Claude Code 的 claude-sonnet-5-5 请求太频繁，约 14:19 恢复，90 秒后尝试接力给 Codex。",
    "Claude Code: claude-sonnet-5-5 was rate limited, resets ~14:19. Relay to Codex in 90 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Claude Code", graceMs: 90_000, cause: "rateLimit", modelLimit: { modelId: SONNET, retryAt: at(17, 2, 5) } },
    "Claude Code 的 claude-sonnet-5-5 请求太频繁，约 12月17日 02:05 恢复，90 秒后尝试接力。",
    "Claude Code: claude-sonnet-5-5 was rate limited, resets ~Dec 17 02:05. Relay will be attempted in 90 seconds.",
  ],
  [
    { kind: "grace", harnessName: "Claude Code", nextHarnessName: "Codex", graceMs: 90_000, group: true, cause: "rateLimit", modelLimit: { modelId: SONNET, retryAt: at(16, 14, 19) } },
    "群聊成员（Claude Code）的 claude-sonnet-5-5 请求太频繁，约 14:19 恢复，90 秒后尝试接力给 Codex。",
    "Group chat member (Claude Code): claude-sonnet-5-5 was rate limited, resets ~14:19. Relay to Codex in 90 seconds.",
  ],
  // A failure that was not judged a rate limit but marked the pool of a model all the same: the model is told, in the words of a usage limit.
  [
    { kind: "grace", harnessName: "Claude Code", nextHarnessName: "Codex", graceMs: 90_000, modelLimit: { modelId: SONNET, retryAt: at(16, 14, 19) } },
    "Claude Code 的 claude-sonnet-5-5 已达到用量限制，约 14:19 恢复，90 秒后尝试接力给 Codex。",
    "Claude Code: claude-sonnet-5-5 reached a usage limit, resets ~14:19. Relay to Codex in 90 seconds.",
  ],
])("says the real reason in a grace notification, without titles or conversation text: %o", (notification, zh, en) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0));
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  const withPrivate = { ...notification, title: "Private Title", text: "Private Body" } as unknown as RelayNotification;
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } }).notify(withPrivate);
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } }).notify(withPrivate);
  expect(spawnProcess.mock.calls[0]?.[1][4]).toBe(zh);
  expect(spawnProcess.mock.calls[1]?.[1][4]).toBe(en);
  for (const call of spawnProcess.mock.calls) {
    const outgoing = JSON.stringify(call);
    expect(outgoing).not.toContain("Private Title");
    expect(outgoing).not.toContain("Private Body");
  }
});

test("keeps the grace wording that was, for a failure that is neither a simulation nor a rate limit", () => {
  const spawnProcess = vi.fn().mockReturnValue(new ChildProcess());
  const notification: RelayNotification = { kind: "grace", harnessName: "Codex", nextHarnessName: "Claude Code", graceMs: 90_000 };
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "zh_CN.UTF-8" } }).notify(notification);
  createNotifier({ platform: "darwin", spawnProcess, env: { LANG: "en_US.UTF-8" } }).notify(notification);
  expect(spawnProcess.mock.calls[0]?.[1][4]).toBe("Codex 已达到用量限制，90 秒后尝试接力给 Claude Code。");
  expect(spawnProcess.mock.calls[1]?.[1][4]).toBe("Codex reached a usage limit. Relay to Claude Code in 90 seconds.");
});
