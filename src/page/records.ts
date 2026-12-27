import { GROUP_MEMBER_RULE, GROUP_SEAT_UNKNOWN_RULE } from "../core/group.js";
import type { Attempt, Baton, Incident, RunState } from "../core/model.js";
import { RPC_METHODS } from "../core/rpc.js";
import type { RunSummary } from "../core/rpc.js";
import { formatCustomReminder, formatQuotaSource, formatResume, formatStepTitle, formatUnavailableReason } from "../ui/ask-format.js";
import { createCustomStepForm, defaultDraft } from "../ui/custom-step.js";
import type { CustomDraft } from "../ui/custom-step.js";
import { ruleLabel } from "../ui/rule-labels.js";
import { createCallout } from "./components.js";
import { icon } from "./icons.js";
import { abbreviateHome, chainName, dateTime, dayKey, dayLabel, folderName, h, hasOneChain, ICON_SIZE, timeHM, timeHMS, tr } from "./view.js";
import type { Language, ViewContext } from "./view.js";

const stateLabels: Record<RunState, [string, string]> = {
  grace: ["宽限中", "Grace period"],
  asking: ["等待你的确认", "Waiting for your confirmation"],
  packing: ["正在准备上下文", "Preparing context"],
  queued: ["排队中", "Queued"],
  starting: ["正在起跑", "Starting"],
  confirming: ["正在确认任务送达", "Confirming delivery"],
  running: ["接力中", "Running"],
  waitingReset: ["等待额度恢复", "Waiting for quota reset"],
  done: ["已完成", "Completed"],
  stopped: ["已停止", "Stopped"],
  needsUser: ["需要核对", "Needs review"],
};
/** W27 (§14). A run that waits to carry on in its own conversation, or does, says so instead of the words of its state. */
function stateLabel(run: RunSummary): [string, string] {
  if (run.inPlace && run.state === "waitingReset") return ["等额度恢复，之后在原对话继续", "Waiting for quota, then continues in place"];
  if (run.inPlace && run.state === "running") return ["已在原对话继续", "Continuing in place"];
  return stateLabels[run.state];
}
const attemptLabels: Record<Attempt["outcome"], [string, string]> = {
  pending: ["等待结果", "Awaiting result"],
  notSent: ["未发送", "Unsent"],
  accepted: ["宿主已接受", "Host accepted"],
  rejected: ["已拒绝", "Rejected"],
  unclear: ["结果不明", "Outcome unclear"],
  emptySession: ["未看到任务", "No task observed"],
};
const batonLabels: Record<NonNullable<Baton["outcome"]>, [string, string]> = {
  quota: ["额度用尽", "Quota exhausted"],
  completed: ["已完成", "Completed"],
  interrupted: ["已中断", "Interrupted"],
  failed: ["失败", "Failed"],
  lost: ["未能继续读取", "Conversation unreadable"],
};
const incidentLabels: Record<Incident["kind"], [string, string]> = {
  other: ["非额度类失败", "Failure unrelated to quota"],
  unknown: ["失败原因不明", "Unrecognized failure"],
  notRelayed: ["未接力", "Relay skipped"],
};
export const noteLabels: Readonly<Record<string, readonly [string, string]>> = {
  completed: ["接力已完成", "Relay completed."],
  cancelled: ["已取消接力", "Relay was cancelled."],
  disabled: ["接力棒已关闭", "Relay was disabled."],
  excluded: ["原对话或它的文件夹已被排除", "The origin was excluded from relay."],
  revoked: ["接力已被撤销", "Relay was revoked."],
  revokedAfterQuota: ["接力已被撤销，不再交给下一个会话", "Relay was revoked. The task will not pass to another conversation."],
  originContinued: ["原对话已继续", "The original conversation has continued."],
  originUnreadable: ["原对话连续 10 分钟读不出", "The original conversation could not be read for 10 minutes."],
  workspaceChanged: ["工作文件夹不在了或已改变", "The working folder is missing or has changed."],
  deadlineReached: ["到了截止时间", "The relay deadline was reached."],
  hopLimit: ["已达到接手次数上限", "The relay hop limit was reached."],
  attemptLimit: ["达到起跑尝试次数的上限", "The start attempt limit was reached."],
  cycleLimit: ["达到等恢复的轮数上限", "The relay recovery cycle limit was reached."],
  noStep: ["没有可用的步骤，也等不到恢复", "No relay step is available or can recover."],
  noStepBeforeDeadline: ["截止时间之前等不到可用的步骤", "No relay step can recover before the relay deadline."],
  packageMissingContext: ["原始任务和中断时的进度都没有取得", "The original task and the interrupted progress are both missing."],
  packageTooLarge: ["上下文包超过上限", "The relay package exceeded its size limit."],
  packageUnavailable: ["上下文包没能组好", "The relay package could not be prepared."],
  startUnclear: ["起跑结果不明，请核对工作文件夹和会话列表", "The start result is unclear. Check the working folder and the conversation list."],
  startUnrecoverable: ["重启后无法确认那次起跑，请核对工作文件夹和会话列表", "The pending start could not be recovered. Check the working folder and the conversation list."],
  emptySession: ["新会话已建，但没有看到任务", "The new conversation exists, but no task was seen."],
  confirmationUnclear: ["新会话已建，但确认不了它收到了任务", "The new conversation exists, but task delivery could not be confirmed."],
  batonFailed: ["当前一棒失败了，原因不是额度", "The current relay turn failed."],
  batonInterrupted: ["这一轮被中断：可能是用户停止，也可能是宿主重启", "The turn was interrupted by a stop or a host restart."],
  batonMissing: ["当前一棒的会话找不到了", "The current relay conversation is missing."],
  batonUnreadable: ["当前一棒的会话连续 10 分钟读不出", "The current relay conversation could not be read for 10 minutes."],
  handedBack: ["任务已交回其他会话", "The task was handed back to another conversation."],
  groupRebindFailed: [
    "没能把群座位换给接手的会话，请到群里手动更换成员",
    "Couldn't move the group seat to the new session. Replace the member in the group yourself.",
  ],
  groupSeatChanged: ["群里已经换掉了这个成员，接力停下了", "The member was already replaced in the group, so the relay stopped."],
  declined: ["你选择了不接力", "You chose not to relay."],
  resumed: ["额度恢复后，原对话已接着做完", "The original conversation carried on and finished after its quota came back."],
  resumeFailed: [
    "额度应该已恢复，但没能在原对话里继续，请自己去发一句",
    "The quota should be back, but the message to continue could not be sent. Please continue the conversation yourself.",
  ],
};
const cancellable = new Set<RunState>(["grace", "packing", "queued", "waitingReset"]);
const terminal = new Set<RunState>(["done", "stopped", "needsUser"]);
/** Incident rule for a conversation that failed again after relay had already taken it over (design §6.11). */
const ALREADY_HANDED_OFF_RULE = "alreadyHandedOff";

