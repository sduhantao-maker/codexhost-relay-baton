// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { AskStepOption, HarnessBalanceReading, StateSnapshot } from "../../src/core/rpc.js";
import { formatUnavailableReason } from "../../src/ui/ask-format.js";
import { moneyText } from "../../src/page/view.js";
import { mountPage, settle } from "./harness.js";

// W20 (design D25, §14): the chain page shows DeepSeek's balance in place of "quota exhaustion goes unrecognized".
let page: ReturnType<typeof mountPage>;

beforeEach(() => { localStorage.clear(); });
afterEach(() => page?.close());

/** The backend read the balance at 09:41 local time, whatever the time zone of the machine that runs the test. */
const READ_AT = new Date(2026, 11, 16, 9, 41).getTime();
const ID = "deepseek-harness";

/** The demo page with a DeepSeek step at the end of the first chain and the agent in the catalog, with or without a reading. */
function snapshotWith(locale: string, balance?: HarnessBalanceReading): StateSnapshot {
  const snapshot = createDemoSnapshot(locale);
  snapshot.chains[0]!.steps.push({ id: "step-seed", harnessId: ID, modelId: "seed-flash", enabled: true });
  snapshot.harnesses.push({
    id: ID, name: "DeepSeek Harness", available: true, defaultModelId: "seed-flash", permissionNote: "fullAccess", quotaDetectable: false,
    models: [{ id: "seed-flash", label: "Seed Flash", thinking: [] }], ...(balance ? { balance } : {}),
  });
  return snapshot;
}

async function setup(snapshot: StateSnapshot, locale: string) {
  page = mountPage({ snapshot, locale });
  await settle();
}

const row = (stepId: string) => page.find(`[data-step-id="${stepId}"]`);

/** The chips of the step's tags, in order, with what they hold. */
function chips(stepId: string) {
  return [...row(stepId).querySelectorAll<HTMLElement>(".rb-tags > .rb-chip")].map((chip) => ({
    text: chip.textContent ?? "", title: chip.title, warn: chip.classList.contains("rb-chip-warn"),
  }));
}

const LANGUAGES = [
  {
    locale: "zh-CN", unrecognized: "认不出它额度用完", positive: "余额 ¥12.34", positiveHover: "按 DeepSeek 余额判断额度，09:41 读到",
    spent: "余额用完", spentHover: "充值后自动恢复", note: "按 DeepSeek 余额判断额度",
    pool: "余额用完，充值后自动恢复", manual: "只能手动清除", rule: "DeepSeek 余额用完",
  },
  {
    locale: "en", unrecognized: "Quota exhaustion goes unrecognized", positive: "Balance ¥12.34",
    positiveHover: "Quota is judged by the DeepSeek balance, read at 09:41.",
    spent: "Balance used up", spentHover: "Recovers after a top-up.", note: "Quota is judged by the DeepSeek balance",
    pool: "Balance used up. Recovers after a top-up.", manual: "Manual clear only", rule: "DeepSeek balance used up",
  },
] as const;

