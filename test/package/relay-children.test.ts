import { describe, expect, it, vi } from "vitest";
import { RelayPackages } from "../../src/backend/relay-effects.js";
import type { PackageChild } from "../../src/core/package.js";
import type { Attempt, Baton, RelayRun, Step } from "../../src/core/model.js";
import type { HostApi, ThreadMessagesView, ThreadResultView, WorkspaceProbe } from "../../src/core/ports.js";
import type { Scheduler } from "../../src/backend/scheduler.js";

// W9 round 3 (§6.11): which conversations' children a package asks for, and which sessions it leaves out.
const step: Step = { id: "next", harnessId: "claude-code", enabled: true };
const baton = (threadId: string, attemptN: number | null): Baton => ({
  threadId, attemptN, harnessId: "codex", pool: "codex", watchedTurnId: `turn-${threadId}`, startedAt: 0,
});
const attempt = (n: number, patch: Partial<Attempt>): Attempt => ({
  n, stepId: "next", harnessId: "claude-code", pool: "claude-code", poolVersionSeen: 0, packageHash: "hash",
  requestId: `rb-run-${n}`, hostGeneration: "generation", outcome: "accepted", ...patch,
});
function run(batons: Baton[], attempts: Attempt[]): RelayRun {
  return {
    id: "run", origin: { threadId: "origin", title: "Origin", harnessId: "codex", failedTurnId: "turn-origin" },
    cwd: "/workspace", cwdReal: "/workspace", cwdId: { dev: 1, ino: 1 },
    chain: { id: "chain", name: "Chain", whenExhausted: "wait", steps: [step] }, maxHops: 6,
    batons, attempts, cycle: 0, usedSteps: [], deadSteps: [], sendRevoked: false, hold: false,
    state: "packing", stateSince: 0, createdAt: 0, updatedAt: 0,
  };
}
const child = (threadId: string, patch: Partial<PackageChild> = {}): PackageChild => ({ threadId, title: threadId, harnessId: "codex", state: "idle", ...patch });
const content = { originalTask: "Finish the report." };
type ChildrenOf = (threadIds: readonly string[], except?: ReadonlySet<string>) => readonly PackageChild[];
const source = (children: readonly PackageChild[]) => vi.fn<ChildrenOf>(() => children);

function packages(childrenOf?: ChildrenOf) {
  return new RelayPackages({
    api: {} as HostApi, scheduler: {} as Scheduler, workspace: {} as WorkspaceProbe, language: () => "en",
    ...(childrenOf && { childrenOf }),
  });
}

describe("W9 round 3 what a package asks for", () => {
  it("asks for the children of the origin and of every baton so far, once each, and leaves out the run's own sessions", () => {
    const childrenOf = source([child("kid")]);
    const failedAttempts = [
      attempt(1, { threadId: "first" }),
      attempt(2, { threadId: "second", outcome: "emptySession" }),
      attempt(3, { outcome: "rejected", errorCode: "INVALID_ARGUMENT" }),
    ];
    const result = packages(childrenOf).package(run([baton("origin", null), baton("first", 1)], failedAttempts), step, content);
    expect(result.ok).toBe(true);
    expect(childrenOf).toHaveBeenCalledTimes(1);
    const [owners, except] = childrenOf.mock.calls[0]!;
    // The origin is the first baton, and still appears once.
    expect(owners).toEqual(["origin", "first"]);
    // Own sessions: every baton, and every session a start attempt created, including one that never showed a task.
    expect([...except!].sort()).toEqual(["first", "origin", "second"]);
    if (result.ok) expect(result.text).toContain("codex://threads/kid");
  });

  it("asks only about the conversation itself for a dry run, with nothing left out", async () => {
    const childrenOf = source([child("kid")]);
    const view: ThreadResultView = {
      threadId: "tried", harnessId: "codex", cwd: "/workspace", title: "Tried", status: "completed",
      turn: { turnId: "turn-tried", status: "completed" }, progress: [], result: { availability: "pending" }, pendingQuestions: [],
    };
    const messages: ThreadMessagesView = {
      ...view, totalTurns: 1, from: 1, to: 1,
      turns: [{ turnId: "turn-tried", turnNumber: 1, status: "completed", messages: [{ id: "m1", role: "user", text: "Finish the report." }] }],
    };
    const subject = new RelayPackages({
      api: { readThreadResult: async () => view, readThreadMessages: async () => messages } as unknown as HostApi,
      scheduler: { read: async (_priority: unknown, task: () => unknown) => task() } as unknown as Scheduler,
      workspace: { snapshot: async () => ({ kind: "notGit", recentFiles: [] }) } as unknown as WorkspaceProbe,
      language: () => "en", childrenOf,
    });
    const result = await subject.dryRun("tried", () => true);
    expect(childrenOf).toHaveBeenCalledExactlyOnceWith(["tried"]);
    expect(result.text).toContain("## Existing child conversations");
    expect(result.text).toContain("codex://threads/kid");
  });

  it("writes no section when no source is wired or the source has nothing", () => {
    const none = packages().package(run([baton("origin", null)], []), step, content);
    const empty = packages(source([])).package(run([baton("origin", null)], []), step, content);
    for (const result of [none, empty]) {
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.text).not.toContain("Existing child conversations");
    }
  });
});
