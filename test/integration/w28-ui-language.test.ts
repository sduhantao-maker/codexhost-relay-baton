import { ChildProcess, execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FAST_FAILURE_WINDOW_MS } from "../../src/core/limits.js";
import type { StateStore, ThreadResultView } from "../../src/core/ports.js";
import { resumeMessage } from "../../src/core/resume-message.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { hasCommits } from "./earlier-commits.js";
import { deferred, eventually, fixture, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, groupChain, MEMBER, memberFixture } from "./g2-fixture.js";

type Language = "zh" | "en";

const open: Fixture[] = [];
afterEach(async () => {
  for (const f of open.splice(0)) await f.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** What the process was started with. LC_ALL comes before the other two variables, so it decides alone. */
function environment(language: Language): void {
  vi.stubEnv("LC_ALL", language === "zh" ? "zh_CN.UTF-8" : "en_US.UTF-8");
}

/** A backend that no test has fixed a language for, as in the host. */
async function started(options: Parameters<typeof fixture>[0] = {}): Promise<Fixture> {
  const f = await fixture({ followUi: true, ...options });
  open.push(f);
  return f;
}

/** The notices the backend's own notifier asks the system to show, as [title, body]. */
function systemNotices() {
  const shown: [string, string][] = [];
  const spawn = vi.fn((_command: string, args: string[]) => {
    shown.push([args.at(-2)!, args.at(-1)!]);
    return new ChildProcess();
  });
  return { shown, spawn };
}

const report = (f: Fixture, language: Language) => f.ok(RPC.uiLanguage, { language });
const errorOf = async (f: Fixture, runId = "none") => ((await f.rpc(RPC.runsCancel, { runId })) as { error: { message: string } }).error.message;

const TITLE = "Quarterly report";
const TASK = "Finish the quarterly report.";

const words = {
  zh: {
    title: "接力棒", session: "接力", tag: "[接力棒]", parent: "[接力棒] 子对话", handover: "[接力棒] 这个任务已由",
    heading: "## 原始任务", origin: "原对话", previous: "上一棒", member: "你将接替群聊",
    notFound: "找不到指定的项目。", invalid: "参数无效。", stale: "数据已更新，请刷新后重试。", noSteps: "请先在接力链中添加已启用的步骤。",
  },
  en: {
    title: "Relay Baton", session: "Relay", tag: "[Relay Baton]", parent: "[Relay Baton] Child conversation",
    handover: "[Relay Baton] This task has been taken over by", heading: "## Original task", origin: "Original conversation",
    previous: "Previous baton", member: "You are taking over the member",
    notFound: "The requested item was not found.", invalid: "The supplied parameters are invalid.",
    stale: "The data has changed. Refresh and try again.", noSteps: "Add an enabled step to a relay chain before enabling Relay Baton.",
  },
} as const;
const other = (language: Language): Language => language === "zh" ? "en" : "zh";
const isChinese = (text: string) => /\p{Script=Han}/u.test(text);

describe("W28: ui.language (§13)", () => {
  it("takes zh or en and returns nothing, and refuses anything else", async () => {
    const f = await started();
    await f.seed();
    await f.launch();
    expect(await f.rpc(RPC.uiLanguage, { language: "zh" })).toEqual({ ok: {} });
    expect(await f.rpc(RPC.uiLanguage, { language: "en" })).toEqual({ ok: {} });
    for (const params of [undefined, null, "zh", {}, { language: "fr" }, { language: "zh-CN" }, { language: 1 }, { language: "zh", extra: true }]) {
      expect(await f.rpc(RPC.uiLanguage, params as never), JSON.stringify(params)).toMatchObject({ error: { code: "INVALID" } });
    }
  });
});

describe("W28: the language before the interface has said anything, and with a fixed one (§15)", () => {
  it.each(["zh", "en"] as const)("goes by the environment (%s)", async (language) => {
    environment(language);
    const { shown, spawn } = systemNotices();
    const f = await started({ notificationSpawn: spawn });
    await f.seed();
    await f.launch();
    expect(await errorOf(f)).toBe(words[language].notFound);
    f.active.freeze();
    await eventually(() => expect(shown).toHaveLength(1));
    expect(shown[0]![0]).toBe(words[language].title);
    expect(isChinese(shown[0]![1])).toBe(language === "zh");
  });

  it("keeps the language a test fixes, whatever is reported", async () => {
    environment("zh");
    const f = await started({ followUi: false, language: "en" });
    await f.seed();
    await f.launch();
    await report(f, "zh");
    expect(await errorOf(f)).toBe(words.en.notFound);
  });
});

describe.each(["zh", "en"] as const)("W28: with %s reported, and the environment asking for the other language", (language) => {
  const said = words[language];

  it("writes a relay's notices, packages, session names and messages in the language of the time", async () => {
    environment(other(language));
    const { shown, spawn } = systemNotices();
    const f = await started({ notificationSpawn: spawn });
    await f.seed({ chains: [groupChain] });
    f.host.add("parent");
    f.host.complete("parent");
    f.host.add("origin", { title: TITLE, task: TASK });
    f.host.add("grandchild");
    f.host.complete("grandchild");
    f.host.children.set("parent", ["origin"]);
    f.host.children.set("origin", ["grandchild"]);
    await f.launch();
    await report(f, language);
    await f.clock.advance(5_000);
    f.host.status("origin", "failed", QUOTA, "Half of the tables are filled.");
    await advanceUntil(f, () => f.run("origin")?.state === "running");

    expect(f.host.requests[0]!.taskName).toBe(`${said.session} 1 · ${TITLE}`);
    expect(f.host.requests[0]!.task).toContain(said.heading);
    expect(f.host.requests[0]!.task).toContain(`${said.origin}\nHalf of the tables are filled.`);
    expect(shown.length).toBeGreaterThan(0);
    for (const [title, body] of shown) expect([title, isChinese(body)], body).toEqual([said.title, language === "zh"]);
    await eventually(() => expect(f.host.mailbox.map(({ threadId }) => threadId).sort()).toEqual(["origin", "parent"]));
    expect(f.host.mailbox.find(({ threadId }) => threadId === "parent")!.message.startsWith(said.parent)).toBe(true);
    expect(f.host.mailbox.find(({ threadId }) => threadId === "origin")!.message.startsWith(said.handover)).toBe(true);

    // The interface changes language in the middle of the relay: what is written from now on follows, nothing is written again.
    const then = words[other(language)];
    const before = { notices: shown.length, mail: f.host.mailbox.length };
    await report(f, other(language));
    const first = f.run("origin")!.batons.at(-1)!.threadId;
    // Long enough that the baton's own progress is read, not the earlier package reused.
    await f.clock.advance(FAST_FAILURE_WINDOW_MS);
    f.host.status(first, "failed", QUOTA, "The charts are still missing.");
    await advanceUntil(f, () => f.run("origin")?.batons.length === 3 && f.run("origin")?.state === "running");
    expect(f.host.requests[1]!.taskName).toBe(`${then.session} 2 · ${TITLE}`);
    expect(f.host.requests[1]!.task).toContain(then.heading);
    expect(f.host.requests[1]!.task).toContain(`${then.previous}\nThe charts are still missing.`);
    // What was read before the change is headed anew.
    expect(f.host.requests[1]!.task).toContain(`${then.origin}\nHalf of the tables are filled.`);
    f.host.complete(f.run("origin")!.batons.at(-1)!.threadId, "All done.");
    await advanceUntil(f, () => f.run("origin")?.state === "done");
    expect(shown.length).toBeGreaterThan(before.notices);
    for (const [title, body] of shown.slice(before.notices)) expect([title, isChinese(body)], body).toEqual([then.title, language !== "zh"]);
    await eventually(() => expect(f.host.mailbox.length).toBeGreaterThan(before.mail));
    for (const { message } of f.host.mailbox.slice(before.mail)) expect(message.startsWith(then.tag), message).toBe(true);
  });

  it("names a new session in the links in it", async () => {
    environment(other(language));
    const f = await started();
    await f.seed({ chains: [groupChain] });
    f.host.add("origin", { title: TITLE, task: TASK });
    f.host.status("origin", "failed");
    // No list and no read of the new session, so the title in the link is the one the backend writes.
    f.host.onFolderList = () => new Promise(() => {});
    const held = deferred<ThreadResultView>();
    f.host.onResult = (id) => id.startsWith("successor-") ? held.promise : f.host.result(id);
    await f.launch();
    await report(f, language);
    await f.active.reportFailure(f.host.failure("origin"));
    await advanceUntil(f, () => f.run("origin")?.state === "running");
    const baton = f.run("origin")!.batons.at(-1)!;
    expect((await f.ok(RPC.threadLinksGet)).endpoints[baton.threadId]!.title).toBe(`${said.session} 1 · ${TITLE}`);
  });

  it("writes a dry run's package in it", async () => {
    environment(other(language));
    const f = await started();
    await f.seed({ chains: [groupChain] });
    f.host.add("origin", { title: TITLE, task: TASK });
    f.host.status("origin", "failed", QUOTA, "Half of the tables are filled.");
    await f.launch();
    await report(f, language);
    const { jobId } = await f.ok(RPC.dryRunStart, { threadId: "origin" });
    await vi.waitFor(async () => { expect((await f.ok(RPC.dryRunGet, { jobId })).status).toBe("done"); });
    const { text } = await f.ok(RPC.dryRunGet, { jobId });
    expect(text).toContain(said.heading);
    expect(text).toContain(`${said.origin}\nHalf of the tables are filled.`);
  });

  it("names progress taken from the last words of a failed turn in it", async () => {
    environment(other(language));
    const f = await started();
    await f.seed({ chains: [groupChain] });
    f.host.add("origin", { title: TITLE, task: TASK });
    await f.launch();
    await report(f, language);
    f.host.status("origin", "failed", QUOTA);
    f.host.threads.get("origin")!.reply = "The first chapter is written.";
    await f.active.reportFailure(f.host.failure("origin"));
    await advanceUntil(f, () => f.run("origin")?.state === "running");
    const first = f.run("origin")!.batons.at(-1)!.threadId;
    await f.clock.advance(FAST_FAILURE_WINDOW_MS);
    f.host.status(first, "failed", QUOTA);
    f.host.threads.get(first)!.reply = "The second chapter is half written.";
    await advanceUntil(f, () => f.run("origin")?.batons.length === 3);
    expect(f.host.requests[0]!.task).toContain(`${said.origin}\nThe first chapter is written.`);
    expect(f.host.requests[1]!.task).toContain(`${said.previous}\nThe second chapter is half written.`);
  });

  it("heads the progress it has kept in it, when a quick failure packs the same content again", async () => {
    environment(other(language));
    const f = await started();
    await f.seed({ chains: [groupChain] });
    f.host.add("origin", { title: TITLE, task: TASK });
    await f.launch();
    await report(f, other(language));
    f.host.status("origin", "failed", QUOTA, "Half of the tables are filled.");
    await f.active.reportFailure(f.host.failure("origin"));
    await advanceUntil(f, () => f.run("origin")?.state === "running");
    await report(f, language);
    f.host.status(f.run("origin")!.batons.at(-1)!.threadId, "failed", QUOTA);
    await advanceUntil(f, () => f.run("origin")?.batons.length === 3);
    expect(f.host.requests[1]!.task).toContain(said.heading);
    expect(f.host.requests[1]!.task).toContain(`${said.origin}\nHalf of the tables are filled.`);
  });

  it("heads the previous baton's progress in it when it is read again after a restart", async () => {
    environment(other(language));
    const f = await started({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [groupChain] });
    f.host.add("origin", { title: TITLE, task: TASK });
    f.host.status("origin", "failed", QUOTA);
    await f.launch();
    await report(f, language);
    await f.active.reportFailure(f.host.failure("origin"));
    await f.ok(RPC.runsAnswer, { runId: f.run("origin")!.id, choice: { kind: "plan" } });
    await advanceUntil(f, () => f.run("origin")?.state === "running");
    await f.clock.advance(FAST_FAILURE_WINDOW_MS);
    f.host.status(f.run("origin")!.batons.at(-1)!.threadId, "failed", QUOTA, "The charts are still missing.");
    await advanceUntil(f, () => f.run("origin")?.state === "asking");
    // What was captured of the baton is gone with the restart, so the package reads it again.
    await f.launch();
    await f.ok(RPC.runsAnswer, { runId: f.run("origin")!.id, choice: { kind: "plan" } });
    await advanceUntil(f, () => f.run("origin")?.batons.length === 3);
    expect(f.host.requests[1]!.task).toContain(`${said.previous}\nThe charts are still missing.`);
  });

  it("tells the group, and the new member, in it", async () => {
    environment(other(language));
    const f = await memberFixture({ followUi: true });
    open.push(f);
    await report(f, language);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.host.groupNotices.length > 0);
    expect(f.host.groupNotices[0]!.content.startsWith(said.tag)).toBe(true);
    expect(f.host.requests[0]!.task).toContain(said.member);
  });

  it("answers a mistake of the page in it, however the answer is made", async () => {
    environment(other(language));
    const f = await started({ settings: { enabled: false } });
    await f.seed({ chains: [{ ...groupChain, steps: [] }] });
    await f.launch();
    await report(f, language);
    const { settingsRevision } = await f.ok(RPC.stateGet);
    const answers = [
      await f.rpc(RPC.runsCancel, { runId: "none" }),
      await f.rpc(RPC.runsCancel, {} as never),
      await f.rpc(RPC.settingsUpdate, { patch: {}, expectSettingsRevision: settingsRevision + 1 }),
      await f.rpc(RPC.settingsUpdate, { patch: { enabled: true }, expectSettingsRevision: settingsRevision }),
    ];
    expect(answers).toEqual([
      { error: { code: "NOT_FOUND", message: said.notFound } },
      { error: { code: "INVALID", message: said.invalid } },
      { error: { code: "STALE", message: said.stale } },
      { error: { code: "INVALID", message: said.noSteps } },
    ]);
    await report(f, other(language));
    expect(await errorOf(f)).toBe(words[other(language)].notFound);
  });

  it("sends the message that carries on in place in it, when the conversation has no words of the user's", async () => {
    environment(other(language));
    const f = await started({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [groupChain] });
    await f.launch();
    await report(f, language);
    f.host.add("origin", { task: "" });
    f.host.status("origin", "failed", QUOTA);
    await f.active.reportFailure(f.host.failure("origin"));
    await f.ok(RPC.runsAnswer, { runId: f.run("origin")!.id, choice: { kind: "resume" } });
    for (let step = 0; step < 6 && f.host.sends.length === 0; step++) await f.clock.advance(10 * 60_000);
    expect(f.host.sends.map(({ message }) => message)).toEqual([resumeMessage(language)]);
  });
});

const file = (f: Fixture) => path.join(f.dataDir, "ui-language.json");
const saved = async (f: Fixture) => JSON.parse(await readFile(file(f), "utf8")) as unknown;
const absent = async (f: Fixture) => expect(stat(file(f))).rejects.toMatchObject({ code: "ENOENT" });

/** The log's lines of one task, once there is one: the log is appended to without anything waiting for it. */
async function logged(f: Fixture, taskName: string): Promise<Record<string, unknown>[]> {
  let found: Record<string, unknown>[] = [];
  await vi.waitFor(async () => {
    const text = await readFile(path.join(f.dataDir, "backend.log"), "utf8").catch(() => "");
    found = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.taskName === taskName);
    expect(found).not.toEqual([]);
  }, { timeout: 10_000 });
  return found;
}