describe.each(LANGUAGES)("W20: the chain page and DeepSeek's balance ($locale)", (words) => {
  it("shows a balance above 0 as the step's balance, with where it comes from in the hover, and no longer says quota goes unrecognized", async () => {
    await setup(snapshotWith(words.locale, { amount: 12.34, currency: "CNY", at: READ_AT }), words.locale);
    const tags = chips("step-seed");
    expect(tags.map(({ text }) => text)).toEqual([words.positive, words.locale === "en" ? "Available" : "可用"]);
    expect(tags[0]).toEqual({ text: words.positive, title: words.positiveHover, warn: false });
    expect(tags.some(({ text, title }) => `${text}${title}`.includes(words.unrecognized))).toBe(false);
    expect(row("step-seed").querySelector(".rb-chip-warn")).toBeNull();
  });

  it("shows a balance that is used up as a warning, with what happens next in the hover", async () => {
    await setup(snapshotWith(words.locale, { amount: 0, currency: "CNY", at: READ_AT }), words.locale);
    const tags = chips("step-seed");
    expect(tags[0]).toEqual({ text: words.spent, title: words.spentHover, warn: true });
    expect(tags[0]!.text).not.toContain("¥");
    expect(tags.some(({ text, title }) => `${text}${title}`.includes(words.unrecognized))).toBe(false);
  });

  it("says quota exhaustion goes unrecognized, as it did, when there is no reading", async () => {
    await setup(snapshotWith(words.locale), words.locale);
    const tags = chips("step-seed");
    expect(tags.map(({ text }) => text)).toContain(words.unrecognized);
    expect(tags.some(({ text }) => text.startsWith(words.locale === "en" ? "Balance" : "余额"))).toBe(false);
    expect(tags.filter(({ warn }) => warn).map(({ text }) => text)).toEqual([words.unrecognized]);
  });

  it("leaves the steps of other agents as they were", async () => {
    await setup(snapshotWith(words.locale, { amount: 12.34, currency: "CNY", at: READ_AT }), words.locale);
    // pi's quota is not recognized either, and it has no balance.
    expect(chips("step-wren").some(({ text }) => text.includes(words.unrecognized))).toBe(true);
    expect(chips("step-cedar").some(({ text }) => text.includes(words.positive.slice(0, 2)))).toBe(false);
  });

  it("explains in the editor of the step that its quota is judged by the balance, whether or not the balance is used up", async () => {
    for (const amount of [12.34, 0]) {
      await setup(snapshotWith(words.locale, { amount, currency: "CNY", at: READ_AT }), words.locale);
      page.find<HTMLButtonElement>('[data-focus="step-step-seed"]').click();
      const note = row("step-seed").querySelector(".rb-note")?.textContent ?? "";
      expect(note).toContain(words.note);
      expect(note).not.toContain(words.unrecognized);
      page.close();
    }
  });

  it("writes a balance used up in the pool table as recovering after a top-up, and any other pool that only a person clears as before", async () => {
    const snapshot = snapshotWith(words.locale, { amount: 0, currency: "CNY", at: READ_AT });
    snapshot.pools[ID] = { version: 11, tries: 1, exhaustedAt: READ_AT, retryAt: READ_AT, noAutoRecovery: true };
    await setup(snapshot, words.locale);
    page.tab("settings");
    await settle();
    const text = (pool: string) => [...page.root.querySelectorAll<HTMLElement>(".rb-row")]
      .find((candidate) => candidate.textContent?.startsWith(pool))?.textContent ?? "";
    expect(text(ID)).toContain(words.pool);
    expect(text(ID)).not.toContain(words.manual);
    // The demo's other pool that has this mark is named for something else: nothing says its balance will come back.
    expect(text("weekend")).toContain(words.manual);
    expect(text("weekend")).not.toContain(words.pool);
  });

  it("names the rule in the records, not 'other reason'", async () => {
    const snapshot = snapshotWith(words.locale);
    snapshot.runs[1]!.batons[0] = { ...snapshot.runs[1]!.batons[0]!, harnessId: ID, failureRule: "deepseek-balance" };
    await setup(snapshot, words.locale);
    page.tab("records");
    await settle();
    const label = page.find('span[title="deepseek-balance"]');
    expect(label.textContent).toBe(words.rule);
  });
});

describe("W20: moneyText writes an amount the way the page shows it", () => {
  it.each([
    [12.34, "CNY", "¥12.34"],
    [26.2, "CNY", "¥26.20"],
    [5, "cny", "¥5.00"],
    [0, "CNY", "¥0.00"],
    [1234.567, "CNY", "¥1234.57"],
    [3, "USD", "$3.00"],
    [3, "usd", "$3.00"],
    [7.5, "EUR", "EUR 7.50"],
    [7.5, "xyz", "XYZ 7.50"],
  ])("%s %s is %s", (amount, currency, expected) => {
    expect(moneyText(amount, currency)).toBe(expected);
  });
});

describe("W20: the steps of a relay that asks before it relays say the same about a pool that a balance emptied", () => {
  const option = (pool: string, extra: Partial<AskStepOption> = {}): AskStepOption => ({
    stepId: "step-seed", harnessId: ID, pool, available: false, noAutoRecovery: true, ...extra,
  });

  it("says a used-up balance comes back after a top-up, and any other pool that only a person clears as before", () => {
    expect(formatUnavailableReason(option(ID), 0, "zh")).toBe("余额用完，充值后自动恢复");
    expect(formatUnavailableReason(option(ID), 0, "en")).toBe("Balance used up. Recovers after a top-up.");
    expect(formatUnavailableReason(option("weekend"), 0, "zh")).toBe("只能手动清除");
    expect(formatUnavailableReason(option("claude-code", { harnessId: "claude-code" }), 0, "en")).toBe("Manual clear only");
  });

  it("keeps the rest of the reasons as they were, even for this pool", () => {
    expect(formatUnavailableReason(option(ID, { rejected: true }), 0, "en")).toBe("Rejected earlier");
    expect(formatUnavailableReason(option(ID, { noAutoRecovery: false, retryAt: 0 }), 0, "en")).toMatch(/^Quota resets ~/u);
    expect(formatUnavailableReason(option(ID, { noAutoRecovery: false }), 0, "zh")).toBe("暂不可用");
  });
});
