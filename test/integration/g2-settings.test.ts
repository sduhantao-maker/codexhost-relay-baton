import { afterEach, describe, expect, it } from "vitest";
import { parseSettings, RpcFailure, settingsForStorage } from "../../src/backend/rpc.js";
import { MAX_SETTINGS_BYTES } from "../../src/core/limits.js";
import type { Settings } from "../../src/core/model.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { fixture, type Fixture } from "./fixture.js";

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const base: Settings = {
  enabled: false, defaultChainId: "default", chainByHarness: {}, chainByThread: {}, excludeThreads: [], excludeFolders: [],
  graceMs: 90_000, maxHops: 6, maxConcurrentStarts: 1, keepAwake: "watching", readHostLog: true, relayChildren: true,
  groupMembers: "relay", askBeforeRelay: false, accent: "ink", glass: true, threadLinksRevision: "",
};

describe("G2 groupMembers setting (design §5, §6.12)", () => {
  it("defaults to relay, keeps a written remind across a restart, and refuses anything else", async () => {
    const f = h = await fixture();
    await f.seed();
    await f.launch();
    const first = await f.ok(RPC.stateGet);
    expect(first.settings.groupMembers).toBe("relay");

    for (const patch of [{ groupMembers: "later" }, { groupMembers: true }, { groupMembers: null }]) {
      expect(await f.rpc(RPC.settingsUpdate, { patch: patch as never, expectSettingsRevision: first.settingsRevision }))
        .toMatchObject({ error: { code: "INVALID" } });
    }
    expect((await f.ok(RPC.stateGet)).settings.groupMembers).toBe("relay");

    const written = await f.ok(RPC.settingsUpdate, { patch: { groupMembers: "remind" }, expectSettingsRevision: first.settingsRevision });
    expect(written).toMatchObject({ settings: { groupMembers: "remind" }, settingsRevision: first.settingsRevision + 1 });
    expect(f.settings).toMatchObject({ groupMembers: "remind" });
    expect(await f.rpc(RPC.settingsUpdate, { patch: { groupMembers: "relay" }, expectSettingsRevision: first.settingsRevision }))
      .toMatchObject({ error: { code: "STALE" } });

    await f.launch();
    expect((await f.ok(RPC.stateGet)).settings.groupMembers).toBe("remind");
  });

  it("reads a configuration saved before G2, which has no groupMembers, as relay", async () => {
    const f = h = await fixture();
    await f.seed();
    await f.launch();
    const { groupMembers, ...older } = (await f.ok(RPC.stateGet)).settings;
    expect(groupMembers).toBe("relay");
    await f.ctx.writeSettings({ ...older, relaySettingsRevision: 3 });
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect((await f.ok(RPC.stateGet)).settings.groupMembers).toBe("relay");
  });

  it("freezes on a stored value that is not relay or remind, like any other bad setting", async () => {
    const f = h = await fixture();
    await f.ctx.writeSettings({ groupMembers: "yes" });
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "faulted" });
  });

  it.each([
    ["neither groupMembers nor relayChildren", ["groupMembers", "relayChildren"]],
    ["relayChildren but no groupMembers", ["groupMembers"]],
  ] as const)("keeps a full-size legacy configuration with %s writable for automatic link revisions", async (_name, absent) => {
    const f = h = await fixture();
    await f.launch();
    const current: Record<string, unknown> = { ...(await f.ok(RPC.stateGet)).settings };
    for (const name of absent) delete current[name];
    const saved = { ...current, excludeFolders: Array.from({ length: 70 }, (_, i) => `/folder-${i}/`),
      threadLinksRevision: "0".repeat(64), relaySettingsRevision: 1 } as Record<string, unknown> & { excludeFolders: string[] };
    // This was exactly admissible when the older writer reserved room for its largest revision.
    let padding = MAX_SETTINGS_BYTES - Buffer.byteLength(JSON.stringify({ ...saved, relaySettingsRevision: Number.MAX_SAFE_INTEGER }));
    for (let i = 0; i < saved.excludeFolders.length && padding > 0; i++) {
      const size = Math.min(padding, 4096 - saved.excludeFolders[i]!.length);
      saved.excludeFolders[i] += "x".repeat(size);
      padding -= size;
    }
    expect(padding).toBe(0);
    await f.ctx.writeSettings(saved);
    await f.launch();
    expect(await f.ok(RPC.healthGet)).toMatchObject({ health: "ok" });
    expect((await f.ok(RPC.stateGet)).settings).toMatchObject({ groupMembers: "relay", relayChildren: true });
    expect(f.settings.threadLinksRevision).not.toBe(saved.threadLinksRevision);
    expect(Buffer.byteLength(JSON.stringify(f.settings))).toBeLessThanOrEqual(MAX_SETTINGS_BYTES);
  });
});

