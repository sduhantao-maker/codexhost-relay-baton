import { expect, test } from "vitest";
import { effectTag, step } from "../../src/core/machine.js";
import type { EffectTag, MachineEvent } from "../../src/core/machine.js";
import { canDequeue, nextQueuedRun, occupiesFolder, sameFolder } from "../../src/core/queue.js";
import type { QueueStatus } from "../../src/core/queue.js";
import type { RelayRun, RunState } from "../../src/core/model.js";

const queued = (id: string, ino = 1, dev = 1) => ({
  id, state: "queued" as RunState, hold: false, cwdId: { dev, ino },
});

test("occupancy uses starting, confirming, running and held terminal states", () => {
  for (const state of ["starting", "confirming", "running"] as const) {
    expect(occupiesFolder({ state, hold: false })).toBe(true);
  }
  for (const state of ["done", "stopped", "needsUser"] as const) {
    expect(occupiesFolder({ state, hold: true })).toBe(true);
    expect(occupiesFolder({ state, hold: false })).toBe(false);
  }
  for (const state of ["grace", "packing", "queued", "waitingReset"] as const) {
    expect(occupiesFolder({ state, hold: true })).toBe(false);
    expect(occupiesFolder({ state, hold: false })).toBe(false);
  }
});

test("a queued candidate needs its own reconciliation, a free start slot and an unoccupied folder identity", () => {
  const candidate = { ...queued("candidate"), cwdReal: "/folder" };
  const alias = { ...queued("alias"), cwdReal: "/other-path", state: "running" as const };
  const differentDevice = { ...queued("different-device", 1, 2), cwdReal: "/folder", state: "confirming" as const };
  const differentInode = { ...queued("different-inode", 2, 1), cwdReal: "/folder", state: "running" as const };
  const elsewhere = { ...queued("elsewhere", 2), state: "starting" as const };
  expect(sameFolder(candidate.cwdId, alias.cwdId)).toBe(true);
  expect(sameFolder(candidate.cwdId, differentDevice.cwdId)).toBe(false);
  expect(sameFolder(candidate.cwdId, differentInode.cwdId)).toBe(false);
  expect(canDequeue(candidate, [candidate, alias], true)).toBe(false);
  expect(canDequeue(candidate, [candidate, elsewhere], true)).toBe(false);
  expect(canDequeue(candidate, [candidate], false)).toBe(false);
  expect(canDequeue(candidate, [candidate, differentDevice, differentInode], true)).toBe(true);
  expect(canDequeue(alias, [candidate, alias], true)).toBe(false);
  expect(canDequeue(candidate, [candidate, { ...alias, state: "needsUser", hold: true }], true)).toBe(false);
  expect(canDequeue(candidate, [candidate, { ...alias, state: "needsUser", hold: false }], true)).toBe(true);
});

test("the newest eligible origin goes first and equal activity preserves input order", () => {
  const older = queued("older", 2);
  const newer = queued("newer", 3);
  const tied = queued("tied", 4);
  const unreconciled = queued("unreconciled", 5);
  const blocked = queued("blocked", 6);
  const holder = { ...queued("holder", 6), state: "needsUser" as const, hold: true };
  const runs = [older, newer, tied, unreconciled, blocked, holder];
  const statuses = new Map<string, QueueStatus>([
    [older.id, { originActiveAt: 10, reconciled: true }],
    [newer.id, { originActiveAt: 20, reconciled: true }],
    [tied.id, { originActiveAt: 20, reconciled: true }],
    [unreconciled.id, { originActiveAt: 30, reconciled: false }],
    [blocked.id, { originActiveAt: 40, reconciled: true }],
  ]);
  expect(nextQueuedRun(runs, statuses)).toBe(newer);
  expect(nextQueuedRun(runs, new Map())).toBeUndefined();
  expect(nextQueuedRun(runs, new Map([[older.id, { originActiveAt: 0, reconciled: true }]]))).toBe(older);
});

