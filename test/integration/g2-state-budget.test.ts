import { describe, expect, it } from "vitest";
import { futureRunBytes } from "../../src/backend/persistence.js";
import { MAX_PERSISTED_ID_CHARS } from "../../src/core/limits.js";
import type { RelayRun } from "../../src/core/model.js";
import { terminalRun } from "./fixture.js";

// I16 (§4, §20): a run that is let in must always be able to write the rest of its states. A run that replaces a group
// member still has the thread that took the seat, the time and the replay point to add to its seat.
describe("I16 the room a group run still needs in state.json", () => {
  const open: RelayRun = { ...terminalRun("open-run", 0), state: "confirming" };
  const group = { roomId: "room-1", memberId: "member-1", roomTitle: "Design", displayName: "Frontend" };

  it("reserves the longest thread id, time and replay point for a run that has not finished", () => {
    const seatGrowth = Buffer.byteLength(JSON.stringify({
      seatedThreadId: "x".repeat(MAX_PERSISTED_ID_CHARS), seatedAt: Number.MAX_VALUE, redeliverFrom: Number.MAX_VALUE,
    }));
    expect(futureRunBytes({ ...open, group }) - futureRunBytes(open)).toBeGreaterThanOrEqual(seatGrowth);
  });

  it("reserves it even when part of it is already written, and nothing at all once the run is finished", () => {
    const written = { ...group, redeliverFrom: 9, seatedThreadId: "successor-1", seatedAt: 42 };
    expect(futureRunBytes({ ...open, group: written })).toBe(futureRunBytes({ ...open, group }));
    expect(futureRunBytes({ ...open, group, state: "stopped" })).toBe(0);
  });
});

// W22 part C (D27, I16): a baton that is still to come may be the user's own choice, and that is one step more in the run's chain
// in state.json, with ids as long as ids may be. It is reserved with the baton, like the baton's own record is.
describe("I16 the room a custom step of the run still needs in state.json", () => {
  const open: RelayRun = { ...terminalRun("open-run", 0), state: "confirming" };
  const customStep = Buffer.byteLength(JSON.stringify({
    id: "custom-12", harnessId: "x".repeat(MAX_PERSISTED_ID_CHARS), modelId: "x".repeat(MAX_PERSISTED_ID_CHARS),
    thinkingOptionId: "x".repeat(MAX_PERSISTED_ID_CHARS), enabled: true,
  })) + 1;
  const baton = Buffer.byteLength(JSON.stringify({
    threadId: "x".repeat(MAX_PERSISTED_ID_CHARS), watchedTurnId: "x".repeat(MAX_PERSISTED_ID_CHARS), harnessId: "claude-code",
    modelId: "x".repeat(MAX_PERSISTED_ID_CHARS), pool: "claude-code", attemptN: 40, startedAt: Number.MAX_VALUE,
    endedAt: Number.MAX_VALUE, outcome: "interrupted", failureRule: "x".repeat(64),
  })) + 1;

  it("reserves one longest custom step for each baton the run can still take, besides the baton's own record", () => {
    const more = futureRunBytes({ ...open, maxHops: open.maxHops + 1 }) - futureRunBytes(open);
    expect(more).toBeGreaterThanOrEqual(baton + customStep);
  });

  it("reserves nothing for a run that is finished", () => {
    expect(futureRunBytes({ ...open, state: "done" })).toBe(0);
  });
});
