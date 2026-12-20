// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot, createFakeBackend } from "../../scripts/screenshots/backend.js";
import type { AgentIcon } from "../../src/core/agent-icon.js";
import { HEALTH_POLL_INTERVAL_MS } from "../../src/core/limits.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary, StateSnapshot } from "../../src/core/rpc.js";
import type { PageApi } from "../../src/host/types.js";
import { ICON_SIZE } from "../../src/page/view.js";
import { mountPage, settle } from "./harness.js";

const NOW = new Date(2026, 11, 16, 10, 0, 0).valueOf();
const bitmap = (fill: number) => `data:image/png;base64,${Buffer.alloc(48, fill).toString("base64")}`;
const vector: AgentIcon = { iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h24v24H0z" }] } } };
const icons: Record<string, AgentIcon> = { codex: { icon: bitmap(1) }, "claude-code": { icon: bitmap(2), iconStyle: { borderRadius: 22 } }, pi: vector };

let page: ReturnType<typeof mountPage> | undefined;

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  page?.close();
  page = undefined;
  vi.useRealTimers();
});

const iconsOf = (scope: ParentNode, id?: string) =>
  [...scope.querySelectorAll<HTMLElement>(id ? `.rb-agent-icon[data-agent-icon="${id}"]` : ".rb-agent-icon")];
const idsOf = (scope: ParentNode) => iconsOf(scope).map((node) => node.dataset.agentIcon);
const step = (id: string) => page!.find(`[data-step-id="${id}"]`);

async function open(options: Parameters<typeof mountPage>[0] = {}) {
  page = mountPage({ icons, ...options });
  await settle();
  return page;
}

/** A backend that is the fake one, except for the icon call and the version that state.get shows. Both follow `served`. */
function versioned(initial: { version: string; icons: unknown }) {
  const backend = createFakeBackend(createDemoSnapshot());
  const served = { ...initial };
  const calls: string[] = [];
  const invoke: PageApi["backend"]["invoke"] = async (method, params) => {
    if (method === RPC_METHODS.harnessesIcons) {
      calls.push(served.version);
      return { ok: structuredClone(served) };
    }
    const result = await backend.invoke(method, params) as { ok?: StateSnapshot };
    return method === RPC_METHODS.stateGet && result.ok ? { ok: { ...result.ok, harnessIconsVersion: served.version } } : result;
  };
  return { served, calls, invoke };
}

