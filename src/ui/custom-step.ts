import { defaultThinkingOf, explicitChoice, thinkingChoices } from "../core/chain.js";
import type { CustomChoice, HarnessInfo } from "../core/rpc.js";
import { trUi } from "./ask-format.js";
import type { UiLang } from "./ask-format.js";

/**
 * D27 (§14). The form behind "Custom…" in the question that asks where to relay: an agent, a model, a thinking level, and a button.
 * The records page and the confirmation card draw the same one. It uses only DOM calls, and the page that holds it keeps the last
 * draft, so that a redraw of the page does not take back what was chosen.
 */
export interface CustomDraft {
  harnessId: string;
  /** Absent: the agent's default model. */
  modelId?: string;
  /** Absent: the default thinking level. */
  thinkingOptionId?: string;
}

/** The agent a form starts with: the first the host says it can run, else the first there is. */
export function defaultDraft(harnesses: readonly HarnessInfo[]): CustomDraft | undefined {
  const first = harnesses.find(({ available }) => available) ?? harnesses[0];
  return first && { harnessId: first.id };
}

export interface CustomFormOptions {
  doc: Document;
  lang: UiLang;
  harnesses: readonly HarnessInfo[];
  draft: CustomDraft;
  busy: boolean;
  /** The icon of an agent, about 16 px, or nothing when it has none (no placeholder). */
  icon(harnessId: string, name: string): HTMLElement | SVGElement | undefined;
  /** The reminder for a combination whose pool is out (the choice as it is sent). It does not bar the choice. */
  reminder(choice: CustomChoice): string | undefined;
  /** Attributes for a part, so that each page keeps its own hooks (`data-focus`, ...). */
  attrs?(part: "agent" | "model" | "thinking" | "submit"): Record<string, string>;
  /** Called with each draft after a change, for the page to keep. */
  onDraft(draft: CustomDraft): void;
  onSubmit(choice: CustomChoice): void;
}

let sequence = 0;

function node<K extends keyof HTMLElementTagNameMap>(
  doc: Document, tag: K, attrs: Record<string, string | boolean | undefined> = {}, ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    element.setAttribute(name, value === true ? "" : value);
  }
  element.append(...children);
  return element;
}

function optionList(doc: Document, entries: readonly (readonly [string, string])[], value: string): HTMLOptionElement[] {
  return entries.map(([id, label]) => node(doc, "option", { value: id, ...(id === value ? { selected: true } : {}) }, label));
}

