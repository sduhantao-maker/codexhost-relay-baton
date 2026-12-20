import { h, parseThreadId, tr } from "./view.js";
import type { ViewContext } from "./view.js";

export function createDevOptionsView(): (ctx: ViewContext) => HTMLElement {
  let draft = "";
  let inputRevision = 0;
  let invalid = false;

  return (ctx) => {
    const { doc, lang, snapshot, busy } = ctx;
    const t = (zh: string, en: string) => tr(lang, zh, en);
    const enabled = snapshot.settings.enabled;
    const parsed = parseThreadId(draft);
    const confirmKey = parsed ? `dev-simulate:${inputRevision}:${parsed}` : undefined;
    const confirming = enabled && confirmKey !== undefined && ctx.isConfirming(confirmKey, snapshot.settingsRevision);

    const title = t("模拟一次额度失败", "Simulate a quota failure");
    const heading = h(doc, "div", { class: "rb-row-main" }, h(doc, "div", { class: "rb-label" }, title),
      h(doc, "div", { class: "rb-desc" }, t("把对话最近的一轮当成额度用完，发起一次真实接力",
        "Treat the latest turn as exhausted to start a real relay.")));
    const inputLabel = t("会话链接或编号", "Conversation link or ID");
    const input = h(doc, "input", {
      type: "text", class: "rb-input", "aria-label": inputLabel, placeholder: inputLabel, autocomplete: "off",
      spellcheck: "false", disabled: busy, "data-focus": "dev-simulate-thread",
      "aria-invalid": String(invalid),
    });
    input.value = draft;

    const disabledHintId = "rb-dev-disabled-hint";
    const confirmHintId = "rb-dev-confirm-hint";
    const buttonLabel = confirming ? t("确认模拟", "Confirm simulation") : title;
    const button = h(doc, "button", {
      type: "submit", class: "rb-btn rb-secondary", disabled: busy || !enabled,
      "data-focus": "dev-simulate-submit",
      "aria-describedby": !enabled ? disabledHintId : confirming ? confirmHintId : undefined,
    }, buttonLabel);
    const form = h(doc, "form", { class: "rb-adv-form", "aria-label": title }, input, button);
    const feedback = h(doc, "p", { class: "rb-desc rb-danger-text rb-dev-feedback", role: "status", hidden: !invalid });
    if (invalid) feedback.textContent = t("不是有效的会话链接或编号", "Invalid conversation link or ID.");

    const body = h(doc, "div", { class: "rb-row rb-adv-row rb-dev-body" }, h(doc, "div", { class: "rb-adv-top" }, heading, form));
    if (!enabled) {
      body.append(h(doc, "p", { id: disabledHintId, class: "rb-desc rb-adv-extra" },
        t("打开总开关后才能模拟", "Turn on the relay switch before simulating.")));
    }
    let confirmNote: HTMLElement | undefined;
    if (confirming) {
      confirmNote = h(doc, "p", { id: confirmHintId, class: "rb-confirm rb-callout rb-callout-warn rb-adv-extra" }, t(
        "将把这个对话最近一轮当作额度用尽，按正常流程发起接力。再次点击确认。",
        "This treats the conversation’s latest turn as a quota failure and starts a normal relay. Click again to confirm.",
      ));
      body.append(confirmNote);
    }
    body.append(feedback);

    input.addEventListener("input", () => {
      draft = input.value;
      inputRevision++;
      if (invalid) {
        invalid = false;
        input.setAttribute("aria-invalid", "false");
        feedback.textContent = "";
        feedback.hidden = true;
      }
      if (confirming) {
        button.textContent = title;
        if (enabled) button.removeAttribute("aria-describedby");
        confirmNote?.remove();
      }
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy || !enabled) return;
      draft = input.value;
      const threadId = parseThreadId(draft);
      if (threadId === undefined) {
        invalid = true;
        input.setAttribute("aria-invalid", "true");
        feedback.hidden = false;
        feedback.textContent = t("不是有效的会话链接或编号", "Invalid conversation link or ID.");
        input.focus();
        return;
      }
      invalid = false;
      feedback.textContent = "";
      feedback.hidden = true;
      const key = `dev-simulate:${inputRevision}:${threadId}`;
      ctx.confirm(key, () => {
        void ctx.simulateFailure(threadId).then((status) => {
          if (status === "ok") draft = "";
        });
      }, snapshot.settingsRevision);
    });

    return body;
  };
}
