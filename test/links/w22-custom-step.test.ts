// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { AgentIcon } from "../../src/core/agent-icon.js";
import { ASK_POLL_INTERVAL_MS } from "../../src/core/limits.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary, StateSnapshot } from "../../src/core/rpc.js";
import type { BackendApi } from "../../src/host/types.js";
import { installAskCard } from "../../src/web/ask-card.js";

const NOW = Date.UTC(2026, 11, 19, 8, 0, 0);
const bitmap = (fill: number) => `data:image/png;base64,${Buffer.alloc(48, fill).toString("base64")}`;
const icons: Record<string, AgentIcon> = { codex: { icon: bitmap(1) }, "claude-code": { icon: bitmap(2) } };

function askingRun(id: string, patch: Partial<RunSummary> = {}): RunSummary {
  return {
    id, state: "asking", stateSince: NOW - 5_000, hold: false, sendRevoked: false, originThreadId: `thread-${id}`,
    originTitle: `Conversation ${id}`, cwd: "~/work/app", chainName: "Main Chain", chainId: "default",
    batons: [{ threadId: `thread-${id}`, harnessId: "claude-code", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "external-log-rate" }],
    attempts: [],
    asking: {
      plannedStepId: "step-pi",
      options: [
        { stepId: "step-claude", harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "high", pool: "claude-code", available: true },
        { stepId: "step-codex", harnessId: "codex", modelId: "cedar-pro", pool: "codex", available: false, retryAt: NOW + 30 * 60_000 },
        { stepId: "step-pi", harnessId: "pi", modelId: "wren-mini", pool: "weekend", available: false, noAutoRecovery: true },
        { stepId: "step-old", harnessId: "pi", pool: "pi", available: false, rejected: true },
      ],
    },
    ...patch,
  };
}

