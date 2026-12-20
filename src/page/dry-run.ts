import { DRY_RUN_TTL_MS } from "../core/limits.js";
import { RPC_METHODS } from "../core/rpc.js";
import type { RpcError, RpcParams, RpcReturns, RpcSuccess } from "../core/rpc.js";
import { icon } from "./icons.js";
import { h, parseThreadId, tr, type ViewContext } from "./view.js";

type DryRunMethod = typeof RPC_METHODS["dryRunStart" | "dryRunGet"];
type DryRunResult = RpcSuccess["dryRun.get"];
type Feedback = { kind: "invalid" | "unavailable" } | { kind: "rpc"; error: RpcError["error"] };

const pollIntervalMs = 1_000;
const statusLabels = {
  running: ["进行中", "Running", "rb-chip", "info"],
  done: ["完成", "Done", "rb-chip rb-chip-ok", "check"],
  failed: ["失败", "Failed", "rb-chip rb-chip-danger", "alert"],
  expired: ["已过期", "Expired", "rb-chip rb-chip-muted", "x"],
} as const;
const sectionLabels = new Map<string, [string, string]>([
  ["originalTask", ["原始任务", "Original task"]],
  ["latestRequest", ["最近的请求", "Latest request"]],
  ["progress", ["中断时的进度", "Progress at interruption"]],
  ["conclusions", ["已有的结论", "Previous conclusions"]],
  ["workspace", ["工作区快照", "Workspace snapshot"]],
  ["relayHistory", ["接力记录", "Relay history"]],
]);