type RunAttempt = RunSummary["attempts"][number];
type RunBaton = RunSummary["batons"][number];
type RunGroup = NonNullable<RunSummary["group"]>;

function openButton(ctx: ViewContext, key: string, threadId: string, secondary = false): HTMLButtonElement {
  const label = tr(ctx.lang, "打开会话", "Open conversation");
  const button = h(ctx.doc, "button", { type: "button", class: secondary ? "rb-btn rb-secondary" : "rb-link", "data-focus": key }, label);
  if (!secondary) button.append(icon(ctx.doc, "ext"));
  button.addEventListener("click", () => ctx.openThread(threadId));
  return button;
}

function agent(ctx: ViewContext, harnessId: string, modelId?: string) {
  const harness = ctx.snapshot.harnesses.find(({ id }) => id === harnessId);
  return {
    name: harness?.name ?? harnessId,
    model: harness?.models.find(({ id }) => id === modelId)?.label ?? modelId,
  };
}

function agentAndModel(ctx: ViewContext, info: { harnessId: string; modelId?: string }): string {
  const { name, model } = agent(ctx, info.harnessId, info.modelId);
  return model ? `${name} / ${model}` : name;
}

/** An agent's name with its icon before it, when it has one. */
function agentLabel(ctx: ViewContext, harnessId: string): HTMLElement {
  const { name } = agent(ctx, harnessId);
  const mark = ctx.agentIcon(harnessId, name, ICON_SIZE.text);
  return h(ctx.doc, "span", { class: "rb-agent-label" }, ...(mark ? [mark] : []), name);
}

function timeText(ctx: ViewContext, value: number, seconds = false): HTMLElement {
  return h(ctx.doc, "time", {
    class: "rb-time", datetime: new Date(value).toISOString(), title: dateTime(value, ctx.lang),
  }, seconds ? timeHMS(value, ctx.lang) : timeHM(value, ctx.lang));
}

function groupMemberTitle(lang: Language, group?: Incident["group"]): string {
  const room = group?.room?.trim();
  const member = group?.member?.trim();
  if (lang === "zh") {
    const roomText = room ? `群聊「${room}」的成员` : "群聊成员";
    return `${roomText}${member ? `「${member}」` : ""}额度用完了。`;
  }
  const detail = [room, member].filter(Boolean).join(" · ");
  return `A group chat member ran out of quota${detail ? ` (${detail})` : ""}.`;
}

/** Why a group chat member was only reminded (ui-v2 §6): the setting says so, or its seat could not be found. */
function groupReminderReason(lang: Language, rule: string): string {
  return rule === GROUP_SEAT_UNKNOWN_RULE
    ? tr(lang, "没找到这个成员在群里的座位，只提醒你", "Couldn't find this member's seat in the group, so you were only reminded.")
    : tr(lang, "设置为只提醒", "Set to remind only");
}

