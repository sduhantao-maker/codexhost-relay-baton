import { childScope } from "../core/children.js";
import { groupDelivered } from "../core/group.js";
import { MAX_HISTORY_TURNS_PER_READ, MAX_PACKAGE_BYTES, MAX_PROGRESS_BYTES } from "../core/limits.js";
import type { RelayRun, Step } from "../core/model.js";
import { buildPackage, fitsStartRequest } from "../core/package.js";
import type { PackageChild, PackageInput, PackageLanguage } from "../core/package.js";
import type { DelegateStartRequest, HostApi, ThreadMessageTurn, ThreadProgress, WorkspaceProbe } from "../core/ports.js";
import { maskSecrets } from "../core/redact.js";
import { relayTitle } from "../core/title.js";
import { ReadPriority } from "./scheduler.js";
import type { Scheduler } from "./scheduler.js";

/** Whose progress a piece is: the conversation's that started the run, or the baton's before this one. */
export type ProgressSource = "origin" | "previous";
export type Progress = readonly { source: ProgressSource; text: string }[];
type Content = Pick<PackageInput, "originalTask" | "latestRequest" | "conclusions" | "workspace" | "missing"> & { progress?: Progress };
type Missing = NonNullable<PackageInput["missing"]>[number]["section"];

/** W28 (§8). The headings over the progress. They are chosen when a package is written, in the language of that moment. */
const PROGRESS_HEADINGS: Record<ProgressSource, [zh: string, en: string]> = {
  origin: ["原对话", "Original conversation"], previous: ["上一棒", "Previous baton"],
};

/** Capture the newest matching progress and hold at most one budget across its sources. */
export function captureProgress(items: readonly ThreadProgress[], turnId: string, source: ProgressSource, earlier: Progress = []): Progress {
  const chunks = items.filter((item) => item.turnId === turnId && item.text).reverse();
  return boundProgress([...chunks.map(({ text }) => ({ text, source })), ...earlier]);
}

export function boundProgress(items: Progress): Progress {
  const captured: { text: string; source: ProgressSource }[] = [];
  let remaining = MAX_PROGRESS_BYTES;
  for (const item of items) {
    const clean = maskSecrets(item.text);
    const size = Buffer.byteLength(clean);
    if (size <= remaining) {
      captured.push({ source: item.source, text: clean });
      remaining -= size;
    } else if (remaining > 0) {
      const bytes = Buffer.from(clean);
      let start = bytes.length - remaining;
      while ((bytes[start]! & 0xc0) === 0x80) start++;
      if (start < bytes.length) captured.push({ source: item.source, text: bytes.toString("utf8", start) });
      break;
    } else {
      break;
    }
  }
  return captured;
}

function firstUser(turn: ThreadMessageTurn | undefined): string | undefined {
  return turn?.messages.find((message) => message.role === "user" && message.text.trim())?.text;
}

function boundText(text: string, limit: number): string {
  text = maskSecrets(text);
  if (Buffer.byteLength(text) <= limit) return text;
  let end = 0;
  let bytes = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    end += char.length;
  }
  return text.slice(0, end) + "\n[Truncated]";
}

export function extractFailedTurnFallback(turns: readonly ThreadMessageTurn[], failedTurnId: string): ThreadProgress | undefined {
  for (const turn of [...turns].sort((a, b) => b.turnNumber - a.turnNumber)) {
    if (turn.status !== "failed" || turn.turnId !== failedTurnId) continue;
    for (const message of [...turn.messages].reverse()) {
      if (message.role === "agent" && message.phase === "final" && message.text.trim()) {
        return { id: message.id, turnId: failedTurnId, text: message.text };
      }
    }
  }
  return undefined;
}

export class RelayPackages {
  constructor(private readonly deps: {
    api: HostApi; scheduler: Scheduler; workspace: WorkspaceProbe; language(): PackageLanguage;
    /**
     * §6.11. The direct children of these conversations from the relation table, newest first, merged and without the
     * threads in `except`; no request is made. Absent in tests that do not cover it.
     */
    childrenOf?(threadIds: readonly string[], except?: ReadonlySet<string>): readonly PackageChild[];
  }) {}