describe("settingsForStorage with the settings added later", () => {
  const folders = (extra: number) => {
    const list = Array.from({ length: 70 }, (_, i) => `/folder-${i}/`);
    const probe = { ...base, excludeFolders: list };
    let padding = MAX_SETTINGS_BYTES - Buffer.byteLength(JSON.stringify({ ...probe, relaySettingsRevision: 1 })) + extra;
    for (let i = 0; i < list.length && padding > 0; i++) {
      const size = Math.min(padding, 4096 - list[i]!.length);
      list[i] += "x".repeat(size);
      padding -= size;
    }
    expect(padding).toBe(0);
    return list;
  };

  it("leaves out default askBeforeRelay, groupMembers and relayChildren in reverse chronological order as needed", () => {
    // 10 bytes over: dropping askBeforeRelay is enough. 30 bytes over: groupMembers goes too. 55 bytes over: relayChildren goes too.
    const small = settingsForStorage({ ...base, excludeFolders: folders(10) }, 1, true);
    expect(small).not.toHaveProperty("askBeforeRelay");
    expect(small).toHaveProperty("groupMembers", "relay");
    expect(small).toHaveProperty("relayChildren", true);
    const medium = settingsForStorage({ ...base, excludeFolders: folders(30) }, 1, true);
    expect(medium).not.toHaveProperty("askBeforeRelay");
    expect(medium).not.toHaveProperty("groupMembers");
    expect(medium).toHaveProperty("relayChildren", true);
    const large = settingsForStorage({ ...base, excludeFolders: folders(55) }, 1, true);
    expect(large).not.toHaveProperty("askBeforeRelay");
    expect(large).not.toHaveProperty("groupMembers");
    expect(large).not.toHaveProperty("relayChildren");
    for (const payload of [small, medium, large]) expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(MAX_SETTINGS_BYTES);
  });

  it("never drops a remind choice, and a user write that does not fit is refused", () => {
    const tooBig: Settings = { ...base, groupMembers: "remind", excludeFolders: folders(30) };
    expect(() => settingsForStorage(tooBig, 1, true)).toThrow(RpcFailure);
    const defaults: Settings = { ...base, excludeFolders: folders(30) };
    expect(() => settingsForStorage(defaults, 1, false)).toThrow(RpcFailure);
    const trimmed = settingsForStorage(defaults, 1, true);
    expect(trimmed).not.toHaveProperty("askBeforeRelay");
    expect(trimmed).not.toHaveProperty("groupMembers");
    expect(Buffer.byteLength(JSON.stringify(trimmed))).toBeLessThanOrEqual(MAX_SETTINGS_BYTES);
  });

  it("validates groupMembers in parseSettings", () => {
    expect(parseSettings({ ...base }).groupMembers).toBe("relay");
    expect(parseSettings({ ...base, groupMembers: "remind" }).groupMembers).toBe("remind");
    expect(() => parseSettings({ ...base, groupMembers: "off" })).toThrow(RpcFailure);
    const { groupMembers, ...without } = base;
    expect(groupMembers).toBe("relay");
    expect(() => parseSettings(without)).toThrow(RpcFailure);
  });
});