let snapshot: StateSnapshot;
let invoke: ReturnType<typeof vi.fn<BackendApi["invoke"]>>;
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible");
  document.documentElement.lang = "zh-CN";
  document.documentElement.className = "";
  snapshot = createDemoSnapshot("zh-CN", NOW);
  snapshot.runs = [askingRun("r1")];
  invoke = vi.fn(async (method: string) => {
    if (method === RPC_METHODS.stateGet) return { ok: { ...structuredClone(snapshot), harnessIconsVersion: "demo" } };
    if (method === RPC_METHODS.harnessesIcons) return { ok: { version: "demo", icons } };
    if (method === RPC_METHODS.runsAnswer) {
      snapshot.runs = [];
      return { ok: askingRun("r1", { state: "packing" }) };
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

const host = () => document.querySelector<HTMLElement>("[data-relay-baton-ask]")!;
const field = (name: "agent" | "model" | "thinking") => host().querySelector<HTMLSelectElement>(`[data-custom-step] select[data-custom-field="${name}"]`)!;
const texts = (select: HTMLSelectElement) => [...select.options].map((option) => option.textContent);
const values = (select: HTMLSelectElement) => [...select.options].map((option) => option.value);
const choose = async (select: HTMLSelectElement, value: string) => {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);
};
async function openCustom() {
  await mountCard();
  host().querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')!.click();
  host().querySelector<HTMLButtonElement>('[data-ask-custom="r1"]')!.click();
  await vi.advanceTimersByTimeAsync(0);
}

describe("W22 part C: the card lets the user choose another agent, model and thinking level (D27)", () => {
  it("lists the steps of the chain, with the ones that are out and refused enabled, then 自选…", async () => {
    await mountCard();
    host().querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')!.click();
    const picker = host().querySelector(".rb-ask-picker")!;
    expect([...picker.querySelectorAll("[data-ask-step], [data-ask-custom]")].map((node) => node.getAttribute("data-ask-step") ?? `custom:${node.getAttribute("data-ask-custom")}`)).toEqual([
      "r1:step-claude", "r1:step-codex", "r1:step-pi", "r1:step-old", "custom:r1",
    ]);
    const enabled = (id: string) => !picker.querySelector<HTMLButtonElement>(`[data-ask-step="r1:${id}"]`)!.disabled;
    expect(["step-claude", "step-codex", "step-pi", "step-old"].map(enabled)).toEqual([true, true, true, true]);
    expect(picker.querySelector('[data-ask-step="r1:step-codex"]')!.textContent).toMatch(/额度约 \d{2}:\d{2} 恢复/u);
    expect(picker.querySelector('[data-ask-step="r1:step-pi"]')!.textContent).toContain("只能手动清除");
    expect(picker.querySelector('[data-ask-step="r1:step-old"]')!.textContent).toContain("此前起跑被拒");
    expect(host().querySelector("[data-custom-step]")).toBeNull();
    expect(host().querySelector('[data-ask-custom="r1"]')!.textContent).toContain("自选…");

    // A step whose pool is out is chosen from the list like any other.
    picker.querySelector<HTMLButtonElement>('[data-ask-step="r1:step-codex"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "r1", choice: { kind: "step", stepId: "step-codex" } });
  });

  it("opens agent, model and thinking boxes with their defaults, and starts over at the defaults when the agent changes", async () => {
    await openCustom();
    expect(host().querySelector('[data-ask-custom="r1"]')!.getAttribute("aria-expanded")).toBe("true");
    expect(texts(field("agent"))).toEqual(["Codex", "Claude Code", "pi", "示例智能体（不可用）"]);
    expect(field("agent").value).toBe("codex");
    expect(texts(field("model"))).toEqual(["默认 · Cedar Pro", "Cedar Pro", "Cedar Lite"]);
    expect(values(field("thinking"))).toEqual(["", "low", "medium", "high"]);
    // The default has a name when the catalog names it: it is what is sent (review fix 2).
    expect(texts(field("thinking"))[0]).toBe("默认 · medium");
    expect([...host().querySelectorAll("[data-custom-step] label")].map((node) => node.textContent)).toEqual(["智能体", "模型", "推理档"]);

    await choose(field("model"), "cedar-lite");
    await choose(field("thinking"), "medium");
    await choose(field("agent"), "claude-code");
    expect(field("model").value).toBe("");
    expect(field("thinking").value).toBe("");
    expect(texts(field("model"))).toEqual(["默认 · Lark Mid", "Lark Mid"]);
    expect(values(field("thinking"))).toEqual(["", "low", "high"]);
  });

  it("sends what was chosen, and by name a default that the catalog names; nothing for one that it names none for", async () => {
    // Everything at the default: Codex's catalog names a default model and a default level, so they are sent by name (review fix 2).
    await mountCard();
    host().querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')!.click();
    host().querySelector<HTMLButtonElement>('[data-ask-custom="r1"]')!.click();
    host().querySelector<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "r1", choice: { kind: "custom", harnessId: "codex", modelId: "cedar-pro", thinkingOptionId: "medium" },
    });

    snapshot.runs = [askingRun("r1")];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    host().querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')!.click();
    host().querySelector<HTMLButtonElement>('[data-ask-custom="r1"]')!.click();
    await choose(field("agent"), "claude-code");
    await choose(field("model"), "lark-mid");
    await choose(field("thinking"), "high");
    host().querySelector<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "r1", choice: { kind: "custom", harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "high" },
    });

    // An agent that the catalog names no default for: nothing is sent, and the host decides.
    snapshot.runs = [askingRun("r1")];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    host().querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')!.click();
    host().querySelector<HTMLButtonElement>('[data-ask-custom="r1"]')!.click();
    await choose(field("agent"), "example-harness");
    host().querySelector<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "r1", choice: { kind: "custom", harnessId: "example-harness" } });
  });

  it("names no default level when the model that was chosen does not offer it, and sends none", async () => {
    const codex = snapshot.harnesses.find(({ id }) => id === "codex")!;
    codex.models = codex.models.map((model) => model.id === "cedar-lite" ? { ...model, thinking: ["low"] } : model);
    await openCustom();
    await choose(field("model"), "cedar-lite");
    expect(texts(field("thinking"))).toEqual(["默认", "low"]);
    host().querySelector<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "r1", choice: { kind: "custom", harnessId: "codex", modelId: "cedar-lite" } });
  });

  it("says that the host decides a default that has no name, with a role the role's settings may apply, in both languages, and says nothing when every default has one", async () => {
    await openCustom();
    expect(host().querySelector("[data-custom-note]")).toBeNull();
    await choose(field("agent"), "example-harness");
    expect(host().querySelector("[data-custom-note]")?.textContent).toBe("「默认」由宿主决定：有角色时可能用角色的设定。");

    document.documentElement.lang = "en";
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(host().querySelector("[data-custom-note]")?.textContent).toBe("“Default” is left to the host: with a role, the role's settings may apply.");
  });

  it("keeps what was chosen over the polls that draw the card again, and shows the icon of the agent", async () => {
    await openCustom();
    await choose(field("agent"), "claude-code");
    await choose(field("thinking"), "high");
    const lead = () => [...host().querySelectorAll<HTMLElement>("[data-custom-step] .rb-cs-agent .rb-agent-icon")].map((node) => node.dataset.agentIcon);
    expect(lead()).toEqual(["claude-code"]);

    // A poll that brings a change draws the card again (here: the reminder time moves).
    snapshot.runs[0]!.asking!.askReminderAt = NOW + 600_000;
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(field("agent").value).toBe("claude-code");
    expect(field("thinking").value).toBe("high");
    expect(lead()).toEqual(["claude-code"]);
  });

  it("reminds, and does not bar, when the pool of the combination is out", async () => {
    await openCustom();
    const reminder = () => host().querySelector<HTMLElement>("[data-custom-step] [data-custom-reminder]");
    expect(reminder()?.textContent).toMatch(/额度约 \d{2}:\d{2} 恢复/u);
    expect(host().querySelector<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]")!.disabled).toBe(false);
    await choose(field("agent"), "claude-code");
    expect(reminder()).toBeNull();
  });

  it("says it in English, and drops the form with the run", async () => {
    document.documentElement.lang = "en";
    await openCustom();
    expect(host().querySelector('[data-ask-custom="r1"]')!.textContent).toContain("Custom…");
    expect([...host().querySelectorAll("[data-custom-step] label")].map((node) => node.textContent)).toEqual(["Agent", "Model", "Thinking"]);
    expect(host().querySelector("[data-custom-step] button[data-custom-submit]")!.textContent).toBe("Relay with this");
    expect(host().querySelector("[data-custom-reminder]")!.textContent).toMatch(/Quota resets ~\d{2}:\d{2}/u);

    snapshot.runs = [];
    await vi.advanceTimersByTimeAsync(ASK_POLL_INTERVAL_MS);
    expect(host().querySelector("[data-custom-step]")).toBeNull();
  });
});

describe("W22 part C: the card's list scrolls, so the form is brought into view when it opens", () => {
  afterEach(() => {
    // jsdom has no scrollIntoView; the test puts one in.
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("scrolls the form of the run into view when 自选… opens, and does nothing when it closes", async () => {
    const scroll = vi.fn();
    (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = scroll;
    await mountCard();
    host().querySelector<HTMLButtonElement>('[data-ask-choose="r1"]')!.click();
    expect(scroll).not.toHaveBeenCalled();
    host().querySelector<HTMLButtonElement>('[data-ask-custom="r1"]')!.click();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(host().querySelector("[data-custom-step]"));
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });

    host().querySelector<HTMLButtonElement>('[data-ask-custom="r1"]')!.click();
    expect(host().querySelector("[data-custom-step]")).toBeNull();
    expect(scroll).toHaveBeenCalledTimes(1);
  });
});
