// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { StateSnapshot } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage>;

async function setup(snapshot = createDemoSnapshot(), locale = "en") {
  page = mountPage({ snapshot, locale });
  await settle();
  return page;
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => page?.close());

function control<T extends HTMLElement = HTMLButtonElement>(key: string): T {
  return page.find<T>(`[data-focus="${key}"]`);
}

function choose(key: string, value: string): void {
  const select = control<HTMLSelectElement>(key);
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function type(key: string, value: string): void {
  const input = control<HTMLInputElement>(key);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function key(node: HTMLElement, key: string): void {
  node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

function row(id: string): HTMLElement {
  return page.find(`[data-step-id="${id}"]`);
}

function rows(): string[] {
  return Array.from(page.root.querySelectorAll<HTMLElement>("[data-step-id]"), (node) => node.dataset.stepId!);
}

describe("relay chains", () => {
  it.each([
    ["en", "Default chain", "Untitled chain", "All remaining agents use the default chain", "Recognized via host log"],
    ["zh-CN", "默认链", "未命名的链", "其余所有智能体都用默认链", "能识别（宿主日志）"],
  ])("localizes chain names, shows agent assignments and explains quota detection in %s", async (locale, defaultName, untitled, inherited, evidence) => {
    const snapshot = createDemoSnapshot(locale);
    snapshot.chains[1]!.name = "";
    await setup(snapshot, locale);
    expect([...control<HTMLSelectElement>("select-chain").options].map((option) => option.textContent)).toEqual([defaultName, untitled]);
    expect(page.find(".rb-tokens").textContent).toContain("Codex");
    expect(page.find(".rb-stack").textContent).toContain(inherited);
    control("assign-agents").click();
    expect(control("assign-pi").textContent).toContain(defaultName);
    expect(control("assign-claude-code").textContent).toContain(untitled);
    key(control("assign-pi"), "Escape");
    control("step-step-lark").click();
    expect(row("step-lark").querySelector(".rb-note")?.textContent).toContain(evidence);
    control("assigned-to-claude-code").click();
    expect(control<HTMLSelectElement>("select-chain").value).toBe("quick-review");
    expect(page.find(".rb-card-h p").textContent).toContain("Claude Code");
  });

  it.each([
    ["zh-CN", "对话额度用完时，从它所用智能体的下一步接着往下，到最后一步后回到第 1 步；没有单独指定链的对话都用它。"],
    ["en", "When a conversation runs out of quota, relay continues with the step after its agent’s step and wraps from the last step back to step 1. Conversations without their own chain use this one."],
  ])("describes the default chain's ring order in %s", async (locale, sentence) => {
    await setup(createDemoSnapshot(locale), locale);
    expect(page.find(".rb-card-h h3").textContent).toBe(locale === "en" ? "Default chain" : "默认链");
    expect(page.find(".rb-card-h p").textContent).toBe(sentence);
  });

  it.each([
    ["zh-CN", "能识别（回复文字）", "认不出它额度用完"],
    ["en", "Recognized via reply text", "Quota exhaustion goes unrecognized"],
  ])("shows Antigravity text evidence in %s with and without catalog metadata", async (locale, evidence, warning) => {
    for (const available of [true, false]) {
      const snapshot = createDemoSnapshot(locale);
      if (available) snapshot.harnesses.push({
        id: "antigravity", name: "Antigravity", available: true,
        defaultModelId: "gemini-4-neon", defaultThinkingOptionId: "xhigh",
        permissionNote: "fullAccess", quotaDetectable: true, models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", thinking: ["xhigh"] }],
      });
      snapshot.chains[0]!.steps.push({ id: "step-agy", harnessId: "antigravity", enabled: true });
      await setup(snapshot, locale);
      control("step-step-agy").click();
      expect(row("step-agy").querySelector(".rb-note")?.textContent).toContain(evidence);
      expect(row("step-agy").querySelector(".rb-tags")?.textContent).not.toContain(warning);
      expect(row("step-agy").querySelectorAll(".rb-chip-warn")).toHaveLength(0);
      page.close();
    }
  });

  it("labels disabled and unavailable agents, missing models, unverified permissions, shared pools and unrecognized quota", async () => {
    const snapshot = createDemoSnapshot();
    snapshot.harnesses[3]!.quotaDetectable = false;
    await setup(snapshot);
    const step = row("step-spare");
    expect(step.classList.contains("rb-step-off")).toBe(true);
    expect(step.querySelector(".rb-meta")?.textContent).toContain("Unverified");
    expect([...step.querySelectorAll(".rb-chip")].map((item) => item.textContent)).toEqual([
      "Shares a pool with step 3", "+3", "Disabled", "Unavailable",
    ]);
    control("step-step-spare").click();
    expect(row("step-spare").querySelector(".rb-note")?.textContent).toContain("Quota exhaustion goes unrecognized");
    type("pool-step-spare", "separate");
    expect(row("step-spare").querySelector(".rb-tags")?.textContent).not.toContain("Shares a pool");
  });

  it("collapses more than two warnings and updates the tooltip and expanded note as the pool changes", async () => {
    const snapshot = createDemoSnapshot("zh-CN");
    snapshot.harnesses[3]!.quotaDetectable = true;
    await setup(snapshot, "zh-CN");
    const chips = () => Array.from(row("step-spare").querySelectorAll<HTMLElement>(".rb-chip-warn"));
    const warnings = ["与第 3 步同池", "模型不存在", "权限未核实"];
    expect(chips().map(chip => chip.textContent)).toEqual([warnings[0], "+2"]);
    for (const warning of warnings) expect(chips()[1]!.title).toContain(warning);
    control("step-step-spare").click();
    const note = () => row("step-spare").querySelector(".rb-note")?.textContent;
    for (const warning of warnings) expect(note()).toContain(warning);

    type("pool-step-spare", "separate");
    expect(chips().map(chip => chip.textContent)).toEqual(warnings.slice(1));
    expect(note()).not.toContain(warnings[0]);
    for (const warning of warnings.slice(1)) expect(note()).toContain(warning);
    type("pool-step-spare", "weekend");
    expect(chips().map(chip => chip.textContent)).toEqual([warnings[0], "+2"]);
    for (const warning of warnings) expect(note()).toContain(warning);
  });

  it("reorders by keyboard and drag, duplicates, disables, and confirms deletion before saving with the draft revision", async () => {
    const snapshot = createDemoSnapshot();
    const { backend, invoke } = await setup(snapshot);
    const grip = control("move-step-cedar");
    grip.focus();
    key(grip, "ArrowDown");
    expect(rows()).toEqual(["step-lark", "step-cedar", "step-wren", "step-spare"]);
    expect(document.activeElement).toBe(control("move-step-cedar"));

    control("move-step-cedar").dispatchEvent(new Event("dragstart", { bubbles: true }));
    row("step-spare").dispatchEvent(new Event("drop", { bubbles: true }));
    expect(rows()).toEqual(["step-lark", "step-wren", "step-spare", "step-cedar"]);

    control("more-step-lark").click();
    control("copy-step-lark").click();
    const copyId = rows()[1]!;
    expect(copyId).not.toBe("step-lark");
    control("more-step-wren").click();
    control("menu-toggle-step-wren").click();
    control("step-step-spare").click();
    control("remove-step-spare").click();
    expect(control("remove-step-spare").textContent).toBe("Confirm step deletion");
    expect(rows()).toContain("step-spare");
    control("remove-step-spare").click();
    expect(rows()).toEqual(["step-lark", copyId, "step-wren", "step-cedar"]);
    expect(invoke).not.toHaveBeenCalledWith("chains.save", expect.anything());
    control("save-chain").click();
    await settle();
    const saved = backend.snapshot.chains[0]!;
    expect(saved.steps.map(({ id, enabled }) => [id, enabled])).toEqual([
      ["step-lark", true], [copyId, true], ["step-wren", false], ["step-cedar", true],
    ]);
    expect(invoke).toHaveBeenCalledWith("chains.save", { chain: saved, expectRevision: snapshot.revision });
  });

  it("uses the step menu with the keyboard, returns focus on close, and requires a second selection for deletion", async () => {
    await setup();
    const trigger = () => control("more-step-cedar");
    trigger().focus();
    key(trigger(), "ArrowDown");
    await settle();
    expect(document.activeElement).toBe(control("copy-step-cedar"));
    expect(control("up-step-cedar").disabled).toBe(true);
    key(control("copy-step-cedar"), "ArrowDown");
    expect(document.activeElement).toBe(control("menu-toggle-step-cedar"));
    key(control("menu-toggle-step-cedar"), "ArrowUp");
    expect(document.activeElement).toBe(control("copy-step-cedar"));
    key(control("copy-step-cedar"), "Escape");
    expect(page.root.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
    key(trigger(), "ArrowUp");
    await settle();
    expect(document.activeElement).toBe(control("menu-remove-step-cedar"));
    key(control("menu-remove-step-cedar"), "Enter");
    expect(control("menu-remove-step-cedar").textContent).toBe("Confirm step deletion");
    expect(rows()).toContain("step-cedar");
    key(control("menu-remove-step-cedar"), "Enter");
    expect(rows()).not.toContain("step-cedar");
    expect(page.root.querySelector('[role="menu"]')).toBeNull();
    control("more-step-lark").click();
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(page.root.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(control("more-step-lark"));
  });

  it("creates and assigns a chain, removes an assignment, and confirms deletion of a non-default chain", async () => {
    const snapshot = createDemoSnapshot();
    const { backend, invoke } = await setup(snapshot);
    control("chain-menu").click();
    expect(control("delete-chain").disabled).toBe(true);
    expect(control("delete-chain").title).toContain("default");
    key(control("rename-chain"), "Escape");
    control("new-chain").click();
    expect(document.activeElement).toBe(control("chain-name"));
    type("chain-name", "Weather review");
    key(control("chain-name"), "Enter");
    control("add-step").click();
    const step = rows()[0]!;
    choose(`agent-${step}`, "claude-code");
    choose(`model-${step}`, "lark-mid");
    choose(`thinking-${step}`, "high");
    control("save-chain").click();
    await settle();
    const newChain = backend.snapshot.chains[2]!;
    expect(newChain.name).toBe("Weather review");
    expect(newChain.steps).toEqual([{ id: step, harnessId: "claude-code", modelId: "lark-mid", thinkingOptionId: "high", enabled: true }]);
    control("assign-agents").click();
    control("assign-claude-code").click();
    await settle();
    expect(invoke).toHaveBeenCalledWith("settings.update", {
      expectSettingsRevision: snapshot.settingsRevision, patch: { chainByHarness: { codex: "default", "claude-code": newChain.id } },
    });
    control("unassign-claude-code").click();
    await settle();
    expect(backend.snapshot.settings.chainByHarness["claude-code"]).toBeUndefined();

    control("chain-menu").click();
    control("delete-chain").click();
    expect(control("delete-chain").textContent).toBe("Confirm chain deletion");
    expect(invoke).not.toHaveBeenCalledWith("chains.delete", expect.anything());
    control("delete-chain").click();
    await settle();
    expect(backend.snapshot.chains).toHaveLength(2);
    expect(invoke).toHaveBeenCalledWith("chains.delete", { id: newChain.id, expectRevision: snapshot.revision + 1 });
  });

  it("returns focus for rename, cancels it with Escape, and preserves the original revision on a stale save", async () => {
    const snapshot = createDemoSnapshot();
    const { backend, invoke } = await setup(snapshot);
    control("chain-menu").click();
    control("rename-chain").click();
    expect(document.activeElement).toBe(control("chain-name"));
    type("chain-name", "Canceled");
    key(control("chain-name"), "Escape");
    expect(page.find(".rb-card-h h3").textContent).toBe("Default chain");
    expect(page.root.querySelector(".rb-savebar")).toBeNull();
    control("chain-menu").click();
    control("rename-chain").click();
    type("chain-name", "My draft");
    key(control("chain-name"), "Enter");
    await backend.invoke("chains.save", { chain: { ...snapshot.chains[0]!, name: "Edited elsewhere" }, expectRevision: snapshot.revision });
    control("save-chain").click();
    await settle();
    expect(invoke).toHaveBeenCalledWith("chains.save", { chain: { ...snapshot.chains[0]!, name: "My draft" }, expectRevision: snapshot.revision });
    expect(invoke).toHaveBeenLastCalledWith("state.get");
    expect(page.find(".rb-notice").textContent).toBe("Changed elsewhere. The page was refreshed.");
    expect(page.find(".rb-card-h h3").textContent).toBe("Edited elsewhere");
    expect(control("save-chain").textContent).toBe("Review draft");
    control("save-chain").click();
    expect(page.find(".rb-card-h h3").textContent).toBe("My draft");
    control("save-chain").click();
    expect(control("save-chain").textContent).toBe("Confirm save");
    expect(backend.snapshot.chains[0]!.name).toBe("Edited elsewhere");
    control("save-chain").click();
    await settle();
    expect(backend.snapshot.chains[0]!.name).toBe("My draft");
  });
});
