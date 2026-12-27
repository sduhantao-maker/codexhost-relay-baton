import {
  CATALOG_SWEEP_PAGE_SIZE,
  LINKS_ENDPOINT_CHECK_INTERVAL_MS,
  LINKS_REVISION_RETRY_MS,
  MAX_LINK_TITLE_CODE_UNITS,
} from "../core/limits.js";
import type { RelayThreadLinksV1 } from "../core/links.js";
import type { RelayRun } from "../core/model.js";
import type { PackageLanguage } from "../core/package.js";
import type { Clock, HostApi, HostConnection, ListedThread, ThreadResultView } from "../core/ports.js";
import { displayTitle } from "../core/title.js";
import { guard } from "../node/guard.js";
import { repeat, type BackendLog } from "./background.js";
import { ThreadLinks } from "./links.js";
import { ReadPriority, Scheduler } from "./scheduler.js";

function errorCategoryOf(error: unknown): string {
  const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (typeof code === "string" && /^[A-Za-z0-9._-]{1,64}$/u.test(code)) return code;
  if (error instanceof Error && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/u.test(error.name)) return error.name;
  return "UNKNOWN";
}

interface LinkOptions {
  clock: Clock;
  api: Pick<HostApi, "listFolderThreads" | "getConnection">;
  scheduler: Scheduler;
  connection(): HostConnection;
  readRevision(): string;
  writeRevision(revision: string): Promise<void>;
  /** W26 (§11.2, §16). Persists the latest snapshot whenever ThreadLinks's revision changes. */
  writeSnapshot?(snapshot: RelayThreadLinksV1): Promise<void>;
  language?: () => PackageLanguage;
  log: BackendLog;
  /**
   * §11.6. Told when the set of present or withdrawn links may have changed (`pass` false), and at the end of every
   * periodic pass over the folders (`pass` true). The host registration follows the links this way. It must not throw;
   * if it does, the failure is logged and the link list goes on.
   */
  onLinks?(links: ThreadLinks, pass: boolean): void;
}

export class LinkService {
  readonly links: ThreadLinks;
  #folders = new Map<string, Set<string>>();
  #endpoints = new Set<string>();
  #missing = new Map<string, number>();
  #lastRead = new Map<string, number>();
  #observations = 0;
  #initialized = false;
  #stopPolling: (() => void) | undefined;
  #cancelWrite: (() => void) | undefined;
  #writing = false;
  #lastWriteRevision: string;
  #writingSnapshot = false;
  #snapshotQueued = false;
  #folderScans = new Set<string>();
  readonly #scanFolder: (cwd: string, ids: Set<string>) => Promise<unknown>;

  constructor(private readonly options: LinkOptions) {
    this.links = new ThreadLinks((title) => displayTitle(title, MAX_LINK_TITLE_CODE_UNITS), options.language);
    this.#lastWriteRevision = this.links.revision;
    this.#scanFolder = guard("linksFolder", (cwd, ids) => this.#scan(cwd, ids), { log: options.log });
  }

  /** W26 (§11.2). Seed the snapshot read from links.json before the first setRuns call. */
  restore(snapshot: RelayThreadLinksV1): void {
    const revision = this.links.restoreSnapshot(snapshot);
    if (revision !== undefined) this.#lastWriteRevision = revision;
  }

  start(): void {
    const { clock, log } = this.options;
    this.#stopPolling ??= repeat(clock, LINKS_ENDPOINT_CHECK_INTERVAL_MS, "linksRefresh", () => this.#refresh(), log);
    this.#queueRevision();
    this.#queueSnapshotWrite();
  }

  stop(): void {
    this.#stopPolling?.();
    this.#stopPolling = undefined;
    this.#cancelWrite?.();
    this.#cancelWrite = undefined;
  }

