import { ASK_POLL_INTERVAL_MS } from "../core/limits.js";
import { RPC_METHODS } from "../core/rpc.js";
import type { PoolState, Settings } from "../core/model.js";
import type { HarnessInfo, RunAnswerChoice, RunSummary, StateSnapshot } from "../core/rpc.js";
import type { WebApi } from "../host/types.js";
import { icon } from "../page/icons.js";
import {
  formatCustomReminder,
  formatGroupTitle,
  formatQuotaSource,
  formatResume,
  formatStepTitle,
  formatUnavailableReason,
  isSimulatedAsk,
  trUi,
  type UiLang,
} from "../ui/ask-format.js";
import { agentIconCss, createAgentIcon } from "../ui/agent-icon.js";
import { detectLang } from "../ui/language.js";
import { createCustomStepForm, customStepCss, defaultDraft } from "../ui/custom-step.js";
import type { CustomDraft } from "../ui/custom-step.js";
import { applyPageLook, pageTokenCss } from "../ui/page-tokens.js";
import { SANS, SOLID_MEDIA } from "../ui/tokens.js";

const askCss = pageTokenCss(".rb-ask-host") + agentIconCss(".rb-ask-host") + customStepCss(".rb-ask-host") + `
.rb-ask-host {
  position: fixed;
  inset-block-start: max(56px, env(safe-area-inset-top, 0px) + 52px);
  inset-inline-end: 16px;
  z-index: 1010;
  pointer-events: none;
  width: min(396px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  font-family: ${SANS};
  font-size: 13px;
  line-height: 1.45;
  color: var(--rb-text);
  -webkit-font-smoothing: antialiased;
}
.rb-ask-host *, .rb-ask-host *::before, .rb-ask-host *::after {
  box-sizing: border-box;
}
.rb-ask-host :where(button) {
  font: inherit;
  color: inherit;
}
.rb-ask-host :disabled {
  opacity: .52;
  cursor: default;
}
.rb-ask-host :focus-visible {
  outline: 2px solid var(--rb-accent);
  outline-offset: 2px;
}
.rb-ask-host .rb-i {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex: none;
}
.rb-ask-host .rb-ask-card,
.rb-ask-host .rb-ask-pill {
  pointer-events: auto;
  border-radius: var(--rb-radius);
  border: 1px solid var(--rb-border-strong);
  box-shadow: var(--rb-shadow);
}
.rb-ask-host[data-scheme="light"] .rb-ask-card,
.rb-ask-host[data-scheme="light"] .rb-ask-pill {
  background: rgba(255, 255, 255, .88);
  border-color: rgba(0, 0, 0, .14);
  box-shadow: 0 12px 32px rgba(15, 23, 42, .16), inset 0 1px 0 rgba(255, 255, 255, .68);
}
.rb-ask-host[data-scheme="dark"] .rb-ask-card,
.rb-ask-host[data-scheme="dark"] .rb-ask-pill {
  background: rgba(26, 28, 34, .90);
  border-color: rgba(255, 255, 255, .16);
  box-shadow: 0 12px 32px rgba(0, 0, 0, .44), inset 0 1px 0 rgba(255, 255, 255, .08);
}
.rb-ask-host[data-glass="on"] .rb-ask-card,
.rb-ask-host[data-glass="on"] .rb-ask-pill {
  backdrop-filter: blur(24px) saturate(160%);
  -webkit-backdrop-filter: blur(24px) saturate(160%);
}
.rb-ask-host[data-glass="off"] .rb-ask-card,
.rb-ask-host[data-glass="off"] .rb-ask-pill {
  background: var(--rb-surface-solid);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
${SOLID_MEDIA} {
  .rb-ask-host .rb-ask-card,
  .rb-ask-host .rb-ask-pill {
    background: var(--rb-surface-solid);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
}
.rb-ask-host .rb-ask-card {
  width: 100%;
  max-height: min(65vh, 520px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.rb-ask-host .rb-ask-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 10px 14px;
  border-bottom: 1px solid var(--rb-divider);
}
.rb-ask-host .rb-ask-head-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  min-width: 0;
}
.rb-ask-host .rb-ask-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--rb-accent);
  box-shadow: 0 0 0 3px var(--rb-accent-soft);
  flex: none;
}
.rb-ask-host .rb-ask-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: var(--rb-accent-soft);
  color: var(--rb-accent);
}
.rb-ask-host .rb-ask-icon-btn {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--rb-ctl-radius);
  background: transparent;
  color: var(--rb-text-2);
  cursor: pointer;
  flex: none;
}
.rb-ask-host .rb-ask-icon-btn:hover {
  background: var(--rb-control-hover);
  color: var(--rb-text);
}
.rb-ask-host .rb-ask-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  font-size: 12px;
  color: var(--rb-warn);
  background: color-mix(in srgb, var(--rb-warn) 10%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--rb-warn) 24%, transparent);
}
.rb-ask-host .rb-ask-list {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}
.rb-ask-host .rb-ask-row {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rb-ask-host .rb-ask-row + .rb-ask-row {
  border-top: 1px solid var(--rb-divider);
}
.rb-ask-host .rb-ask-row-top {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.rb-ask-host .rb-ask-group-icon {
  color: var(--rb-text-2);
  margin-top: 2px;
}
.rb-ask-host .rb-ask-row-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.rb-ask-host .rb-ask-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.rb-ask-host .rb-ask-sim {
  flex: none;
  font-size: 11px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 999px;
  white-space: nowrap;
  color: var(--rb-warn);
  background: color-mix(in srgb, var(--rb-warn) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--rb-warn) 32%, transparent);
}
.rb-ask-host .rb-ask-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 13px;
  font-weight: 600;
  color: var(--rb-text);
  text-align: left;
  cursor: pointer;
}
.rb-ask-host .rb-ask-title:hover {
  color: var(--rb-accent);
}
.rb-ask-host .rb-ask-title-text {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.rb-ask-host .rb-ask-title .rb-i {
  width: 12px;
  height: 12px;
  color: var(--rb-text-3);
}
.rb-ask-host .rb-ask-title:hover .rb-i {
  color: var(--rb-accent);
}
.rb-ask-host .rb-ask-meta {
  font-size: 12px;
  color: var(--rb-text-2);
  overflow-wrap: anywhere;
}
.rb-ask-host .rb-ask-plan-line {
  font-size: 12px;
  color: var(--rb-text-2);
}
.rb-ask-host .rb-ask-plan-line b {
  font-weight: 600;
  color: var(--rb-text);
}
.rb-ask-host .rb-ask-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.rb-ask-host .rb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--rb-ctl-radius);
  border: 1px solid transparent;
  background: transparent;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.rb-ask-host .rb-btn.rb-primary {
  background: var(--rb-accent);
  color: var(--rb-accent-text);
}
.rb-ask-host .rb-btn.rb-primary:not(:disabled):hover {
  filter: brightness(1.06);
}
.rb-ask-host .rb-btn.rb-secondary {
  background: var(--rb-control);
  border-color: var(--rb-border);
  color: var(--rb-text);
}
.rb-ask-host .rb-btn.rb-secondary:not(:disabled):hover {
  background: var(--rb-control-hover);
}
/* W27: the row that carries on in the original conversation takes the whole width; on a narrow screen its words wrap, the time stays right. */
.rb-ask-host .rb-btn.rb-ask-resume {
  width: 100%;
  height: auto;
  min-height: 28px;
  padding: 5px 10px;
  justify-content: space-between;
  gap: 10px;
  white-space: normal;
  text-align: start;
}
.rb-ask-host .rb-ask-resume-text {
  min-width: 0;
}
.rb-ask-host .rb-ask-resume-when {
  flex: none;
  font-size: 11.5px;
  color: var(--rb-text-2);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.rb-ask-host .rb-btn.rb-danger-text {
  color: var(--rb-danger);
}
.rb-ask-host .rb-btn.rb-danger-text:not(:disabled):hover {
  background: color-mix(in srgb, var(--rb-danger) 12%, transparent);
}
.rb-ask-host .rb-ask-picker {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border-radius: 9px;
  background: var(--rb-control);
  border: 1px solid var(--rb-border);
}
.rb-ask-host .rb-ask-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 34px;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: var(--rb-ctl-radius);
  background: transparent;
  text-align: left;
  cursor: pointer;
}
.rb-ask-host .rb-ask-opt:not(:disabled):hover {
  background: var(--rb-control-hover);
  border-color: var(--rb-border);
}
.rb-ask-host .rb-ask-opt:disabled {
  opacity: 1;
}
.rb-ask-host .rb-ask-opt:disabled .rb-ask-opt-main {
  opacity: .55;
}
.rb-ask-host .rb-ask-opt-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}
.rb-ask-host .rb-ask-opt-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--rb-text);
}
.rb-ask-host .rb-ask-opt-sub {
  font-size: 11.5px;
  color: var(--rb-text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rb-ask-host .rb-ask-opt-tag {
  font-size: 11px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--rb-accent-soft);
  color: var(--rb-accent);
  white-space: nowrap;
}
.rb-ask-host .rb-ask-opt-reason {
  font-size: 11.5px;
  color: var(--rb-warn);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex: none;
}
.rb-ask-host .rb-ask-empty {
  padding: 6px 8px;
  font-size: 12px;
  color: var(--rb-text-2);
}
.rb-ask-host .rb-ask-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--rb-text);
  cursor: pointer;
}
.rb-ask-host .rb-ask-pill:hover {
  filter: brightness(1.03);
}
@media (max-width: 520px) {
  .rb-ask-host {
    inset-block-start: max(52px, env(safe-area-inset-top, 0px) + 48px);
    inset-inline-end: 12px;
    width: calc(100vw - 24px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .rb-ask-host *, .rb-ask-host *::before, .rb-ask-host *::after {
    transition: none !important;
    animation: none !important;
  }
}
`;

