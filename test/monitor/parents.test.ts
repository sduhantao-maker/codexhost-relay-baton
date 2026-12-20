import { describe, expect, it, vi } from "vitest";
import type { ThreadListPage, ThreadListQuery } from "../../src/core/ports.js";
import { ParentTracker } from "../../src/backend/parents.js";

function page(ids: string[] = [], nextCursor: string | null = null): ThreadListPage {
  return {
    threads: ids.map((threadId) => ({ threadId, harnessId: "test", deepLink: "", status: "completed" })),
    nextCursor,
  };
}

describe("ParentTracker", () => {
  it("follows all child pages and recursively indexes descendants once", async () => {
    const tracker = new ParentTracker();
    const list = vi.fn(async (parentId: string, query: ThreadListQuery) => {
      if (parentId === "root") return query.cursor ? page(["second"]) : page(["root", "first"], "more");
      return parentId === "first" ? page(["grandchild", "grandchild"]) : page();
    });

    expect(tracker.topLevel("root")).toBe("unknown");
    expect(await tracker.sweep(["root", "first", "root"], list)).toBe(true);
    expect(list.mock.calls).toEqual([
      ["root", { limit: 100 }],
      ["root", { limit: 100, cursor: "more" }],
      ["first", { limit: 100 }],
      ["second", { limit: 100 }],
      ["grandchild", { limit: 100 }],
    ]);
    expect(tracker.topLevel("root")).toBe(true);
    expect(tracker.topLevel("first")).toBe(false);
    expect(tracker.parentOf("second")).toBe("root");
    expect(tracker.parentOf("grandchild")).toBe("first");
  });

  it("caps one sweep at 1000 parents and resumes unvisited descendants", async () => {
    const tracker = new ParentTracker();
    const ids = Array.from({ length: 1_001 }, (_, index) => `fake-${index}`);
    const list = vi.fn(async (parentId: string) => parentId === "fake-0" ? page(["child"]) : page());

    expect(await tracker.sweep(ids, list)).toBe(false);
    expect(list).toHaveBeenCalledTimes(1_000);
    expect(tracker.topLevel("fake-0")).toBe("unknown");
    expect(await tracker.sweep(ids, list)).toBe(true);
    expect(list.mock.calls.slice(1_000).map(([id]) => id)).toEqual(["fake-1000", "child"]);
    expect(tracker.parentOf("child")).toBe("fake-0");
  });

  it("expires a relation only after two completed sweeps missing its child", async () => {
    const tracker = new ParentTracker();
    const empty = async () => page();
    const unavailable = async () => { throw new Error("unavailable"); };
    await tracker.sweep(["root"], async (id) => id === "root" ? page(["child"]) : page());
    await tracker.sweep(["root"], empty);
    await expect(tracker.sweep(["root"], unavailable)).rejects.toThrow("unavailable");
    expect(tracker.parentOf("child")).toBe("root");

    await tracker.sweep(["root", "child"], empty);
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("child")).toBe("root");
    await tracker.sweep(["root"], empty);
    expect(tracker.topLevel("child")).toBe(true);
  });

  it("keeps a relation rechecked while an older sweep is still finishing", async () => {
    const tracker = new ParentTracker();
    const empty = async () => page();
    const withChild = async (id: string) => id === "root" ? page(["child"]) : page();
    await tracker.sweep(["root"], withChild);

    const olderPage = Promise.withResolvers<ThreadListPage>();
    const sweep = tracker.sweep(["root"], () => olderPage.promise);
    await tracker.recheck(["root"], withChild);
    olderPage.resolve(page());
    expect(await sweep).toBe(true);

    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("child")).toBe("root");
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("child")).toBeUndefined();
  });

  it("refreshes relations on demand and reports incomplete pagination without aging them", async () => {
    const tracker = new ParentTracker();
    const empty = async () => page();
    await tracker.sweep(["root"], empty);
    expect(tracker.topLevel("new-child")).toBe(true);

    const broken = vi.fn(async (id: string, { cursor }: ThreadListQuery) => {
      if (cursor) throw new Error("temporary failure");
      return id === "root" ? page(["new-child"], "more") : page();
    });
    expect(await tracker.recheck(["root"], broken)).toBe(false);
    expect(tracker.parentOf("new-child")).toBe("root");

    const fresh = vi.fn(async (id: string) => id === "root" ? page(["other-child"]) : page());
    expect(await tracker.recheck(["root"], fresh)).toBe(true);
    expect(fresh.mock.calls.map(([id]) => id)).toEqual(["root", "other-child"]);
    expect(tracker.parentOf("other-child")).toBe("root");
    expect(await tracker.recheck(["root"], empty)).toBe(true);
    expect(tracker.parentOf("new-child")).toBe("root");
  });

  it("rejects a repeating cursor during a sweep and reports an incomplete recheck", async () => {
    const tracker = new ParentTracker();
    const list = vi.fn(async () => page([], "same"));
    await expect(tracker.sweep(["root"], list)).rejects.toThrow("Repeated child cursor");
    expect(await tracker.recheck(["root"], list)).toBe(false);
    expect(list).toHaveBeenCalledTimes(4);
    expect(tracker.topLevel("root")).toBe("unknown");
  });
});