  setRuns(runs: RelayRun[]): void {
    const next = new Map<string, Set<string>>();
    const endpoints = new Set<string>();
    for (const run of runs) {
      if (run.batons.length < 2) continue;
      let ids = next.get(run.cwd);
      if (!ids) next.set(run.cwd, ids = new Set());
      for (const { threadId } of run.batons) {
        ids.add(threadId);
        endpoints.add(threadId);
      }
    }
    if (this.#initialized && next.size === 0 && this.#folders.size === 0) return;
    this.#initialized = true;
    const changed: string[] = [];
    for (const [cwd, ids] of next) {
      const previous = this.#folders.get(cwd);
      if (previous && previous.size === ids.size && [...ids].every((id) => previous.has(id))) next.set(cwd, previous);
      else changed.push(cwd);
    }
    this.#folders = next;
    this.#endpoints = endpoints;
    this.links.setPersistedRuns(runs);
    for (const id of this.#missing.keys()) if (!endpoints.has(id)) this.#missing.delete(id);
    for (const id of this.#lastRead.keys()) if (!endpoints.has(id)) this.#lastRead.delete(id);
    this.#queueRevision();
    this.#queueSnapshotWrite();
    for (const cwd of changed) void this.#scanFolder(cwd, next.get(cwd)!);
  }

  noteRead(view: ThreadResultView): void {
    if (!this.#stopPolling) return;
    if (this.#endpoints.has(view.threadId)) this.#lastRead.set(view.threadId, ++this.#observations);
    this.links.observeRead(view);
    this.#queueRevision();
    this.#queueSnapshotWrite();
  }

  noteMissing(threadId: string): void {
    if (!this.#stopPolling || !this.#endpoints.has(threadId)) return;
    this.#missing.set(threadId, ++this.#observations);
    this.#lastRead.delete(threadId);
    this.links.observeMissing(threadId);
    this.#queueRevision();
    this.#queueSnapshotWrite();
    this.#linksChanged(false);
  }

  #linksChanged(pass: boolean): void {
    try {
      this.options.onLinks?.(this.links, pass);
    } catch {
      this.options.log({ taskName: "linksHook" });
    }
  }

  async #refresh(): Promise<void> {
    for (const [cwd, ids] of this.#folders) {
      if (!this.#stopPolling) return;
      await this.#scanFolder(cwd, ids);
    }
    if (this.#stopPolling) this.#linksChanged(true);
  }

  async #scan(cwd: string, ids: Set<string>): Promise<void> {
    const { api, scheduler } = this.options;
    const host = this.options.connection();
    if (!this.#stopPolling || host.health !== "ok" || this.#folderScans.has(cwd)) return;
    const generation = host.host.hostGeneration;
    const stillCurrent = () => {
      const connection = this.options.connection();
      return this.#stopPolling !== undefined && this.#folders.get(cwd) === ids
        && connection.health === "ok" && connection.host.hostGeneration === generation;
    };
    this.#folderScans.add(cwd);
    try {
      let requestedAt: number | undefined;
      const rows = new Map<string, ListedThread>();
      let cursor: string | null = null;
      const seen = new Set<string>();
      do {
        const page = await scheduler.read(ReadPriority.Links, async () => {
          if (!stillCurrent()) return;
          const current = await api.getConnection();
          if (!stillCurrent() || current.health !== "ok" || current.host.hostGeneration !== generation) return;
          requestedAt ??= ++this.#observations;
          const result = await api.listFolderThreads(cwd, { limit: CATALOG_SWEEP_PAGE_SIZE, ...(cursor && { cursor }) });
          await api.getConnection();
          return result;
        });
        if (!page || !stillCurrent()) return;
        for (const row of page.threads) if (ids.has(row.threadId)) rows.set(row.threadId, row);
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) return;
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (requestedAt === undefined || [...ids].some((id) => (this.#missing.get(id) ?? 0) > requestedAt!)) return;
      const preserveMetadata = new Set([...ids].filter((id) => (this.#lastRead.get(id) ?? 0) > requestedAt!));
      this.links.observeFolderList(cwd, [...rows.values()], { preserveMetadata });
      this.#queueRevision();
      this.#queueSnapshotWrite();
      this.#linksChanged(false);
    } finally {
      this.#folderScans.delete(cwd);
    }
  }

  #queueSnapshotWrite(): void {
    if (!this.#stopPolling || !this.options.writeSnapshot || this.#writingSnapshot || this.#snapshotQueued
      || this.links.revision === this.#lastWriteRevision) return;
    this.#snapshotQueued = true;
    queueMicrotask(() => {
      this.#snapshotQueued = false;
      if (!this.#stopPolling || !this.options.writeSnapshot || this.#writingSnapshot
        || this.links.revision === this.#lastWriteRevision) return;
      void this.#persistSnapshot();
    });
  }

  async #persistSnapshot(): Promise<void> {
    const write = this.options.writeSnapshot;
    if (!write) return;
    const revision = this.links.revision;
    const snapshot = this.links.snapshot;
    this.#lastWriteRevision = revision;
    this.#writingSnapshot = true;
    try {
      await write(snapshot);
    } catch (error) {
      this.options.log({ taskName: "linksSnapshotWrite", errorCategory: errorCategoryOf(error) });
    } finally {
      this.#writingSnapshot = false;
      this.#queueSnapshotWrite();
    }
  }

  #queueRevision(delay = 0): void {
    if (!this.#stopPolling || this.#writing || this.#cancelWrite || this.links.revision === this.options.readRevision()) return;
    this.#cancelWrite = this.options.clock.setTimeout(() => {
      this.#cancelWrite = undefined;
      void this.#publish();
    }, delay);
  }

  async #publish(): Promise<void> {
    this.#writing = true;
    let retry = 0;
    try {
      await this.options.writeRevision(this.links.revision);
    } catch {
      this.options.log({ taskName: "linksRevision" });
      retry = LINKS_REVISION_RETRY_MS;
    } finally {
      this.#writing = false;
      this.#queueRevision(retry);
    }
  }
}
