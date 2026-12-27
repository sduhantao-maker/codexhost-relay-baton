import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { formatWhen } from "../core/format-when.js";
import { NOTIFICATION_TIMEOUT_MS } from "../core/limits.js";
import type { PackageLanguage } from "../core/package.js";
import type { FailureCause, Notifier, RelayNotification } from "../core/ports.js";

const SCRIPT = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`;

/**
 * D27 (§15). What happened, in the words of the notice that asks and the notice that the relay goes ahead: a simulation, a rate limit, or,
 * when the rule that judged the failure says neither, a usage limit.
 */
function reasonOf(cause: FailureCause | undefined, chinese: boolean): string {
  if (chinese) return cause === "simulated" ? "模拟了一次额度失败" : cause === "rateLimit" ? "请求太频繁" : "已达到用量限制";
  return cause === "simulated" ? "simulated a quota failure" : cause === "rateLimit" ? "was rate limited" : "reached a usage limit";
}

function notificationBody(notification: RelayNotification, chinese: boolean): string {
  if (notification.kind === "faulted") {
    return chinese ? "接力棒已冻结，请查看记录。" : "Relay Baton is frozen. Check the activity log.";
  }

  const { harnessName } = notification;
  // §15: a run that replaces a group-chat member says "group chat member" where an ordinary run names the agent.
  const group = "group" in notification && notification.group === true;
  switch (notification.kind) {
    case "grace": {
      const seconds = Math.ceil(notification.graceMs / 1_000);
      const nextHarness = notification.nextHarnessName;
      // D27: the user has turned the question off, so this is where they hear why. When the failure marked the pool of one model, the
      // model and the time it comes back are told too. Never the title, never the text.
      const { modelLimit } = notification;
      const reason = reasonOf(notification.cause, chinese);
      if (chinese) {
        // A space separates Latin text from Chinese; the full-width bracket of the group form needs none.
        const subject = group ? `群聊成员（${harnessName}）` : `${harnessName} `;
        const what = modelLimit
          ? `的 ${modelLimit.modelId} ${reason}，约 ${formatWhen(modelLimit.retryAt, Date.now(), "zh")} 恢复`
          : reason;
        return nextHarness
          ? `${subject}${what}，${seconds} 秒后尝试接力给 ${nextHarness}。`
          : `${subject}${what}，${seconds} 秒后尝试接力。`;
      }
      const subject = group ? `Group chat member (${harnessName})` : harnessName;
      const what = modelLimit
        ? `${subject}: ${modelLimit.modelId} ${reason}, resets ~${formatWhen(modelLimit.retryAt, Date.now(), "en")}`
        : `${subject} ${reason}`;
      return nextHarness
        ? `${what}. Relay to ${nextHarness} in ${seconds} seconds.`
        : `${what}. Relay will be attempted in ${seconds} seconds.`;
    }
    case "asking": {
      const nextHarness = notification.nextHarnessName;
      // D27: say why. A rate limit or a simulation is not "reached a usage limit".
      const reason = reasonOf(notification.cause, chinese);
      if (chinese) {
        const subject = group ? `群聊成员（${harnessName}）` : `${harnessName} `;
        return nextHarness
          ? `${subject}${reason}，请确认是否接力给 ${nextHarness}。`
          : `${subject}${reason}，请确认接力目标。`;
      }
      const subject = group ? `Group chat member (${harnessName})` : harnessName;
      return nextHarness
        ? `${subject} ${reason}. Confirm whether to relay to ${nextHarness}.`
        : `${subject} ${reason}. Confirm the relay target.`;
    }
    case "startAccepted":
      return chinese ? `已启动 ${harnessName} 接力。` : `${harnessName} started a relay.`;
    case "startRejected":
      return chinese
        ? `${harnessName} 起跑被拒，接力棒将尝试下一步。`
        : `${harnessName} rejected the start. The relay will try the next step.`;
    case "waitingReset":
      if (group) {
        return chinese ? `正在等待群聊成员（${harnessName}）的额度恢复。` : `Waiting for the usage limits of group chat member (${harnessName}) to reset.`;
      }
      return chinese ? `正在等待 ${harnessName} 的额度恢复。` : `Waiting for ${harnessName} usage limits to reset.`;
    case "needsUser":
      if (group) {
        return chinese
          ? `群聊成员（${harnessName}）的接力需要你处理，请查看记录。`
          : `The relay for group chat member (${harnessName}) needs your attention. Check the activity log.`;
      }
      return chinese
        ? `${harnessName} 的接力需要你处理，请查看记录。`
        : `The ${harnessName} relay needs your attention. Check the activity log.`;
    case "done":
      if (group) {
        return chinese ? `群聊成员（${harnessName}）的接力已完成。` : `The relay for group chat member (${harnessName}) is complete.`;
      }
      return chinese ? `${harnessName} 已完成接力。` : `${harnessName} completed the relay.`;
    case "resumed":
      return chinese
        ? `${harnessName} 额度已恢复，已在原对话继续。`
        : `${harnessName} quota is back. The original conversation is continuing.`;
    case "resumedDone":
      return chinese ? `${harnessName} 已在原对话里接着做完。` : `${harnessName} finished in the original conversation.`;
    case "groupRebindFailed":
      return chinese
        ? `没能把群聊成员的座位换给接手的会话（${harnessName}），请查看记录。`
        : `Could not move the group chat member's seat to the new session (${harnessName}). Check the activity log.`;
    case "groupSeatChanged":
      return chinese
        ? `一个群聊成员（${harnessName}）已在群里被换掉，接力停下。`
        : `A group chat member (${harnessName}) was already replaced in the group, so the relay stopped.`;
    case "handedBack":
      if (group) {
        return chinese
          ? `群聊成员（${harnessName}）的任务已交回其他会话，接力停下。`
          : `The task of group chat member (${harnessName}) was handed back to another conversation, so the relay stopped.`;
      }
      return chinese
        ? `${harnessName} 的任务已交回其他会话，接力停下。`
        : `The ${harnessName} task was handed back to another conversation, so the relay stopped.`;
    case "waitingForInput":
      return chinese
        ? `${harnessName} 已等待你的操作超过 10 分钟。`
        : `${harnessName} has been waiting for your input for over 10 minutes.`;
    case "incident":
      return chinese ? `${harnessName} 的一次执行失败，请查看记录。` : `A ${harnessName} turn failed. Check the activity log.`;
    case "groupMember":
      return chinese
        ? `一个群聊成员（${harnessName}）额度用尽，没有接力`
        : `A group chat member (${harnessName}) ran out of quota and was not relayed.`;
  }
}

export interface NotifierOptions {
  /** W28 (§15). Read at each notice: it follows the interface. */
  language(): PackageLanguage;
  platform?: NodeJS.Platform;
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

export function createNotifier({ language, platform = process.platform, spawnProcess = spawn }: NotifierOptions): Notifier {
  return {
    notify(notification) {
      if (platform !== "darwin") return;
      const chinese = language() === "zh";
      const title = chinese ? "接力棒" : "Relay Baton";
      try {
        const child = spawnProcess("/usr/bin/osascript", ["-e", SCRIPT, "--", title, notificationBody(notification, chinese)], {
          stdio: "ignore",
          timeout: NOTIFICATION_TIMEOUT_MS,
          killSignal: "SIGKILL",
        });
        child.on("error", () => {});
        child.unref();
      } catch {
        // Notification delivery is best effort.
      }
    },
  };
}
