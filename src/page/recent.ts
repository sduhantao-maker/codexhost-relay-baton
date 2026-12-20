import type { WatchedThread } from "../core/rpc.js";

/**
 * `running` is required since W9 (design §13). A row that still lacks it, as from a backend older than the page,
 * counts as running, which is what the list showed before.
 */
export function isRunning(thread: WatchedThread): boolean {
  return thread.running !== false;
}

/** Running conversations first, in the order given. The others follow, most recently active first. */
export function orderRecent(threads: readonly WatchedThread[]): WatchedThread[] {
  return [...threads].sort((a, b) => {
    const running = isRunning(a);
    if (running !== isRunning(b)) return running ? -1 : 1;
    return running ? 0 : (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0);
  });
}
