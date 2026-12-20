import { describe, expect, it, vi } from "vitest";
import { HostHandoff } from "../../src/backend/host-handoff.js";
import { MAX_HANDOFF_BACKFILLS_PER_PASS, MAX_HANDOFF_LINK_TRIES } from "../../src/core/limits.js";
import type { Baton, RelayRun } from "../../src/core/model.js";
import type { HandoffChain, HandoffLinkRequest, HostConnection } from "../../src/core/ports.js";

// Work package R (design §11.6, I29): the unit under test is what the registry sends and when. How the link list decides
// what is present or withdrawn is covered by test/links/backend.test.ts, and the relay's wiring by
// test/integration/host-handoff.test.ts.
type Link = { target: string; source: string; createdAtMs: number };
const baton = (threadId: string): Baton => ({
  threadId, attemptN: null, harnessId: "codex", pool: "codex", watchedTurnId: `turn-${threadId}`, startedAt: 0,
});
function run(batons: Baton[], patch: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run", origin: { threadId: "origin", title: "Origin", harnessId: "codex", failedTurnId: "turn-origin" },
    cwd: "/workspace", cwdReal: "/workspace", cwdId: { dev: 1, ino: 1 },
    chain: { id: "chain", name: "Chain", whenExhausted: "wait", steps: [] },
    maxHops: 6, batons, attempts: [], cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
    state: "running", stateSince: 1_000, createdAt: 0, updatedAt: 0, ...patch,
  };
}
const link = (source: string, target: string, createdAtMs = 5): Link => ({ source, target, createdAtMs });
const unsupported = () => Object.assign(new Error("Synthetic unknown route"), { code: "ROUTE_UNSUPPORTED", status: 404 });
const outage = () => Object.assign(new Error("Synthetic outage"), { code: "HTTP_ERROR", status: 500 });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

function setup() {
  const state = { operational: true, connection: { health: "ok", host: { hostGeneration: "run-1", pid: 1, startedAt: "x" } } as HostConnection };
  let open = 0;
  let overlap = 0;
  const gate = { wait: undefined as Promise<void> | undefined };
  const linkHandoff = vi.fn(async (_request: HandoffLinkRequest): Promise<void> => {
    open++;
    overlap = Math.max(overlap, open);
    try { await gate.wait; } finally { open--; }
  });
  const unlinkHandoff = vi.fn(async (_target: string): Promise<void> => {});
  const readHandoffChain = vi.fn(async (threadId: string): Promise<HandoffChain> => ({ headThreadId: threadId, threads: [{ threadId }] }));
  const log = vi.fn();
  const registry = new HostHandoff({
    api: { linkHandoff, unlinkHandoff, readHandoffChain }, connection: () => state.connection, operational: () => state.operational, log,
  });
  const links = { present: [] as Link[], withdrawn: [] as Link[] };
  const view = {
    presentLinks: () => links.present,
    takeWithdrawn: () => links.withdrawn.splice(0),
  };
  const sent = () => linkHandoff.mock.calls.map(([{ sourceThreadId, targetThreadId }]) => `${sourceThreadId}>${targetThreadId}`);
  return { state, linkHandoff, unlinkHandoff, readHandoffChain, log, registry, links, view, sent, overlap: () => overlap, gate };
}

describe("I29 registering what a commit confirmed", () => {
  it("registers each baton a run gained, with the baton before it as source and the commit's time", async () => {
    const t = setup();
    t.registry.committed(
      [run([baton("origin")]), run([baton("a")], { id: "other" })],
      [run([baton("origin"), baton("first"), baton("second")], { stateSince: 7_000 }), run([baton("a")], { id: "other" })],
    );
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(2));
    expect(t.linkHandoff.mock.calls.map(([request]) => request)).toEqual([
      { sourceThreadId: "origin", targetThreadId: "first", createdAtMs: 7_000 },
      { sourceThreadId: "first", targetThreadId: "second", createdAtMs: 7_000 },
    ]);
  });

  it("registers nothing for a run that is new in the commit, for one that gained no baton, or while the backend is not operational", async () => {
    const t = setup();
    t.registry.committed([], [run([baton("origin"), baton("first")])]);
    t.registry.committed([run([baton("origin"), baton("first")])], [run([baton("origin"), baton("first")], { state: "done" })]);
    t.state.operational = false;
    t.registry.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await settle();
    expect(t.linkHandoff).not.toHaveBeenCalled();
  });

  it("skips ids the host could not have given, and a time that is not a time", async () => {
    const t = setup();
    t.registry.committed([run([baton("origin")])], [run([baton("origin"), baton("bad:id")])]);
    t.registry.committed([run([baton("origin")])], [run([baton("origin"), baton("fine")], { stateSince: -1 })]);
    await settle();
    expect(t.linkHandoff).not.toHaveBeenCalled();
  });

  it("registers nothing while no host is connected, and does not count that as a try", async () => {
    const t = setup();
    t.state.connection = { health: "hostUnreachable" };
    t.registry.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await settle();
    expect(t.linkHandoff).not.toHaveBeenCalled();
    t.state.connection = { health: "ok", host: { hostGeneration: "run-1", pid: 1, startedAt: "x" } };
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.sent()).toEqual(["origin>first"]));
  });
});

