import { createHash } from "node:crypto";
import type { RelayThreadLinkEndpointV1, RelayThreadLinksV1 } from "../core/links.js";
import { MAX_LINK_HARNESS_ID_CODE_UNITS, MAX_LINK_TITLE_CODE_UNITS, MAX_RPC_RETURN_BYTES, MAX_THREAD_LINKS } from "../core/limits.js";
import type { RelayRun } from "../core/model.js";
import type { ListedThread, PendingQuestion, ThreadResultView } from "../core/ports.js";
import {
  canonicalThreadLinks, compareLinkPriority, createEmptyThreadLinks, isLinkThreadId,
  isLinkTimestamp, preferLink, validateThreadLinks,
} from "../web/thread-links.js";

type Link = RelayThreadLinksV1["links"][number];
type EndpointStatus = RelayThreadLinkEndpointV1["status"];
type ListRow = Pick<ListedThread, "threadId" | "harnessId" | "title" | "updatedAt" | "status">;
type ThreadRead = Pick<ThreadResultView, "threadId" | "harnessId" | "title" | "status" | "turn"> & {
  pendingQuestions: readonly Pick<PendingQuestion, "kind" | "turnId">[];
};

interface FolderLinks {
  links: Link[];
  misses: Map<string, number>;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function revisionOf(snapshot: RelayThreadLinksV1): string {
  return createHash("sha256").update(canonicalThreadLinks(snapshot)).digest("hex");
}

/** The caller supplies durable runs and host observations, and publishes changed revisions. */
export class ThreadLinks {
  #folders = new Map<string, FolderLinks>();
  #endpoints = new Map<string, RelayThreadLinkEndpointV1>();
  #snapshot = createEmptyThreadLinks();
  #revision = revisionOf(this.#snapshot);
  /** §11.6. The links with both ends confirmed, by target, as of the last refresh: before the caps of the page event. */
  #present = new Map<string, Link>();
  /** §11.6. Links that were present and then lost an end, keyed `source>target`, until `takeWithdrawn` hands them over. */
  #withdrawn = new Map<string, Link>();

  constructor(private readonly redactTitle: (title: string) => string) {}

