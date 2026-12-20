import type { Chain, PersistedState } from "../../src/core/model.js";
import { fixture, groupTurnText, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";

/**
 * Two codex steps in separate pools, so that a run can hand the seat on twice and every step's quota failure is
 * recognised from the message alone. The origin is codex too, so the ring (§6.4) tries step-b first and step-a last.
 */
export const groupChain: Chain = {
  id: "default", name: "Group chain", whenExhausted: "wait",
  steps: [
    { id: "step-a", harnessId: "codex", pool: "pool-a", enabled: true },
    { id: "step-b", harnessId: "codex", pool: "pool-b", enabled: true },
  ],
};

export const ROOM = { id: "room-1", title: "Design" } as const;
export const MEMBER = { id: "member-1", name: "Frontend", thread: "member-a" } as const;

/**
 * A group member that has run out of quota: its failed turn is the host's delivery of group messages, and it holds the
 * seat of one member in one room. Returns the launched fixture; the test reports the failure.
 */
export async function memberFixture(
  options: Parameters<typeof fixture>[0] = {},
  turn: { room?: string; you?: string; seqs?: number[] } = {},
  seed: Partial<PersistedState> = {},
): Promise<Fixture> {
  const f = await fixture(options);
  await f.seed({ chains: [groupChain], ...seed });
  f.host.add(MEMBER.thread, {
    harnessId: "codex", title: "Member A",
    task: groupTurnText({ room: turn.room ?? ROOM.title, you: turn.you ?? MEMBER.name, seqs: turn.seqs ?? [12, 9] }),
  });
  f.host.status(MEMBER.thread, "failed", QUOTA);
  f.host.addGroup(ROOM.id, ROOM.title, [{ threadId: MEMBER.thread, memberId: MEMBER.id, displayName: MEMBER.name }]);
  await f.launch();
  return f;
}

/** Advance one second at a time until the condition holds, or until the limit; the test then asserts what it expects. */
export async function advanceUntil(f: Fixture, done: () => boolean, limitMs = 300_000): Promise<void> {
  for (let elapsed = 0; elapsed < limitMs && !done(); elapsed += 1_000) await f.clock.advance(1_000);
}

/** Who a link joins, as `source>target`, in the order the backend publishes them. */
export async function linkPairs(f: Fixture): Promise<string[]> {
  return (await f.ok("threadLinks.get")).links.map(({ source, target }) => `${source}>${target}`);
}