describe("W17 agent icons on the relay chains page (design §14)", () => {
  it("draws each step's agent icon where the lettered square was, with no frame", async () => {
    await open();
    const cedar = step("step-cedar");
    const [image] = iconsOf(cedar, "codex") as HTMLImageElement[];
    expect(image?.tagName.toLowerCase()).toBe("img");
    expect(image?.getAttribute("src")).toBe(icons.codex!.icon);
    expect(image?.getAttribute("width")).toBe(String(ICON_SIZE.step));
    expect(image?.getAttribute("height")).toBe(String(ICON_SIZE.step));
    expect(image?.classList.contains("rb-step-icon")).toBe(true);
    expect(cedar.querySelector(".rb-avatar")).toBeNull();
    expect(cedar.querySelector(".rb-node")!.nextElementSibling).toBe(image);
    expect(iconsOf(step("step-lark"), "claude-code")[0]?.style.getPropertyValue("border-radius")).toBe("22%");
    // A vector follows the text color.
    const pi = iconsOf(step("step-wren"), "pi")[0]!;
    expect(pi.tagName.toLowerCase()).toBe("svg");
    expect(pi.style.getPropertyValue("fill")).toBe("currentcolor");
  });

  it("keeps the lettered square for an agent that has no icon, and for every agent until the icons arrive", async () => {
    const backend = createFakeBackend(createDemoSnapshot(), undefined, icons);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await open({ invoke: async (method, params) => {
      if (method === RPC_METHODS.harnessesIcons) await held;
      return backend.invoke(method, params);
    } });
    expect(page!.find('[data-step-id="step-cedar"] .rb-avatar').textContent).toBe("C");
    expect(page!.root.querySelector(".rb-agent-icon")).toBeNull();
    release();
    await settle();
    expect(step("step-cedar").querySelector(".rb-avatar")).toBeNull();
    expect(iconsOf(step("step-cedar"), "codex")).toHaveLength(1);
    // example-harness is not among the icons.
    expect(step("step-spare").querySelector(".rb-avatar")?.textContent).toBe("E");
    expect(iconsOf(step("step-spare"))).toHaveLength(0);
  });

  it("falls back to the initial when an icon does not load", async () => {
    await open();
    const image = iconsOf(step("step-cedar"), "codex")[0]!;
    image.dispatchEvent(new Event("error"));
    expect(step("step-cedar").querySelector(".rb-avatar")?.textContent).toBe("C");
    expect(step("step-cedar").querySelector(".rb-node")!.nextElementSibling?.className).toBe("rb-avatar");
  });

  it("shows no icon anywhere on any tab when the backend has none", async () => {
    await open({ icons: {} });
    for (const tab of ["chains", "records", "settings"] as const) {
      page!.tab(tab);
      expect(page!.root.querySelector(".rb-agent-icon"), tab).toBeNull();
    }
    page!.tab("chains");
    expect([...page!.root.querySelectorAll(".rb-step .rb-avatar")].map((node) => node.textContent)).toEqual(["C", "C", "P", "E"]);
  });

  it("puts the selected agent's icon beside the agent field of a step being edited, and not beside the other fields", async () => {
    await open();
    page!.find('[data-focus="step-step-cedar"]').click();
    const wrap = (key: string) => page!.find(`[data-focus="${key}-step-cedar"]`).closest(".rb-select-wrap")!;
    expect(idsOf(wrap("agent"))).toEqual(["codex"]);
    expect(iconsOf(wrap("agent"))[0]?.getAttribute("width")).toBe(String(ICON_SIZE.control));
    expect(iconsOf(wrap("model"))).toHaveLength(0);
    expect(iconsOf(wrap("thinking"))).toHaveLength(0);

    const agent = page!.find<HTMLSelectElement>('[data-focus="agent-step-cedar"]');
    agent.value = "claude-code";
    agent.dispatchEvent(new Event("change", { bubbles: true }));
    expect(idsOf(wrap("agent"))).toEqual(["claude-code"]);
    // An agent without an icon leaves the field as it was.
    const next = page!.find<HTMLSelectElement>('[data-focus="agent-step-cedar"]');
    next.value = "example-harness";
    next.dispatchEvent(new Event("change", { bubbles: true }));
    expect(iconsOf(wrap("agent"))).toHaveLength(0);
    expect(wrap("agent").classList.contains("rb-select-iconed")).toBe(false);
  });

  it("puts each agent's icon on its name tag and in the menu that assigns agents to a chain", async () => {
    await open();
    expect(idsOf(page!.find(".rb-tokens"))).toEqual(["codex"]);
    expect(page!.find(".rb-token .rb-agent-icon").getAttribute("width")).toBe(String(ICON_SIZE.text));
    const link = page!.find('[data-focus="assigned-to-claude-code"]');
    expect(idsOf(link)).toEqual(["claude-code"]);
    expect(link.textContent).toBe("Claude Code · Quick review");

    page!.find('[data-focus="assign-agents"]').click();
    const item = (id: string) => page!.find(`[data-focus="assign-${id}"]`);
    expect(idsOf(item("codex"))).toEqual(["codex"]);
    expect(idsOf(item("claude-code"))).toEqual(["claude-code"]);
    expect(idsOf(item("pi"))).toEqual(["pi"]);
    expect(idsOf(item("example-harness"))).toEqual([]);
    expect(item("pi").querySelector(".rb-menu-label")?.textContent).toBe("pi");
    // The icon comes first in the item, ahead of the name.
    expect(item("pi").firstElementChild).toBe(iconsOf(item("pi"))[0]);

    // The tag of an agent assigned to the selected chain.
    page!.find<HTMLButtonElement>('[data-focus="assigned-to-claude-code"]').click();
    expect(idsOf(page!.find(".rb-tokens"))).toEqual(["claude-code"]);
  });
});

