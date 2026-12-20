// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { RPC_METHODS } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage> | undefined;

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  page?.close();
  page = undefined;
});

const onChains = '[role="switch"][data-focus="chain-ask-before-relay"]';
const onSettings = '[role="switch"][data-focus="askBeforeRelay"]';

async function open(options: Parameters<typeof mountPage>[0] = {}) {
  page = mountPage(options);
  await settle();
  return page;
}

describe("W17 the 'ask before relaying' switch on the relay chains page", () => {
  it.each([
    ["zh-CN", "接力前先问我", "打开后，每次接力前先问你交给谁；关着就按这条链自动接。"],
    ["en", "Ask before relaying", "When on, you are asked who takes over before every relay. When off, relays follow this chain automatically."],
  ])("sits above the chain card with its one-line explanation in %s", async (locale, label, description) => {
    await open({ snapshot: createDemoSnapshot(locale), locale });
    const toggle = page!.find<HTMLButtonElement>(onChains);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe(label);
    const row = toggle.closest(".rb-row")!;
    expect(row.querySelector(".rb-label")?.textContent).toBe(label);
    expect(row.querySelector(".rb-desc")?.textContent).toBe(description);
    // Above the chain card: the toolbar, then this row, then the cards that hold the steps.
    const pane = page!.find(".rb-chains");
    const order = [...pane.children].map((child) => child.matches(".rb-toolbar") ? "toolbar" : child.contains(toggle) ? "switch" : child.matches(".rb-stack") ? "cards" : "other");
    expect(order).toEqual(["toolbar", "switch", "cards"]);
    expect(page!.find(".rb-stack").contains(toggle)).toBe(false);
  });

  it("is the same setting as the one under Settings: a change on one page shows on the other", async () => {
    await open();
    expect(page!.find(onChains).getAttribute("aria-checked")).toBe("false");

    page!.find<HTMLButtonElement>(onChains).click();
    await settle();
    expect(page!.invoke).toHaveBeenCalledWith(RPC_METHODS.settingsUpdate, {
      patch: { askBeforeRelay: true }, expectSettingsRevision: 4,
    });
    expect(page!.find(onChains).getAttribute("aria-checked")).toBe("true");
    page!.tab("settings");
    expect(page!.find(onSettings).getAttribute("aria-checked")).toBe("true");

    page!.find<HTMLButtonElement>(onSettings).click();
    await settle();
    const writes = page!.invoke.mock.calls.filter(([method]) => method === RPC_METHODS.settingsUpdate).map(([, params]) => params);
    expect(writes).toEqual([
      { patch: { askBeforeRelay: true }, expectSettingsRevision: 4 },
      { patch: { askBeforeRelay: false }, expectSettingsRevision: 5 },
    ]);
    page!.tab("chains");
    expect(page!.find(onChains).getAttribute("aria-checked")).toBe("false");
    // The row under Settings is still there.
    page!.tab("settings");
    expect(page!.find(onSettings).closest(".rb-row")?.textContent).toContain("Ask before relaying");
  });

  it("starts from what is already saved", async () => {
    const snapshot = createDemoSnapshot();
    snapshot.settings.askBeforeRelay = true;
    await open({ snapshot });
    expect(page!.find(onChains).getAttribute("aria-checked")).toBe("true");
  });

  it("writes nothing but askBeforeRelay, so it adds no setting", async () => {
    await open();
    page!.find<HTMLButtonElement>(onChains).click();
    await settle();
    const writes = page!.invoke.mock.calls.filter(([method]) => method === RPC_METHODS.settingsUpdate);
    expect(writes).toHaveLength(1);
    expect(Object.keys((writes[0]![1] as { patch: object }).patch)).toEqual(["askBeforeRelay"]);
  });

  it("works with the keyboard like every other switch", async () => {
    await open();
    const toggle = page!.find<HTMLButtonElement>(onChains);
    toggle.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    await settle();
    expect(page!.find(onChains).getAttribute("aria-checked")).toBe("true");
  });

  it("is unavailable while the backend is not ready", async () => {
    const snapshot = createDemoSnapshot();
    snapshot.health = "loading";
    await open({ snapshot });
    expect(page!.find<HTMLButtonElement>(onChains).disabled).toBe(true);
  });

  it("does not depend on which chain is selected", async () => {
    await open();
    const select = page!.find<HTMLSelectElement>('[data-focus="select-chain"]');
    select.value = "quick-review";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(page!.find(onChains).getAttribute("aria-checked")).toBe("false");
    page!.find<HTMLButtonElement>(onChains).click();
    await settle();
    expect(page!.find<HTMLSelectElement>('[data-focus="select-chain"]').value).toBe("quick-review");
    expect(page!.find(onChains).getAttribute("aria-checked")).toBe("true");
  });
});
