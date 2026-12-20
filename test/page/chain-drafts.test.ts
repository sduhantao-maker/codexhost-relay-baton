// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage>;

beforeEach(() => { localStorage.clear(); });
afterEach(() => { page?.close(); vi.useRealTimers(); vi.restoreAllMocks(); });

function button(key: string): HTMLButtonElement {
  return page.find<HTMLButtonElement>(`[data-focus="${key}"]`);
}

function choose(key: string, value: string): void {
  const select = page.find<HTMLSelectElement>(`[data-focus="${key}"]`);
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function steps(): string[] {
  return Array.from(page.root.querySelectorAll<HTMLElement>("[data-step-id]"), (node) => node.dataset.stepId!);
}

function moveDown(): void {
  button("move-step-cedar").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
}

it("shows the save bar only for changes, acknowledges the save for two seconds, and leaves no draft after saving", async () => {
  vi.useFakeTimers();
  page = mountPage();
  await settle();
  const bar = () => page.root.querySelector(".rb-savebar");
  expect(bar()).toBeNull();
  button("step-step-cedar").click();
  expect(bar()).toBeNull();
  moveDown();
  expect(bar()?.textContent).toContain("Unsaved changes");
  button("discard-chain").click();
  expect(bar()).toBeNull();
  moveDown();
  button("save-chain").click();
  await settle();
  expect(bar()?.textContent).toBe("Saved");
  await vi.advanceTimersByTimeAsync(1999);
  expect(bar()?.textContent).toBe("Saved");
  await vi.advanceTimersByTimeAsync(1);
  expect(bar()).toBeNull();
  page.close();
  page = mountPage();
  await settle();
  expect(bar()).toBeNull();
});

it("expands only one step at a time and keeps a supported thinking level when the agent or model changes", async () => {
  page = mountPage();
  await settle();
  button("step-step-lark").click();
  button("step-step-cedar").focus();
  button("step-step-cedar").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(page.root.querySelectorAll(".rb-edit")).toHaveLength(1);
  expect(button("step-step-lark").getAttribute("aria-expanded")).toBe("false");
  const thinking = () => page.find<HTMLSelectElement>('[data-focus="thinking-step-cedar"]').value;
  choose("model-step-cedar", "cedar-lite");
  expect(thinking()).toBe("medium");
  choose("model-step-cedar", "");
  expect(thinking()).toBe("medium");
  choose("thinking-step-cedar", "high");
  choose("agent-step-cedar", "claude-code");
  expect(thinking()).toBe("high");
  choose("agent-step-cedar", "codex");
  expect(thinking()).toBe("high");
  choose("model-step-cedar", "cedar-lite");
  expect(thinking()).toBe("");
  button("done-step-cedar").click();
  expect(page.root.querySelector(".rb-edit")).toBeNull();
});

it("restores separate drafts after switching chains, switching tabs and unmounting, and saves both in either order", async () => {
  page = mountPage();
  await settle();
  moveDown();
  const editedSteps = steps();
  choose("select-chain", "quick-review");
  choose("chain-exhausted", "stop");
  page.tab("records");
  page.tab("chains");
  expect(page.find<HTMLSelectElement>('[data-focus="chain-exhausted"]').value).toBe("stop");
  choose("select-chain", "default");
  expect(steps()).toEqual(editedSteps);
  page.close();
  page = mountPage();
  await settle();
  expect(page.find(".rb-notice").textContent).toContain("Restored");
  choose("select-chain", "default");
  expect(steps()).toEqual(editedSteps);
  button("save-chain").click();
  await settle();
  expect(page.backend.snapshot.chains[0]!.steps.map((step) => step.id)).toEqual(editedSteps);
  choose("select-chain", "quick-review");
  expect(page.find<HTMLSelectElement>('[data-focus="chain-exhausted"]').value).toBe("stop");
  button("save-chain").click();
  await settle();
  expect(page.backend.snapshot.chains[1]!.whenExhausted).toBe("stop");
  page.close();
  page = mountPage();
  await settle();
  expect(page.root.querySelector(".rb-savebar")).toBeNull();
});

it("keeps a recovered draft visible when the initial backend request fails or the backend is loading", async () => {
  page = mountPage();
  await settle();
  moveDown();
  page.close();
  page = mountPage({ invoke: async () => { throw new Error("offline"); } });
  await settle();
  expect(button("save-chain").disabled).toBe(true);
  expect(page.find(".rb-savebar").textContent).toContain("not ready");
  page.close();
  const snapshot = createDemoSnapshot();
  snapshot.health = "loading";
  page = mountPage({ snapshot });
  await settle();
  expect(button("save-chain").disabled).toBe(true);
  expect(page.find(".rb-savebar").textContent).toContain("not ready");
  button("discard-chain").click();
  expect(page.root.querySelector(".rb-savebar")).toBeNull();
});

it("warns when local storage is blocked and retains the in-memory draft", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  page = mountPage();
  await settle();
  moveDown();
  const expected = steps();
  expect(page.find(".rb-notice").textContent).toContain("this page");
  page.tab("records");
  page.tab("chains");
  expect(steps()).toEqual(expected);
  expect(button("save-chain").disabled).toBe(false);
});

it.each([true, false])("reads back a timed-out save and compares the actual chain contents (applied=%s)", async (applied) => {
  page = mountPage();
  await settle();
  button("chain-menu").click();
  button("rename-chain").click();
  const input = page.find<HTMLInputElement>('[data-focus="chain-name"]');
  input.value = "  Draft name  ";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  page.invoke.mockImplementationOnce(async (method, params) => {
    if (applied) await page.backend.invoke(method, params);
    else await page.backend.invoke("chains.save", {
      chain: { ...page.backend.snapshot.chains[1]!, name: "Changed on another chain" },
      expectRevision: page.backend.snapshot.revision,
    });
    return { error: { code: "TIMEOUT", message: "timed out" } };
  });
  button("save-chain").click();
  await settle();
  expect(page.invoke.mock.calls.slice(-2).map(([method]) => method)).toEqual(["chains.save", "state.get"]);
  expect(page.find(".rb-notice").textContent).toContain("version changed");
  expect(page.find(".rb-savebar").textContent).toContain(applied ? "Saved" : "Unsaved changes");
  expect(page.root.querySelector('[data-focus="save-chain"]') === null).toBe(applied);
  if (!applied) {
    button("save-chain").click();
    await settle();
  }
  expect(page.backend.snapshot.chains[0]!.name).toBe("Draft name");
});

it("reconciles an acknowledged-elsewhere draft with the first real snapshot after reopening", async () => {
  page = mountPage();
  await settle();
  moveDown();
  const snapshot = page.backend.snapshot;
  const [first, second, ...rest] = snapshot.chains[0]!.steps;
  await page.backend.invoke("chains.save", {
    chain: { ...snapshot.chains[0]!, steps: [second!, first!, ...rest] }, expectRevision: snapshot.revision,
  });
  const next = page.backend.snapshot;
  page.close();
  page = mountPage({ snapshot: next });
  await settle();
  expect(page.root.querySelector(".rb-savebar")).toBeNull();
  expect(page.find(".rb-notice").textContent).not.toContain("Restored");
  expect(page.invoke.mock.calls.filter(([method]) => method === "chains.save")).toHaveLength(0);
});