/** Title of a relay that takes over a group chat seat (ui-v2 §6). The names reach the page already redacted. */
function groupRunTitle(lang: Language, group: RunGroup): string {
  const room = group.roomTitle.trim();
  const member = group.displayName.trim();
  if (lang === "zh") return `${room ? `群聊「${room}」的成员` : "群聊成员"}${member ? `「${member}」` : ""}`;
  if (!member) return room ? `Member of group chat “${room}”` : "Group chat member";
  return `Member “${member}” of ${room ? `group chat “${room}”` : "a group chat"}`;
}

/**
 * The baton that took the seat. The run names it by `seatedThreadId` (design §13), and then the page does not guess: a
 * baton that has left the snapshot yields nothing. Without that field (an empty one counts as none), it is the latest
 * baton whose start request had been sent by `seatedAt`. A baton's `startedAt` is the send time of its start request,
 * which precedes the move of the seat.
 */
function seatedBaton(batons: readonly RunBaton[], seatedAt: number, seatedThreadId?: string): RunBaton | undefined {
  if (seatedThreadId) return batons.find(({ threadId }) => threadId === seatedThreadId);
  let found: RunBaton | undefined;
  for (const baton of batons) {
    if (baton.startedAt <= seatedAt && (!found || baton.startedAt >= found.startedAt)) found = baton;
  }
  return found;
}

/**
 * The baton for a thread in any run of the snapshot. Any baton can hand a task on and later fail again, so the run
 * does not have to start from the conversation that failed. A run that has left the snapshot yields nothing.
 */
function batonIn(runs: readonly RunSummary[], threadId: string | undefined): RunBaton | undefined {
  if (!threadId) return undefined;
  for (const run of runs) {
    const baton = run.batons.find((entry) => entry.threadId === threadId);
    if (baton) return baton;
  }
  return undefined;
}

/** Names the baton by agent and model when the snapshot still has it. Otherwise the sentence names no agent. */
function handedOffReason(ctx: ViewContext, baton: RunBaton | undefined): string {
  const successor = baton ? agentAndModel(ctx, baton) : undefined;
  return ctx.lang === "zh"
    ? `这个对话已经转交给${successor ? ` ${successor}` : "接手的会话"}，没有再接力。`
    : `This conversation was already handed off to ${successor ?? "the conversation that took over"}, so it was not relayed again.`;
}

function ruleText(ctx: ViewContext, rule: string): HTMLElement {
  const [zh, en] = ruleLabel(rule) ?? ["其他原因", "Other reason"];
  return h(ctx.doc, "span", { title: rule }, tr(ctx.lang, zh, en));
}

function runMeta(ctx: ViewContext, run: RunSummary): HTMLElement {
  const { doc, lang } = ctx;
  const meta = h(doc, "span", { class: "rb-meta" });
  const add = (text: string, title?: string) => {
    if (meta.childNodes.length) meta.append(h(doc, "span", { "aria-hidden": "true" }, " · "));
    meta.append(h(doc, "span", { title }, text));
  };
  for (const [i, baton] of run.batons.entries()) {
    if (i) meta.append(icon(doc, "arrow", "rb-rec-arrow"), h(doc, "span", { class: "rb-sr-only" }, tr(lang, " 转交给 ", " to ")));
    meta.append(agentLabel(ctx, baton.harnessId));
  }
  const last = run.batons.at(-1);
  if (last) {
    const model = agent(ctx, last.harnessId, last.modelId).model;
    if (model) add(model);
    const hasOrigin = run.batons[0]?.threadId === run.originThreadId;
    const count = run.batons.length - (hasOrigin ? 1 : 0);
    // A size-limited snapshot can omit the beginning of a run's history.
    const prefix = hasOrigin ? "" : tr(lang, "至少 ", "At least ");
    add(prefix + tr(lang, `${count} 次接力`, `${count} ${count === 1 ? "handoff" : "handoffs"}`));
  }
  // D22 (§14): with one chain there is no other to tell it from, so a relay's line does not name it.
  if (!hasOneChain(ctx.snapshot)) add(chainName({ id: run.chainId, name: run.chainName }, lang));
  if (run.cwd) add(folderName(run.cwd), abbreviateHome(run.cwd));
  return meta;
}

/** A relay for a group chat member shows the people icon in place of the state's glyph. Its color still tells the state. */
function statusIcon(ctx: ViewContext, run: RunSummary, group: boolean): HTMLElement {
  const { doc, lang } = ctx;
  const tone = run.hold || run.state === "needsUser" || run.state === "asking" ? "warn" : run.sendRevoked || run.state === "stopped" ? "muted"
    : run.state === "done" ? "ok" : "accent";
  const label = tr(lang, ...stateLabel(run));
  const symbol = group ? icon(doc, "users") : tone === "accent" ? h(doc, "span", { class: "rb-dot accent" })
    : icon(doc, tone === "warn" ? "alert" : tone === "ok" ? "check" : "x");
  return h(doc, "span", { class: `rb-st ${tone}`, role: "img", "aria-label": label, title: label }, symbol);
}

