import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { selectChain } from "../../src/core/chain.js";
import type { Chain } from "../../src/core/model.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { deferred, eventually, fixture, fixtureChain } from "./fixture.js";
import type { Fixture } from "./fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const second: Chain = { id: "second", name: "Second", whenExhausted: "wait", steps: [{ id: "only-step", harnessId: "pi", enabled: true }] };
const third: Chain = { id: "third", name: "Third", whenExhausted: "wait", steps: [{ id: "third-step", harnessId: "claude-code", enabled: true }] };
// Four conversations and one agent are pinned to the chain that "default" names, as in the user's settings (2026-12-16).
const pinsToDefault = { chainByThread: { t1: "default", t2: "default", t3: "default", t4: "default" }, chainByHarness: { codex: "default" } };

async function logLines(f: Fixture): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(f.dataDir, "backend.log"), "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The log is written in the background: wait for an entry of this task, or for the end of a short wait when there is none. */
async function logged(f: Fixture, taskName: string, expected = 1): Promise<Record<string, unknown>[]> {
  const end = Date.now() + 1_500;
  for (;;) {
    const entries = (await logLines(f)).filter((entry) => entry.taskName === taskName);
    if (entries.length >= expected || Date.now() > end) return entries;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const settingsOf = async (f: Fixture) => (await f.ok(RPC.stateGet)).settings;

/**
 * Does this write change a setting? One that does takes a new settings revision. The list of links keeps a revision of its own in
 * the settings (§11.3) and the backend writes it at start-up without a new settings revision: that write is not what these tests are about.
 */
function changesSetting(f: Fixture, values: Record<string, unknown>): boolean {
  return (values.relaySettingsRevision as number) > ((f.settings.relaySettingsRevision as number | undefined) ?? 0);
}

describe("W17 parts 2 and 4: the pins that choose nothing go (D22, §12.1)", () => {
  it("removes every pin after start-up when there is one chain, changes nothing else, and logs how many went", async () => {
    const initial = {
      ...pinsToDefault, askBeforeRelay: true, excludeThreads: ["skip-me"], accent: "amber" as const,
      chainByThread: { ...pinsToDefault.chainByThread, dangling: "deleted-long-ago" },
    };
    const f = h = await fixture({ settings: initial });
    await f.seed();
    const writes: Record<string, unknown>[] = [];
    f.hooks.beforeSettingsWrite = (values) => { if (changesSetting(f, values)) writes.push(values); };
    await f.launch();
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));

    const settings = await settingsOf(f);
    // With one chain every pin is either to that chain, which chooses what no pin chooses, or to a chain that is gone (part 4).
    expect(settings.chainByThread).toEqual({});
    expect(settings.chainByHarness).toEqual({});
    // Everything else is as it was.
    expect(settings).toMatchObject({ askBeforeRelay: true, excludeThreads: ["skip-me"], accent: "amber", enabled: true, defaultChainId: "default" });
    // One write that changes a setting, through the settings write that a page's change uses, with a new settings revision.
    expect(writes).toHaveLength(1);
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(1);
    expect(writes[0]).toMatchObject({ relaySettingsRevision: 1 });

    // The log says how many, and names no conversation or agent.
    const entries = await logged(f, "chainPinsPruned");
    expect(entries).toEqual([{ taskName: "chainPinsPruned", removed: 6 }]);
  });

  it("does not write again at the next start-up, or leave a setting that was not asked for", async () => {
    const f = h = await fixture({ settings: pinsToDefault });
    await f.seed();
    await f.launch();
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
    const writes: unknown[] = [];
    f.hooks.beforeSettingsWrite = (values) => { if (changesSetting(f, values)) writes.push(values); };
    await f.launch();
    await f.clock.advance(60_000);
    expect(writes).toHaveLength(0);
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(1);
  });

  it("does not touch the pins, or write at all, when there are two chains and every pin names one of them", async () => {
    const f = h = await fixture({ settings: { ...pinsToDefault, chainByHarness: { codex: "second", pi: "default" } } });
    await f.seed({ chains: [fixtureChain, second] });
    const writes: unknown[] = [];
    f.hooks.beforeSettingsWrite = (values) => { if (changesSetting(f, values)) writes.push(values); };
    await f.launch();
    await f.clock.advance(60_000);
    expect(writes).toHaveLength(0);
    const settings = await settingsOf(f);
    expect(settings.chainByThread).toEqual(pinsToDefault.chainByThread);
    expect(settings.chainByHarness).toEqual({ codex: "second", pi: "default" });
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(0);
    expect(await logged(f, "chainPinsPruned", 0)).toEqual([]);
  });

  it("empties the pins when a deletion leaves one chain, those that named the chain that was deleted included", async () => {
    const f = h = await fixture({ settings: { chainByThread: { t1: "default", t2: "second", t3: "default" }, chainByHarness: { codex: "default", pi: "second" } } });
    await f.seed({ chains: [fixtureChain, second] });
    await f.launch();
    await f.clock.advance(5_000);
    expect(f.settings.chainByThread).toEqual({ t1: "default", t2: "second", t3: "default" });

    // The default chain cannot be deleted, so nothing changes and nothing is cleaned.
    const { revision } = await f.ok(RPC.stateGet);
    expect(await f.rpc(RPC.chainsDelete, { id: "default", expectRevision: revision })).toMatchObject({ error: { code: "CONFLICT" } });
    expect(await f.rpc(RPC.chainsDelete, { id: "second", expectRevision: revision + 99 })).toMatchObject({ error: { code: "STALE" } });
    await f.clock.advance(5_000);
    expect(f.settings.chainByThread).toEqual({ t1: "default", t2: "second", t3: "default" });

    expect(await f.ok(RPC.chainsDelete, { id: "second", expectRevision: revision })).toMatchObject({ chains: [{ id: "default" }] });
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
    expect(f.settings.chainByHarness).toEqual({});
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(1);
    expect(await logged(f, "chainPinsPruned")).toEqual([{ taskName: "chainPinsPruned", removed: 5 }]);
  });

  it("starts up, answers and keeps working when the settings cannot be written", async () => {
    const f = h = await fixture({ settings: pinsToDefault });
    await f.seed();
    let attempts = 0;
    f.hooks.beforeSettingsWrite = (values) => {
      if (!changesSetting(f, values)) return;
      attempts++;
      throw new Error("the disk is full");
    };
    await f.launch();
    await f.clock.advance(5_000);

    const state = await f.ok(RPC.stateGet);
    expect(state.health).toBe("ok");
    expect(state.settingsRevision).toBe(0);
    expect(state.settings.chainByThread).toEqual(pinsToDefault.chainByThread);
    // It tried once, logged the failure by its class, and does not try again on its own.
    await f.clock.advance(20 * 60_000);
    expect(attempts).toBe(1);
    expect(await logged(f, "pruneChainPins")).toEqual([{ taskName: "pruneChainPins", errorClass: "Error" }]);

    // Once the disk works, a page's own write still goes through, and the next start-up cleans up.
    delete f.hooks.beforeSettingsWrite;
    expect(await f.ok(RPC.settingsUpdate, { patch: { accent: "cyan" }, expectSettingsRevision: 0 })).toMatchObject({ settingsRevision: 1 });
    await f.launch();
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
    expect(f.settings.accent).toBe("cyan");
  });

  it("queues behind a page's write: a page that read before the cleanup gets STALE, and neither change is lost", async () => {
    const f = h = await fixture({ settings: pinsToDefault });
    await f.seed();
    const gate = deferred<void>();
    let held = false;
    // The first write that changes a setting waits at the host until the test lets it go.
    f.hooks.beforeSettingsWrite = async (values) => {
      if (held || !changesSetting(f, values)) return;
      held = true;
      await gate.promise;
    };
    // The cleanup's write is on its way and waits at the host. Start-up does not wait for it.
    const backend = f.start();
    await backend.ready;
    await f.clock.advance();
    expect((await f.ok(RPC.stateGet)).health).toBe("ok");
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(0);

    // A page that read revision 0 writes now. Its write queues behind the cleanup.
    const page = f.rpc(RPC.settingsUpdate, { patch: { accent: "amber" }, expectSettingsRevision: 0 });
    await f.clock.advance();
    gate.resolve();
    expect(await page).toMatchObject({ error: { code: "STALE" } });

    const after = await f.ok(RPC.stateGet);
    expect(after.settingsRevision).toBe(1);
    expect(after.settings.chainByThread).toEqual({});
    expect(after.settings.accent).not.toBe("amber");
    // The page reads again and writes with the revision it got. The cleanup stays, and so does the page's change.
    const written = await f.ok(RPC.settingsUpdate, { patch: { accent: "amber" }, expectSettingsRevision: 1 });
    expect(written.settingsRevision).toBe(2);
    expect(written.settings).toMatchObject({ accent: "amber", chainByThread: {}, chainByHarness: {} });
  });

  it("runs after a page's write that is already in the queue, from the settings that write left", async () => {
    const f = h = await fixture({ settings: pinsToDefault });
    await f.seed({ chains: [fixtureChain, second] });
    const gate = deferred<void>();
    let held = false;
    // The first write that changes a setting waits at the host until the test lets it go.
    f.hooks.beforeSettingsWrite = async (values) => {
      if (held || !changesSetting(f, values)) return;
      held = true;
      await gate.promise;
    };
    await f.launch();
    const { revision, settingsRevision } = await f.ok(RPC.stateGet);
    expect(settingsRevision).toBe(0);

    // A page's write is at the host. Meanwhile the second chain is deleted, which leaves one chain and asks for the cleanup.
    const page = f.rpc(RPC.settingsUpdate, { patch: { accent: "amber" }, expectSettingsRevision: 0 });
    await f.clock.advance();
    expect(await f.ok(RPC.chainsDelete, { id: "second", expectRevision: revision })).toMatchObject({ chains: [{ id: "default" }] });
    expect(f.settings.chainByThread).toEqual(pinsToDefault.chainByThread);

    gate.resolve();
    expect(await page).toMatchObject({ ok: { settingsRevision: 1 } });
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
    // The cleanup started from the settings the page's write left, so that write is still there.
    const settings = await settingsOf(f);
    expect(settings).toMatchObject({ accent: "amber", chainByHarness: {} });
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(2);
  });

  it("is asked for again by each deletion that leaves one chain", async () => {
    const f = h = await fixture({ settings: pinsToDefault });
    await f.seed({ chains: [fixtureChain, second] });
    await f.launch();
    expect(f.settings.chainByThread).toEqual(pinsToDefault.chainByThread);
    // Down to one chain, back to two, pin a conversation to the first, and down to one again.
    const { revision } = await f.ok(RPC.stateGet);
    await f.ok(RPC.chainsDelete, { id: "second", expectRevision: revision });
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
    const saved = await f.ok(RPC.chainsSave, { chain: second, expectRevision: (await f.ok(RPC.stateGet)).revision });
    expect(saved.chains).toHaveLength(2);
    await f.ok(RPC.threadsSetChain, { threadId: "t9", chainId: "default", expectSettingsRevision: (await f.ok(RPC.stateGet)).settingsRevision });
    expect(f.settings.chainByThread).toEqual({ t9: "default" });
    await f.ok(RPC.chainsDelete, { id: "second", expectRevision: (await f.ok(RPC.stateGet)).revision });
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
  });

  it("removes, with two chains, the pins that name a chain that is gone, and keeps the pins to the chains that are there", async () => {
    const f = h = await fixture({
      settings: {
        chainByThread: { t1: "default", t2: "second", t3: "gone", t4: "gone-too" },
        chainByHarness: { codex: "gone", pi: "second", claude: "default" },
      },
    });
    await f.seed({ chains: [fixtureChain, second] });
    await f.launch();
    await eventually(() => expect(f.settings.chainByThread).toEqual({ t1: "default", t2: "second" }));
    expect(f.settings.chainByHarness).toEqual({ pi: "second", claude: "default" });
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(1);
    expect(await logged(f, "chainPinsPruned")).toEqual([{ taskName: "chainPinsPruned", removed: 3 }]);
  });

  it("removes, after a deletion that leaves two chains, the pins that named the deleted chain, and keeps the others", async () => {
    const f = h = await fixture({
      settings: {
        chainByThread: { t1: "default", t2: "second", t3: "third", t4: "second" },
        chainByHarness: { codex: "second", pi: "third", claude: "default" },
      },
    });
    await f.seed({ chains: [fixtureChain, second, third] });
    await f.launch();
    await f.clock.advance(5_000);
    // Three chains, and every pin names one of them: nothing goes at start-up.
    expect(f.settings.chainByThread).toEqual({ t1: "default", t2: "second", t3: "third", t4: "second" });
    expect((await f.ok(RPC.stateGet)).settingsRevision).toBe(0);

    const { revision } = await f.ok(RPC.stateGet);
    expect(await f.ok(RPC.chainsDelete, { id: "second", expectRevision: revision })).toMatchObject({ chains: [{ id: "default" }, { id: "third" }] });
    await eventually(() => expect(f.settings.chainByThread).toEqual({ t1: "default", t3: "third" }));
    expect(f.settings.chainByHarness).toEqual({ pi: "third", claude: "default" });
    expect(await logged(f, "chainPinsPruned")).toEqual([{ taskName: "chainPinsPruned", removed: 3 }]);
    // No new time was added for it: a second deletion leaves one chain and empties the rest.
    const next = await f.ok(RPC.stateGet);
    await f.ok(RPC.chainsDelete, { id: "third", expectRevision: next.revision });
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
    expect(f.settings.chainByHarness).toEqual({});
  });

  it("lets a conversation use the chain of its agent once the dead pin of the conversation is gone", async () => {
    // Conversation T was pinned to chain X. X is deleted. T's agent (pi) is pinned to chain B.
    const chainX: Chain = { ...second, id: "chain-x", name: "X" };
    const chainB: Chain = { ...third, id: "chain-b", name: "B" };
    const f = h = await fixture({ settings: { chainByThread: { T: "chain-x" }, chainByHarness: { pi: "chain-b" } } });
    await f.seed({ chains: [fixtureChain, chainX, chainB] });
    await f.launch();
    await f.clock.advance(5_000);
    const origin = { threadId: "T", harnessId: "pi" };
    const before = await f.ok(RPC.stateGet);
    expect(selectChain(before.chains, before.settings, origin)).toMatchObject({ chain: { id: "chain-x" }, source: "thread" });

    await f.ok(RPC.chainsDelete, { id: "chain-x", expectRevision: before.revision });
    await eventually(() => expect(f.settings.chainByThread).toEqual({}));
    const after = await f.ok(RPC.stateGet);
    // With the dead pin in place T would have used the default chain. Now it uses its agent's chain.
    expect(selectChain(after.chains, after.settings, origin)).toMatchObject({ chain: { id: "chain-b" }, source: "harness" });
    expect(after.settings.chainByHarness).toEqual({ pi: "chain-b" });
  });

  it("changes no pin when the state has no chain, because then it cannot tell which pins are gone", async () => {
    const f = h = await fixture({ settings: pinsToDefault });
    await f.seed({ chains: [] });
    const writes: unknown[] = [];
    f.hooks.beforeSettingsWrite = (values) => { if (changesSetting(f, values)) writes.push(values); };
    await f.launch();
    await f.clock.advance(60_000);
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect(writes).toHaveLength(0);
    expect(f.settings.chainByThread).toEqual(pinsToDefault.chainByThread);
    expect(f.settings.chainByHarness).toEqual(pinsToDefault.chainByHarness);
    expect(await logged(f, "chainPinsPruned", 0)).toEqual([]);
  });

  it("changes no pin when the state could not be read", async () => {
    const f = h = await fixture({ settings: { ...pinsToDefault, chainByHarness: { codex: "gone" } } });
    await mkdir(f.dataDir, { recursive: true });
    await writeFile(path.join(f.dataDir, "state.json"), "{broken", { mode: 0o600 });
    const writes: unknown[] = [];
    f.hooks.beforeSettingsWrite = (values) => { if (changesSetting(f, values)) writes.push(values); };
    await f.launch();
    await f.clock.advance(180_000);
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "stateUnreadable" });
    expect(writes).toHaveLength(0);
    expect(f.settings.chainByThread).toEqual(pinsToDefault.chainByThread);
    expect(f.settings.chainByHarness).toEqual({ codex: "gone" });
    expect(await logged(f, "chainPinsPruned", 0)).toEqual([]);
  });

  it("changes no pin when the backend cannot write by the time the cleanup gets its turn", async () => {
    const pins = { chainByThread: { t1: "default", t2: "second" }, chainByHarness: { codex: "second" } };
    const f = h = await fixture({ settings: pins });
    await f.seed({ chains: [fixtureChain, second] });
    const writes: unknown[] = [];
    f.hooks.beforeSettingsWrite = (values) => { if (changesSetting(f, values)) writes.push(values); };
    await f.launch();
    await f.clock.advance(5_000);
    const { revision } = await f.ok(RPC.stateGet);

    // The backend freezes right after the deletion is saved, before the cleanup that the deletion asks for gets its turn. One chain is
    // left, so every pin would go, but a backend that cannot write leaves them as they are.
    f.hooks.afterWrite = () => { f.active.freeze(); };
    expect(await f.ok(RPC.chainsDelete, { id: "second", expectRevision: revision })).toMatchObject({ chains: [{ id: "default" }] });
    delete f.hooks.afterWrite;
    await f.clock.advance(5_000);
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "faulted" });
    expect(writes).toHaveLength(0);
    expect(f.settings.chainByThread).toEqual(pins.chainByThread);
    expect(f.settings.chainByHarness).toEqual(pins.chainByHarness);
    // It does not try and fail: a backend that cannot write is already reported, and the cleanup just stays out of it.
    expect(await logged(f, "pruneChainPins", 0)).toEqual([]);
    expect(await logged(f, "chainPinsPruned", 0)).toEqual([]);
  });
});
