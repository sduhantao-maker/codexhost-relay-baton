// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { StateSnapshot } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage> | undefined;

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  page?.close();
  page = undefined;
});

/** What a person with one chain sees: the demo's default chain, nothing pinned, every conversation on it. */
function oneChain(locale = "en"): StateSnapshot {
  const snapshot = createDemoSnapshot(locale);
  snapshot.chains = [snapshot.chains[0]!];
  snapshot.settings.chainByHarness = {};
  snapshot.settings.chainByThread = {};
  for (const thread of snapshot.watching.threads) {
    thread.chainId = "default";
    thread.chainSource = "default";
  }
  return snapshot;
}

async function open(snapshot: StateSnapshot, locale = "en") {
  page = mountPage({ snapshot, locale });
  await settle();
  return page;
}

const control = <T extends HTMLElement = HTMLElement>(key: string) => page!.find<T>(`[data-focus="${key}"]`);
const present = (key: string) => page!.root.querySelector(`[data-focus="${key}"]`) !== null;

function type(key: string, value: string): void {
  const input = control<HTMLInputElement>(key);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const stepRows = () => Array.from(page!.root.querySelectorAll<HTMLElement>("[data-step-id]"), (node) => node.dataset.stepId!);

const LANGUAGES = [
  ["zh-CN", {
    title: "接力链", defaultTitle: "默认链",
    description: "对话额度用完时，从它所用智能体的下一步接着往下，到最后一步后回到第 1 步。",
    pickerOnly: ["没有单独指定链的对话都用它", "按智能体选链"],
  }],
  ["en", {
    title: "Relay chain", defaultTitle: "Default chain",
    description: "When a conversation runs out of quota, relay continues with the step after its agent’s step and wraps from the last step back to step 1.",
    pickerOnly: ["Conversations without their own chain use this one.", "Chains by agent"],
  }],
] as const;

describe.each(LANGUAGES)("W17 part 2: one chain on the relay chains page in %s (D22)", (locale, words) => {
  it("hides the chain picker and the agent assignment, and names and describes the one chain", async () => {
    await open(oneChain(locale), locale);
    expect(present("select-chain")).toBe(false);
    expect(present("assign-agents")).toBe(false);
    expect(page!.root.querySelectorAll(".rb-stack > .rb-card")).toHaveLength(1);
    // An unnamed chain is "Relay chain", not "Default chain"; the description keeps only the first half.
    expect(page!.find(".rb-card-h h3").textContent).toBe(words.title);
    expect(page!.find(".rb-card-h p").textContent).toBe(words.description);
    for (const gone of words.pickerOnly) expect(page!.root.textContent).not.toContain(gone);
  });

  it("keeps what leads to more chains and the rest of the page's controls", async () => {
    await open(oneChain(locale), locale);
    expect(present("new-chain")).toBe(true);
    expect(present("chain-exhausted")).toBe(true);
    expect(present("chain-menu")).toBe(true);
    expect(page!.root.querySelector('[role="switch"][data-focus="chain-ask-before-relay"]')).not.toBeNull();
    expect(page!.root.querySelectorAll("[data-step-id]")).toHaveLength(4);
    // The toolbar starts with "New chain" now that there is no picker before it.
    expect(page!.find(".rb-toolbar").firstElementChild).toBe(control("new-chain"));
  });

  it("shows the chain's own name when it has one, and the same title as a placeholder when it is renamed", async () => {
    const snapshot = oneChain(locale);
    snapshot.chains[0]!.name = "Weekend review";
    await open(snapshot, locale);
    expect(page!.find(".rb-card-h h3").textContent).toBe("Weekend review");
    control("chain-menu").click();
    control("rename-chain").click();
    expect(control<HTMLInputElement>("chain-name").placeholder).toBe(words.title);
  });

  it("is the same as before with two chains: the picker and the assignment card, and the default chain's name and description", async () => {
    await open(createDemoSnapshot(locale), locale);
    expect(present("select-chain")).toBe(true);
    expect(present("assign-agents")).toBe(true);
    expect(page!.root.querySelectorAll(".rb-stack > .rb-card")).toHaveLength(2);
    expect(page!.find(".rb-card-h h3").textContent).toBe(words.defaultTitle);
    expect(page!.find(".rb-card-h p").textContent).toContain(words.pickerOnly[0]);
  });

  it("brings the picker back for an unsaved new chain, but not the assignment card, and drops it again with the draft", async () => {
    await open(oneChain(locale), locale);
    control("new-chain").click();
    const picker = control<HTMLSelectElement>("select-chain");
    expect(picker.options).toHaveLength(2);
    expect(picker.value).toBe(picker.options[1]!.value);
    // An agent cannot be assigned to a chain that is not saved, so the card has no use yet.
    expect(present("assign-agents")).toBe(false);
    expect(page!.root.querySelectorAll(".rb-stack > .rb-card")).toHaveLength(1);
    // The person can go back to the saved chain and forth again. While the picker is there the chain has the name the picker gives it.
    picker.value = picker.options[0]!.value;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    expect(picker.selectedOptions[0]!.textContent).toBe(words.defaultTitle);
    expect(page!.find(".rb-card-h h3").textContent).toBe(words.defaultTitle);
    expect(present("assign-agents")).toBe(false);

    picker.value = picker.options[1]!.value;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    control("discard-chain").click();
    expect(present("select-chain")).toBe(false);
    expect(page!.find(".rb-card-h h3").textContent).toBe(words.title);
  });

  it("does not bring the picker back for edits to the one chain", async () => {
    await open(oneChain(locale), locale);
    control("step-step-lark").click();
    control("toggle-step-lark").click();
    expect(present("save-chain")).toBe(true);
    expect(present("select-chain")).toBe(false);
    expect(present("assign-agents")).toBe(false);
  });

  it("shows the picker and the assignment card by themselves once a second chain is saved", async () => {
    await open(oneChain(locale), locale);
    control("new-chain").click();
    type("chain-name", "Weather review");
    control("add-step").click();
    const added = stepRows()[0]!;
    const agent = control<HTMLSelectElement>(`agent-${added}`);
    agent.value = "claude-code";
    agent.dispatchEvent(new Event("change", { bubbles: true }));
    control("save-chain").click();
    await settle();
    expect(page!.backend.snapshot.chains).toHaveLength(2);
    expect(control<HTMLSelectElement>("select-chain").options).toHaveLength(2);
    expect(present("assign-agents")).toBe(true);
    expect(page!.root.querySelectorAll(".rb-stack > .rb-card")).toHaveLength(2);
  });
});

describe.each(LANGUAGES)("W17 part 2: one chain on the settings and records pages in %s (D22)", (locale, words) => {
  const rows = () => [...page!.root.querySelectorAll<HTMLElement>(".rb-watch")];
  const next = locale === "en" ? "Next on quota exhaustion" : "额度用完后交给";

  it("leaves the recent conversations with no chain box, and only the agent in the second line", async () => {
    await open(oneChain(locale), locale);
    page!.tab("settings");
    expect(rows()).toHaveLength(5);
    expect(page!.root.querySelectorAll('[data-focus^="watch-chain:"]')).toHaveLength(0);
    expect(page!.root.querySelectorAll(".rb-watch select")).toHaveLength(0);
    expect(rows().map((row) => row.querySelector(".rb-watch-meta")!.textContent)).toEqual(["Codex", "pi", "pi", "Claude Code", "pi"]);
    for (const row of rows()) {
      for (const text of [words.defaultTitle, "(", "（"]) expect(row.querySelector(".rb-watch-meta")!.textContent).not.toContain(text);
      // The next step after quota runs out stays, and so does the menu.
      expect(row.querySelector(".rb-watch-next")!.textContent).toContain(next);
      expect(row.querySelector(".rb-menu-wrap")).not.toBeNull();
    }
  });

  it("keeps the chain box and the chain name with two chains", async () => {
    await open(createDemoSnapshot(locale), locale);
    page!.tab("settings");
    expect(page!.root.querySelectorAll('[data-focus^="watch-chain:"]')).toHaveLength(5);
    expect(rows()[0]!.querySelector(".rb-watch-meta")!.textContent).toContain(words.defaultTitle);
  });

  it("leaves the chain name out of each relay's summary line on the records page", async () => {
    await open(oneChain(locale), locale);
    page!.tab("records");
    const quick = locale === "en" ? "Quick review" : "快速校对";
    const meta = page!.find('[data-run-id="demo-running"] .rb-meta');
    expect(meta.textContent).not.toContain(quick);
    expect(page!.find('[data-run-id="demo-held"] .rb-meta').textContent).not.toContain(words.defaultTitle);
    // The rest of the line is there: the agents, the model, the number of handoffs and the folder.
    expect(meta.textContent).toContain("Claude Code");
    expect(meta.textContent).toContain("Cedar Lite");
    expect(meta.textContent).toContain("map-guide");
  });

  it("keeps the chain name in the summary line with two chains", async () => {
    await open(createDemoSnapshot(locale), locale);
    page!.tab("records");
    expect(page!.find('[data-run-id="demo-running"] .rb-meta').textContent).toContain(locale === "en" ? "Quick review" : "快速校对");
    expect(page!.find('[data-run-id="demo-held"] .rb-meta').textContent).toContain(words.defaultTitle);
  });
});

describe("W17 part 2: the page follows the number of saved chains", () => {
  it("goes from the plain page to the full one when a second chain appears, and back when it is deleted", async () => {
    await open(createDemoSnapshot());
    page!.tab("settings");
    expect(page!.root.querySelectorAll('[data-focus^="watch-chain:"]')).toHaveLength(5);
    page!.tab("chains");
    control<HTMLSelectElement>("select-chain").value = "quick-review";
    control("select-chain").dispatchEvent(new Event("change", { bubbles: true }));
    control("chain-menu").click();
    control("delete-chain").click();
    control("delete-chain").click();
    await settle();
    expect(page!.backend.snapshot.chains).toHaveLength(1);
    expect(present("select-chain")).toBe(false);
    expect(present("assign-agents")).toBe(false);
    page!.tab("settings");
    expect(page!.root.querySelectorAll('[data-focus^="watch-chain:"]')).toHaveLength(0);
  });
});