function reviewCallout(ctx: ViewContext, run: RunSummary, target: string): HTMLElement {
  const { doc, lang } = ctx;
  const open = openButton(ctx, `review:${run.id}`, target, true);
  const text = run.hold
    ? tr(lang, "请核对会话和工作文件夹。释放占用后，这个文件夹才会开始下一次接力。",
      "Check the conversation and working folder. New relays in this folder wait until you release it.")
    : tr(lang, "请打开会话，核对接力停下的位置。", "Open the conversation to check where the relay stopped.");
  if (!run.hold || !terminal.has(run.state)) return createCallout(doc, "warn", text, open);

  const key = `release:${run.id}`;
  const confirming = ctx.isConfirming(key, ctx.snapshot.revision);
  const release = h(doc, "button", { type: "button", "data-focus": key, class: "rb-btn rb-primary", disabled: ctx.busy },
    confirming ? tr(lang, "确认释放占用", "Confirm release") : tr(lang, "已核对，释放", "Checked, release"));
  release.addEventListener("click", () => ctx.confirm(key, () => {
    void ctx.write(RPC_METHODS.runsRelease, { runId: run.id });
  }, ctx.snapshot.revision));
  return createCallout(doc, "warn", text, open, release);
}

function runBar(ctx: ViewContext, run: RunSummary): HTMLElement {
  const { doc, lang } = ctx;
  const bar = h(doc, "div", { class: "rb-rec-bar" });
  if (!terminal.has(run.state)) bar.append(h(doc, "span", {}, tr(lang, ...stateLabel(run))));
  if (run.sendRevoked) bar.append(h(doc, "span", {}, tr(lang, "已撤销后续起跑。", "Further starts were revoked.")));
  for (const [at, label] of [
    [run.graceUntil, tr(lang, "宽限到", "Grace ends")],
    [run.retryAt, tr(lang, "重试时间", "Retry at")],
    [run.deadlineAt, tr(lang, "截止", "Deadline")],
  ] as const) {
    if (at !== undefined) bar.append(h(doc, "span", {}, `${label} `, timeText(ctx, at, true)));
  }
  if (!run.batons.some(({ threadId }) => threadId === run.originThreadId)) {
    bar.append(openButton(ctx, `origin:${run.id}`, run.originThreadId));
  }
  if (cancellable.has(run.state)) {
    const key = `cancel:${run.id}`;
    const cancel = h(doc, "button", { type: "button", class: "rb-btn rb-danger-text", "data-focus": key, disabled: ctx.busy },
      ctx.isConfirming(key, ctx.snapshot.revision) ? tr(lang, "确认取消接力", "Confirm cancellation") : tr(lang, "取消接力", "Cancel relay"));
    cancel.addEventListener("click", () => ctx.confirm(key, () => {
      void ctx.write(RPC_METHODS.runsCancel, { runId: run.id });
    }, ctx.snapshot.revision));
    bar.append(cancel);
  }
  return bar;
}

function timelineRow(
  ctx: ViewContext, when: Node, event: string, detail?: string | HTMLElement, link?: HTMLElement, tone?: "ok" | "warn",
): HTMLLIElement {
  const text = h(ctx.doc, "span", {}, event);
  if (detail) text.append(h(ctx.doc, "span", { class: "rb-sub" }, " · ", detail));
  const li = h(ctx.doc, "li", { class: tone && `rb-tl-${tone}` }, when, text);
  if (link) li.append(link);
  return li;
}

function renderAttempt(ctx: ViewContext, runId: string, attempt: RunAttempt, reasonAttempt: RunAttempt | undefined): HTMLLIElement {
  const { doc, lang } = ctx;
  const number = `#${attempt.n}`;
  const timed = attempt.sentAt !== undefined;
  const when = attempt.sentAt === undefined ? h(doc, "span", { class: "rb-tl-num" }, number) : timeText(ctx, attempt.sentAt, true);
  const outcome = tr(lang, ...attemptLabels[attempt.outcome]);
  const event = timed ? `${tr(lang, "起跑尝试", "Start attempt")} ${number}` : outcome;
  const detail = [agentAndModel(ctx, attempt), timed && outcome, attempt.errorCode].filter(Boolean).join(" · ");
  const link = attempt.threadId && attempt !== reasonAttempt ? openButton(ctx, `attempt:${runId}:${attempt.n}`, attempt.threadId) : undefined;
  return timelineRow(ctx, when, event, detail, link);
}

