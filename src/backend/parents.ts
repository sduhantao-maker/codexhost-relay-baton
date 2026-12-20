import { CATALOG_SWEEP_PAGE_SIZE, MAX_PARENT_SWEEP_THREADS, MAX_PERSISTED_TITLE_CODE_UNITS } from "../core/limits.js";
import type { HostApi, ListedThread } from "../core/ports.js";

type ListChildren = HostApi["listChildren"];

/**
 * What a `listChildren` page already says about a child (§6.11). The sweeps and rechecks read these pages anyway,
 * so keeping the row costs no extra request. The title is as the host listed it; the package builder masks it.
 */
export interface ChildRow {
  harnessId: string;
  status: ListedThread["status"];
  title?: string;
  updatedAt?: string;
}

function childRow(row: ListedThread): ChildRow {
  return {
    harnessId: row.harnessId,
    status: row.status,
    ...(row.title !== undefined && { title: row.title.slice(0, MAX_PERSISTED_TITLE_CODE_UNITS) }),
    ...(row.updatedAt !== undefined && { updatedAt: row.updatedAt }),
  };
}

interface Traversal {
  seen: Set<string>;
  pending: Set<string>;
}

function discover(traversal: Traversal, threadId: string): void {
  if (traversal.seen.has(threadId)) return;
  traversal.seen.add(threadId);
  traversal.pending.add(threadId);
}

/** The reverse delegation index for one host generation (§9.6). */
export class ParentTracker {
  readonly #parents = new Map<string, { parentId: string; missedSweeps: number; observedInSweep: number; row: ChildRow }>();
  #hasCoverage = false;
  #sweepNumber = 0;
  #continuation: Traversal | undefined;
  #sweepInFlight: Promise<boolean> | undefined;
  #recheckInFlight: Promise<boolean> | undefined;

  parentOf(threadId: string): string | undefined {
    return this.#parents.get(threadId)?.parentId;
  }

  topLevel(threadId: string): boolean | "unknown" {
    if (this.parentOf(threadId) !== undefined) return false;
    return this.#hasCoverage ? true : "unknown";
  }

  /**
   * §6.11, the read made at hand-over. Add what a one-off listing of a parent's children says. Like a relation a
   * recheck confirms, a merged one counts as seen in the sweep that is current: a sweep still running, or one that
   * completes without having listed the child yet, does not count it as missed, and any earlier miss is forgotten.
   * Nothing is removed: a child the page does not show may be beyond the first page, and only two completed sweeps
   * that miss a child take its relation away.
   */
  merge(parentId: string, rows: readonly ListedThread[]): void {
    for (const row of rows) {
      if (row.threadId === parentId) continue;
      this.#parents.set(row.threadId, { parentId, missedSweeps: 0, observedInSweep: this.#sweepNumber, row: childRow(row) });
    }
  }

  /** The direct children recorded for any of the given parents, in no particular order (§6.11). */
  childrenOf(parentIds: ReadonlySet<string>): { threadId: string; row: ChildRow }[] {
    const children: { threadId: string; row: ChildRow }[] = [];
    for (const [threadId, relation] of this.#parents) {
      if (parentIds.has(relation.parentId)) children.push({ threadId, row: relation.row });
    }
    return children;
  }

  /** Supply IDs from an exhausted global scan. False means capped; failed requests reject. */
  sweep(catalogIds: Iterable<string>, listChildren: ListChildren): Promise<boolean> {
    if (this.#sweepInFlight) return this.#sweepInFlight;
    if (!this.#continuation) this.#sweepNumber++;
    const traversal = this.#continuation ?? { seen: new Set<string>(), pending: new Set<string>() };
    this.#continuation = traversal;
    for (const threadId of catalogIds) discover(traversal, threadId);

    this.#sweepInFlight = this.#traverse(traversal, listChildren, MAX_PARENT_SWEEP_THREADS).then((complete) => {
      if (!complete) return false;
      this.#hasCoverage = true;
      this.#continuation = undefined;
      for (const [childId, relation] of this.#parents) {
        // A recheck can confirm a child while the catalog sweep holds an older result.
        if (traversal.seen.has(childId) || relation.observedInSweep === this.#sweepNumber) relation.missedSweeps = 0;
        else if (++relation.missedSweeps >= 2) this.#parents.delete(childId);
      }
      return true;
    }).finally(() => { this.#sweepInFlight = undefined; });
    return this.#sweepInFlight;
  }

  /** Fresh check before classification. Only periodic complete sweeps age relations. */
  recheck(catalogIds: Iterable<string>, listChildren: ListChildren): Promise<boolean> {
    if (this.#recheckInFlight) return this.#recheckInFlight;
    const traversal = { seen: new Set<string>(), pending: new Set<string>() };
    for (const threadId of catalogIds) discover(traversal, threadId);

    this.#recheckInFlight = this.#traverse(traversal, listChildren, Infinity).then((complete) => {
      if (complete) this.#hasCoverage = true;
      return complete;
    }).catch(() => false).finally(() => { this.#recheckInFlight = undefined; });
    return this.#recheckInFlight;
  }

  async #traverse(traversal: Traversal, listChildren: ListChildren, maxParents: number): Promise<boolean> {
    let checked = 0;
    for (const parentId of traversal.pending) {
      if (checked === maxParents) return false;
      checked++;

      let cursor: string | null = null;
      const cursors = new Set<string>();
      do {
        const query = { limit: CATALOG_SWEEP_PAGE_SIZE, ...(cursor === null ? {} : { cursor }) };
        const page = await listChildren(parentId, query);
        for (const row of page.threads) {
          const childId = row.threadId;
          if (childId === parentId) continue;
          discover(traversal, childId);
          this.#parents.set(childId, { parentId, missedSweeps: 0, observedInSweep: this.#sweepNumber, row: childRow(row) });
        }
        cursor = page.nextCursor;
        if (cursor !== null) {
          if (cursors.has(cursor)) throw new Error("Repeated child cursor");
          cursors.add(cursor);
        }
      } while (cursor !== null);
      traversal.pending.delete(parentId);
    }
    return true;
  }
}