  async captureFailedTurnFallback(
    threadId: string,
    failedTurnId: string,
    source: ProgressSource,
    current: () => boolean,
  ): Promise<Progress> {
    const { api, scheduler } = this.deps;
    const read = async (from: number, to: number) => {
      const view = await scheduler.read(ReadPriority.Relay, () => current() ? api.readThreadMessages(threadId, { from, to }) : undefined);
      if (view?.threadId !== threadId) throw new Error("Mismatched baton thread");
      return view;
    };
    try {
      const first = await read(1, 1);
      if (!current()) return [];
      const fromFirst = extractFailedTurnFallback(first.turns.filter(({ turnNumber }) => turnNumber === 1), failedTurnId);
      if (fromFirst) return captureProgress([fromFirst], failedTurnId, source);
      for (let to = first.totalTurns; to > 1;) {
        const from = Math.max(2, to - MAX_HISTORY_TURNS_PER_READ + 1);
        const page = await read(from, to);
        if (!current()) return [];
        const fallback = extractFailedTurnFallback(page.turns.filter(({ turnNumber }) => turnNumber >= from && turnNumber <= to), failedTurnId);
        if (fallback) return captureProgress([fallback], failedTurnId, source);
        to = from - 1;
      }
    } catch {
      // Missing fallback text is handled by the package builder when no other progress exists.
    }
    return [];
  }

  async capture(
    threadId: string,
    cwd: string | undefined,
    progressInput: { origin: Progress; baton?: Progress },
    current: () => boolean,
    failedTurnId?: string,
  ): Promise<Content | undefined> {
    const { api, scheduler, workspace } = this.deps;
    const missing = new Set<Missing>();
    const messages = async (from: number, to: number) => {
      const view = await scheduler.read(ReadPriority.Relay, () => current() ? api.readThreadMessages(threadId, { from, to }) : undefined);
      if (view?.threadId !== threadId) throw new Error("Mismatched package thread");
      return view;
    };
    let first: Awaited<ReturnType<typeof messages>> | undefined;
    try {
      first = await messages(1, 1);
    } catch {
      missing.add("originalTask").add("latestRequest").add("conclusions");
    }
    if (!current()) return;

    const originalTask = firstUser(first?.turns.find(({ turnNumber }) => turnNumber === 1));
    if (!originalTask) missing.add("originalTask");
    const conclusions: string[] = [];
    let remaining = MAX_PACKAGE_BYTES;
    let latestRequest: string | undefined;
    let fallback: ThreadProgress | undefined;
    function collect(turns: readonly ThreadMessageTurn[]): void {
      for (const turn of [...turns].sort((a, b) => b.turnNumber - a.turnNumber)) {
        for (const message of [...turn.messages].reverse()) {
          if (message.role === "user") {
            if (message.text.trim()) latestRequest ??= boundText(message.text, MAX_PACKAGE_BYTES);
          } else if (message.role === "agent" && turn.status === "completed" && remaining > 0 && message.text.trim()) {
            const text = boundText(message.text, remaining);
            conclusions.push(text);
            remaining -= Math.max(1, Buffer.byteLength(text));
          } else if (
            message.role === "agent" && message.phase === "final" &&
            failedTurnId !== undefined && turn.status === "failed" && turn.turnId === failedTurnId && message.text.trim()
          ) {
            fallback ??= { id: message.id, turnId: failedTurnId, text: message.text };
          }
        }
      }
    }
    try {
      for (let to = first?.totalTurns ?? 0; to > 1 && (remaining > 0 || !latestRequest);) {
        const from = Math.max(2, to - MAX_HISTORY_TURNS_PER_READ + 1);
        const page = await messages(from, to);
        if (!current()) return;
        collect(page.turns.filter(({ turnNumber }) => turnNumber >= from && turnNumber <= to));
        if (page.from !== from || page.to !== to) missing.add("latestRequest").add("conclusions");
        to = from - 1;
      }
      if (first) collect(first.turns.filter(({ turnNumber }) => turnNumber === 1));
    } catch {
      missing.add("latestRequest").add("conclusions");
    }
    if (!current()) return;
    const snapshot = cwd ? await workspace.snapshot(cwd).catch(() => undefined) : undefined;
    if (!current()) return;
    let originProgress = progressInput.origin;
    if (!originProgress.length && fallback) {
      originProgress = captureProgress([fallback], fallback.turnId, "origin");
    }
    const progress = boundProgress([...(progressInput.baton ?? []), ...originProgress]);
    if (!snapshot) missing.add("workspace");
    if (!progress.length) missing.add("progress");
    return {
      ...(originalTask && { originalTask: boundText(originalTask, MAX_PACKAGE_BYTES) }),
      ...(latestRequest && { latestRequest }),
      progress, conclusions, ...(snapshot && { workspace: snapshot }),
      missing: [...missing].map((section) => ({ section })),
    };
  }