function runTimeline(ctx: ViewContext, run: RunSummary, attempts: RunAttempt[], reasonAttempt: RunAttempt | undefined): HTMLElement {
  const { doc, lang } = ctx;
  const list = h(doc, "ol", { class: "rb-tl", "aria-label": tr(lang, "接力时间线", "Relay timeline") });
  // Per instant: a start attempt, then the handoff it led to, then the group seat taken, then the baton's end.
  const events: { at: number; attempt: number; order: number; node: HTMLLIElement }[] = [];
  const attemptNumbers = new Map<string, number>();
  for (const attempt of attempts) {
    if (attempt.threadId) attemptNumbers.set(attempt.threadId, attempt.n);
    if (attempt.sentAt !== undefined) {
      events.push({ at: attempt.sentAt, attempt: attempt.n, order: 0, node: renderAttempt(ctx, run.id, attempt, reasonAttempt) });
    }
  }
  // G2: the seat is taken once the new baton has confirmed the task, and the baton is recorded with it (design §6.12).
  // Only the latest time is on record. The row needs that time, so a run that names the seat without it shows no row.
  const group = run.group;
  const seatedAt = group?.seatedAt;
  const seated = seatedAt === undefined ? undefined : seatedBaton(run.batons, seatedAt, group?.seatedThreadId);
  const seatRow = (at: number, baton?: RunBaton) => timelineRow(ctx, timeText(ctx, at, true),
    tr(lang, "换上了群座位", "Took the group seat"), baton && agentAndModel(ctx, baton));
  if (seatedAt !== undefined && !seated) {
    events.push({ at: seatedAt, attempt: Number.MAX_SAFE_INTEGER, order: 2, node: seatRow(seatedAt) });
  }
  for (const [i, baton] of run.batons.entries()) {
    // The origin and batons whose attempts have been trimmed precede the retained attempts.
    const attempt = attemptNumbers.get(baton.threadId) ?? i - run.batons.length;
    const origin = baton.threadId === run.originThreadId;
    const key = origin ? `origin:${run.id}` : `baton:${run.id}:${baton.threadId}`;
    const started = timelineRow(ctx, timeText(ctx, baton.startedAt, true), origin ? tr(lang, "起跑者", "Origin") : tr(lang, "接手", "Handoff"),
      agentAndModel(ctx, baton), openButton(ctx, key, baton.threadId));
    events.push({ at: baton.startedAt, attempt, order: 1, node: started });
    if (seatedAt !== undefined && baton === seated) events.push({ at: seatedAt, attempt, order: 2, node: seatRow(seatedAt, baton) });
    // A successful last baton and its final reason can describe the very same event.
    if (baton === run.batons.at(-1) && baton.outcome === "completed" && !baton.failureRule &&
        baton.endedAt === run.stateSince && (run.noteCode === "completed" || run.noteCode === "resumed")) continue;
    if (baton.endedAt !== undefined || baton.outcome || baton.failureRule) {
      const at = baton.endedAt ?? baton.startedAt;
      const outcome = baton.outcome ? tr(lang, ...batonLabels[baton.outcome]) : tr(lang, "一棒结束", "Baton ended");
      const detail = baton.failureRule && ruleText(ctx, baton.failureRule);
      const ended = timelineRow(ctx, baton.endedAt === undefined ? h(doc, "span", {}) : timeText(ctx, at, true), outcome, detail,
        undefined, baton.outcome === "completed" ? "ok" : "warn");
      events.push({ at, attempt, order: 3, node: ended });
    }
  }
  events.sort((a, b) => a.at - b.at || a.attempt - b.attempt || a.order - b.order);
  list.append(...events.map(({ node }) => node));
  const note = run.noteCode && Object.hasOwn(noteLabels, run.noteCode) ? noteLabels[run.noteCode] : undefined;
  const reason = note ? tr(lang, ...note) : run.note;
  if (reason) {
    const row = h(doc, "li", { class: run.state === "done" ? "rb-tl-ok" : undefined },
      timeText(ctx, run.stateSince, true), h(doc, "span", { class: "rb-run-reason" }, reason));
    if (reasonAttempt?.threadId) row.append(openButton(ctx, `attempt:${run.id}:${reasonAttempt.n}`, reasonAttempt.threadId));
    list.append(row);
  }
  return list;
}

/** What the records view keeps of a question between two drawings of the page. */
interface AskUi {
  pickerOpen: boolean;
  togglePicker(): void;
  keepExpanded(): void;
  /** D27. "Custom…" is open, and the last draft of what was chosen in it. */
  customOpen: boolean;
  toggleCustom(): void;
  draft: CustomDraft | undefined;
  setDraft(draft: CustomDraft): void;
}