describe("W17 agent icons on the records page", () => {
  function askingRun(): RunSummary {
    return {
      id: "ask-1", state: "asking", stateSince: NOW - 5_000, hold: false, sendRevoked: false, originThreadId: "demo-ask",
      originTitle: "Ask", cwd: "~/work/demo", chainName: "", chainId: "default",
      batons: [{ threadId: "demo-ask", harnessId: "codex", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "codex-usage" }],
      attempts: [],
      asking: {
        plannedStepId: "step-lark",
        options: [
          { stepId: "step-cedar", harnessId: "codex", modelId: "cedar-pro", pool: "codex", available: false, retryAt: NOW + 18 * 60_000 },
          { stepId: "step-lark", harnessId: "claude-code", modelId: "lark-mid", pool: "claude-code", available: true },
          { stepId: "step-spare", harnessId: "example-harness", pool: "weekend", available: true },
        ],
      },
    };
  }

  it("puts an icon before each baton's agent in a relay's summary line", async () => {
    await open();
    page!.tab("records");
    const meta = page!.find('[data-run-id="demo-running"] .rb-meta');
    expect(idsOf(meta)).toEqual(["claude-code", "codex"]);
    expect(meta.textContent).toContain("Claude Code");
    expect(meta.textContent).toContain("Codex");
    // Each icon sits just before its agent's name.
    const [first] = iconsOf(meta);
    expect(first!.nextSibling?.textContent).toBe("Claude Code");
    expect(first!.parentElement!.textContent).toBe("Claude Code");
  });

  it("puts an icon before the agent of a conversation that was not relayed", async () => {
    await open();
    page!.tab("records");
    const meta = page!.find('[data-record="incident"] .rb-meta');
    expect(idsOf(meta)).toEqual(["pi"]);
    expect(meta.textContent).toMatch(/ · pi$/u);
  });

  it("puts an icon before the agent of each step offered while asking, and none for an agent without one", async () => {
    const snapshot = createDemoSnapshot("en", NOW);
    snapshot.runs = [askingRun()];
    await open({ snapshot });
    page!.tab("records");
    page!.find<HTMLButtonElement>('[data-focus="ask-choose:ask-1"]').click();
    const option = (id: string) => page!.find(`[data-focus="ask-step:ask-1:${id}"]`);
    expect(idsOf(option("step-cedar"))).toEqual(["codex"]);
    expect(idsOf(option("step-lark"))).toEqual(["claude-code"]);
    expect(idsOf(option("step-spare"))).toEqual([]);
    expect(option("step-lark").querySelector(".rb-ask-opt-name")!.firstElementChild).toBe(iconsOf(option("step-lark"))[0]);
    expect(option("step-lark").querySelector(".rb-ask-opt-name")!.textContent).toContain("Claude Code");
  });
});

describe("W17 agent icons on the settings page", () => {
  it("puts the agent's icon at the start of a recent conversation's second line", async () => {
    await open();
    page!.tab("settings");
    const rows = [...page!.root.querySelectorAll<HTMLElement>(".rb-watch")];
    const meta = (index: number) => rows[index]!.querySelector(".rb-watch-meta")!;
    // codex, pi, pi, claude-code, pi.
    expect(rows.map((row) => idsOf(row.querySelector(".rb-watch-meta")!))).toEqual([["codex"], ["pi"], ["pi"], ["claude-code"], ["pi"]]);
    expect(meta(0).textContent).toContain("Codex · Default chain (By agent)");
    // The icon follows the dot of a running conversation and precedes the text.
    expect(meta(0).children[0]!.classList.contains("rb-dot")).toBe(true);
    expect(meta(0).children[1]).toBe(iconsOf(meta(0))[0]);
  });

  it("puts the next agent's icon before its name where a conversation's next step is shown", async () => {
    await open();
    page!.tab("settings");
    const next = (index: number) => page!.root.querySelectorAll<HTMLElement>(".rb-watch-next b")[index]!;
    // demo-index goes to Claude Code next. demo-review waits for a quota reset and names no agent.
    expect(idsOf(next(0))).toEqual(["claude-code"]);
    expect(next(0).textContent).toBe("Claude Code · Lark Mid");
    expect(idsOf(next(1))).toEqual([]);
  });
});

