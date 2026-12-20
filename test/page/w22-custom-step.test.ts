// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { AgentIcon } from "../../src/core/agent-icon.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import type { RunSummary, StateSnapshot } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

const NOW = new Date(2026, 11, 19, 16, 0, 0).valueOf();
const bitmap = (fill: number) => `data:image/png;base64,${Buffer.alloc(48, fill).toString("base64")}`;
const icons: Record<string, AgentIcon> = { codex: { icon: bitmap(1) }, "claude-code": { icon: bitmap(2) } };
let page: ReturnType<typeof mountPage> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  page?.close();
  page = undefined;
  vi.useRealTimers();
});

function askingRun(patch: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "ask-1", state: "asking", stateSince: NOW - 5_000, hold: false, sendRevoked: false,
    originThreadId: "demo-ask", originTitle: "排查构建脚本", cwd: "~/work/demo", chainName: "", chainId: "default",
    batons: [{ threadId: "demo-ask", harnessId: "claude-code", startedAt: NOW - 60_000, endedAt: NOW - 5_000, outcome: "quota", failureRule: "external-log-rate" }],
    attempts: [],
    asking: {
      plannedStepId: "step-lark",
      options: [
        { stepId: "step-cedar", harnessId: "codex", modelId: "cedar-pro", thinkingOptionId: "medium", pool: "codex", available: false, retryAt: NOW + 18 * 60_000 },
        { stepId: "step-lark", harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "low", pool: "claude-code", available: true },
        { stepId: "step-wren", harnessId: "pi", modelId: "wren-mini", pool: "weekend", available: false, noAutoRecovery: true },
        { stepId: "step-old", harnessId: "pi", pool: "pi", available: false, rejected: true },
      ],
    },
    ...patch,
  };
}

async function openPicker(locale = "zh-CN", extra: Parameters<typeof mountPage>[0] = {}, tweak?: (snapshot: StateSnapshot) => void) {
  const snapshot = createDemoSnapshot(locale, NOW);
  snapshot.runs = [askingRun()];
  tweak?.(snapshot);
  page = mountPage({ snapshot, locale, icons, ...extra });
  page.tab("records");
  await settle();
  page.find<HTMLButtonElement>('[data-focus="ask-choose:ask-1"]').click();
  return page;
}

const field = (name: "agent" | "model" | "thinking") => page!.find<HTMLSelectElement>(`[data-custom-step] select[data-custom-field="${name}"]`);
const texts = (select: HTMLSelectElement) => [...select.options].map((option) => option.textContent);
const values = (select: HTMLSelectElement) => [...select.options].map((option) => option.value);
const openCustom = async () => {
  page!.find<HTMLButtonElement>('[data-focus="ask-custom:ask-1"]').click();
  await settle();
};
const choose = async (select: HTMLSelectElement, value: string) => {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};