function askingPanel(ctx: ViewContext, run: RunSummary, ask: AskUi): HTMLElement | undefined {
  const { doc, lang, snapshot } = ctx;
  const { pickerOpen, togglePicker, keepExpanded } = ask;
  const asking = run.asking;
  if (run.state !== "asking" || !asking) return undefined;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const planned = asking.plannedStepId
    ? asking.options.find((opt) => opt.stepId === asking.plannedStepId)
    : undefined;
  const plannedText = planned ? formatStepTitle(snapshot.harnesses, planned).full : undefined;

  const summary = h(doc, "div", { class: "rb-ask-summary" },
    h(doc, "span", {}, formatQuotaSource(snapshot.harnesses, run, lang, snapshot.pools, Date.now())),
    h(doc, "span", { class: "rb-t2" },
      plannedText
        ? t(` · 计划交给 ${plannedText}`, ` · Planned: ${plannedText}`)
        : t(" · 暂无立即可用的计划步骤", " · No planned step available right now")),
  );

  const planBtn = h(doc, "button", {
    type: "button",
    class: "rb-btn rb-primary",
    "data-focus": `ask-plan:${run.id}`,
    disabled: ctx.busy || !planned?.available,
  }, t("确认按计划", "Confirm plan"));
  planBtn.addEventListener("click", () => {
    keepExpanded();
    void ctx.write(RPC_METHODS.runsAnswer, { runId: run.id, choice: { kind: "plan" } });
  });

  const chooseBtn = h(doc, "button", {
    type: "button",
    class: "rb-btn rb-secondary",
    "data-focus": `ask-choose:${run.id}`,
    "aria-expanded": String(pickerOpen),
    disabled: ctx.busy,
  }, t("换一个", "Choose another"), icon(doc, "chev"));
  chooseBtn.addEventListener("click", togglePicker);

  const declineBtn = h(doc, "button", {
    type: "button",
    class: "rb-btn rb-danger-text",
    "data-focus": `ask-decline:${run.id}`,
    disabled: ctx.busy,
  }, t("这次不接力", "Don't relay"));
  declineBtn.addEventListener("click", () => {
    keepExpanded();
    void ctx.write(RPC_METHODS.runsAnswer, { runId: run.id, choice: { kind: "decline" } });
  });

  const box = h(doc, "div", { class: "rb-ask-box", "data-asking-panel": run.id },
    summary,
    h(doc, "div", { class: "rb-ask-actions" }, planBtn, chooseBtn, declineBtn),
  );

  // W27: on a row of its own, as secondary as "Choose another": wait for this conversation's quota and carry on in it.
  if (asking.resume) {
    const words = formatResume(asking.resume, Date.now(), lang);
    const resumeBtn = h(doc, "button", {
      type: "button",
      class: "rb-btn rb-secondary rb-ask-resume",
      "data-focus": `ask-resume:${run.id}`,
      disabled: ctx.busy,
    }, h(doc, "span", { class: "rb-ask-resume-text" }, words.label), h(doc, "span", { class: "rb-ask-resume-when rb-num" }, words.when));
    resumeBtn.addEventListener("click", () => {
      keepExpanded();
      void ctx.write(RPC_METHODS.runsAnswer, { runId: run.id, choice: { kind: "resume" } });
    });
    box.append(resumeBtn);
  }

  if (pickerOpen) {
    const now = Date.now();
    const picker = h(doc, "div", {
      class: "rb-ask-picker",
      role: "group",
      "aria-label": t("选择接力目标", "Choose relay target"),
    });
    if (asking.options.length === 0) {
      picker.append(h(doc, "p", { class: "rb-desc" }, t("这条接力链没有已启用的步骤。", "No enabled steps in this chain.")));
    }
    for (const option of asking.options) {
      const { agentName, detail } = formatStepTitle(snapshot.harnesses, option);
      const mark = ctx.agentIcon(option.harnessId, agentName, ICON_SIZE.control);
      const label = h(doc, "span", { class: "rb-ask-opt-name" }, ...(mark ? [mark] : []), agentName);
      if (option.stepId === asking.plannedStepId) {
        label.append(h(doc, "span", { class: "rb-chip" }, t("计划", "Planned")));
      }
      const main = h(doc, "span", { class: "rb-ask-opt-main" }, label);
      if (detail) main.append(h(doc, "span", { class: "rb-ask-opt-sub" }, detail));
      // D27: a step whose pool is out, or that the host refused, can be chosen too. The reminder is beside it.
      const optBtn = h(doc, "button", {
        type: "button",
        class: "rb-ask-opt",
        "data-focus": `ask-step:${run.id}:${option.stepId}`,
        disabled: ctx.busy,
      }, main);
      if (!option.available) {
        optBtn.append(h(doc, "span", { class: "rb-ask-opt-reason rb-num" }, formatUnavailableReason(option, now, lang)));
      }
      optBtn.addEventListener("click", () => {
        keepExpanded();
        void ctx.write(RPC_METHODS.runsAnswer, { runId: run.id, choice: { kind: "step", stepId: option.stepId } });
      });
      picker.append(optBtn);
    }
    // D27: after the steps of the chain, "Custom…": any agent, any model of it, any thinking level of that model.
    const customToggle = h(doc, "button", {
      type: "button", class: "rb-ask-opt", "data-focus": `ask-custom:${run.id}`, "aria-expanded": String(ask.customOpen), disabled: ctx.busy,
    }, h(doc, "span", { class: "rb-ask-opt-main" }, h(doc, "span", { class: "rb-ask-opt-name" }, t("自选…", "Custom…"))), icon(doc, "chev"));
    customToggle.addEventListener("click", ask.toggleCustom);
    picker.append(customToggle);
    const draft = ask.draft ?? defaultDraft(snapshot.harnesses);
    if (ask.customOpen && draft) {
      picker.append(createCustomStepForm({
        doc, lang, harnesses: snapshot.harnesses, draft, busy: ctx.busy,
        icon: (harnessId, name) => ctx.agentIcon(harnessId, name, ICON_SIZE.control),
        reminder: (choice) => formatCustomReminder(snapshot.pools, snapshot.harnesses, choice, Date.now(), lang),
        attrs: (part) => ({ "data-focus": `ask-custom-${part}:${run.id}` }),
        onDraft: ask.setDraft,
        onSubmit: (choice) => {
          keepExpanded();
          void ctx.write(RPC_METHODS.runsAnswer, { runId: run.id, choice });
        },
      }));
    }
    box.append(picker);
  }
  return box;
}