export function createDryRunView(invoke: <M extends DryRunMethod>(method: M, params: RpcParams[M]) => Promise<RpcReturns[M]>) {
  let draft = "";
  let result: DryRunResult | undefined;
  let feedback: Feedback | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let stopped = false;
  let paint: (() => void) | undefined;

  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  function fail(value: Feedback) {
    feedback = value;
    result = { status: "failed" };
    paint?.();
  }

  async function start(threadId: string) {
    clearTimer();
    const current = ++generation;
    const startedAt = Date.now();
    feedback = undefined;
    result = { status: "running" };
    paint?.();
    try {
      const started = await invoke(RPC_METHODS.dryRunStart, { threadId });
      if (current !== generation) return;
      if ("error" in started) {
        fail({ kind: "rpc", error: started.error });
        return;
      }
      schedulePoll(started.ok.jobId, current, startedAt);
    } catch {
      if (current === generation) fail({ kind: "unavailable" });
    }
  }

  function schedulePoll(jobId: string, current: number, startedAt: number) {
    timer = setTimeout(() => { void poll(jobId, current, startedAt); }, pollIntervalMs);
  }

  async function poll(jobId: string, current: number, startedAt: number) {
    if (current !== generation) return;
    timer = undefined;
    try {
      const response = await invoke(RPC_METHODS.dryRunGet, { jobId });
      if (current !== generation) return;
      if ("error" in response) {
        fail({ kind: "rpc", error: response.error });
        return;
      }
      const value = response.ok;
      if (value.status === "running") {
        schedulePoll(jobId, current, startedAt);
        return;
      }
      result = value;
      if (value.status === "done") {
        // The backend counts retention from start, including time spent building the package.
        const remaining = DRY_RUN_TTL_MS - (Date.now() - startedAt);
        if (remaining > 0) {
          timer = setTimeout(() => {
            if (current !== generation) return;
            timer = undefined;
            result = { status: "expired" };
            paint?.();
          }, remaining);
        } else {
          result = { status: "expired" };
        }
      }
      paint?.();
    } catch {
      if (current === generation) fail({ kind: "unavailable" });
    }
  }

  function render(ctx: ViewContext): HTMLElement {
    const { doc, lang, busy } = ctx;
    const t = (zh: string, en: string) => tr(lang, zh, en);
    const title = t("演练", "Dry run");
    const inputLabel = t("会话链接或编号", "Conversation link or ID");
    const input = h(doc, "input", {
      type: "text", class: "rb-input", "aria-label": inputLabel, placeholder: inputLabel, autocomplete: "off",
      spellcheck: "false", disabled: busy, "data-focus": "dry-run-thread",
    });
    input.value = draft;
    input.addEventListener("input", () => { draft = input.value; });
    const form = h(doc, "form", { class: "rb-adv-form", "aria-label": title }, input,
      h(doc, "button", { type: "submit", disabled: busy, class: "rb-btn rb-secondary", "data-focus": "dry-run-submit" }, title));
    const notice = h(doc, "p", { class: "rb-desc rb-danger-text", role: "status" });
    const status = h(doc, "p", { role: "status" });
    const details = h(doc, "div", { class: "rb-adv-extra" }, notice, status);
    const resultBody = h(doc, "div", { class: "rb-adv-extra" });
    details.append(resultBody);

    paint = () => {
      input.setAttribute("aria-invalid", String(feedback?.kind === "invalid"));
      switch (feedback?.kind) {
        case "invalid":
          notice.textContent = t("不是有效的会话链接或编号", "Invalid conversation link or ID.");
          break;
        case "unavailable":
          notice.textContent = t("演练请求没有完成，请稍后再试。", "The dry run request could not be completed. Try again later.");
          break;
        case "rpc":
          notice.textContent = feedback.error.code === "CONFLICT"
            ? t("演练太多，请稍后再试", "Too many dry runs. Try again later.") : feedback.error.message;
          break;
        default:
          notice.textContent = "";
      }
      notice.hidden = !feedback;
      details.hidden = !result && !feedback;
      resultBody.replaceChildren();
      status.hidden = !result;
      if (!result) return;
      const [zh, en, chip, symbol] = statusLabels[result.status];
      status.dataset.dryRunStatus = result.status;
      status.replaceChildren(h(doc, "span", { class: chip }, icon(doc, symbol), t(zh, en)));
      if (result.bytes !== undefined) {
        const size = new Intl.NumberFormat(lang).format(result.bytes);
        resultBody.append(h(doc, "p", { class: "rb-desc rb-num" }, `${t("包大小", "Package size")} · ${size} ${t("字节", "bytes")}`));
      }
      if (result.missing) {
        const names = result.missing.map((key) => {
          const label = sectionLabels.get(key);
          return label ? t(...label) : key;
        });
        const missing = names.length ? names.join(t("、", ", ")) : t("无", "None");
        resultBody.append(h(doc, "p", { class: "rb-desc" }, `${t("缺少章节", "Missing sections")} · ${missing}`));
      }
      if (result.text !== undefined) {
        const pre = h(doc, "pre", {
          class: "rb-dry-run-text", tabindex: "0", "aria-label": t("上下文包全文", "Full context package"),
          "data-focus": "dry-run-result",
        });
        pre.textContent = result.text;
        resultBody.append(pre, h(doc, "p", { class: "rb-desc" }, t("结果 10 分钟后过期", "Results expire after 10 minutes.")));
      }
    };
    paint();
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (stopped || busy) return;
      draft = input.value;
      const threadId = parseThreadId(draft);
      if (threadId === undefined) {
        feedback = { kind: "invalid" };
        paint?.();
        input.focus();
        return;
      }
      void start(threadId);
    });
    return h(doc, "div", { class: "rb-row rb-adv-row" }, h(doc, "div", { class: "rb-adv-top" },
      h(doc, "div", { class: "rb-row-main" }, h(doc, "div", { class: "rb-label" }, title),
        h(doc, "div", { class: "rb-desc" }, t("看看接手的会话会收到什么，不会真的起跑", "Preview the context a successor would receive."))),
      form), details);
  }

  return {
    render,
    stop() {
      stopped = true;
      generation++;
      clearTimer();
      result = undefined;
      paint = undefined;
    },
  };
}