  get snapshot(): RelayThreadLinksV1 { return this.#snapshot; }
  get revision(): string { return this.#revision; }

  /**
   * §11.6. Every link whose two ends are confirmed present, newest first, one per target. These are the links the host
   * should hold a registration for. Unlike the snapshot it is not cut to the page event's 256 links or its byte budget.
   */
  presentLinks(): Link[] {
    return [...this.#present.values()].sort(compareLinkPriority);
  }

  /**
   * §11.6. The links that were present and have been withdrawn since the last call: an end was absent from two complete
   * folder lists in a row, or the host answered that it is not found. Each is handed over once. A link that is present
   * again by now is not reported, and neither is one whose run is simply gone (nothing was absent). A link that was never
   * confirmed is not reported: it was never present.
   */
  takeWithdrawn(): Link[] {
    const taken = [...this.#withdrawn.values()].filter(({ source, target }) => this.#present.get(target)?.source !== source);
    this.#withdrawn.clear();
    return taken.sort(compareLinkPriority);
  }

  /** Replace candidates only after a successful state write or load. Batons are already confirmed. */
  setPersistedRuns(runs: readonly Pick<RelayRun, "cwd" | "batons">[]): void {
    const folders = new Map<string, FolderLinks>();
    const endpoints = new Map<string, RelayThreadLinkEndpointV1>();
    for (const { cwd, batons } of runs) {
      for (let index = 1; index < batons.length; index++) {
        const previous = batons[index - 1];
        const successor = batons[index];
        if (!previous?.watchedTurnId || !successor?.watchedTurnId) continue;
        const { threadId: source } = previous;
        const { threadId: target, startedAt: createdAtMs } = successor;
        if (!isLinkThreadId(source) || !isLinkThreadId(target) || source === target || !isLinkTimestamp(createdAtMs)) continue;
        let folder = folders.get(cwd);
        if (!folder) {
          folder = { links: [], misses: new Map() };
          folders.set(cwd, folder);
        }
        folder.links.push({ target, source, createdAtMs });
        for (const threadId of [source, target]) {
          folder.misses.set(threadId, this.#folders.get(cwd)?.misses.get(threadId) ?? 2);
          endpoints.set(threadId, this.#endpoints.get(threadId) ?? { status: "unknown" });
        }
      }
    }
    this.#folders = folders;
    this.#endpoints = endpoints;
    this.#refresh();
  }

  /** Supply one successful list for the exact cwd, after consuming all pages. */
  observeFolderList(
    cwd: string,
    threads: readonly ListRow[],
    options?: { preserveMetadata?: ReadonlySet<string> },
  ): void {
    const folder = this.#folders.get(cwd);
    if (!folder) return;
    const rows = new Map<string, ListRow>();
    for (const row of threads) {
      if (folder.misses.has(row.threadId)) rows.set(row.threadId, row);
    }
    for (const [threadId, misses] of folder.misses) {
      const row = rows.get(threadId);
      if (!row) {
        folder.misses.set(threadId, Math.min(misses + 1, 2));
        continue;
      }
      folder.misses.set(threadId, 0);
      const time = Date.parse(row.updatedAt ?? "");
      const updatedAtMs = isLinkTimestamp(time) ? time : undefined;
      const previous = this.#endpoints.get(threadId);
      if (options?.preserveMetadata?.has(threadId) && previous && previous.status !== "unknown") {
        const preserved: RelayThreadLinkEndpointV1 = { ...previous };
        if (!preserved.harnessId && row.harnessId && row.harnessId.length <= MAX_LINK_HARNESS_ID_CODE_UNITS) {
          preserved.harnessId = row.harnessId;
        }
        if (preserved.title === undefined && row.title !== undefined) {
          preserved.title = this.redactTitle(row.title).slice(0, MAX_LINK_TITLE_CODE_UNITS);
        }
        if (updatedAtMs !== undefined && (preserved.updatedAtMs === undefined || updatedAtMs > preserved.updatedAtMs)) {
          preserved.updatedAtMs = updatedAtMs;
        }
        this.#endpoints.set(threadId, preserved);
        continue;
      }
      const status = row.status === "creating" ? "unknown" : row.status === "running" ? "running" : "idle";
      this.#recordMetadata(row, status, updatedAtMs);
    }
    this.#refresh();
  }

  /** Call only for a definitive THREAD_NOT_FOUND result. A later positive list restores presence. */
  observeMissing(threadId: string): void {
    if (!this.#endpoints.has(threadId)) return;
    for (const { misses } of this.#folders.values()) {
      if (misses.has(threadId)) misses.set(threadId, 2);
    }
    this.#endpoints.set(threadId, { status: "unknown" });
    this.#refresh();
  }

  /** Successful point reads enrich metadata without establishing directory membership. */
  observeRead(read: ThreadRead): void {
    const endpoint = this.#endpoints.get(read.threadId);
    if (!endpoint) return;
    const turn = read.turn;
    const waiting = turn?.status === "running" && read.pendingQuestions.some((question) => question.turnId === turn.turnId);
    const status = waiting ? "waiting" : read.status === "running" || turn?.status === "running" ? "running" : "idle";
    this.#recordMetadata(read, status, endpoint.updatedAtMs);
    this.#refresh();
  }

  #recordMetadata(row: Pick<ListRow, "threadId" | "harnessId" | "title">, status: EndpointStatus, updatedAtMs: number | undefined): void {
    const previous = this.#endpoints.get(row.threadId);
    const endpoint: RelayThreadLinkEndpointV1 = { status };
    const harnessId = row.harnessId || previous?.harnessId;
    if (harnessId && harnessId.length <= MAX_LINK_HARNESS_ID_CODE_UNITS) endpoint.harnessId = harnessId;
    const title = row.title === undefined ? previous?.title : this.redactTitle(row.title).slice(0, MAX_LINK_TITLE_CODE_UNITS);
    if (title !== undefined) endpoint.title = title;
    if (updatedAtMs !== undefined) endpoint.updatedAtMs = updatedAtMs;
    this.#endpoints.set(row.threadId, endpoint);
  }

  /** Whether a run still gives rise to this link, as opposed to the run having been forgotten. */
  #derived({ source, target }: Link): boolean {
    for (const { links } of this.#folders.values()) {
      if (links.some((link) => link.source === source && link.target === target)) return true;
    }
    return false;
  }

  #refresh(): void {
    const byTarget = new Map<string, Link>();
    for (const { links, misses } of this.#folders.values()) {
      for (const link of links) {
        if (misses.get(link.source) === 2 || misses.get(link.target) === 2) continue;
        const current = byTarget.get(link.target);
        if (!current || preferLink(link, current)) byTarget.set(link.target, link);
      }
    }
    // §11.6: a link that dropped out while a run still gives rise to it lost an end. One whose target is still present
    // under another link was replaced, not withdrawn.
    for (const [target, link] of this.#present) {
      if (!byTarget.has(target) && this.#derived(link)) this.#withdrawn.set(`${link.source}>${link.target}`, link);
    }
    this.#present = byTarget;

    const snapshot = createEmptyThreadLinks();
    snapshot.endpoints = Object.create(null) as RelayThreadLinksV1["endpoints"];
    // Include the RPC envelope and count only newly referenced endpoints.
    let bytes = jsonBytes({ ok: snapshot });
    let endpointCount = 0;
    for (const link of [...byTarget.values()].sort(compareLinkPriority).slice(0, MAX_THREAD_LINKS)) {
      const newEndpoints = [link.source, link.target]
        .filter((id) => !Object.hasOwn(snapshot.endpoints, id))
        .map((id) => [id, this.#endpoints.get(id)!] as const);
      let addedBytes = jsonBytes(link) + Number(snapshot.links.length > 0);
      for (const [index, [id, endpoint]] of newEndpoints.entries()) {
        addedBytes += jsonBytes(id) + 1 + jsonBytes(endpoint) + Number(endpointCount + index > 0);
      }
      if (bytes + addedBytes > MAX_RPC_RETURN_BYTES) break;

      bytes += addedBytes;
      snapshot.links.push(link);
      for (const [id, endpoint] of newEndpoints) snapshot.endpoints[id] = endpoint;
      endpointCount += newEndpoints.length;
    }

    const normalized = validateThreadLinks(snapshot) ?? createEmptyThreadLinks();
    const revision = revisionOf(normalized);
    if (revision !== this.#revision) {
      this.#snapshot = normalized;
      this.#revision = revision;
    }
  }
}