describe("W28: the report is kept (§16)", () => {
  it("writes in it again after a restart, before any interface has connected", async () => {
    environment("en");
    const { shown, spawn } = systemNotices();
    const f = await started({ notificationSpawn: spawn });
    await f.seed();
    await f.launch();
    await report(f, "zh");

    // While the restarted backend is still reading its state, its words are already in the language on file.
    const loading = deferred<void>();
    f.hooks.beforeRead = () => loading.promise;
    const backend = f.start();
    await vi.waitFor(async () => {
      expect(await f.rpc(RPC.threadLinksGet)).toEqual({ error: { code: "LOADING", message: "接力棒正在启动。" } });
    });
    delete f.hooks.beforeRead;
    loading.resolve();
    await backend.ready;
    await f.clock.advance();
    expect(await errorOf(f)).toBe(words.zh.notFound);
    f.active.freeze();
    await eventually(() => expect(shown.at(-1)).toEqual(["接力棒", "接力棒已冻结，请查看记录。"]));
  });

  it("is a file of its own, for the owner alone, written only when the language changes", async () => {
    environment("en");
    const f = await started();
    await f.seed();
    await f.launch();
    await report(f, "zh");
    expect(await saved(f)).toEqual({ version: 1, language: "zh" });
    expect((await stat(file(f))).mode & 0o777).toBe(0o600);
    await rm(file(f));
    await report(f, "zh");
    await absent(f);
    await report(f, "en");
    expect(await saved(f)).toEqual({ version: 1, language: "en" });
    // After a restart the backend knows what it has on file, and writes nothing for the same again.
    await f.launch();
    await rm(file(f));
    await report(f, "en");
    await absent(f);
  });

  it.each([
    ["is not JSON", "{", "CORRUPT_FILE"],
    ["has another version", '{"version":2,"language":"zh"}', "CORRUPT_FILE"],
    ["names another language", '{"version":1,"language":"fr"}', "CORRUPT_FILE"],
    ["has a field of its own", '{"version":1,"language":"zh","name":"x"}', "CORRUPT_FILE"],
    ["is not an object", '"zh"', "CORRUPT_FILE"],
    ["is more than 1 KiB", `{"version":1,"language":"zh"}${" ".repeat(1_024)}`, "TOO_LARGE"],
  ])("starts as if there were none when the file %s, and says so in one line", async (_name, content, errorCategory) => {
    environment("en");
    const f = await started();
    await f.seed();
    await writeFile(file(f), content, { mode: 0o600 });
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect(await errorOf(f)).toBe(words.en.notFound);
    expect(await logged(f, "uiLanguageRead")).toEqual([{ taskName: "uiLanguageRead", errorCategory }]);
    await report(f, "zh");
    expect(await saved(f)).toEqual({ version: 1, language: "zh" });
  });

  it("does not follow a link put in place of the file", async () => {
    environment("zh");
    const f = await started();
    await f.seed();
    const elsewhere = path.join(f.homeDir, "elsewhere.json");
    await writeFile(elsewhere, '{"version":1,"language":"en"}');
    await symlink(elsewhere, file(f));
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    // The environment decides: what the link points at was not read.
    expect(await errorOf(f)).toBe(words.zh.notFound);
    expect(await logged(f, "uiLanguageRead")).toHaveLength(1);
    await report(f, "zh");
    expect((await lstat(file(f))).isSymbolicLink()).toBe(false);
    expect(await readFile(elsewhere, "utf8")).toBe('{"version":1,"language":"en"}');
  });

  it("goes on with the report in memory when the file cannot be written", async () => {
    environment("en");
    const f = await started();
    await f.seed();
    await mkdir(path.join(file(f), "in-the-way"), { recursive: true });
    await f.launch();
    expect(await f.rpc(RPC.uiLanguage, { language: "zh" })).toEqual({ ok: {} });
    expect(await errorOf(f)).toBe(words.zh.notFound);
    expect(await logged(f, "uiLanguageWrite")).toEqual([{ taskName: "uiLanguageWrite", errorCategory: expect.any(String) }]);
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect((await readdir(f.dataDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps the languages of two backends in one process apart", async () => {
    environment("en");
    const one = await started();
    const two = await started();
    for (const f of [one, two]) {
      await f.seed();
      await f.launch();
    }
    await report(one, "zh");
    await report(two, "en");
    expect([await errorOf(one), await errorOf(two)]).toEqual([words.zh.notFound, words.en.notFound]);
    await report(two, "zh");
    await report(one, "en");
    expect([await errorOf(one), await errorOf(two)]).toEqual([words.en.notFound, words.zh.notFound]);
  });
});

/**
 * W28, rollback: 0.3.2 and 0.4.0-test.3 refuse fields they do not know, so neither the state nor the plugin's settings gain one. Their
 * stores are taken from their own commits, with the three files they need, so no copy of their rules can drift from them.
 */
describe.skipIf(!hasCommits("9dd7412", "df07499"))("W28: what 0.3.2 and 0.4.0-test.3 read", () => {
  const FILES = ["src/node/store.ts", "src/core/host-id.ts", "src/core/limits.ts", "src/core/redact.ts"];
  const root = fileURLToPath(new URL("../..", import.meta.url));
  let scratch: string;
  const stores: ((dir: string) => StateStore)[] = [];

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "relay-w28-"));
    for (const revision of ["9dd7412", "df07499"]) {
      for (const source of FILES) {
        await mkdir(path.join(scratch, revision, path.dirname(source)), { recursive: true });
        await writeFile(path.join(scratch, revision, source), execFileSync("git", ["show", `${revision}:${source}`], { cwd: root }));
      }
      const outfile = path.join(scratch, `store-${revision}.mjs`);
      await build({ entryPoints: [path.join(scratch, revision, FILES[0]!)], bundle: true, format: "esm", platform: "node", outfile, logLevel: "silent" });
      stores.push(((await import(/* @vite-ignore */ pathToFileURL(outfile).href)) as { createStore: (dir: string) => StateStore }).createStore);
    }
  });
  afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });

  it("leaves the state and the settings without a field of its own", async () => {
    environment("en");
    const f = await started({ settings: { askBeforeRelay: true } });
    await f.seed({ chains: [groupChain] });
    await f.launch();
    const settings = structuredClone(f.settings);
    const state = await readFile(path.join(f.dataDir, "state.json"), "utf8");
    await report(f, "zh");
    expect(f.settings).toEqual(settings);
    expect(await readFile(path.join(f.dataDir, "state.json"), "utf8")).toBe(state);

    f.host.add("origin", { task: TASK });
    f.host.status("origin", "failed", QUOTA);
    await f.active.reportFailure(f.host.failure("origin"));
    const written = JSON.parse(await readFile(path.join(f.dataDir, "state.json"), "utf8")) as unknown;
    expect(written).toMatchObject({ runs: [{ state: "asking" }] });
    for (const createStoreThen of stores) {
      const dir = await mkdtemp(path.join(scratch, "data-"));
      await copyFile(path.join(f.dataDir, "state.json"), path.join(dir, "state.json"));
      await expect(createStoreThen(dir).readState()).resolves.toEqual(written);
    }
  });
});