function runDetails(ctx: ViewContext, run: RunSummary, body: HTMLElement, ask: AskUi): void {
  const { doc, lang } = ctx;
  const attempts = [...run.attempts].sort((a, b) => a.n - b.n);
  const outcome = run.noteCode === "emptySession" ? "emptySession" : run.noteCode === "confirmationUnclear" ? "accepted" : undefined;
  const reasonAttempt = outcome && attempts.findLast((a) => a.outcome === outcome && a.threadId);
  const asking = askingPanel(ctx, run, ask);
  if (asking) body.append(asking);
  if (run.hold || run.state === "needsUser") {
    const target = reasonAttempt?.threadId ?? run.batons.at(-1)?.threadId ?? run.originThreadId;
    body.append(reviewCallout(ctx, run, target));
  }
  const bar = runBar(ctx, run);
  if (bar.childNodes.length) body.append(bar);
  const untimed = attempts.filter((a) => a.sentAt === undefined);
  if (untimed.length) {
    const heading = tr(lang, "无发送时间的尝试", "Attempts without a send time");
    body.append(h(doc, "div", { class: "rb-attempt-block" },
      h(doc, "h3", { class: "rb-attempt-heading" }, heading),
      h(doc, "ol", { class: "rb-tl rb-attempt-list", "aria-label": heading },
        ...untimed.map((attempt) => renderAttempt(ctx, run.id, attempt, reasonAttempt)))));
  }
  const timeline = runTimeline(ctx, run, attempts, reasonAttempt);
  if (timeline.childElementCount) body.append(timeline);
}

function renderRun(ctx: ViewContext, run: RunSummary, open: boolean, toggle: () => void, ask: AskUi): HTMLElement {
  const { doc, lang } = ctx;
  const group = run.group;
  const title = group ? groupRunTitle(lang, group) : run.originTitle || tr(lang, "未命名的对话", "Untitled conversation");
  const bodyId = `rb-run-body-${encodeURIComponent(run.id)}`;
  const head = h(doc, "button", {
    class: "rb-rec-h", type: "button", "aria-expanded": String(open), "aria-controls": bodyId, "data-focus": `expand:${run.id}`,
  }, statusIcon(ctx, run, Boolean(group)), h(doc, "span", { class: "rb-row-main" },
    h(doc, "span", { class: "rb-title rb-ellipsis", title }, title), runMeta(ctx, run)));
  if (run.hold || run.state === "needsUser") {
    head.append(h(doc, "span", { class: "rb-chip rb-chip-warn" }, tr(lang, "等你核对", "Needs review")));
  } else if (run.state === "asking") {
    head.append(h(doc, "span", { class: "rb-chip rb-chip-warn" }, tr(lang, "等你确认", "Confirm relay")));
  }
  head.append(timeText(ctx, run.stateSince), icon(doc, "chev", "rb-chev"));
  head.addEventListener("click", toggle);

  const body = h(doc, "div", { id: bodyId, class: "rb-rec-body", hidden: !open });
  if (open) runDetails(ctx, run, body, ask);
  const highlighted = ctx.highlightedRunId === run.id;
  return h(doc, "article", {
    class: ["rb-rec", open && "rb-rec-open", highlighted && "rb-record-highlight"].filter(Boolean).join(" "),
    "data-record": "run", "data-run-id": run.id, "data-hold": String(run.hold),
    "data-highlighted": highlighted ? "true" : undefined, tabindex: highlighted ? "-1" : undefined,
    "data-focus": highlighted ? `run:${run.id}` : undefined,
  }, head, body);
}

function renderIncident(ctx: ViewContext, incident: Incident): HTMLElement {
  const { doc, lang } = ctx;
  // Both rules mean a group chat member was only reminded (design §6.9, §6.12), and they look alike apart from the reason.
  const group = incident.rule === GROUP_MEMBER_RULE || incident.rule === GROUP_SEAT_UNKNOWN_RULE;
  const handedOff = incident.rule === ALREADY_HANDED_OFF_RULE;
  const successorId = handedOff ? incident.handedOffTo : undefined;
  const successor = batonIn(ctx.snapshot.runs, successorId);
  const title = group ? groupMemberTitle(lang, incident.group) : incident.title || tr(lang, "未命名的对话", "Untitled conversation");
  const reason = group
    ? h(doc, "span", { title: incident.rule }, groupReminderReason(lang, incident.rule))
    : handedOff ? h(doc, "span", { title: incident.rule }, handedOffReason(ctx, successor))
    : h(doc, "span", {}, tr(lang, ...incidentLabels[incident.kind]), " · ", ruleText(ctx, incident.rule));
  // For a conversation that was handed off, "Open conversation" goes to the last baton the event names. It is left out when the event names none.
  const target = handedOff ? successorId : incident.threadId;
  return h(doc, "article", { class: "rb-rec", "data-record": "incident" },
    h(doc, "div", { class: "rb-rec-h" },
      h(doc, "span", { class: group ? "rb-st muted" : "rb-st warn" }, icon(doc, group ? "users" : "alert")),
      h(doc, "div", { class: "rb-row-main" },
        h(doc, "div", { class: "rb-title rb-ellipsis", title }, title),
        h(doc, "div", { class: "rb-meta" }, reason, " · ", agentLabel(ctx, incident.harnessId))),
      ...(target ? [openButton(ctx, `incident:${incident.id}`, target)] : []), timeText(ctx, incident.at)));
}

