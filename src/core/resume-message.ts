import type { PackageLanguage } from "./package.js";

/**
 * W27 (§10). The language to write that message in, from what the user wrote in the conversation: Chinese when there are Han characters
 * and no kana, English otherwise. `undefined` when the user wrote nothing to go by.
 */
export function resumeLanguage(userTexts: readonly string[]): PackageLanguage | undefined {
  const text = userTexts.join("\n");
  if (!text.trim()) return undefined;
  return /\p{Script=Han}/u.test(text) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) ? "zh" : "en";
}

/**
 * W27 (D30, §10). The fixed message that asks the conversation that started a run to carry on, once its quota is back. It is not the
 * user's approval of anything, and it says so. It carries nothing of the conversation.
 */
export function resumeMessage(language: PackageLanguage): string {
  return language === "zh"
    ? "[接力棒] 额度应该已经恢复了。上一轮做到一半时额度用完，请接着把它做完。先看一眼工作文件夹和上一轮做到了哪里，已经完成的步骤不要重做。这条消息是自动发的，不代表用户同意了任何事：本来要问用户的，照常问。"
    : "[Relay Baton] The quota should be back. The last turn stopped halfway when it ran out; please carry on and finish it. First check the working folder and how far the last turn got, and do not redo steps that are done. This message was sent automatically and is not the user's approval of anything: ask the user whatever you would have asked.";
}
