// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { AgentIcon } from "../../src/core/agent-icon.js";
import { ASK_POLL_INTERVAL_MS } from "../../src/core/limits.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary, StateSnapshot } from "../../src/core/rpc.js";
import type { BackendApi } from "../../src/host/types.js";
import { installAskCard } from "../../src/web/ask-card.js";

const NOW = Date.UTC(2026, 11, 16, 2, 0, 0);
const bitmap = (fill: number) => `data:image/png;base64,${Buffer.alloc(48, fill).toString("base64")}`;
const vector: AgentIcon = { iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h24v24H0z" }] } } };

function askingRun(id: string): RunSummary {
  return {
    id, state: "asking", stateSince: NOW - 5_000, hold: false, sendRevoked: false, originThreadId: `thread-${id}`,
    originTitle: `Conversation ${id}`, cwd: "~/work/app", chainName: "Main Chain", chainId: "default",
    batons: [{ threadId: `thread-${id}`, harnessId: "codex", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "codex-usage" }],
    attempts: [],
    asking: {
      plannedStepId: "step-claude",
      options: [
        { stepId: "step-claude", harnessId: "claude-code", modelId: "lark-mid", pool: "claude-code", available: true },
        { stepId: "step-codex", harnessId: "codex", modelId: "cedar-pro", pool: "codex", available: false, retryAt: NOW + 30 * 60_000 },
        { stepId: "step-pi", harnessId: "pi", modelId: "wren-mini", pool: "pi", available: true },
        { stepId: "step-other", harnessId: "example-harness", pool: "other", available: true },
      ],
    },
  };
}

let snapshot: StateSnapshot;
let served: { version: string; icons: unknown };
let iconCalls: number;
let reply: ((version: string) => unknown) | undefined;
let invoke: ReturnType<typeof vi.fn<BackendApi["invoke"]>>;
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible");
  document.documentElement.lang = "en";
  document.documentElement.className = "";
  snapshot = createDemoSnapshot("en", NOW);
  snapshot.runs = [];
  served = { version: "demo", icons: { codex: { icon: bitmap(1) }, "claude-code": { icon: bitmap(2) }, pi: vector } };
  iconCalls = 0;
  reply = undefined;
  invoke = vi.fn(async (method: string) => {
    if (method === RPC_METHODS.stateGet) return { ok: { ...structuredClone(snapshot), harnessIconsVersion: served.version } };
    if (method === RPC_METHODS.harnessesIcons) {
      iconCalls++;
      return reply ? reply(served.version) : { ok: structuredClone(served) };
    }
    throw new Error(`Unexpected method ${method}`);
  });
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function mountCard() {
  dispose = installAskCard({ backend: { invoke }, navigate: { openThread: async () => undefined } }, document, (region) => {
    document.body.append(region);
    return () => region.remove();
  });
  await vi.advanceTimersByTimeAsync(0);
}

const card = () => document.querySelector<HTMLElement>("[data-relay-baton-ask]")!;
const option = (id: string) => card().querySelector<HTMLElement>(`[data-ask-step="${id}"]`)!;
const iconIds = (scope: ParentNode) => [...scope.querySelectorAll<HTMLElement>(".rb-agent-icon")].map((node) => node.dataset.agentIcon);
async function pick(runId: string) {
  card().querySelector<HTMLButtonElement>(`[data-ask-choose="${runId}"]`)!.click();
  await vi.advanceTimersByTimeAsync(0);
}

describe("W17 agent icons on the floating ask card (design §14)", () => {
  it("puts each offered step's agent icon before its name, and none for an agent that has no icon", async () => {
    snapshot.runs = [askingRun("r1")];
    await mountCard();
    await pick("r1");
    expect(iconIds(option("r1:step-claude"))).toEqual(["claude-code"]);
    expect(iconIds(option("r1:step-codex"))).toEqual(["codex"]);
    expect(iconIds(option("r1:step-pi"))).toEqual(["pi"]);
    expect(iconIds(option("r1:step-other"))).toEqual([]);
    const name = option("r1:step-claude").querySelector(".rb-ask-opt-name")!;
    expect(name.firstElementChild?.getAttribute("src")).toBe((served.icons as Record<string, AgentIcon>)["claude-code"]!.icon);
    expect(name.firstElementChild?.getAttribute("width")).toBe("16");
    expect(name.textContent).toContain("Claude Code");
    expect(option("r1:step-pi").querySelector("svg.rb-agent-icon")).not.toBeNull();
  });

  it("does not ask for the icons while no run is waiting, and asks once when one is", async () => {
    await mountCard();
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS * 2);
    expect(iconCalls).toBe(0);

    snapshot.runs = [askingRun("r1")];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(iconCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS * 3);
    expect(iconCalls).toBe(1);
  });

  it("reads the icons again when state.get shows another version, and draws the new ones", async () => {
    snapshot.runs = [askingRun("r1")];
    await mountCard();
    await pick("r1");
    expect(option("r1:step-claude").querySelector(".rb-agent-icon")?.getAttribute("src")).toBe(bitmap(2));

    served = { version: "next", icons: { "claude-code": { icon: bitmap(7) } } };
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(iconCalls).toBe(2);
    expect(option("r1:step-claude").querySelector(".rb-agent-icon")?.getAttribute("src")).toBe(bitmap(7));
    expect(iconIds(option("r1:step-codex"))).toEqual([]);
  });

  it.each([
    ["an error reply", () => ({ error: { code: "LOADING", message: "starting" } })],
    ["a reply without icons", () => ({ ok: { version: "demo" } })],
    ["a thrown error", () => { throw new Error("backend closed"); }],
  ])("shows the card as it was, and tries again at the next poll, after %s", async (_label, answer) => {
    reply = answer;
    snapshot.runs = [askingRun("r1")];
    await mountCard();
    await pick("r1");
    expect(card().querySelector(".rb-ask-card")).not.toBeNull();
    expect(iconIds(card())).toEqual([]);
    expect(option("r1:step-claude").textContent).toContain("Claude Code");
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(iconCalls).toBe(2);
  });

  it("does not draw an icon that fails the checks", async () => {
    served = { version: "demo", icons: {
      codex: { icon: "javascript:alert(1)" }, "claude-code": { icon: "https://example.test/x.png" },
      pi: { iconStyle: { vector: { viewBox: "0 0 24 24", color: "red", paths: [{ d: "M0 0" }] } } },
    } };
    snapshot.runs = [askingRun("r1")];
    await mountCard();
    await pick("r1");
    expect(iconIds(card())).toEqual([]);
    expect(card().querySelector("script")).toBeNull();
  });

  it("carries the icon rules in the card's own stylesheet, limited to the card", async () => {
    snapshot.runs = [askingRun("r1")];
    await mountCard();
    const css = card().querySelector("style")!.textContent!;
    expect(css).toContain(".rb-ask-host .rb-agent-icon");
    expect(css).not.toMatch(/(^|\})\s*\.rb-agent-icon/u);
  });
});