export function createRecordsView(): (ctx: ViewContext) => HTMLElement {
  let filter: "all" | "run" | "incident" = "all";
  const expanded = new Map<string, boolean>();
  const openPickers = new Set<string>();
  // D27: the runs whose "Custom…" is open, and what was last chosen in it, kept so that a new drawing of the page does not take it back.
  const openCustom = new Set<string>();
  const customDrafts = new Map<string, CustomDraft>();
  let previousHighlight: string | undefined;
  return (ctx) => {
    const { doc, lang, snapshot } = ctx;
    const { runs, incidents } = snapshot;
    const askingIds = new Set(runs.filter((run) => run.state === "asking").map((run) => run.id));
    for (const id of openPickers) if (!askingIds.has(id)) openPickers.delete(id);
    for (const id of openCustom) if (!askingIds.has(id)) openCustom.delete(id);
    for (const id of customDrafts.keys()) if (!askingIds.has(id)) customDrafts.delete(id);
    if (ctx.highlightedRunId && ctx.highlightedRunId !== previousHighlight) {
      if (filter === "incident") filter = "all";
      expanded.set(ctx.highlightedRunId, true);
    }
    previousHighlight = ctx.highlightedRunId;
    const filters = h(doc, "div", { class: "rb-seg rb-seg-sm", role: "group", "aria-label": tr(lang, "筛选记录", "Filter records") });
    for (const [value, label, count] of [
      ["all", tr(lang, "全部", "All"), runs.length + incidents.length],
      ["run", tr(lang, "接力", "Relays"), runs.length],
      ["incident", tr(lang, "没有接力", "Not relayed"), incidents.length],
    ] as const) {
      const button = h(doc, "button", {
        type: "button", "aria-pressed": String(filter === value), "data-focus": `filter:${value}`,
        "aria-label": `${label} (${count})`,
      }, label, h(doc, "span", { class: "rb-n" }, String(count)));
      button.addEventListener("click", () => {
        filter = value;
        ctx.render();
      });
      filters.append(button);
    }
    const pane = h(doc, "div", { class: "rb-records" }, h(doc, "div", { class: "rb-toolbar" }, filters));
    const entries = [
      ...runs.map((run) => ({ at: run.stateSince, run })),
      ...incidents.map((incident) => ({ at: incident.at, incident })),
    ].sort((a, b) => b.at - a.at);
    const now = Date.now();
    let day: string | undefined;
    let card: HTMLElement | undefined;
    for (const entry of entries) {
      if ((filter === "incident" && "run" in entry) || (filter === "run" && "incident" in entry)) continue;
      const key = dayKey(entry.at);
      if (key !== day || !card) {
        day = key;
        card = h(doc, "div", { class: "rb-card" });
        pane.append(h(doc, "h2", { class: "rb-day" }, dayLabel(entry.at, now, lang)), card);
      }
      if ("run" in entry) {
        const { run } = entry;
        const open = expanded.get(run.id) ?? (run.hold || run.state === "needsUser" || !terminal.has(run.state));
        card.append(renderRun(ctx, run, open, () => {
          expanded.set(run.id, !open);
          ctx.render();
        }, {
          pickerOpen: openPickers.has(run.id),
          togglePicker() {
            if (openPickers.has(run.id)) openPickers.delete(run.id);
            else openPickers.add(run.id);
            ctx.render(`ask-choose:${run.id}`);
          },
          keepExpanded() {
            expanded.set(run.id, true);
          },
          customOpen: openCustom.has(run.id),
          toggleCustom() {
            if (openCustom.has(run.id)) openCustom.delete(run.id);
            else openCustom.add(run.id);
            ctx.render(`ask-custom:${run.id}`);
          },
          draft: customDrafts.get(run.id),
          setDraft(draft) {
            customDrafts.set(run.id, draft);
          },
        }));
      } else {
        card.append(renderIncident(ctx, entry.incident));
      }
    }
    if (!card) pane.append(h(doc, "p", { class: "rb-empty" }, tr(lang, "还没有接力记录。", "No relay records yet.")));
    return pane;
  };
}