describe("I29 filling in what the host is missing, on the periodic pass only", () => {
  it(`sends at most ${MAX_HANDOFF_BACKFILLS_PER_PASS} a pass, newest first, and the rest on the next one`, async () => {
    const t = setup();
    t.links.present = Array.from({ length: 20 }, (_, index) => link(`s-${index}`, `t-${index}`, 100 - index));
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(MAX_HANDOFF_BACKFILLS_PER_PASS));
    expect(t.sent()).toEqual(Array.from({ length: MAX_HANDOFF_BACKFILLS_PER_PASS }, (_, index) => `s-${index}>t-${index}`));
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(20));
    expect(t.sent().slice(MAX_HANDOFF_BACKFILLS_PER_PASS)).toEqual(["s-16>t-16", "s-17>t-17", "s-18>t-18", "s-19>t-19"]);
  });

  it("does not back-fill between passes", async () => {
    const t = setup();
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, false);
    await settle();
    expect(t.linkHandoff).not.toHaveBeenCalled();
  });

  it("sends one request at a time, and leaves a link alone that a request is already on its way for", async () => {
    const t = setup();
    let release!: () => void;
    t.gate.wait = new Promise<void>((resolve) => { release = resolve; });
    t.links.present = [link("a", "one"), link("b", "two"), link("c", "three")];
    t.registry.reconcile(t.view, true);
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(1));
    release();
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(3));
    await settle();
    expect(t.overlap()).toBe(1);
    expect(t.sent()).toEqual(["a>one", "b>two", "c>three"]);
  });

  it(`stops after ${MAX_HANDOFF_LINK_TRIES} tries for a link in one host run, whatever the passes bring`, async () => {
    const t = setup();
    t.linkHandoff.mockRejectedValue(outage());
    t.registry.committed([run([baton("origin")])], [run([baton("origin"), baton("first")])]);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(1));
    t.links.present = [link("origin", "first")];
    for (let pass = 0; pass < 5; pass++) {
      t.registry.reconcile(t.view, true);
      await settle();
    }
    expect(t.linkHandoff).toHaveBeenCalledTimes(MAX_HANDOFF_LINK_TRIES);
    expect(t.log.mock.calls.filter(([entry]) => entry.taskName === "handoffLinkFailed")).toHaveLength(MAX_HANDOFF_LINK_TRIES);
  });

  it("leaves what the host accepted alone, and starts over with a new host run", async () => {
    const t = setup();
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(1));
    t.registry.reconcile(t.view, true);
    await settle();
    expect(t.linkHandoff).toHaveBeenCalledTimes(1);

    t.state.connection = { health: "ok", host: { hostGeneration: "run-2", pid: 2, startedAt: "y" } };
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(2));
  });
});

describe("I29 withdrawing what the link list withdrew", () => {
  it("withdraws a link it registered, once, and registers it again if it comes back", async () => {
    const t = setup();
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(1));

    t.links.present = [];
    t.links.withdrawn = [link("origin", "first")];
    t.registry.reconcile(t.view, false);
    await vi.waitFor(() => expect(t.unlinkHandoff.mock.calls).toEqual([["first"]]));
    t.registry.reconcile(t.view, false);
    await settle();
    expect(t.unlinkHandoff).toHaveBeenCalledTimes(1);

    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(2));
  });

  it("does not withdraw what it never registered, or what it registered with another source", async () => {
    const t = setup();
    t.links.withdrawn = [link("origin", "never-registered")];
    t.registry.reconcile(t.view, false);
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(1));
    t.links.withdrawn = [link("someone-else", "first")];
    t.registry.reconcile(t.view, false);
    await settle();
    expect(t.unlinkHandoff).not.toHaveBeenCalled();
  });

  it("keeps the record of a link whose withdrawal the host refused, and does not ask again", async () => {
    const t = setup();
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(1));
    t.unlinkHandoff.mockRejectedValue(Object.assign(new Error("Synthetic refusal"), { code: "FORBIDDEN", status: 400 }));
    t.links.withdrawn = [link("origin", "first")];
    t.registry.reconcile(t.view, false);
    await vi.waitFor(() => expect(t.log.mock.calls.map(([entry]) => entry.taskName)).toContain("handoffUnlinkFailed"));
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await settle();
    expect(t.linkHandoff).toHaveBeenCalledTimes(1);
    expect(t.unlinkHandoff).toHaveBeenCalledTimes(1);
  });
});

