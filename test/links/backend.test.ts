import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LinkService } from "../../src/backend/link-service.js";
import { ThreadLinks } from "../../src/backend/links.js";
import { Scheduler } from "../../src/backend/scheduler.js";
import type { RelayThreadLinksV1 } from "../../src/core/links.js";
import { MAX_RPC_RETURN_BYTES, MAX_THREAD_LINKS } from "../../src/core/limits.js";
import type { Baton, RelayRun } from "../../src/core/model.js";
import type { Clock } from "../../src/core/ports.js";

const cwd = "/workspace/example";
type ListRow = Parameters<ThreadLinks["observeFolderList"]>[1][number];
type ThreadRead = Parameters<ThreadLinks["observeRead"]>[0];

function baton(threadId: string, startedAt: number, attemptN: number | null): Baton {
  return { threadId, startedAt, attemptN, harnessId: "stored-harness", pool: "test-pool", watchedTurnId: "turn" };
}

function run(source: string, target: string, startedAt: number): RelayRun {
  return {
    id: "test-run",
    origin: { threadId: source, title: "private run title", harnessId: "stored-harness", failedTurnId: "turn" },
    cwd, cwdReal: cwd, cwdId: { dev: 1, ino: 2 },
    chain: { id: "default", name: "", steps: [], whenExhausted: "wait" }, maxHops: 6,
    batons: [baton(source, 0, null), baton(target, startedAt, 1)], attempts: [], cycle: 0,
    usedSteps: [], deadSteps: [], sendRevoked: false, hold: false, state: "done",
    stateSince: startedAt, createdAt: 0, updatedAt: startedAt,
  };
}

function row(threadId: string, fields: Partial<ListRow> = {}): ListRow {
  return { threadId, harnessId: "test-harness", status: "completed", ...fields };
}

function read(threadId: string, fields: Partial<ThreadRead> = {}): ThreadRead {
  return { threadId, harnessId: "test-harness", status: "completed", turn: null, pendingQuestions: [], ...fields };
}

const makeLinks = () => new ThreadLinks((title) => title);