// ---- W9 round 4 (§6.11): the one-off read at hand-over is merged into the table ----
describe("ParentTracker.merge", () => {
  const rows = (...ids: string[]) => page(ids).threads;

  it("adds the children of a one-off listing and answers for them like any other relation", async () => {
    const tracker = new ParentTracker();
    await tracker.sweep(["root"], async () => page());
    expect(tracker.topLevel("late")).toBe(true);
    // A listing that names the parent itself is ignored.
    tracker.merge("root", rows("late", "later", "root"));
    expect(tracker.parentOf("late")).toBe("root");
    expect(tracker.topLevel("late")).toBe(false);
    expect(tracker.parentOf("root")).toBeUndefined();
    expect(tracker.childrenOf(new Set(["root"])).map(({ threadId }) => threadId).sort()).toEqual(["late", "later"]);
  });

  it("keeps the row the listing gave: harness, status, title and update time", () => {
    const tracker = new ParentTracker();
    tracker.merge("root", [{
      threadId: "late", harnessId: "claude-code", status: "running", deepLink: "", title: "A late child", updatedAt: "2026-01-01T00:00:00.000Z",
    }]);
    expect(tracker.childrenOf(new Set(["root"]))).toEqual([{
      threadId: "late", row: { harnessId: "claude-code", status: "running", title: "A late child", updatedAt: "2026-01-01T00:00:00.000Z" },
    }]);
  });

  it("survives one completed sweep that does not list it and goes at the second, like any relation", async () => {
    const tracker = new ParentTracker();
    const empty = async () => page();
    await tracker.sweep(["root"], empty);
    tracker.merge("root", rows("late"));
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("late")).toBe("root");
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("late")).toBeUndefined();
  });

  it("stays when the next sweep lists the child, and a merge forgets a miss counted earlier", async () => {
    const tracker = new ParentTracker();
    const empty = async () => page();
    const withChild = async (id: string) => id === "root" ? page(["late"]) : page();
    await tracker.sweep(["root"], withChild);
    await tracker.sweep(["root"], empty);
    // One miss is on record. The merge puts the relation back to seen, so a sweep that lists it keeps it for good.
    tracker.merge("root", rows("late"));
    await tracker.sweep(["root"], withChild);
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("late")).toBe("root");
    await tracker.sweep(["root"], withChild);
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("late")).toBe("root");
  });

  it("is not counted as missed by a sweep that was already running, and the earlier miss is forgotten", async () => {
    const tracker = new ParentTracker();
    const empty = async () => page();
    await tracker.sweep(["root"], async (id) => id === "root" ? page(["late"]) : page());
    await tracker.sweep(["root"], empty);
    // A sweep is running on an older, empty result when the merge lands.
    const held = Promise.withResolvers<ThreadListPage>();
    const sweep = tracker.sweep(["root"], () => held.promise);
    tracker.merge("root", rows("late"));
    held.resolve(page());
    expect(await sweep).toBe(true);
    expect(tracker.parentOf("late")).toBe("root");
    // Without the merge this relation would have been deleted when that sweep finished (its second miss).
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("late")).toBe("root");
    await tracker.sweep(["root"], empty);
    expect(tracker.parentOf("late")).toBeUndefined();
  });
});