test("I4: randomized machine events never double-own a folder", () => {
  const visited = new Set<RunState>();
  let observedHold = false;
  let releasedHold = false;
  const createRun = (slot: number, now: number): RelayRun => ({
    ...queued(`run-${slot}-${now}`, slot % 3, slot % 2),
    origin: { threadId: `origin-${slot}`, title: "", harnessId: "origin", failedTurnId: "failure" },
    cwd: "/folder",
    cwdReal: "/folder",
    chain: {
      id: "default", name: "", whenExhausted: "wait",
      steps: [{ id: "step", harnessId: "agent", enabled: true }],
    },
    selected: { stepId: "step", packageHash: "package" },
    maxHops: 2,
    attempts: [],
    batons: [{
      threadId: `origin-${slot}`, attemptN: null, harnessId: "origin", pool: "origin",
      watchedTurnId: "failure", startedAt: now, outcome: "quota",
    }],
    cycle: 0,
    usedSteps: [],
    deadSteps: [],
    sendRevoked: false,
    stateSince: now,
    createdAt: now,
    updatedAt: now,
  });

  for (let seed = 1; seed <= 16; seed += 1) {
    let randomState = seed;
    const random = (limit: number) => {
      randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0;
      return (randomState >>> 16) % limit;
    };
    const runs = Array.from({ length: 12 }, (_, index) => createRun(index, 0));
    const statuses = new Map<string, QueueStatus>();
    const reviews = new Map<string, EffectTag>();
    for (const run of runs) statuses.set(run.id, { originActiveAt: random(20), reconciled: true });

    for (let tick = 1; tick <= 240; tick += 1) {
      const now = tick * 1_000;
      const action = random(7);
      const slot = random(runs.length);
      const run = runs[slot]!;
      const apply = (current: RelayRun, event: MachineEvent) => {
        const reconciled = statuses.get(current.id)?.reconciled ?? false;
        const next = step(current, event, {
          now, reconciled, canDequeue: canDequeue(current, runs, reconciled),
          settings: { enabled: true, excludeThreads: [], excludeFolders: [], askBeforeRelay: false },
          pools: {}, hostGeneration: "generation",
        });
        runs[runs.indexOf(current)] = next.run;
        return next;
      };
      switch (action) {
        case 0: {
          const next = nextQueuedRun(runs, statuses);
          if (next && !reviews.has(next.id)) {
            const review = apply(next, { type: "dequeue" }).effects.find(({ type }) => type === "reviewOrigin");
            if (review) reviews.set(next.id, review.tag);
          }
          break;
        }
        case 1: {
          const tag = reviews.get(run.id);
          if (tag) {
            apply(run, { type: "originReviewed", tag, result: "passed" });
            reviews.delete(run.id);
          }
          break;
        }
        case 2: {
          if (run.state !== "starting") break;
          const current = apply(run, { type: "startDispatched", tag: effectTag(run), sentAt: now, poolVersionSeen: 0 }).run;
          const tag = effectTag(current);
          apply(current, random(5) === 0
            ? { type: "startUnclear", tag }
            : { type: "startAccepted", tag, threadId: `successor-${run.id}` });
          break;
        }
        case 3:
          if (run.state === "confirming") {
            apply(run, { type: "confirmationRead", tag: effectTag(run), result: { kind: "firstTurn", turnId: "first" } });
          }
          break;
        case 4: {
          if (run.state !== "running") break;
          const baton = run.batons.at(-1)!;
          apply(run, {
            type: random(2) === 0 ? "batonCompleted" : "batonUnreadable",
            threadId: baton.threadId,
            turnId: baton.watchedTurnId,
          });
          break;
        }
        case 5:
          if (run.hold) {
            const released = apply(run, { type: "runs.release" }).run;
            releasedHold ||= !released.hold;
          } else if (run.state === "done" || run.state === "needsUser") {
            statuses.delete(run.id);
            const newRun = createRun(slot, now);
            runs[slot] = newRun;
            statuses.set(newRun.id, { originActiveAt: now, reconciled: true });
          }
          break;
        case 6:
          statuses.set(run.id, { originActiveAt: now, reconciled: random(2) === 0 });
          break;
      }

      const occupied = new Set<string>();
      let starting = 0;
      for (const current of runs) {
        visited.add(current.state);
        observedHold ||= current.hold;
        if (current.state === "starting") starting += 1;
        const hasFolder = ["starting", "confirming", "running"].includes(current.state)
          || (current.state === "needsUser" && current.hold);
        if (!hasFolder) continue;
        expect(occupiesFolder(current)).toBe(true);
        const folder = `${current.cwdId.dev}:${current.cwdId.ino}`;
        expect(occupied.has(folder)).toBe(false);
        occupied.add(folder);
      }
      expect(starting).toBeLessThanOrEqual(1);
    }
  }
  expect(visited).toEqual(new Set(["queued", "starting", "confirming", "running", "done", "needsUser"]));
  expect(observedHold).toBe(true);
  expect(releasedHold).toBe(true);
});
