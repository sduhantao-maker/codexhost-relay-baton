import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarnessCatalog } from "../../src/backend/catalog.js";
import { registerRpc } from "../../src/backend/rpc.js";
import type { RpcRuntime } from "../../src/backend/rpc.js";
import { Scheduler } from "../../src/backend/scheduler.js";
import { MAX_AGENT_ICON_BYTES, MAX_RPC_RETURN_BYTES } from "../../src/core/limits.js";
import type { Clock, HarnessInspection } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import type { BackendContext, HarnessPresentation } from "../../src/host/types.js";
import { eventually, fixture } from "./fixture.js";
import type { Fixture } from "./fixture.js";

const clock: Clock = {
  now: () => Date.now(),
  setTimeout(task, delay) {
    const timer = setTimeout(task, delay);
    return () => clearTimeout(timer);
  },
};
const dataUrl = (bytes: number, fill = 5) => `data:image/png;base64,${Buffer.alloc(bytes, fill).toString("base64")}`;
const png = dataUrl(64);
const packaged = readFileSync(new URL("../../assets/agents/codex.png", import.meta.url));
const codexIcon = `data:image/png;base64,${packaged.toString("base64")}`;
const vector = { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h24v24H0z", fillRule: "evenodd" as const }] };

let h: Fixture | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await h?.cleanup();
  h = undefined;
});

type Describe = BackendContext["harnesses"]["describe"];

async function startedCatalog(listed: () => string[], describePresentation: Describe) {
  vi.useFakeTimers();
  const inspectHarness = vi.fn(async (harnessId: string): Promise<HarnessInspection> => ({
    harnessId, inspection: { status: "ready", catalog: { models: [], thinkingOptions: [] } },
  }));
  const catalog = createHarnessCatalog({
    clock, scheduler: new Scheduler(clock), api: { listHarnesses: async () => ({ harnesses: listed() }), inspectHarness },
    canRefresh: () => true, describe: describePresentation,
  });
  catalog.start();
  await vi.advanceTimersByTimeAsync(0);
  return catalog;
}

// The reference icon, copied from the CodexHost installation package. It is among the design sketches (docs/design/icon/agents/all/codex.png),
// which are not in the public repository, so this holds its SHA-256 where it used to read that file (D28).
const CODEX_ICON_SHA256 = "2e482fe0c3327dd7cf6ec32aa6094ea5d2a6177996f9292051fcf029a010fc2d";

