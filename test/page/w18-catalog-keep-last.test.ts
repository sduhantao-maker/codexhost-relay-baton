// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoSnapshot } from "../../scripts/screenshots/backend.js";
import type { HarnessInfo, StateSnapshot } from "../../src/core/rpc.js";
import { mountPage, settle } from "./harness.js";

let page: ReturnType<typeof mountPage>;

beforeEach(() => { localStorage.clear(); });
afterEach(() => page?.close());

async function setup(snapshot: StateSnapshot, locale: string) {
  page = mountPage({ snapshot, locale });
  await settle();
}

/** The host answered at 09:41 local time, whatever the time zone of the machine that runs the test. */
const READ_AT = new Date(2026, 11, 16, 9, 41).getTime();

const row = (stepId: string) => page.find(`[data-step-id="${stepId}"]`);

/** The chip that says whether the agent is usable: the last of the step's tags, the only one with a dot. */
function status(stepId: string) {
  const chips = [...row(stepId).querySelectorAll<HTMLElement>(".rb-tags > .rb-chip")];
  const chip = chips.at(-1)!;
  return { text: chip.textContent, title: chip.title, dot: chip.querySelector(".rb-dot")?.className };
}

/** The warnings of the step, in the order they are given, with the chip that holds the ones that do not fit spelled out. */
function warnings(stepId: string): string[] {
  const chips = [...row(stepId).querySelectorAll<HTMLElement>(".rb-tags > .rb-chip-warn")];
  return chips.flatMap((chip) => chip.title ? chip.title.split("\n") : [chip.textContent ?? ""]);
}

const harness = (snapshot: StateSnapshot, id: string) => snapshot.harnesses.find((item) => item.id === id)!;
function replace(snapshot: StateSnapshot, id: string, change: (item: HarnessInfo) => HarnessInfo): void {
  snapshot.harnesses = snapshot.harnesses.map((item) => item.id === id ? change(item) : item);
}
/** The host has said nothing about this agent yet: not available, and no models, which is not the same as none. */
const unread = ({ defaultModelId: _model, defaultThinkingOptionId: _thinking, ...item }: HarnessInfo): HarnessInfo =>
  ({ ...item, available: false, unavailableReason: "unreachable", models: [] });

const LANGUAGES = [
  {
    locale: "zh-CN", available: "可用", unavailable: "不可用", unread: "未读到",
    unreadHover: "宿主这次没回答，下次刷新会再读", keptHover: "宿主这次没回答，显示的是 09:41 读到的结果",
    modelMissing: "模型不存在", unrecognized: "认不出它额度用完",
  },
  {
    locale: "en", available: "Available", unavailable: "Unavailable", unread: "Not read yet",
    unreadHover: "The host did not answer this time. It will be asked again at the next refresh.",
    keptHover: "The host did not answer this time. Showing the result read at 09:41.",
    modelMissing: "Model missing", unrecognized: "Quota exhaustion goes unrecognized",
  },
] as const;

describe.each(LANGUAGES)("W18: what the chain page says about an agent the host did not answer for ($locale)", (words) => {
  it("shows an agent the host answered for as available, with nothing to hover over", async () => {
    await setup(createDemoSnapshot(words.locale), words.locale);
    expect(status("step-cedar")).toEqual({ text: words.available, title: "", dot: "rb-dot ok" });
  });

  it("shows what the host said last, as it was, and says in its hover that the host did not answer this time", async () => {
    const snapshot = createDemoSnapshot(words.locale);
    replace(snapshot, "claude-code", (item) => ({ ...item, keptFrom: READ_AT }));
    await setup(snapshot, words.locale);
    expect(status("step-lark")).toEqual({ text: words.available, title: words.keptHover, dot: "rb-dot ok" });
    // Its models are the ones it had, so the model of the step is still found.
    expect(warnings("step-lark")).not.toContain(words.modelMissing);
    expect(row("step-lark").querySelector(".rb-meta")?.textContent).toContain("Lark Mid");
  });

  it("adds the sentence to the reason when the kept answer was unavailable, and shows it as unavailable", async () => {
    const snapshot = createDemoSnapshot(words.locale);
    replace(snapshot, "claude-code", (item) => ({
      ...item, available: false, unavailableReason: "notInstalled", models: [], keptFrom: READ_AT,
    }));
    await setup(snapshot, words.locale);
    expect(status("step-lark")).toEqual({ text: words.unavailable, title: `notInstalled\n${words.keptHover}`, dot: "rb-dot danger" });
  });

  it("shows an agent that has never been read as not read yet, in grey, with no missing model", async () => {
    const snapshot = createDemoSnapshot(words.locale);
    replace(snapshot, "pi", unread);
    await setup(snapshot, words.locale);
    // The step has a model, and the agent has no list of models to look it up in: that is not known, not missing.
    expect(status("step-wren")).toEqual({ text: words.unread, title: words.unreadHover, dot: "rb-dot" });
    // What is judged by the agent's ID goes on as it did.
    expect(warnings("step-wren")).toEqual([words.unrecognized]);
    // The model of the step is shown as it is written, there being no name for it.
    expect(row("step-wren").querySelector(".rb-meta")?.textContent).toContain("wren-mini");
  });

  it("does not call a model missing in the editor of a step whose agent has not been read", async () => {
    const snapshot = createDemoSnapshot(words.locale);
    replace(snapshot, "pi", unread);
    await setup(snapshot, words.locale);
    page.find<HTMLButtonElement>('[data-focus="step-step-wren"]').click();
    const note = row("step-wren").querySelector(".rb-note")?.textContent ?? "";
    expect(note).not.toContain(words.modelMissing);
    expect(note).toContain(words.unrecognized);
    expect(status("step-wren").text).toBe(words.unread);
  });

  it("still says an agent the host answered for as unavailable is unavailable, with its model missing", async () => {
    await setup(createDemoSnapshot(words.locale), words.locale);
    const spare = status("step-spare");
    expect(spare.text).toBe(words.unavailable);
    expect(spare.dot).toBe("rb-dot danger");
    expect(spare.title).toBe(harness(createDemoSnapshot(words.locale), "example-harness").unavailableReason);
    expect(warnings("step-spare")).toContain(words.modelMissing);
  });

  it("shows every step as not read yet before the catalog has been read once, and as unavailable after it was read without the agent", async () => {
    const before = createDemoSnapshot(words.locale);
    before.harnesses = [];
    before.harnessesAt = 0;
    await setup(before, words.locale);
    for (const id of ["step-cedar", "step-lark", "step-wren", "step-spare"]) {
      expect(status(id), id).toEqual({ text: words.unread, title: words.unreadHover, dot: "rb-dot" });
      expect(warnings(id), id).not.toContain(words.modelMissing);
    }
    page.close();

    // The host listed no agents at all: it did answer, and the agent a step names is not there.
    const after = createDemoSnapshot(words.locale);
    after.harnesses = [];
    await setup(after, words.locale);
    expect(status("step-cedar")).toEqual({ text: words.unavailable, title: "", dot: "rb-dot danger" });
    expect(warnings("step-cedar")).toContain(words.modelMissing);
  });
});