export function createCustomStepForm(options: CustomFormOptions): HTMLElement {
  const { doc, lang, harnesses } = options;
  const t = (zh: string, en: string) => trUi(lang, zh, en);
  if (harnesses.length === 0) {
    return node(doc, "p", { class: "rb-cs-empty", "data-custom-step": "" },
      t("宿主还没给出智能体清单，稍后再试。", "The host has not listed its agents yet. Try again in a moment."));
  }

  let draft: CustomDraft = harnesses.some(({ id }) => id === options.draft.harnessId) ? { ...options.draft } : { harnessId: harnesses[0]!.id };
  const current = (): HarnessInfo => harnesses.find(({ id }) => id === draft.harnessId) ?? harnesses[0]!;
  const id = ++sequence;
  const attrs = (part: "agent" | "model" | "thinking" | "submit") => options.attrs?.(part) ?? {};

  const agentLabel = (agent: HarnessInfo): string => {
    if (agent.available) return agent.name;
    // The host said it cannot run it, or has not said anything about it yet: a mark, not a bar (D27).
    return agent.unavailableReason === "unreachable" ? t(`${agent.name}（未读到）`, `${agent.name} (not read yet)`)
      : t(`${agent.name}（不可用）`, `${agent.name} (unavailable)`);
  };

  const lead = node(doc, "span", { class: "rb-cs-lead", "aria-hidden": "true" });
  const agentSelect = node(doc, "select", {
    class: "rb-cs-select", id: `rb-cs-${id}-agent`, "data-custom-field": "agent", disabled: options.busy, ...attrs("agent"),
  });
  const modelSelect = node(doc, "select", {
    class: "rb-cs-select", id: `rb-cs-${id}-model`, "data-custom-field": "model", disabled: options.busy, ...attrs("model"),
  });
  const thinkingSelect = node(doc, "select", {
    class: "rb-cs-select", id: `rb-cs-${id}-thinking`, "data-custom-field": "thinking", disabled: options.busy, ...attrs("thinking"),
  });
  const noteSlot = node(doc, "div", { class: "rb-cs-note-slot" });
  const reminderSlot = node(doc, "div", { class: "rb-cs-reminder-slot" });
  const submit = node(doc, "button", {
    type: "button", class: "rb-btn rb-primary rb-cs-submit", "data-custom-submit": "", disabled: options.busy, ...attrs("submit"),
  }, t("用这个接力", "Relay with this"));

  function fill(): void {
    const agent = current();
    // What the draft holds has to be what the boxes can show: a model or level that the catalog does not list (any more) goes.
    if (draft.modelId !== undefined && !agent.models.some(({ id: modelId }) => modelId === draft.modelId)) {
      draft = { harnessId: agent.id };
    }
    if (draft.thinkingOptionId !== undefined && !(thinkingChoices(agent, draft.modelId) ?? []).includes(draft.thinkingOptionId)) {
      draft = { harnessId: agent.id, ...(draft.modelId === undefined ? {} : { modelId: draft.modelId }) };
    }
    agentSelect.replaceChildren(...optionList(doc, harnesses.map((item): [string, string] => [item.id, agentLabel(item)]), agent.id));
    agentSelect.value = agent.id;

    const defaultModel = agent.models.find(({ id: modelId }) => modelId === agent.defaultModelId);
    modelSelect.replaceChildren(...optionList(doc, [
      ["", defaultModel ? t(`默认 · ${defaultModel.label}`, `Default · ${defaultModel.label}`) : t("默认", "Default")],
      ...agent.models.map(({ id: modelId, label }): [string, string] => [modelId, label]),
    ], draft.modelId ?? ""));
    modelSelect.value = draft.modelId ?? "";

    const levels = thinkingChoices(agent, draft.modelId) ?? [];
    const defaultLevel = defaultThinkingOf(agent, draft.modelId);
    thinkingSelect.replaceChildren(...optionList(doc, [
      ["", defaultLevel ? t(`默认 · ${defaultLevel}`, `Default · ${defaultLevel}`) : t("默认", "Default")],
      ...levels.map((level): [string, string] => [level, level]),
    ], draft.thinkingOptionId ?? ""));
    thinkingSelect.value = draft.thinkingOptionId ?? "";

    const mark = options.icon(agent.id, agent.name);
    lead.replaceChildren(...(mark ? [mark] : []));

    // A default that has a name is sent by it. One that has none is left to the host, and with a role the role's settings may apply: say so.
    const named = draft.modelId !== undefined || defaultModel !== undefined;
    const levelNamed = draft.thinkingOptionId !== undefined || defaultLevel !== undefined;
    noteSlot.replaceChildren(...(named && levelNamed ? [] : [node(doc, "p", { class: "rb-cs-note", "data-custom-note": "" },
      t("「默认」由宿主决定：有角色时可能用角色的设定。", "“Default” is left to the host: with a role, the role's settings may apply."))]));

    const text = options.reminder(explicitChoice(agent, draft));
    reminderSlot.replaceChildren(...(text ? [node(doc, "p", { class: "rb-cs-reminder", "data-custom-reminder": "", role: "status" }, text)] : []));
  }

  agentSelect.addEventListener("change", () => {
    // Another agent: its own models and levels, so the model and the level start over at the default.
    draft = { harnessId: agentSelect.value };
    fill();
    options.onDraft({ ...draft });
  });
  modelSelect.addEventListener("change", () => {
    const { thinkingOptionId, harnessId } = draft;
    draft = { harnessId, ...(modelSelect.value === "" ? {} : { modelId: modelSelect.value }) };
    // The level stays when the new model offers it too.
    if (thinkingOptionId !== undefined && thinkingChoices(current(), draft.modelId)?.includes(thinkingOptionId)) draft.thinkingOptionId = thinkingOptionId;
    fill();
    options.onDraft({ ...draft });
  });
  thinkingSelect.addEventListener("change", () => {
    const { thinkingOptionId: _dropped, ...rest } = draft;
    draft = thinkingSelect.value === "" ? rest : { ...rest, thinkingOptionId: thinkingSelect.value };
    fill();
    options.onDraft({ ...draft });
  });
  submit.addEventListener("click", () => options.onSubmit(explicitChoice(current(), draft)));
  fill();

  const field = (label: string, select: HTMLSelectElement, extra: string, ...before: Node[]) =>
    node(doc, "div", { class: "rb-cs-field" },
      node(doc, "label", { class: "rb-cs-label", for: select.id }, label),
      node(doc, "span", { class: `rb-cs-box ${extra}`.trim() }, ...before, select));
  return node(doc, "div", { class: "rb-cs", "data-custom-step": "" },
    node(doc, "div", { class: "rb-cs-fields" },
      field(t("智能体", "Agent"), agentSelect, "rb-cs-agent", lead),
      field(t("模型", "Model"), modelSelect, ""),
      field(t("推理档", "Thinking"), thinkingSelect, "")),
    noteSlot,
    reminderSlot,
    node(doc, "div", { class: "rb-cs-actions" }, submit));
}

