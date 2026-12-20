import { validThreadId } from "./host-id.js";
import type { PackageLanguage } from "./package.js";

/**
 * The one note a conversation gets once the next baton has taken its task (§6.11): the origin on the first hand-over,
 * a middle baton on a later one. It is fixed copy plus one public link, with no title, path or conversation content.
 * The conversation may be woken again by the child conversations it delegated, and the note tells it not to carry on
 * with a task that has moved.
 */
export function handoverMessage(successorThreadId: unknown, language: PackageLanguage): string | undefined {
  if (!validThreadId(successorThreadId)) return undefined;
  const link = `codex://threads/${encodeURIComponent(successorThreadId)}`;
  return language === "zh"
    ? `[接力棒] 这个任务已由 ${link} 接手。之后你再被子对话或其他通知叫醒时，不要接着做原来的任务，只回复：已转交给 ${link}。`
    : `[Relay Baton] This task has been taken over by ${link}. If a child conversation or another notice wakes you again later, do not carry on with the original task. Reply only: Handed over to ${link}.`;
}
