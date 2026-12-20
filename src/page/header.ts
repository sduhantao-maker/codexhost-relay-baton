import type { StateSnapshot } from "../core/rpc.js";
import { createSwitch } from "./components.js";
import type { HealthSummary } from "./health.js";
import { h, tr, type Language } from "./view.js";

export const relayFocus = "enable-relay";

export function renderStatus(
  doc: Document, lang: Language, snapshot: StateSnapshot | undefined, health: HealthSummary,
  disabled: boolean, switching: boolean | undefined, toggle: () => void,
): HTMLElement {
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const enabled = snapshot?.settings.enabled === true;
  const needsStep = !!snapshot && !enabled && !snapshot.chains.some((chain) => chain.steps.some((step) => step.enabled));
  const label = t("接力棒总开关", "Relay Baton switch");
  let short = health.shortText;
  let tone: string = health.tone;
  let count = "";
  if (switching !== undefined) {
    short = switching ? t("正在开启…", "Turning on…") : t("正在关闭…", "Turning off…");
    tone = "";
  } else if (snapshot && health.tone === "ok") {
    short = enabled ? t("运行中", "Running") : t("已关闭", "Off");
    tone = enabled ? "ok" : "";
    if (enabled) {
      const n = snapshot.watching.count;
      count = t(` · 监视 ${n} 个对话`, ` · Watching ${n} conversation${n === 1 ? "" : "s"}`);
    }
  }
  return h(doc, "div", { class: "rb-status" },
    h(doc, "span", { class: `rb-dot ${tone}`, "aria-hidden": "true" }),
    h(doc, "span", { class: "rb-status-text", role: "status" }, short, h(doc, "span", { class: "rb-t2 rb-num" }, count)),
    createSwitch(doc, { checked: enabled, disabled: disabled || !snapshot || needsStep, focusKey: relayFocus, label,
      title: needsStep ? t("请先给接力链加一个已启用的步骤", "Add an enabled step to a relay chain first") : label,
      onToggle: toggle }),
  );
}

export function enableDialog(doc: Document, lang: Language, cancel: () => void, enable: () => void): HTMLDialogElement {
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const group = (heading: string, items: string[]) => h(doc, "section", { class: "rb-dialog-group" },
    h(doc, "h3", {}, heading), h(doc, "ul", {}, ...items.map((item) => h(doc, "li", {}, item))));
  const cancelButton = h(doc, "button", { type: "button", class: "rb-btn rb-secondary", "data-focus": "cancel-enable", autofocus: true }, t("取消", "Cancel"));
  const enableButton = h(doc, "button", { type: "button", class: "rb-btn rb-primary", "data-focus": "confirm-enable" }, t("启用接力棒", "Enable Relay Baton"));
  cancelButton.addEventListener("click", cancel);
  enableButton.addEventListener("click", enable);
  const dialog = h(doc, "dialog", { class: "rb-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "rb-enable-title" },
    h(doc, "div", { class: "rb-dialog-h" }, h(doc, "h2", { id: "rb-enable-title" }, t("启用接力棒前请阅读", "Before enabling Relay Baton"))),
    h(doc, "div", { class: "rb-dialog-body" },
      group(t("它会做什么", "What it does"), [
        t("接力棒会自动创建新会话，无需人工确认。", "Relay Baton can create conversations without human confirmation."),
        t("新会话以完全访问运行（pi 按自身设置运行）。", "New conversations run with full access (pi uses its own settings)."),
        t("上下文会发给下一步的模型服务商。发出前只会遮盖常见样式的凭据。", "Context goes to the next model provider. Redaction before sending covers common credential formats only."),
        t("新会话可以回读原对话的全文，回读内容不经过遮密。", "New conversations can reread the full original conversation without redaction."),
        t("接力棒会读取宿主日志里的错误码。", "Relay Baton reads error codes from the host log."),
      ]),
      group(t("你要知道的", "What you should know"), [
        t("同一工作文件夹一次只接力一个对话，其余排队。", "Only one conversation per working folder can relay at a time. Others are queued."),
        t("接手的会话按原任务要求确认并等待你的回答。等待超过 10 分钟会通知你。", "The successor follows the original task’s confirmation requirements and waits for your answer. You’ll be notified after 10 minutes."),
        t("定时采样可能漏掉失败，尤其是运行不到 20 秒的对话。", "Polling can miss failures, especially in conversations that run for less than 20 seconds."),
        t("起跑结果不明时，新会话可能已在工作。接力棒会停下并保留占用，等你核对。", "When a start is uncertain, the new conversation may already be working. Relay Baton stops and keeps the folder held for you to check."),
        t("其他会话或用户仍能同时修改同一工作文件夹。", "Other conversations or users can still change the working folder at the same time."),
        t("上一轮留下的后台命令可能继续写入工作文件夹，新会话需要检查。", "Background commands left by the previous turn can still write to the working folder. The new conversation needs to check for them."),
      ]),
    ),
    h(doc, "div", { class: "rb-dialog-f" }, cancelButton, enableButton),
  );
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); cancel(); });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  });
  return dialog;
}