describe("W17 how the page reads the icons (design §13)", () => {
  it("reads them once, and again only when state.get shows another version", async () => {
    const source = versioned({ version: "v1", icons });
    await open({ invoke: source.invoke });
    expect(source.calls).toEqual(["v1"]);
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 2);
    expect(source.calls).toEqual(["v1"]);

    source.served.version = "v2";
    source.served.icons = { codex: { icon: bitmap(9) } };
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS);
    await settle();
    expect(source.calls).toEqual(["v1", "v2"]);
    expect(iconsOf(step("step-cedar"), "codex")[0]?.getAttribute("src")).toBe(bitmap(9));
    // The agents the new set leaves out are back to their lettered squares.
    expect(step("step-lark").querySelector(".rb-avatar")?.textContent).toBe("C");
  });

  it("keeps the icons through a change of language and of color scheme", async () => {
    await open();
    page!.setLocale("zh-CN");
    page!.setScheme("dark");
    expect(idsOf(step("step-cedar"))).toEqual(["codex"]);
    expect(page!.root.querySelector(".relay-baton-page")?.getAttribute("data-scheme")).toBe("dark");
  });

  it.each([
    ["an error reply", { error: { code: "LOADING", message: "starting" } }],
    ["a reply without icons", { ok: { version: "v1" } }],
    ["icons that are not an object", { ok: { version: "v1", icons: "nope" } }],
    ["a thrown error", undefined],
  ])("keeps every lettered square, and reads again at the next refresh, after %s", async (_label, reply) => {
    const backend = createFakeBackend(createDemoSnapshot());
    let calls = 0;
    await open({ invoke: async (method, params) => {
      if (method !== RPC_METHODS.harnessesIcons) return backend.invoke(method, params);
      calls++;
      if (reply === undefined) throw new Error("backend closed");
      return reply;
    } });
    expect(calls).toBe(1);
    expect(page!.root.querySelector(".rb-agent-icon")).toBeNull();
    expect(step("step-cedar").querySelector(".rb-avatar")?.textContent).toBe("C");
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS);
    expect(calls).toBe(2);
    expect(page!.root.querySelector(".relay-baton-page")).not.toBeNull();
  });

  it("does not draw an icon that fails the checks, whatever the backend sent", async () => {
    const hostile = {
      codex: { icon: "javascript:alert(1)" },
      "claude-code": { icon: "https://example.test/icon.png" },
      pi: { iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0\"/><script>alert(1)</script>" }] } } },
    };
    await open({ icons: hostile as never });
    expect(page!.root.querySelector(".rb-agent-icon")).toBeNull();
    expect(page!.root.querySelector("script")).toBeNull();
    expect(step("step-cedar").querySelector(".rb-avatar")?.textContent).toBe("C");
  });

  it("does not take the icon of an inherited property for an agent's", async () => {
    const snapshot = createDemoSnapshot();
    snapshot.chains[0]!.steps[0]!.harnessId = "constructor";
    await open({ snapshot });
    expect(iconsOf(step("step-cedar"))).toHaveLength(0);
    expect(step("step-cedar").querySelector(".rb-avatar")?.textContent).toBe("C");
  });

  it("does not replace what is being typed when the icons arrive", async () => {
    const backend = createFakeBackend(createDemoSnapshot(), undefined, icons);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await open({ invoke: async (method, params) => {
      if (method === RPC_METHODS.harnessesIcons) await held;
      return backend.invoke(method, params);
    } });
    page!.find('[data-focus="step-step-cedar"]').click();
    const pool = page!.find<HTMLInputElement>('[data-focus="pool-step-cedar"]');
    pool.focus();
    pool.value = "my-pool";
    release();
    await settle();
    // The field the person is in stays as it is, and the page catches up when they leave it.
    expect(page!.find('[data-focus="pool-step-cedar"]')).toBe(pool);
    expect(iconsOf(step("step-cedar"), "codex")).toHaveLength(0);
    pool.blur();
    await settle();
    expect(iconsOf(step("step-cedar"), "codex").length).toBeGreaterThan(0);
  });
});
