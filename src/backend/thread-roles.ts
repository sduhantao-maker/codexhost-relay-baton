import { MAX_RECENT_ROWS } from "../core/limits.js";

/** How many conversations' roles are remembered (twice the recent-scan rows); the one read longest ago is dropped first. */
export const MAX_THREAD_ROLES = 2 * MAX_RECENT_ROWS;

/**
 * W21 (D26, §10, §16). What this backend process has read of each conversation's own role: from a read view or a list row that
 * the host answered. In memory only, never written to `state.json`, a log or a page. A conversation that was read and has no role
 * is remembered as such (`null`), so a start does not read it again; one that was not read is `undefined`.
 */
export class ThreadRoles {
  readonly #roles = new Map<string, string | null>();

  /** One read view or list row. The newest `MAX_THREAD_ROLES` conversations are kept, the one read longest ago is dropped first. */
  note({ threadId, roleSlug }: { threadId: string; roleSlug?: string }): void {
    this.#roles.delete(threadId);
    this.#roles.set(threadId, roleSlug ?? null);
    if (this.#roles.size > MAX_THREAD_ROLES) this.#roles.delete(this.#roles.keys().next().value!);
  }

  /** The role slug; `null` when the conversation was read and has none; `undefined` when it was not read (or the host changed since). */
  recall(threadId: string): string | null | undefined {
    return this.#roles.get(threadId);
  }

  clear(): void {
    this.#roles.clear();
  }
}
