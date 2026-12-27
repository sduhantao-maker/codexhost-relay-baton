import { SIMULATED_RULE } from "./classify.js";
import { validThreadId } from "./host-id.js";
import { RUN_NOTE_MESSAGES, type RunNoteCode } from "./machine.js";
import type { RelayRun } from "./model.js";
import type { PackageLanguage } from "./package.js";

const reasonsZh: Record<RunNoteCode, string> = {
  completed: "接力已完成",
  cancelled: "已取消接力",
  disabled: "接力棒已关闭",
  excluded: "原对话或它的文件夹已被排除",
  revoked: "接力已被撤销",
  revokedAfterQuota: "接力已被撤销，不再交给下一个会话",
  originContinued: "原对话已继续",
  originUnreadable: "原对话连续 10 分钟读不出",
  workspaceChanged: "工作文件夹不在了或已改变",
  deadlineReached: "到了截止时间",
  hopLimit: "达到最多几棒的上限",
  attemptLimit: "达到起跑尝试次数的上限",
  cycleLimit: "达到等恢复的轮数上限",
  noStep: "没有可用的步骤，也等不到恢复",
  noStepBeforeDeadline: "截止时间之前等不到可用的步骤",
  packageMissingContext: "原始任务和中断时的进度都没有取得",
  packageTooLarge: "上下文包超过上限",
  packageUnavailable: "上下文包没能组好",
  startUnclear: "起跑结果不明，请核对工作文件夹和会话列表",
  startUnrecoverable: "重启后无法确认那次起跑，请核对工作文件夹和会话列表",
  emptySession: "新会话已建，但没有看到任务",
  confirmationUnclear: "新会话已建，但确认不了它收到了任务",
  batonFailed: "当前一棒失败了，原因不是额度",
  batonInterrupted: "这一轮被中断：可能是用户停止，也可能是宿主重启",
  batonMissing: "当前一棒的会话找不到了",
  batonUnreadable: "当前一棒的会话连续 10 分钟读不出",
  handedBack: "任务已交回其他会话",
  groupRebindFailed: "没能把群座位换给接手的会话，请到群里手动更换成员",
  groupSeatChanged: "群里已经换掉了这个成员，接力停下了",
  declined: "你选择了不接力",
  resumed: "额度恢复后，原对话已接着做完",
  resumeFailed: "额度应该已恢复，但没能在原对话里继续，请自己去发一句",
};

/** Only fixed copy and the relevant public link may leave the backend (§6.10). */
export function parentMessage(run: RelayRun, language: PackageLanguage): string | undefined {
  const threadId = run.state === "done" ? run.batons.at(-1)?.threadId : run.origin.threadId;
  if (!validThreadId(threadId)) return;
  const link = `codex://threads/${encodeURIComponent(threadId)}`;
  const zh = language === "zh";
  // D28. The failure that this message is about is the last baton's, as for the question card (D27). A simulated one (`dev.simulateFailure`)
  // is no quota failure: the parent is told so. The relay that follows is real, so the rest of the message is the same.
  const simulated = run.batons.at(-1)?.failureRule === SIMULATED_RULE;
  const failed = zh
    ? (simulated ? "模拟了一次额度失败（不是真的额度用完）" : "额度用完")
    : (simulated ? "simulated a quota failure (its quota did not really run out)" : "ran out of quota");
  switch (run.state) {
    case "grace":
      return zh
        ? `[接力棒] 子对话 ${link} ${failed}。接力棒会按接力链让下一步接着做，新会话挂在你下面，不用重新派。结束时会再通知你。`
        : `[Relay Baton] Child conversation ${link} ${failed}. The next step in the relay chain will continue in a new child conversation under you. Please do not delegate again. You will be notified when the relay ends.`;
    case "asking":
      return zh
        // W27: the user may also have this conversation carry on in itself, so no new one is promised.
        ? `[接力棒] 子对话 ${link} ${failed}。接力棒正在等用户决定：可能开一个新会话挂在你下面，也可能等额度恢复后由它自己接着做。都不用重新派。结束时会再通知你。`
        : `[Relay Baton] Child conversation ${link} ${failed}. Relay Baton is waiting for the user to decide: a new conversation may take over under you, or this one may carry on by itself once its quota is back. Either way, please do not delegate again. You will be notified when the relay ends.`;
    case "done":
      // W27: a run with only its origin was done by the origin itself, carried on in place.
      if (run.batons.length === 1) {
        return zh
          ? `[接力棒] 子对话 ${link} 已在原对话里接着做完。请读它的结果再继续。`
          : `[Relay Baton] Child conversation ${link} carried on in place and has finished. Read its result before continuing.`;
      }
      return zh
        ? `[接力棒] 接手的子对话 ${link} 已结束。请读它的结果再继续。`
        : `[Relay Baton] The child conversation that took over, ${link}, has finished. Read its result before continuing.`;
    case "stopped":
    case "needsUser": {
      const reasons = zh ? reasonsZh : RUN_NOTE_MESSAGES;
      const reason = run.noteCode && Object.hasOwn(reasons, run.noteCode) ? reasons[run.noteCode as RunNoteCode]
        : zh ? "请查看接力记录" : "Check the relay record.";
      return zh
        ? `[接力棒] 子对话 ${link} 的接力停下了：${reason}。需要你处理。`
        : `[Relay Baton] The relay for child conversation ${link} has stopped: ${reason} Your attention is needed.`;
    }
  }
}