describe("W17 the packaged Codex icon", () => {
  it("is a byte-for-byte copy of the reference icon, within the host's icon limit", () => {
    expect(createHash("sha256").update(packaged).digest("hex")).toBe(CODEX_ICON_SHA256);
    expect(packaged.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(packaged.length).toBeLessThanOrEqual(MAX_AGENT_ICON_BYTES);
  });
});

describe("W17 the catalog keeps the icons the host describes (design §13)", () => {
  it("keeps the icon and its styling for each agent, after checking them again", async () => {
    const styled = { background: "#ffffff", borderRadius: 20, paddingRatio: 0.1 };
    const catalog = await startedCatalog(() => ["claude-code", "pi", "antigravity", "workbuddy"], async (id): Promise<HarnessPresentation | null> => ({
      "claude-code": { id, name: "Claude Code", icon: png, iconStyle: styled },
      pi: { id, name: "pi", iconStyle: { vector } },
      // A remote address is not an image the plugin may show, and a name alone is not an icon.
      antigravity: { id, name: "Antigravity", icon: "https://example.test/a.png" },
      workbuddy: { id, name: "WorkBuddy" },
    }[id as "pi"] ?? null));
    expect(catalog.icons().icons).toEqual({ "claude-code": { icon: png, iconStyle: styled }, pi: { iconStyle: { vector } } });
    expect(catalog.snapshot().harnesses.map(({ id, name }) => [id, name])).toEqual([
      ["claude-code", "Claude Code"], ["pi", "pi"], ["antigravity", "Antigravity"], ["workbuddy", "WorkBuddy"],
    ]);
    catalog.stop();
  });

  it("drops the field that fails its check and keeps the rest", async () => {
    const catalog = await startedCatalog(() => ["claude-code", "pi"], async (id): Promise<HarnessPresentation | null> => id === "pi"
      ? { id, name: "pi", icon: png, iconStyle: { vector: { ...vector, color: "red" } } }
      : { id, name: "Claude Code", icon: png, iconStyle: { background: "white", borderRadius: 61 } as never });
    expect(catalog.icons().icons).toEqual({ "claude-code": { icon: png }, pi: { icon: png } });
    catalog.stop();
  });

  it("does not keep an icon above 128 KiB", async () => {
    const catalog = await startedCatalog(() => ["claude-code", "pi"], async (id) => ({
      id, name: id, icon: id === "pi" ? dataUrl(MAX_AGENT_ICON_BYTES + 1) : dataUrl(MAX_AGENT_ICON_BYTES),
    }));
    expect(Object.keys(catalog.icons().icons)).toEqual(["claude-code"]);
    catalog.stop();
  });

  it("gives Codex the packaged icon, since the host describes it with a name only", async () => {
    const catalog = await startedCatalog(() => ["codex", "pi"], async (id) => ({ id, name: id === "codex" ? "Codex" : "pi" }));
    expect(catalog.icons().icons).toEqual({ codex: { icon: codexIcon } });
    catalog.stop();
  });

  it("prefers the host's icon for Codex once it gives one", async () => {
    const hosted = { icon: dataUrl(48, 9), iconStyle: { borderRadius: 18 } };
    const catalog = await startedCatalog(() => ["codex"], async (id) => ({ id, name: "Codex", ...hosted }));
    expect(catalog.icons().icons).toEqual({ codex: hosted });
    catalog.stop();
  });

  it("falls back to the packaged icon when the host's Codex icon fails its checks", async () => {
    const catalog = await startedCatalog(() => ["codex"], async (id) => ({ id, name: "Codex", icon: "https://example.test/codex.png" }));
    expect(catalog.icons().icons).toEqual({ codex: { icon: codexIcon } });
    catalog.stop();
  });

  it("publishes the catalog when describe fails, throws or never answers, and keeps only the packaged icon", async () => {
    for (const describePresentation of [
      (async () => { throw new Error("host closed"); }) as Describe,
      (() => { throw new Error("no such method"); }) as Describe,
      (() => new Promise(() => {})) as Describe,
      (async () => ({ id: "someone-else", name: "Other", icon: png })) as Describe,
    ]) {
      const catalog = await startedCatalog(() => ["codex", "pi"], describePresentation);
      expect(catalog.snapshot().harnesses.map(({ id }) => id)).toEqual(["codex", "pi"]);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(catalog.icons().icons).toEqual({ codex: { icon: codexIcon } });
      catalog.stop();
    }
  });

  it("lists icons only for agents that are in the catalog now", async () => {
    let listed = ["claude-code", "pi"];
    const catalog = await startedCatalog(() => listed, async (id) => ({ id, name: id, icon: png }));
    expect(Object.keys(catalog.icons().icons)).toEqual(["claude-code", "pi"]);
    listed = ["pi"];
    catalog.refresh(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(Object.keys(catalog.icons().icons)).toEqual(["pi"]);
    catalog.stop();
  });

  it("puts the agents in one at a time and leaves out the ones that no longer fit, without an error", async () => {
    const big = dataUrl(MAX_AGENT_ICON_BYTES);
    const ids = ["codex", "a", "b", "c", "d", "e", "f", "tiny"];
    const catalog = await startedCatalog(() => ids, async (id) => ({ id, name: id, ...(id === "codex" ? {} : { icon: id === "tiny" ? png : big }) }));
    const { icons, version } = catalog.icons();
    // The packaged Codex icon and five 128 KiB icons fit under the limit. The sixth does not, and the small one after it does.
    expect(Object.keys(icons)).toEqual(["codex", "a", "b", "c", "d", "e", "tiny"]);
    expect(Buffer.byteLength(JSON.stringify({ ok: { version, icons } }))).toBeLessThanOrEqual(MAX_RPC_RETURN_BYTES);
    expect(Buffer.byteLength(JSON.stringify({ ok: { version, icons } }))).toBeGreaterThan(MAX_RPC_RETURN_BYTES - 2 * 175_000);
    catalog.stop();
  });

  it("changes the version only when the icons change", async () => {
    let icon = png;
    const catalog = await startedCatalog(() => ["claude-code", "pi"], async (id) => ({ id, name: id, ...(id === "pi" ? { icon } : {}) }));
    const first = catalog.icons().version;
    expect(first).toMatch(/^[0-9a-f]{12}$/u);
    catalog.refresh(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.icons().version).toBe(first);
    icon = dataUrl(80, 6);
    catalog.refresh(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.icons().version).not.toBe(first);
    expect(catalog.icons().icons.pi).toEqual({ icon });
    catalog.stop();
  });

  it("keeps an icon that arrives after the catalog is published", async () => {
    let answer!: (presentation: HarnessPresentation) => void;
    const catalog = await startedCatalog(() => ["pi"], (id) => new Promise((resolve) => { answer = (presentation) => resolve({ ...presentation, id }); }));
    const before = catalog.icons();
    expect(before.icons).toEqual({});
    answer({ id: "pi", name: "pi", icon: png });
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.icons().icons).toEqual({ pi: { icon: png } });
    expect(catalog.icons().version).not.toBe(before.version);
    catalog.stop();
  });

  it("does not show the icons of a host generation that has ended, as it does not show its names", async () => {
    vi.useFakeTimers();
    let generation = "first";
    let describePresentation: Describe = async (id) => ({ id, name: `Agent ${id}`, icon: png });
    const catalog = createHarnessCatalog({
      clock, scheduler: new Scheduler(clock), canRefresh: () => true, generation: () => generation,
      api: {
        listHarnesses: async () => ({ harnesses: ["codex", "pi"] }),
        inspectHarness: async (harnessId): Promise<HarnessInspection> => ({ harnessId, inspection: { status: "ready", catalog: { models: [], thinkingOptions: [] } } }),
      },
      describe: (id) => describePresentation(id),
    });
    catalog.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.icons().icons).toEqual({ codex: { icon: png }, pi: { icon: png } });

    // The host restarts: the new generation lists the same agents, and it has not described any of them yet.
    generation = "second";
    describePresentation = () => new Promise(() => {});
    catalog.refresh(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.icons().icons).toEqual({ codex: { icon: codexIcon } });
    expect(catalog.snapshot().harnesses.map(({ name }) => name)).toEqual(["Codex", "pi"]);

    // Once the new generation describes them, its icons are the ones shown.
    const later = dataUrl(80, 8);
    describePresentation = async (id) => ({ id, name: id, icon: later });
    catalog.refresh(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.icons().icons).toEqual({ codex: { icon: later }, pi: { icon: later } });
    catalog.stop();
  });

  it("forgets what the host described when it stops, as it does with the names", async () => {
    const catalog = await startedCatalog(() => ["codex", "pi"], async (id) => ({ id, name: id, icon: png }));
    expect(catalog.icons().icons).toEqual({ codex: { icon: png }, pi: { icon: png } });
    catalog.stop();
    // Only the packaged Codex icon is left: the next host may describe the agents differently.
    expect(catalog.icons().icons).toEqual({ codex: { icon: codexIcon } });
  });
});