/** The styles of the form, for the page that holds it; `root` is the selector that scopes them (the colors come from the page tokens). */
export function customStepCss(root: string): string {
  return `${root} .rb-cs {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 4px;
  padding: 10px 4px 4px;
  border-top: 1px solid var(--rb-divider);
}
${root} .rb-cs-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
}
${root} .rb-cs-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
${root} .rb-cs-label {
  font-size: 11.5px;
  color: var(--rb-text-2);
}
${root} .rb-cs-box {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
}
${root} .rb-cs-box::after {
  content: "";
  position: absolute;
  inset-inline-end: 11px;
  width: 6px;
  height: 6px;
  border: solid var(--rb-text-3);
  border-width: 0 1.5px 1.5px 0;
  transform: translateY(-2px) rotate(45deg);
  pointer-events: none;
}
${root} .rb-cs-lead {
  position: absolute;
  inset-inline-start: 9px;
  display: inline-flex;
  align-items: center;
  pointer-events: none;
}
${root} .rb-cs-select {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 28px 0 10px;
  border-radius: var(--rb-ctl-radius);
  border: 1px solid var(--rb-border);
  background: var(--rb-control);
  color: var(--rb-text);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  text-overflow: ellipsis;
}
${root} .rb-cs-lead:not(:empty) + .rb-cs-select {
  padding-inline-start: 31px;
}
${root} .rb-cs-select:not(:disabled):hover {
  background: var(--rb-control-hover);
}
${root} .rb-cs-select:focus-visible {
  outline: none;
  border-color: color-mix(in srgb, var(--rb-accent) 70%, transparent);
  box-shadow: 0 0 0 3px var(--rb-accent-soft);
}
${root} .rb-cs-select:disabled {
  opacity: .52;
  cursor: default;
}
${root} .rb-cs-select option {
  background: var(--rb-surface-solid);
  color: var(--rb-text);
}
${root} .rb-cs-note {
  margin: 0;
  font-size: 11.5px;
  color: var(--rb-text-2);
}
${root} .rb-cs-reminder {
  margin: 0;
  font-size: 12px;
  color: var(--rb-warn);
}
${root} .rb-cs-empty {
  margin: 0;
  padding: 6px 8px;
  font-size: 12px;
  color: var(--rb-text-2);
}
${root} .rb-cs-actions {
  display: flex;
  justify-content: flex-end;
}
`;
}