function readStateSnapshot(response: unknown): StateSnapshot | undefined {
  if (!response || typeof response !== "object" || !("ok" in response)) return;
  const value = response.ok;
  if (!value || typeof value !== "object") return;
  const snap = value as Partial<StateSnapshot>;
  if (!Array.isArray(snap.runs) || !Array.isArray(snap.harnesses) || !snap.settings || typeof snap.settings !== "object") return;
  return snap as StateSnapshot;
}

/** The icons of a `harnesses.icons` reply, as they are kept until they are drawn (and checked again there). */
function readIcons(response: unknown): Record<string, unknown> | undefined {
  if (!response || typeof response !== "object" || !("ok" in response)) return;
  const value = response.ok;
  if (!value || typeof value !== "object" || !("icons" in value)) return;
  const { icons } = value;
  return icons && typeof icons === "object" && !Array.isArray(icons) ? icons as Record<string, unknown> : undefined;
}

function detectDark(doc: Document): boolean {
  const root = doc.documentElement;
  const view = doc.defaultView;
  const scheme = `${root.dataset.colorScheme ?? ""} ${root.dataset.theme ?? ""} ${root.style.colorScheme ?? ""} ${root.className}`;
  return /\bdark\b/u.test(scheme) ||
    (!/\blight\b/u.test(scheme) && Boolean(view?.matchMedia?.("(prefers-color-scheme: dark)").matches));
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs?: Record<string, string | boolean | undefined>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === false) continue;
    node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