  package(run: RelayRun, selected: Step, content: Content) {
    const result = this.#render(run, content);
    if (!result.ok) return result;
    return fitsStartRequest(this.request(run, selected, result.text, `rb-${run.id}-${(run.attempts.at(-1)?.n ?? 0) + 1}`))
      ? result : { ok: false as const, reason: "packageTooLarge" as const };
  }

  async dryRun(threadId: string, current: () => boolean): Promise<{ text: string; bytes: number; missing: string[] }> {
    const view = await this.deps.scheduler.read(ReadPriority.Relay, () => current() ? this.deps.api.readThreadResult(threadId) : undefined);
    if (!current() || !view || view.threadId !== threadId) throw new Error("Dry run unavailable");
    const progress = captureProgress(view.progress, view.turn?.turnId ?? "", "origin");
    const failedTurnId = view.turn?.status === "failed" ? view.turn.turnId : undefined;
    const content = await this.capture(threadId, view.cwd, { origin: progress }, current, failedTurnId);
    if (!content) throw new Error("Dry run unavailable");
    // A dry run has no run and no batons: it lists only the children of the conversation being tried.
    const children = this.deps.childrenOf?.([threadId]) ?? [];
    const result = buildPackage({ ...this.#worded(content), originThreadId: threadId, baton: 1, children });
    if (!result.ok) throw new Error(result.reason);
    return { text: result.text, bytes: result.bytes, missing: content.missing?.map(({ section }) => section) ?? [] };
  }

  request(
    run: RelayRun,
    selected: Pick<Step, "harnessId" | "modelId" | "thinkingOptionId">,
    task: string,
    requestId: string,
    roleSlug?: string,
  ): DelegateStartRequest {
    return {
      harnessId: selected.harnessId,
      ...(run.parentThreadId !== undefined && { parentThreadId: run.parentThreadId }),
      ...(roleSlug !== undefined && { roleSlug }),
      ...(selected.modelId !== undefined && { model: { id: selected.modelId } }),
      ...(selected.thinkingOptionId !== undefined && { thinkingOptionId: selected.thinkingOptionId }),
      cwd: run.cwd, task, taskName: relayTitle(this.deps.language(), run.batons.length, run.origin.title), requestId,
      refs: [`codex://threads/${encodeURIComponent(maskSecrets(run.origin.threadId).toWellFormed())}`],
    };
  }

  #render(run: RelayRun, content: Content) {
    return buildPackage({
      ...this.#worded(content), originThreadId: run.origin.threadId,
      // D18: the group's rules only when the turn that failed was the group's; otherwise the baton gets the usual rules and
      // carries on with the task, and the host sends the group's messages as later turns.
      ...(run.group !== undefined && groupDelivered(run) && {
        group: { roomId: run.group.roomId, roomTitle: run.group.roomTitle, displayName: run.group.displayName },
      }),
      baton: run.batons.length, previousThreadIds: run.batons.map(({ threadId }) => threadId),
      failedAttempts: run.attempts.filter(({ outcome }) => outcome === "rejected" || outcome === "unclear"),
      children: this.#children(run),
    });
  }

  /** What was read, with its language and its headings as they are now (W28). */
  #worded(content: Content): Omit<Content, "progress"> & Pick<PackageInput, "language" | "progress"> {
    const language = this.deps.language();
    const { progress, ...rest } = content;
    const at = language === "zh" ? 0 : 1;
    return {
      ...rest, language,
      ...(progress && { progress: progress.map(({ source, text }) => ({ source: PROGRESS_HEADINGS[source][at], text })) }),
    };
  }

  /**
   * §6.11. The children the origin and the batons so far have delegated, minus the run's own batons and the sessions
   * its start attempts created (`childScope`, which the subscription of W10 asks for the same list). Read at each
   * packaging, not captured with the history, so a fast-failure repack sees the current children.
   */
  #children(run: RelayRun): readonly PackageChild[] {
    const { owners, own } = childScope(run);
    return this.deps.childrenOf?.(owners, own) ?? [];
  }
}