describe("relay link calculation", () => {
  it("publishes only adjacent confirmed batons from durable runs with both folder memberships", () => {
    const links = makeLinks();
    const persisted = run("origin", "successor", 40);
    persisted.attempts = [
      {
        n: 2, stepId: "step", harnessId: "test-harness", pool: "test-pool", poolVersionSeen: 1,
        packageHash: "hash", requestId: "request", hostGeneration: "generation",
        outcome: "emptySession", threadId: "empty-session",
      },
      {
        n: 3, stepId: "step", harnessId: "test-harness", pool: "test-pool", poolVersionSeen: 1,
        packageHash: "hash", requestId: "request", hostGeneration: "generation",
        outcome: "accepted", threadId: "unconfirmed-attempt",
      },
    ];
    links.observeFolderList(cwd, [row("origin"), row("successor")]);
    expect(links.snapshot.links).toEqual([]);
    links.setPersistedRuns([persisted]);
    persisted.batons.push(baton("pending-state-write", 80, 4));
    links.observeFolderList(cwd, [row("origin"), row("pending-state-write"), row("empty-session"), row("unconfirmed-attempt")]);
    expect(links.snapshot.links).toEqual([]);

    links.observeFolderList(cwd, [row("origin"), row("successor"), row("pending-state-write"), row("empty-session"), row("unconfirmed-attempt")]);
    expect(links.snapshot.links).toEqual([{ target: "successor", source: "origin", createdAtMs: 40 }]);
    expect(Object.keys(links.snapshot.endpoints)).toEqual(["origin", "successor"]);

    persisted.batons.push({ ...baton("no-first-turn", 90, 5), watchedTurnId: "" });
    persisted.batons.push(baton("unrelated-after-empty", 100, 6));
    links.setPersistedRuns([persisted]);
    links.observeFolderList(cwd, persisted.batons.map(({ threadId }) => row(threadId)));
    expect(links.snapshot.links).toEqual([
      { target: "pending-state-write", source: "successor", createdAtMs: 80 },
      { target: "successor", source: "origin", createdAtMs: 40 },
    ]);
  });

  it("requires two complete misses in the same exact folder and restores on a positive list", () => {
    const links = makeLinks();
    const persisted = run("origin", "next", 40);
    links.setPersistedRuns([persisted]);
    links.observeFolderList(cwd, [row("origin"), row("next")]);
    const published = links.snapshot;

    links.observeFolderList(`${cwd}/`, []);
    links.observeFolderList(`${cwd}/`, []);
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.snapshot).toBe(published);

    links.observeFolderList(cwd, [row("origin"), row("next")]);
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.snapshot).toBe(published);
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.snapshot).toMatchObject({ links: [], endpoints: {} });
    expect(Object.keys(links.snapshot.endpoints)).toHaveLength(0);
    expect(persisted.batons).toHaveLength(2);

    links.observeFolderList(cwd, [row("origin"), row("next")]);
    expect(links.snapshot).toEqual(published);
  });

  it("withdraws immediately on definitive absence and does not restore on a successful point read", () => {
    const links = makeLinks();
    const other = `${cwd}/other`;
    links.setPersistedRuns([run("origin", "next", 40), { ...run("next", "later", 50), cwd: other }]);
    links.observeFolderList(cwd, [row("origin"), row("next")]);
    links.observeFolderList(other, [row("next"), row("later")]);
    expect(links.snapshot.links).toHaveLength(2);
    links.observeMissing("next");
    expect(links.snapshot.links).toEqual([]);
    expect(Object.keys(links.snapshot.endpoints)).toHaveLength(0);
    links.observeRead(read("next", { title: "point read" }));
    expect(links.snapshot.links).toEqual([]);
    links.observeFolderList(other, [row("next"), row("later")]);
    expect(links.snapshot.links.map(({ target }) => target)).toEqual(["later"]);
  });

  it("deduplicates targets by newer time and smaller source, then sorts by time and smaller target", () => {
    const links = makeLinks();
    links.setPersistedRuns([
      run("z", "one", 40), run("b", "two", 80), run("b", "one", 80), run("a", "one", 80),
      run("0", "one", 60), run("b", "old", 5),
    ]);
    links.observeFolderList(cwd, ["a", "b", "z", "0", "two", "one", "old"].map((id) => row(id)));
    expect(links.snapshot.links).toEqual([
      { target: "one", source: "a", createdAtMs: 80 },
      { target: "two", source: "b", createdAtMs: 80 },
      { target: "old", source: "b", createdAtMs: 5 },
    ]);
    expect(Object.keys(links.snapshot.endpoints)).toEqual(["a", "b", "old", "one", "two"]);
  });

  it("keeps only the newest 256 links when the byte budget allows them", () => {
    const links = makeLinks();
    const runs = Array.from({ length: 270 }, (_, index) => run(`from-${index}`, `to-${index}`, index));
    links.setPersistedRuns(runs);
    links.observeFolderList(cwd, runs.flatMap(({ batons }) => batons.map(({ threadId }) => row(threadId))));
    expect(links.snapshot.links).toHaveLength(MAX_THREAD_LINKS);
    expect(links.snapshot.links[0]?.createdAtMs).toBe(269);
    expect(links.snapshot.links.at(-1)?.createdAtMs).toBe(14);
    expect(Object.keys(links.snapshot.endpoints)).toHaveLength(2 * MAX_THREAD_LINKS);
    expect(links.snapshot.endpoints["to-13"]).toBeUndefined();
  });

  it("trims only the oldest links until the UTF-8 RPC JSON fits 1 MiB and prunes their endpoints", () => {
    const links = makeLinks();
    const payload = { harnessId: "\ud800".repeat(128), title: "\ud800".repeat(146) + "岩性".repeat(7) };
    const runs = Array.from({ length: MAX_THREAD_LINKS }, (_, index) =>
      run(`source-${index}`.padEnd(256, "\\"), `target-${index}`.padEnd(256, '"'), index));
    links.setPersistedRuns(runs);
    links.observeFolderList(cwd, runs.flatMap(({ batons }) => batons.map(({ threadId }) => row(threadId, payload))));

    const snapshot = links.snapshot;
    expect(snapshot.links.length).toBeGreaterThan(0);
    expect(snapshot.links.length).toBeLessThan(MAX_THREAD_LINKS);
    expect(Buffer.byteLength(JSON.stringify({ ok: snapshot }), "utf8")).toBeLessThanOrEqual(MAX_RPC_RETURN_BYTES);
    expect(snapshot.links.map(({ createdAtMs }) => createdAtMs)).toEqual(
      Array.from({ length: snapshot.links.length }, (_, index) => MAX_THREAD_LINKS - 1 - index),
    );
    expect(Object.keys(snapshot.endpoints)).toHaveLength(2 * snapshot.links.length);
    const { batons: [source, target] } = runs[MAX_THREAD_LINKS - 1 - snapshot.links.length]!;
    const extended: RelayThreadLinksV1 = {
      ...snapshot,
      links: [...snapshot.links, { target: target!.threadId, source: source!.threadId, createdAtMs: target!.startedAt }],
      endpoints: {
        ...snapshot.endpoints,
        [source!.threadId]: { status: "idle", ...payload },
        [target!.threadId]: { status: "idle", ...payload },
      },
    };
    expect(Buffer.byteLength(JSON.stringify({ ok: extended }), "utf8")).toBeGreaterThan(MAX_RPC_RETURN_BYTES);
  });

  it("uses observed metadata only, redacts before truncating, and converts ISO time to milliseconds", () => {
    const links = new ThreadLinks((title) => title.replace("host-token=synthetic-value", "[redacted]"));
    links.setPersistedRuns([run("source", "target", 40)]);
    links.observeFolderList(cwd, [
      row("source", { title: "host-token=synthetic-value" + "文".repeat(170), updatedAt: "2026-03-10T11:12:13.456+08:00" }),
      row("target", { harnessId: "x".repeat(129), status: "creating", updatedAt: "not an ISO date" }),
    ]);
    expect(links.snapshot.endpoints).toEqual({
      source: { status: "idle", harnessId: "test-harness", title: "[redacted]" + "文".repeat(150), updatedAtMs: Date.UTC(2026, 2, 10, 3, 12, 13, 456) },
      target: { status: "unknown" },
    });
    expect(JSON.stringify(links.snapshot)).not.toMatch(/synthetic-value|workspace|private run title|stored-harness/);
    links.observeRead(read("target", { title: "host-token=synthetic-value" }));
    expect(links.snapshot.endpoints.target?.title).toBe("[redacted]");
  });

  it("maps running and idle and displays waiting for a pending question on the current running turn", () => {
    const links = makeLinks();
    links.setPersistedRuns([run("origin", "next", 40)]);
    links.observeFolderList(cwd, [row("origin"), row("next", { status: "running" })]);
    expect(links.snapshot.endpoints.next?.status).toBe("running");
    const turn = { turnId: "current", status: "running" } as const;
    links.observeRead(read("next", {
      status: "running", turn,
      pendingQuestions: [
        { kind: "requestUserInput", turnId: "previous" },
        { kind: "requestUserInputAsync", turnId: "previous" },
      ],
    }));
    expect(links.snapshot.endpoints.next?.status).toBe("running");
    const pendingQuestions = [{ kind: "requestUserInput", turnId: "current" }] as const;
    links.observeRead(read("next", { status: "running", turn, pendingQuestions }));
    expect(links.snapshot.endpoints.next?.status).toBe("waiting");
    links.observeRead(read("next", { status: "running", turn }));
    expect(links.snapshot.endpoints.next?.status).toBe("running");
    links.observeRead(read("next", {
      status: "running", turn, pendingQuestions: [{ kind: "requestUserInputAsync", turnId: "current" }],
    }));
    expect(links.snapshot.endpoints.next?.status).toBe("waiting");
    links.observeRead(read("next", { turn: { ...turn, status: "completed" }, pendingQuestions }));
    expect(links.snapshot.endpoints.next?.status).toBe("idle");
  });

  it("hashes normalized content independently of run and folder-list order or repeated observations", () => {
    const links = makeLinks();
    const emptyRevision = links.revision;
    const runs = [run("z", "y", 40), run("__proto__", "constructor", 70)];
    const rows = [row("z"), row("y"), row("__proto__"), row("constructor")];
    links.setPersistedRuns(runs);
    links.observeFolderList(cwd, rows);
    const revision = links.revision;
    expect(revision).toBe(createHash("sha256").update(JSON.stringify(links.snapshot)).digest("hex"));
    expect(Object.hasOwn(links.snapshot.endpoints, "__proto__")).toBe(true);
    expect(revision).not.toBe(emptyRevision);
    links.setPersistedRuns([...runs].reverse());
    links.observeFolderList(cwd, [...rows].reverse());
    expect(links.revision).toBe(revision);
    links.observeRead(read("y", { title: "another title" }));
    expect(links.revision).not.toBe(revision);
    links.setPersistedRuns([]);
    expect(links.revision).toBe(emptyRevision);
  });
});