describe("W22 part C: the records page lets the user choose another agent, model and thinking level (D27)", () => {
  it("lists the steps of the chain as before, then 自选…, which opens agent, model and thinking boxes with 默认", async () => {
    await openPicker();
    const picker = page!.find(".rb-ask-picker");
    expect([...picker.querySelectorAll("[data-focus^='ask-step:'], [data-focus^='ask-custom:']")].map((node) => node.getAttribute("data-focus"))).toEqual([
      "ask-step:ask-1:step-cedar", "ask-step:ask-1:step-lark", "ask-step:ask-1:step-wren", "ask-step:ask-1:step-old", "ask-custom:ask-1",
    ]);
    const toggle = page!.find<HTMLButtonElement>('[data-focus="ask-custom:ask-1"]');
    expect(toggle.textContent).toContain("自选…");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(page!.root.querySelector("[data-custom-step]")).toBeNull();

    await openCustom();
    expect(page!.find<HTMLButtonElement>('[data-focus="ask-custom:ask-1"]').getAttribute("aria-expanded")).toBe("true");
    expect(texts(field("agent"))).toEqual(["Codex", "Claude Code", "pi", "示例智能体（不可用）"]);
    expect(field("agent").value).toBe("codex");
    expect(texts(field("model"))).toEqual(["默认 · Cedar Pro", "Cedar Pro", "Cedar Lite"]);
    expect(field("model").value).toBe("");
    // With the model at its default, the levels are those of the agent's default model.
    expect(values(field("thinking"))).toEqual(["", "low", "medium", "high"]);
    // The default has a name when the catalog names it, as the model's does: it is what is sent (review fix 2).
    expect(texts(field("thinking"))[0]).toBe("默认 · medium");
    expect(field("thinking").value).toBe("");
    const labels = [...page!.root.querySelectorAll("[data-custom-step] label")].map((node) => node.textContent);
    expect(labels).toEqual(["智能体", "模型", "推理档"]);
    expect(page!.find<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]").textContent).toBe("用这个接力");
  });

  it("starts over at the defaults of the model and thinking level when the agent changes, and relists them for the agent", async () => {
    await openPicker();
    await openCustom();
    await choose(field("model"), "cedar-lite");
    await choose(field("thinking"), "medium");
    expect(field("model").value).toBe("cedar-lite");
    expect(field("thinking").value).toBe("medium");

    await choose(field("agent"), "claude-code");
    expect(field("agent").value).toBe("claude-code");
    expect(texts(field("model"))).toEqual(["默认 · Lark Mid", "Lark Mid"]);
    expect(field("model").value).toBe("");
    expect(values(field("thinking"))).toEqual(["", "low", "high"]);
    expect(texts(field("thinking"))[0]).toBe("默认 · low");
    expect(field("thinking").value).toBe("");

    // An agent whose model has no levels has nothing but the default to offer for them.
    await choose(field("agent"), "pi");
    expect(texts(field("model"))).toEqual(["默认 · Wren Mini", "Wren Mini"]);
    expect(texts(field("thinking"))).toEqual(["默认"]);
    expect(values(field("thinking"))).toEqual([""]);
  });

  it("lists the levels of the model that is chosen, and drops a level the new model does not offer", async () => {
    await openPicker();
    await openCustom();
    await choose(field("thinking"), "high");
    expect(field("thinking").value).toBe("high");
    await choose(field("model"), "cedar-lite");
    expect(values(field("thinking"))).toEqual(["", "low", "medium"]);
    expect(field("thinking").value).toBe("");
    await choose(field("thinking"), "low");
    await choose(field("model"), "cedar-pro");
    expect(values(field("thinking"))).toEqual(["", "low", "medium", "high"]);
    expect(field("thinking").value).toBe("low");
  });

  it("sends what was chosen, and by name a default that the catalog names; nothing for one that it names none for", async () => {
    const submit = async () => {
      page!.find<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]").click();
      await settle();
    };
    // Everything at the default: Codex's catalog names a default model and a default level, so they are sent by name (review fix 2). The host
    // fills in what is not sent, and with a role that would be the role's model.
    await openPicker();
    await openCustom();
    await submit();
    expect(page!.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "ask-1", choice: { kind: "custom", harnessId: "codex", modelId: "cedar-pro", thinkingOptionId: "medium" },
    });
    page!.close();

    // What was chosen is sent as it was chosen.
    await openPicker();
    await openCustom();
    await choose(field("agent"), "claude-code");
    await choose(field("model"), "lark-mid");
    await choose(field("thinking"), "high");
    await submit();
    expect(page!.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, {
      runId: "ask-1", choice: { kind: "custom", harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "high" },
    });
    page!.close();

    // An agent that the catalog names no default for: nothing is sent, and the host decides.
    await openPicker();
    await openCustom();
    await choose(field("agent"), "example-harness");
    await submit();
    expect(page!.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "ask-1", choice: { kind: "custom", harnessId: "example-harness" } });
  });

  it("names no default level when the model that was chosen does not offer it, and sends none", async () => {
    // Codex's default level is "medium"; Cedar Lite offers only "low".
    await openPicker("zh-CN", {}, (snapshot) => {
      const codex = snapshot.harnesses.find(({ id }) => id === "codex")!;
      codex.models = codex.models.map((model) => model.id === "cedar-lite" ? { ...model, thinking: ["low"] } : model);
    });
    await openCustom();
    await choose(field("model"), "cedar-lite");
    expect(texts(field("thinking"))).toEqual(["默认", "low"]);
    page!.find<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]").click();
    await settle();
    expect(page!.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "ask-1", choice: { kind: "custom", harnessId: "codex", modelId: "cedar-lite" } });
  });

  it("says that the host decides a default that has no name, and with a role the role's settings may apply, and says nothing when every default has one", async () => {
    await openPicker();
    await openCustom();
    // Codex: the default model and the default level both have a name, so both are sent and nothing is left to the host.
    expect(page!.root.querySelector("[data-custom-note]")).toBeNull();
    await choose(field("agent"), "example-harness");
    expect(page!.find("[data-custom-note]").textContent).toBe("「默认」由宿主决定：有角色时可能用角色的设定。");
    // A model chosen by hand leaves only the level to the host, when the catalog names no level.
    await choose(field("agent"), "pi");
    expect(page!.find("[data-custom-note]").textContent).toBe("「默认」由宿主决定：有角色时可能用角色的设定。");
    await choose(field("model"), "wren-mini");
    expect(page!.find("[data-custom-note]")).not.toBeNull();

    page!.setLocale("en");
    await settle();
    expect(page!.find("[data-custom-note]").textContent).toBe("“Default” is left to the host: with a role, the role's settings may apply.");
  });

  it("keeps what was chosen when the page is drawn again, and says it in English too", async () => {
    await openPicker();
    await openCustom();
    await choose(field("agent"), "claude-code");
    await choose(field("thinking"), "high");

    page!.setLocale("en");
    await settle();
    expect(field("agent").value).toBe("claude-code");
    expect(field("thinking").value).toBe("high");
    expect(page!.find('[data-focus="ask-custom:ask-1"]').textContent).toContain("Custom…");
    expect([...page!.root.querySelectorAll("[data-custom-step] label")].map((node) => node.textContent)).toEqual(["Agent", "Model", "Thinking"]);
    expect(texts(field("model"))[0]).toBe("Default · Lark Mid");
    expect(texts(field("thinking"))[0]).toBe("Default · low");
    expect(texts(field("agent"))[3]).toBe("示例智能体 (unavailable)");
    expect(page!.find("[data-custom-step] button[data-custom-submit]").textContent).toBe("Relay with this");
  });

  it("shows the icon of the agent beside the agent box, and changes it with the agent", async () => {
    await openPicker();
    await openCustom();
    const lead = () => [...page!.root.querySelectorAll<HTMLElement>("[data-custom-step] .rb-cs-agent .rb-agent-icon")].map((node) => node.dataset.agentIcon);
    expect(lead()).toEqual(["codex"]);
    await choose(field("agent"), "claude-code");
    expect(lead()).toEqual(["claude-code"]);
    // An agent with no icon has none drawn, and no placeholder.
    await choose(field("agent"), "pi");
    expect(lead()).toEqual([]);
  });

  it("reminds, and does not bar, when the pool of the combination is out", async () => {
    await openPicker();
    await openCustom();
    const reminder = () => page!.root.querySelector<HTMLElement>("[data-custom-step] [data-custom-reminder]");
    // Codex: its pool is out until a time in the demo's table.
    expect(reminder()?.textContent).toMatch(/额度约 \d{2}:\d{2} 恢复/u);
    expect(page!.find<HTMLButtonElement>("[data-custom-step] button[data-custom-submit]").disabled).toBe(false);
    await choose(field("agent"), "claude-code");
    expect(reminder()).toBeNull();
  });

  it("lists a step whose pool is out, and one that was refused, as choices with the reminder beside them", async () => {
    await openPicker();
    const cedar = page!.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-cedar"]');
    const wren = page!.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-wren"]');
    const old = page!.find<HTMLButtonElement>('[data-focus="ask-step:ask-1:step-old"]');
    expect([cedar.disabled, wren.disabled, old.disabled]).toEqual([false, false, false]);
    expect(cedar.textContent).toMatch(/额度约 \d{2}:\d{2} 恢复/u);
    expect(wren.textContent).toContain("只能手动清除");
    expect(old.textContent).toContain("此前起跑被拒");

    cedar.click();
    await settle();
    expect(page!.invoke).toHaveBeenCalledWith(RPC_METHODS.runsAnswer, { runId: "ask-1", choice: { kind: "step", stepId: "step-cedar" } });
  });

  it("closes the form when the run is no longer asking", async () => {
    await openPicker();
    await openCustom();
    expect(page!.root.querySelector("[data-custom-step]")).not.toBeNull();
    page!.find<HTMLButtonElement>('[data-focus="ask-decline:ask-1"]').click();
    await settle();
    expect(page!.root.querySelector("[data-custom-step]")).toBeNull();
  });
});