export function installAskCard(
  api: Pick<WebApi, "backend" | "navigate">,
  doc: Document,
  mount: (region: HTMLElement) => (() => void) | undefined,
  /** W28: told when the root's attributes change, its `lang` among them. */
  onRootChange?: () => void,
): () => void {
  const view = doc.defaultView;
  if (!view) return () => {};

  const host = el(doc, "div", {
    class: "rb-ask-host",
    "data-relay-baton-ask": "",
    role: "region",
  });
  const styleNode = el(doc, "style", {}, askCss);
  const content = el(doc, "div", { style: "width: 100%; display: flex; flex-direction: column; align-items: flex-end;" });
  host.append(styleNode, content);

  const unmount = mount(host);
  if (!unmount) return () => {};

  let askingRuns: RunSummary[] = [];
  let harnesses: HarnessInfo[] = [];
  let pools: Readonly<Record<string, PoolState>> = {};
  let lookSettings: Pick<Settings, "accent" | "glass"> | undefined;
  let collapsed = false;
  let busyRunId: string | undefined;
  let noticeText: string | undefined;
  let pending = false;
  let disposed = false;
  let timer: number | undefined;
  let lastRenderKey = "";
  // W17 (§13): the icons are read when a run is waiting and state.get shows a version that was not read yet.
  let agentIcons: Readonly<Record<string, unknown>> = {};
  let iconsAsked: string | undefined;
  let iconsRead = 0;
  const openPickers = new Set<string>();
  // D27: the runs whose "Custom…" is open, and what was last chosen in it. The form keeps its own boxes, so a draft is no reason to
  // draw the card again (it would close a list that the user has open); it is only what a drawing for another reason starts from.
  const openCustom = new Set<string>();
  const customDrafts = new Map<string, CustomDraft>();
  // An agent ID such as "constructor" must not find a property of the object itself.
  const iconOf = (id: string): unknown => Object.hasOwn(agentIcons, id) ? agentIcons[id] : undefined;

  function syncTheme(): { dark: boolean; lang: UiLang } {
    const dark = detectDark(doc);
    const lang = detectLang(doc);
    const scheme = dark ? "dark" : "light";
    if (host.dataset.scheme !== scheme) host.dataset.scheme = scheme;
    host.classList.toggle("rb-scheme-dark", dark);
    host.classList.toggle("rb-scheme-light", !dark);
    applyPageLook(host, lookSettings);
    const glassOn = host.getAttribute("data-glass") !== "off";
    host.classList.toggle("rb-glass-on", glassOn);
    host.classList.toggle("rb-glass-off", !glassOn);
    host.lang = lang === "zh" ? "zh-CN" : "en";
    host.setAttribute("aria-label", trUi(lang, "接力确认", "Relay confirmation"));
    return { dark, lang };
  }

  function renderKey(dark: boolean, lang: UiLang): string {
    return JSON.stringify({
      dark,
      lang,
      accent: lookSettings?.accent,
      glass: lookSettings?.glass,
      collapsed,
      busyRunId,
      noticeText,
      openPickers: [...openPickers].sort(),
      openCustom: [...openCustom].sort(),
      pools,
      runs: askingRuns.map((run) => ({
        id: run.id,
        originTitle: run.originTitle,
        group: run.group,
        baton: run.batons.at(-1),
        asking: run.asking,
      })),
      harnesses: harnesses.map((h) => ({ id: h.id, name: h.name, models: h.models.map((m) => [m.id, m.label]) })),
      iconsRead,
    });
  }

  async function answer(runId: string, choice: RunAnswerChoice): Promise<void> {
    if (disposed || busyRunId) return;
    busyRunId = runId;
    noticeText = undefined;
    render(true);
    try {
      const response = await api.backend.invoke(RPC_METHODS.runsAnswer, { runId, choice });
      if (disposed) return;
      if (response && typeof response === "object" && "ok" in response) {
        openPickers.delete(runId);
        openCustom.delete(runId);
        customDrafts.delete(runId);
        askingRuns = askingRuns.filter((run) => run.id !== runId);
        noticeText = undefined;
      } else if (response && typeof response === "object" && "error" in response) {
        const err = (response as { error?: { code?: string; message?: string } }).error;
        const lang = detectLang(doc);
        if (err?.code === "CONFLICT") {
          // D27: a pool that is out is no conflict. The step is gone or off, or the question has ended.
          noticeText = trUi(lang, "所选步骤已删除或已停用，或者这次询问已经结束。", "The chosen step was deleted or turned off, or this question has already ended.");
        } else {
          noticeText = err?.message || trUi(lang, "操作未能完成，请重试。", "Action failed. Please try again.");
        }
      }
    } catch {
      if (disposed) return;
      noticeText = trUi(detectLang(doc), "操作未能完成，请重试。", "Action failed. Please try again.");
    } finally {
      if (!disposed) {
        busyRunId = undefined;
        render(true);
        void poll(true);
      }
    }
  }

  function render(force = false): void {
    const { dark, lang } = syncTheme();
    const t = (zh: string, en: string) => trUi(lang, zh, en);
    const activeIds = new Set(askingRuns.map(({ id }) => id));
    for (const id of openPickers) if (!activeIds.has(id)) openPickers.delete(id);
    for (const id of openCustom) if (!activeIds.has(id)) openCustom.delete(id);
    for (const id of customDrafts.keys()) if (!activeIds.has(id)) customDrafts.delete(id);

    if (askingRuns.length === 0) {
      collapsed = false;
      noticeText = undefined;
      if (content.childNodes.length > 0) content.replaceChildren();
      lastRenderKey = "";
      return;
    }

    const key = renderKey(dark, lang);
    if (!force && key === lastRenderKey) return;
    lastRenderKey = key;

    if (collapsed) {
      const pill = el(doc, "button", {
        type: "button",
        class: "rb-ask-pill",
        "data-ask-expand": "",
        "aria-label": t(`展开 ${askingRuns.length} 个待确认接力`, `Expand ${askingRuns.length} pending relay confirmations`),
      },
        el(doc, "span", { class: "rb-ask-dot", "aria-hidden": "true" }),
        el(doc, "span", {}, t("接力待确认", "Relay waiting")),
        el(doc, "span", { class: "rb-ask-count" }, String(askingRuns.length)),
        icon(doc, "chev"),
      );
      pill.addEventListener("click", () => {
        collapsed = false;
        render(true);
      });
      content.replaceChildren(pill);
      return;
    }

    const collapseBtn = el(doc, "button", {
      type: "button",
      class: "rb-ask-icon-btn",
      "data-ask-collapse": "",
      "aria-label": t("收起", "Collapse"),
      title: t("收起", "Collapse"),
    }, icon(doc, "minus"));
    collapseBtn.addEventListener("click", () => {
      collapsed = true;
      render(true);
    });

    const headTitle = el(doc, "div", { class: "rb-ask-head-title" },
      el(doc, "span", { class: "rb-ask-dot", "aria-hidden": "true" }),
      el(doc, "span", {}, t("接力待确认", "Relay confirmation")),
    );
    if (askingRuns.length > 1) {
      headTitle.append(el(doc, "span", { class: "rb-ask-count" }, String(askingRuns.length)));
    }
    const head = el(doc, "div", { class: "rb-ask-head" }, headTitle, collapseBtn);
    const card = el(doc, "section", { class: "rb-ask-card", "aria-label": t("接力待确认", "Relay confirmation") }, head);

    if (noticeText) {
      card.append(el(doc, "div", { class: "rb-ask-notice", role: "alert" },
        icon(doc, "alert"),
        el(doc, "span", {}, noticeText),
      ));
    }

    const list = el(doc, "div", { class: "rb-ask-list" });
    const now = Date.now();
    for (const run of askingRuns) {
      const asking = run.asking!;
      const busy = busyRunId === run.id;
      const targetThreadId = run.batons.at(-1)?.threadId ?? run.originThreadId;
      const titleText = run.group
        ? formatGroupTitle(lang, run.group)
        : run.originTitle || t("未命名的对话", "Untitled conversation");
      const titleBtn = el(doc, "button", {
        type: "button",
        class: "rb-ask-title",
        "data-ask-open": targetThreadId,
        title: t("打开会话", "Open conversation"),
      },
        el(doc, "span", { class: "rb-ask-title-text" }, titleText),
        icon(doc, "ext"),
      );
      titleBtn.addEventListener("click", () => {
        void api.navigate.openThread(targetThreadId).catch(() => {});
      });

      const plannedOpt = asking.plannedStepId
        ? asking.options.find((opt) => opt.stepId === asking.plannedStepId)
        : undefined;
      const plannedLabel = plannedOpt ? formatStepTitle(harnesses, plannedOpt).full : undefined;

      // D27: a question about a simulated failure says so beside the title, so nobody takes it for a quota that really ran out.
      const titleRow = el(doc, "div", { class: "rb-ask-title-row" }, titleBtn,
        ...(isSimulatedAsk(run) ? [el(doc, "span", { class: "rb-ask-sim", "data-ask-simulated": "" }, t("模拟", "Simulated"))] : []));

      const info = el(doc, "div", { class: "rb-ask-row-info" },
        titleRow,
        el(doc, "div", { class: "rb-ask-meta" }, formatQuotaSource(harnesses, run, lang, pools, now)),
        el(doc, "div", { class: "rb-ask-plan-line" },
          plannedLabel
            ? t("计划交给 ", "Planned: ")
            : t("暂无立即可用的计划步骤", "No planned step available right now"),
          ...(plannedLabel ? [el(doc, "b", {}, plannedLabel)] : []),
        ),
      );

      const top = el(doc, "div", { class: "rb-ask-row-top" });
      if (run.group) top.append(icon(doc, "users", "rb-ask-group-icon"));
      top.append(info);

      const pickerOpen = openPickers.has(run.id);
      const planBtn = el(doc, "button", {
        type: "button",
        class: "rb-btn rb-primary",
        "data-ask-plan": run.id,
        disabled: busy || !plannedOpt?.available,
      }, t("确认按计划", "Confirm plan"));
      planBtn.addEventListener("click", () => {
        void answer(run.id, { kind: "plan" });
      });

      const chooseBtn = el(doc, "button", {
        type: "button",
        class: "rb-btn rb-secondary",
        "data-ask-choose": run.id,
        "aria-expanded": String(pickerOpen),
        disabled: busy,
      }, t("换一个", "Choose another"), icon(doc, "chev"));
      chooseBtn.addEventListener("click", () => {
        if (openPickers.has(run.id)) openPickers.delete(run.id);
        else openPickers.add(run.id);
        render(true);
      });

      const declineBtn = el(doc, "button", {
        type: "button",
        class: "rb-btn rb-danger-text",
        "data-ask-decline": run.id,
        disabled: busy,
      }, t("这次不接力", "Don't relay"));
      declineBtn.addEventListener("click", () => {
        void answer(run.id, { kind: "decline" });
      });

      const row = el(doc, "div", { class: "rb-ask-row", "data-ask-run": run.id },
        top,
        el(doc, "div", { class: "rb-ask-actions" }, planBtn, chooseBtn, declineBtn),
      );

      // W27: on a row of its own, as secondary as "Choose another": wait for this conversation's quota and carry on in it.
      if (asking.resume) {
        const words = formatResume(asking.resume, now, lang);
        const resumeBtn = el(doc, "button", {
          type: "button",
          class: "rb-btn rb-secondary rb-ask-resume",
          "data-ask-resume": run.id,
          disabled: busy,
        }, el(doc, "span", { class: "rb-ask-resume-text" }, words.label), el(doc, "span", { class: "rb-ask-resume-when" }, words.when));
        resumeBtn.addEventListener("click", () => {
          void answer(run.id, { kind: "resume" });
        });
        row.append(resumeBtn);
      }

      if (pickerOpen) {
        const picker = el(doc, "div", {
          class: "rb-ask-picker",
          role: "group",
          "aria-label": t("选择接力目标", "Choose relay target"),
        });
        if (asking.options.length === 0) {
          picker.append(el(doc, "div", { class: "rb-ask-empty" }, t("这条接力链没有已启用的步骤。", "No enabled steps in this chain.")));
        }
        for (const option of asking.options) {
          const { agentName, detail } = formatStepTitle(harnesses, option);
          const mark = createAgentIcon(doc, { id: option.harnessId, name: agentName, data: iconOf(option.harnessId), size: 16, fallback: "none" });
          const nameRow = el(doc, "span", { class: "rb-ask-opt-name" }, ...(mark ? [mark] : []), agentName);
          if (option.stepId === asking.plannedStepId) {
            nameRow.append(el(doc, "span", { class: "rb-ask-opt-tag" }, t("计划", "Planned")));
          }
          const main = el(doc, "span", { class: "rb-ask-opt-main" }, nameRow);
          if (detail) main.append(el(doc, "span", { class: "rb-ask-opt-sub" }, detail));
          // D27: a step whose pool is out, or that the host refused, can be chosen too. The reminder is beside it.
          const optBtn = el(doc, "button", {
            type: "button",
            class: "rb-ask-opt",
            "data-ask-step": `${run.id}:${option.stepId}`,
            disabled: busy,
          }, main);
          if (!option.available) {
            optBtn.append(el(doc, "span", { class: "rb-ask-opt-reason" }, formatUnavailableReason(option, now, lang)));
          }
          optBtn.addEventListener("click", () => {
            void answer(run.id, { kind: "step", stepId: option.stepId });
          });
          picker.append(optBtn);
        }
        // D27: after the steps of the chain, "Custom…": any agent, any model of it, any thinking level of that model.
        const customOpen = openCustom.has(run.id);
        const customToggle = el(doc, "button", {
          type: "button", class: "rb-ask-opt", "data-ask-custom": run.id, "aria-expanded": String(customOpen), disabled: busy,
        }, el(doc, "span", { class: "rb-ask-opt-main" }, el(doc, "span", { class: "rb-ask-opt-name" }, t("自选…", "Custom…"))), icon(doc, "chev"));
        customToggle.addEventListener("click", () => {
          const opening = !openCustom.has(run.id);
          if (opening) openCustom.add(run.id);
          else openCustom.delete(run.id);
          render(true);
          // The card's list scrolls and the form is at its end: bring it into view, or it opens out of sight.
          if (opening) {
            const form = [...content.querySelectorAll("[data-custom-step]")].find((node) => node.closest("[data-ask-run]")?.getAttribute("data-ask-run") === run.id);
            form?.scrollIntoView?.({ block: "nearest" });
          }
        });
        picker.append(customToggle);
        const draft = customDrafts.get(run.id) ?? defaultDraft(harnesses);
        if (customOpen && draft) {
          picker.append(createCustomStepForm({
            doc, lang, harnesses, draft, busy,
            icon: (harnessId, name) => createAgentIcon(doc, { id: harnessId, name, data: iconOf(harnessId), size: 16, fallback: "none" }),
            reminder: (choice) => formatCustomReminder(pools, harnesses, choice, now, lang),
            onDraft: (next) => { customDrafts.set(run.id, next); },
            onSubmit: (choice) => { void answer(run.id, choice); },
          }));
        }
        row.append(picker);
      }

      list.append(row);
    }

    card.append(list);
    content.replaceChildren(card);
  }

  /** Reads the icons for this version of the set. A set that cannot be read is asked for again at the next poll. */
  async function loadIcons(version: string): Promise<void> {
    iconsAsked = version;
    try {
      const icons = readIcons(await api.backend.invoke(RPC_METHODS.harnessesIcons));
      if (disposed || iconsAsked !== version) return;
      if (!icons) {
        iconsAsked = undefined;
        return;
      }
      agentIcons = icons;
      iconsRead++;
      render();
    } catch {
      if (iconsAsked === version) iconsAsked = undefined;
    }
  }

  async function poll(force = false): Promise<void> {
    if (disposed || pending || (!force && doc.visibilityState !== "visible")) return;
    pending = true;
    try {
      const response = await api.backend.invoke(RPC_METHODS.stateGet);
      if (disposed) return;
      const snapshot = readStateSnapshot(response);
      if (!snapshot) return;
      askingRuns = snapshot.runs.filter((run) => run.state === "asking" && run.asking !== undefined);
      harnesses = snapshot.harnesses;
      pools = snapshot.pools ?? {};
      lookSettings = { accent: snapshot.settings.accent, glass: snapshot.settings.glass };
      // A backend older than the card sends no version, and then there are no icons to read.
      const version = snapshot.harnessIconsVersion;
      if (askingRuns.length > 0 && typeof version === "string" && version && version !== iconsAsked) void loadIcons(version);
    } catch {
      // Transient backend errors leave the current view intact until the next poll.
      return;
    } finally {
      pending = false;
    }
    render();
  }

  function onVisibility(): void {
    view?.clearInterval(timer);
    timer = undefined;
    if (doc.visibilityState !== "visible") return;
    void poll();
    timer = view?.setInterval(() => { void poll(); }, ASK_POLL_INTERVAL_MS);
  }

  const observer = typeof view.MutationObserver === "function"
    ? new view.MutationObserver(() => {
      if (disposed) return;
      render();
      onRootChange?.();
    })
    : undefined;
  observer?.observe(doc.documentElement, {
    attributes: true,
    attributeFilter: ["data-color-scheme", "data-theme", "style", "class", "lang"],
  });

  const media = view.matchMedia?.("(prefers-color-scheme: dark)");
  const onMediaChange = () => { if (!disposed) render(); };
  media?.addEventListener?.("change", onMediaChange);

  doc.addEventListener("visibilitychange", onVisibility);
  onVisibility();

  return () => {
    disposed = true;
    doc.removeEventListener("visibilitychange", onVisibility);
    observer?.disconnect();
    media?.removeEventListener?.("change", onMediaChange);
    view.clearInterval(timer);
    host.remove();
    unmount();
  };
}