// §11.6: the links the host registration follows. Present = both ends confirmed in a folder list; withdrawn = they were
// present and an end has since been absent (two complete lists, or a definitive "not found").
describe("links the host registration follows", () => {
  it("lists every link whose ends are both confirmed, newest first, beyond the 256 the page event carries", () => {
    const links = makeLinks();
    const runs = Array.from({ length: 270 }, (_, index) => run(`from-${index}`, `to-${index}`, index));
    links.setPersistedRuns(runs);
    expect(links.presentLinks()).toEqual([]);
    links.observeFolderList(cwd, runs.flatMap(({ batons }) => batons.map(({ threadId }) => row(threadId))));
    const present = links.presentLinks();
    expect(present).toHaveLength(270);
    expect(present[0]).toEqual({ target: "to-269", source: "from-269", createdAtMs: 269 });
    expect(present.at(-1)).toEqual({ target: "to-0", source: "from-0", createdAtMs: 0 });
    expect(links.snapshot.links).toHaveLength(MAX_THREAD_LINKS);
  });

  it("reports a link as withdrawn once, after two complete lists without an end, and lists it again when it returns", () => {
    const links = makeLinks();
    links.setPersistedRuns([run("origin", "next", 40)]);
    // Never confirmed: absent from the lists, but nothing was published, so there is nothing to withdraw.
    links.observeFolderList(cwd, [row("origin")]);
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.takeWithdrawn()).toEqual([]);

    links.observeFolderList(cwd, [row("origin"), row("next")]);
    expect(links.presentLinks()).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.takeWithdrawn()).toEqual([]);
    expect(links.presentLinks()).toHaveLength(1);
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.takeWithdrawn()).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);
    expect(links.takeWithdrawn()).toEqual([]);
    expect(links.presentLinks()).toEqual([]);

    links.observeFolderList(cwd, [row("origin"), row("next")]);
    expect(links.presentLinks()).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);
    expect(links.takeWithdrawn()).toEqual([]);
  });

  it("reports a definitive absence at once, and drops it again when the end is listed before anyone took the report", () => {
    const links = makeLinks();
    links.setPersistedRuns([run("origin", "next", 40)]);
    links.observeFolderList(cwd, [row("origin"), row("next")]);
    links.observeMissing("next");
    expect(links.presentLinks()).toEqual([]);
    expect(links.takeWithdrawn()).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);

    links.observeFolderList(cwd, [row("origin"), row("next")]);
    links.observeMissing("next");
    links.observeFolderList(cwd, [row("origin"), row("next")]);
    expect(links.presentLinks()).toHaveLength(1);
    expect(links.takeWithdrawn()).toEqual([]);
  });

  it("does not report a link as withdrawn when its run is forgotten: nothing was absent", () => {
    const links = makeLinks();
    links.setPersistedRuns([run("origin", "next", 40)]);
    links.observeFolderList(cwd, [row("origin"), row("next")]);
    links.setPersistedRuns([]);
    expect(links.presentLinks()).toEqual([]);
    expect(links.takeWithdrawn()).toEqual([]);
  });
});