describe("I29 a host that does not have the routes", () => {
  it("is asked about the link routes once, however many links wait, with one line in the log, until it is another host run", async () => {
    const t = setup();
    t.linkHandoff.mockRejectedValue(unsupported());
    t.links.present = [link("a", "one"), link("b", "two"), link("c", "three")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.log.mock.calls.map(([entry]) => entry.taskName)).toContain("handoffLinkUnsupported"));
    t.registry.reconcile(t.view, true);
    await settle();
    expect(t.linkHandoff).toHaveBeenCalledTimes(1);
    expect(t.log.mock.calls.filter(([entry]) => entry.taskName === "handoffLinkUnsupported")).toHaveLength(1);
    // Withdrawals are dropped too: nothing was registered, and the host would not know the route.
    t.links.withdrawn = [link("a", "one")];
    t.registry.reconcile(t.view, false);
    await settle();
    expect(t.unlinkHandoff).not.toHaveBeenCalled();
    expect(t.links.withdrawn).toEqual([]);

    t.linkHandoff.mockResolvedValue(undefined);
    t.state.connection = { health: "ok", host: { hostGeneration: "run-2", pid: 2, startedAt: "y" } };
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(4));
  });

  it("remembers the chain route apart from the link routes, in both directions", async () => {
    const t = setup();
    t.readHandoffChain.mockRejectedValue(unsupported());
    await expect(t.registry.readChain("origin")).resolves.toBeUndefined();
    await expect(t.registry.readChain("origin")).resolves.toBeUndefined();
    expect(t.readHandoffChain).toHaveBeenCalledTimes(1);
    expect(t.log.mock.calls.filter(([entry]) => entry.taskName === "handoffChainUnsupported")).toHaveLength(1);
    // The link routes are still tried.
    t.links.present = [link("origin", "first")];
    t.registry.reconcile(t.view, true);
    await vi.waitFor(() => expect(t.linkHandoff).toHaveBeenCalledTimes(1));

    const other = setup();
    other.linkHandoff.mockRejectedValue(unsupported());
    other.links.present = [link("origin", "first")];
    other.registry.reconcile(other.view, true);
    await vi.waitFor(() => expect(other.log).toHaveBeenCalled());
    await expect(other.registry.readChain("origin")).resolves.toEqual({ headThreadId: "origin", threads: [{ threadId: "origin" }] });
  });

  it("throws a failure to read the chain, so that the caller does not go on as if it knew, and asks again next time", async () => {
    const t = setup();
    t.readHandoffChain.mockRejectedValueOnce(outage());
    await expect(t.registry.readChain("origin")).rejects.toMatchObject({ code: "HTTP_ERROR" });
    await expect(t.registry.readChain("origin")).resolves.toEqual({ headThreadId: "origin", threads: [{ threadId: "origin" }] });
    expect(t.readHandoffChain).toHaveBeenCalledTimes(2);
  });

  it("logs only the task name, the kind of failure and eight characters of the id for a failed registration", async () => {
    const t = setup();
    t.linkHandoff.mockRejectedValue(Object.assign(new Error("Synthetic private detail chc_synthetic-token"), { code: "HTTP_ERROR", status: 500 }));
    t.registry.committed([run([baton("origin")])], [run([baton("origin"), baton("0123456789abcdef")])]);
    await vi.waitFor(() => expect(t.log).toHaveBeenCalledTimes(1));
    expect(t.log).toHaveBeenCalledWith({ taskName: "handoffLinkFailed", errorCategory: "HTTP_ERROR", threadPrefix: "01234567" });
    expect(JSON.stringify(t.log.mock.calls)).not.toContain("private detail");
  });
});