describe("W17 the icon call and the state snapshot (design §13)", () => {
  async function iconBackend(describePresentation: Describe) {
    const f = h = await fixture();
    f.ctx.harnesses.describe = describePresentation;
    await f.launch();
    return f;
  }

  it("keeps icon data out of state.get and gives it only a short version", async () => {
    const f = await iconBackend(async (id) => ({ id, name: id, icon: png, iconStyle: { background: "#ffffff", borderRadius: 12 } }));
    let state = await f.ok(RPC.stateGet);
    await eventually(async () => { state = await f.ok(RPC.stateGet); expect(state.harnessIconsVersion).toMatch(/^[0-9a-f]{12}$/u); });
    const text = JSON.stringify(state);
    expect(text).not.toContain("data:image");
    expect(text).not.toContain("iconStyle");
    expect(text).not.toContain("\"icon\"");
    expect(text.length).toBeLessThan(20_000);
  });

  it("serves the icons in one separate call, tagged with the version state.get shows", async () => {
    const f = await iconBackend(async (id) => ({ id, name: id, icon: png }));
    await eventually(async () => {
      const state = await f.ok(RPC.stateGet);
      const icons = await f.ok(RPC.harnessesIcons);
      expect(icons.version).toBe(state.harnessIconsVersion);
      expect(Object.keys(icons.icons).sort()).toEqual(["claude-code", "codex", "pi"]);
    });
    const { icons } = await f.ok(RPC.harnessesIcons);
    expect(icons["claude-code"]).toEqual({ icon: png });
    expect(icons.codex).toEqual({ icon: png });
  });

  it("uses the packaged Codex icon when the host describes Codex without one", async () => {
    const f = await iconBackend(async (id) => ({ id, name: id }));
    await eventually(async () => expect((await f.ok(RPC.harnessesIcons)).icons).toEqual({ codex: { icon: codexIcon } }));
  });

  it("answers LOADING while the backend is starting and the icons once it is ready", async () => {
    const f = h = await fixture();
    const backend = f.start();
    expect(await f.rpc(RPC.harnessesIcons)).toMatchObject({ error: { code: "LOADING" } });
    await backend.ready;
    await f.clock.advance();
    expect(await f.rpc(RPC.harnessesIcons)).toHaveProperty("ok.icons");
  });

  it("keeps the catalog and state.get working when describe fails", async () => {
    const f = await iconBackend(async () => { throw new Error("describe is down"); });
    const state = await f.ok(RPC.stateGet);
    expect(state.harnesses.map(({ id }) => id).sort()).toEqual(["claude-code", "codex", "pi"]);
    expect(state.harnessIconsVersion).toMatch(/^[0-9a-f]{12}$/u);
  });
});

describe("W17 the icon call in the RPC layer", () => {
  it("is registered as a read call that answers with the runtime's icons", async () => {
    const handlers = new Map<string, (params: unknown) => unknown>();
    const icons = { version: "abc123abc123", icons: { pi: { icon: png } } };
    const getHarnessIcons = vi.fn(() => icons);
    let health = "ok";
    registerRpc({ handle: (method, handler) => { handlers.set(method, handler); } }, {
      clock, getHealth: () => ({ health, heartbeatAt: 0, lastScanAt: 0, monitoring: false }), getHarnessIcons, language: () => "en",
    } as unknown as RpcRuntime);
    expect(RPC.harnessesIcons).toBe("harnesses.icons");
    expect(await handlers.get(RPC.harnessesIcons)!(undefined)).toEqual({ ok: icons });
    expect(getHarnessIcons).toHaveBeenCalledOnce();
    // A read call stays available when the backend is frozen, so the page keeps its icons.
    health = "faulted";
    expect(await handlers.get(RPC.harnessesIcons)!(undefined)).toEqual({ ok: icons });
    health = "loading";
    expect(await handlers.get(RPC.harnessesIcons)!(undefined)).toMatchObject({ error: { code: "LOADING" } });
  });
});