// W26: links survive restarts via a persisted snapshot, and newly confirmed batons publish before the folder list runs.
describe("W26 restart restoration and immediate baton publication", () => {
  const savedSnapshot = (
    edges: RelayThreadLinksV1["links"],
    endpoints: RelayThreadLinksV1["endpoints"],
  ): RelayThreadLinksV1 => ({
    version: 1, provider: "relay-baton", kind: "handoff", links: edges, endpoints,
  });

  it("restores links still produced by persisted runs before any folder list, preserving metadata with unknown status", () => {
    const links = makeLinks();
    const saved = savedSnapshot(
      [{ target: "next", source: "origin", createdAtMs: 40 }],
      {
        origin: { status: "idle", harnessId: "codex", title: "Original work", updatedAtMs: 10 },
        next: { status: "running", harnessId: "claude-code", title: "Relay 1 · Original work", updatedAtMs: 40 },
      },
    );
    links.restoreSnapshot(saved);
    links.setPersistedRuns([run("origin", "next", 40)]);

    expect(links.snapshot.links).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);
    expect(links.snapshot.endpoints).toEqual({
      origin: { status: "unknown", harnessId: "codex", title: "Original work", updatedAtMs: 10 },
      next: { status: "unknown", harnessId: "claude-code", title: "Relay 1 · Original work", updatedAtMs: 40 },
    });
    expect(links.presentLinks()).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);
  });

  it("drops restored links whose runs no longer generate them while keeping valid ones", () => {
    const links = makeLinks();
    const saved = savedSnapshot(
      [
        { target: "next", source: "origin", createdAtMs: 40 },
        { target: "stale-target", source: "stale-source", createdAtMs: 50 },
      ],
      {
        origin: { status: "idle", harnessId: "codex", title: "Active" },
        next: { status: "running", harnessId: "claude-code", title: "Relay 1 · Active" },
        "stale-source": { status: "idle", harnessId: "codex", title: "Gone" },
        "stale-target": { status: "idle", harnessId: "pi", title: "Relay 1 · Gone" },
      },
    );
    links.restoreSnapshot(saved);
    links.setPersistedRuns([run("origin", "next", 40)]);

    expect(links.snapshot.links).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);
    expect(Object.keys(links.snapshot.endpoints)).toEqual(["next", "origin"]);
  });

  it("withdraws a restored link after two complete folder lists miss an end, or immediately on missing", () => {
    const links = makeLinks();
    const saved = savedSnapshot(
      [{ target: "next", source: "origin", createdAtMs: 40 }],
      {
        origin: { status: "idle", harnessId: "codex", title: "Origin" },
        next: { status: "idle", harnessId: "claude-code", title: "Relay 1 · Origin" },
      },
    );
    links.restoreSnapshot(saved);
    links.setPersistedRuns([run("origin", "next", 40)]);
    expect(links.snapshot.links).toHaveLength(1);

    // One miss keeps the link; a second complete miss withdraws it.
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.snapshot.links).toHaveLength(1);
    links.observeFolderList(cwd, [row("origin")]);
    expect(links.snapshot.links).toEqual([]);
    expect(links.takeWithdrawn()).toEqual([{ target: "next", source: "origin", createdAtMs: 40 }]);
  });

  it("publishes a baton confirmed after startup immediately with its harnessId and redacted relay title, while startup runs without a snapshot still wait for a folder list", () => {
    const links = new ThreadLinks((title) => title.replace("custom-secret", "[redacted]"), () => "zh");
    const startupRun = run("old-origin", "old-next", 10);
    links.setPersistedRuns([startupRun]);
    // Startup run absent from links.json still waits for a folder list.
    expect(links.snapshot.links).toEqual([]);

    // Runtime write adds a newly confirmed baton with secrets in the origin title.
    const liveRun: RelayRun = {
      ...run("live-origin", "live-next", 40),
      id: "live-run",
      origin: { threadId: "live-origin", title: "Task host-token=secret custom-secret", harnessId: "codex", failedTurnId: "turn" },
      batons: [
        { ...baton("live-origin", 0, null), harnessId: "codex" },
        { ...baton("live-next", 40, 1), harnessId: "claude-code" },
      ],
    };
    links.setPersistedRuns([startupRun, liveRun]);

    expect(links.snapshot.links).toEqual([{ target: "live-next", source: "live-origin", createdAtMs: 40 }]);
    expect(links.snapshot.endpoints["live-next"]).toEqual({
      status: "unknown",
      harnessId: "claude-code",
      title: "接力 1 · Task host-token=*** [redacted]",
    });
    expect(links.snapshot.endpoints["live-origin"]).toEqual({
      status: "unknown",
      harnessId: "codex",
      title: "Task host-token=*** [redacted]",
    });
    expect(links.snapshot.endpoints["old-next"]).toBeUndefined();

    // A second hop keeps the already-known previous baton metadata and titles the new baton as Relay/接力 2.
    links.observeRead(read("live-next", { status: "running", harnessId: "claude-code", title: "Observed baton 1" }));
    const secondHop: RelayRun = {
      ...liveRun,
      batons: [...liveRun.batons, { ...baton("live-third", 80, 2), harnessId: "pi" }],
    };
    links.setPersistedRuns([startupRun, secondHop]);
    expect(links.snapshot.links).toEqual([
      { target: "live-third", source: "live-next", createdAtMs: 80 },
      { target: "live-next", source: "live-origin", createdAtMs: 40 },
    ]);
    expect(links.snapshot.endpoints["live-next"]).toMatchObject({ status: "running", harnessId: "claude-code", title: "Observed baton 1" });
    expect(links.snapshot.endpoints["live-third"]).toEqual({
      status: "unknown",
      harnessId: "pi",
      title: "接力 2 · Task host-token=*** [redacted]",
    });
  });

  it("names each new session in the language of the time it is confirmed (W28)", () => {
    let language: "zh" | "en" = "zh";
    const links = new ThreadLinks((title) => title, () => language);
    links.setPersistedRuns([]);
    links.setPersistedRuns([run("first-origin", "first-next", 10)]);
    language = "en";
    links.setPersistedRuns([run("first-origin", "first-next", 10), { ...run("second-origin", "second-next", 20), id: "second-run" }]);
    expect(links.snapshot.endpoints["first-next"]?.title).toBe("接力 1 · private run title");
    expect(links.snapshot.endpoints["second-next"]?.title).toBe("Relay 1 · private run title");
  });

  it("persists snapshots on revision change, logs write failure once without retrying, and writes again on the next change", async () => {
    const timers: { at: number; task: () => void }[] = [];
    let now = 0;
    const clock: Clock = {
      now: () => now,
      setTimeout(task, delay) {
        const entry = { at: now + Math.max(0, delay), task };
        timers.push(entry);
        return () => {
          const idx = timers.indexOf(entry);
          if (idx >= 0) timers.splice(idx, 1);
        };
      },
    };
    const logged: Record<string, unknown>[] = [];
    const written: RelayThreadLinksV1[] = [];
    let failNext = true;
    const writeSnapshot = vi.fn(async (snapshot: RelayThreadLinksV1) => {
      if (failNext) {
        failNext = false;
        throw Object.assign(new Error("Synthetic disk full for secret-thread-id"), { code: "ENOSPC" });
      }
      written.push(structuredClone(snapshot));
    });
    const service = new LinkService({
      clock,
      api: {
        getConnection: async () => ({ health: "noCredentials" }),
        listFolderThreads: async () => ({ threads: [], nextCursor: null }),
      },
      scheduler: new Scheduler(clock),
      connection: () => ({ health: "noCredentials" }),
      readRevision: () => "",
      writeRevision: async () => {},
      log: (entry) => logged.push(entry as Record<string, unknown>),
      writeSnapshot,
    });
    service.setRuns([]);
    service.start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writeSnapshot).not.toHaveBeenCalled();

    // First snapshot change fails to write: logs error category only, no thread IDs, no timer retry.
    const liveRun: RelayRun = {
      ...run("secret-origin-id", "secret-target-id", 40),
      origin: { threadId: "secret-origin-id", title: "Title", harnessId: "codex", failedTurnId: "turn" },
      batons: [
        { ...baton("secret-origin-id", 0, null), harnessId: "codex" },
        { ...baton("secret-target-id", 40, 1), harnessId: "claude-code" },
      ],
    };
    service.setRuns([liveRun]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writeSnapshot).toHaveBeenCalledTimes(1);
    expect(logged).toEqual([{ taskName: "linksSnapshotWrite", errorCategory: "ENOSPC" }]);
    expect(JSON.stringify(logged)).not.toMatch(/secret-origin-id|secret-target-id/);

    // Repeating an identical read or advancing without a revision change does not retry the failed write.
    service.setRuns([liveRun]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writeSnapshot).toHaveBeenCalledTimes(1);

    // Next snapshot change writes the updated snapshot cleanly.
    service.noteRead({
      threadId: "secret-target-id", harnessId: "claude-code", title: "Updated", status: "running",
      turn: { turnId: "turn", status: "running" }, progress: [], result: { availability: "pending" }, pendingQuestions: [],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writeSnapshot).toHaveBeenCalledTimes(2);
    expect(written).toEqual([service.links.snapshot]);
    service.stop();
  });

  it("fills missing origin title (redacted and truncated to 160 code units) and harnessId from run.origin on immediate hop-1 publication without overwriting already-known metadata", () => {
    const links = new ThreadLinks((title) => title.replace("custom-secret", "[redacted]"), () => "en");
    links.setPersistedRuns([]);

    // Hop 1 with unseen origin: title is redacted and truncated to 160 code units, harnessId is copied, status is unknown.
    const longOriginRun: RelayRun = {
      ...run("origin-long", "baton-1", 40),
      id: "run-long",
      origin: {
        threadId: "origin-long",
        title: "custom-secret " + "文".repeat(170),
        harnessId: "codex",
        failedTurnId: "turn",
      },
      batons: [
        { ...baton("origin-long", 0, null), harnessId: "codex" },
        { ...baton("baton-1", 40, 1), harnessId: "claude-code" },
      ],
    };
    // Origin with oversized harnessId (> 128 code units) omits harnessId while still keeping redacted title.
    const badHarnessRun: RelayRun = {
      ...run("origin-bad-harness", "baton-bad", 45),
      id: "run-bad-harness",
      origin: {
        threadId: "origin-bad-harness",
        title: "Origin title",
        harnessId: "h".repeat(129),
        failedTurnId: "turn",
      },
      batons: [
        { ...baton("origin-bad-harness", 0, null), harnessId: "h".repeat(129) },
        { ...baton("baton-bad", 45, 1), harnessId: "pi" },
      ],
    };
    links.setPersistedRuns([longOriginRun, badHarnessRun]);

    expect(links.snapshot.endpoints["origin-long"]).toEqual({
      status: "unknown",
      harnessId: "codex",
      title: "[redacted] " + "文".repeat(149),
    });
    expect(links.snapshot.endpoints["origin-bad-harness"]).toEqual({
      status: "unknown",
      title: "Origin title",
    });

    // When backend already knows origin's title and harnessId, a new hop-1 relay from that same origin does not overwrite them.
    links.observeRead(read("origin-long", { status: "completed", harnessId: "observed-harness", title: "Observed origin title" }));
    const secondRunFromSameOrigin: RelayRun = {
      ...longOriginRun,
      id: "run-second-from-same-origin",
      origin: {
        threadId: "origin-long",
        title: "Stale run origin title",
        harnessId: "stale-harness",
        failedTurnId: "turn-2",
      },
      batons: [
        { ...baton("origin-long", 0, null), harnessId: "stale-harness" },
        { ...baton("baton-2", 60, 1), harnessId: "pi" },
      ],
    };
    links.setPersistedRuns([longOriginRun, badHarnessRun, secondRunFromSameOrigin]);
    expect(links.snapshot.endpoints["origin-long"]).toEqual({
      status: "idle",
      harnessId: "observed-harness",
      title: "Observed origin title",
    });

    // A non-origin previous baton (attemptN !== null) does not take run.origin metadata.
    const nonOriginPrevRun: RelayRun = {
      ...run("not-origin", "baton-after", 70),
      id: "run-non-origin",
      origin: {
        threadId: "real-origin",
        title: "Should not copy",
        harnessId: "codex",
        failedTurnId: "turn",
      },
      batons: [
        { ...baton("not-origin", 10, 1), harnessId: "codex" },
        { ...baton("baton-after", 70, 2), harnessId: "pi" },
      ],
    };
    links.setPersistedRuns([longOriginRun, badHarnessRun, secondRunFromSameOrigin, nonOriginPrevRun]);
    expect(links.snapshot.endpoints["not-origin"]).toEqual({ status: "unknown" });
  });

  it("writes threadLinksRevision without waiting when writeSnapshot never resolves", async () => {
    const timers: { at: number; task: () => void }[] = [];
    const clock: Clock = {
      now: () => 0,
      setTimeout(task, delay) {
        const entry = { at: Math.max(0, delay), task };
        timers.push(entry);
        return () => {
          const idx = timers.indexOf(entry);
          if (idx >= 0) timers.splice(idx, 1);
        };
      },
    };
    const flushTimers = () => {
      for (const entry of timers.splice(0)) entry.task();
    };
    let persistedRevision = "";
    const writeRevision = vi.fn(async (revision: string) => { persistedRevision = revision; });
    const writeSnapshot = vi.fn(() => new Promise<void>(() => {}));
    const service = new LinkService({
      clock,
      api: {
        getConnection: async () => ({ health: "noCredentials" }),
        listFolderThreads: async () => ({ threads: [], nextCursor: null }),
      },
      scheduler: new Scheduler(clock),
      connection: () => ({ health: "noCredentials" }),
      readRevision: () => persistedRevision,
      writeRevision,
      log: () => {},
      writeSnapshot,
    });
    service.setRuns([]);
    service.start();
    flushTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writeRevision).toHaveBeenCalledTimes(1);

    const liveRun: RelayRun = {
      ...run("origin-stalled", "target-stalled", 40),
      origin: { threadId: "origin-stalled", title: "Title", harnessId: "codex", failedTurnId: "turn" },
      batons: [
        { ...baton("origin-stalled", 0, null), harnessId: "codex" },
        { ...baton("target-stalled", 40, 1), harnessId: "claude-code" },
      ],
    };
    service.setRuns([liveRun]);
    flushTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(writeSnapshot).toHaveBeenCalledTimes(1);
    expect(writeRevision).toHaveBeenCalledTimes(2);
    expect(persistedRevision).toBe(service.links.revision);
    service.stop();
  });
});
