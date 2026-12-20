import { afterEach, describe, expect, it } from "vitest";
import { MAX_PACKAGE_BYTES } from "../../src/core/limits.js";
import { HANDOFF_CONTEXT_CLOSE, HANDOFF_CONTEXT_OPEN } from "../../src/core/package.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { eventually, fixture } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, memberFixture } from "./g2-fixture.js";

// Work package R (design §8): the package a start carries is one block between the host's history markers. When work is
// handed back, the host strips what lies between them from the beginning of the message, so the conversation the package
// came from is not given its own history again; the host no longer looks at the package's title.
let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const count = (text: string, marker: string) => text.split(marker).length - 1;

async function startedTask(task = "Finish the quarterly report."): Promise<string> {
  const f = h = await fixture();
  await f.seed();
  f.host.add("origin", { task });
  await f.launch();
  await f.clock.advance(5_000);
  f.host.status("origin", "failed");
  await f.clock.advance(20_000);
  await eventually(() => expect(f.run("origin")?.state).toBe("grace"));
  await f.clock.advance(25_000);
  await eventually(() => expect(f.host.requests).toHaveLength(1));
  return f.host.requests[0]!.task;
}

describe("the package of a start sits between the handoff markers", () => {
  it("is sent as one block: the opening marker first with nothing before it, the closing marker last with nothing after it", async () => {
    const task = await startedTask();
    expect(task.startsWith(`${HANDOFF_CONTEXT_OPEN}\n# Relay task (baton 1)\n`)).toBe(true);
    expect(task.endsWith(`\n${HANDOFF_CONTEXT_CLOSE}`)).toBe(true);
    expect(count(task, HANDOFF_CONTEXT_OPEN)).toBe(1);
    expect(count(task, HANDOFF_CONTEXT_CLOSE)).toBe(1);
    // The rules and the sections are inside the block, as part of the package.
    expect(task.indexOf("## Rules")).toBeGreaterThan(0);
    expect(task.indexOf("## Original task")).toBeGreaterThan(task.indexOf("## Rules"));
    expect(task).toContain("Finish the quarterly report.");
    expect(Buffer.byteLength(task)).toBeLessThanOrEqual(MAX_PACKAGE_BYTES);
    // The same text is what the request's digest was made from: the package is not changed after it is built.
    expect(h!.run("origin")!.attempts[0]!.packageHash).toHaveLength(16);
  });

  it("keeps one pair when the origin's own first message is the package of an earlier relay", async () => {
    const earlier = `${HANDOFF_CONTEXT_OPEN}\n# Relay task (baton 1)\nYou are taking over a conversation.\n\n## Original task\nEarlier work\n${HANDOFF_CONTEXT_CLOSE}`;
    const task = await startedTask(earlier);
    expect(count(task, HANDOFF_CONTEXT_OPEN)).toBe(1);
    expect(count(task, HANDOFF_CONTEXT_CLOSE)).toBe(1);
    expect(task.startsWith(`${HANDOFF_CONTEXT_OPEN}\n`)).toBe(true);
    expect(task.endsWith(`\n${HANDOFF_CONTEXT_CLOSE}`)).toBe(true);
    // What the earlier package said is still there for the reader, in a form that is no marker.
    expect(task).toContain("&lt;handoff_context&gt;\n# Relay task (baton 1)");
    expect(task).toContain("Earlier work\n&lt;/handoff_context&gt;");
  });

  it("wraps the package of a group member's replacement the same way", async () => {
    const f = h = await memberFixture();
    await f.active.reportFailure(f.host.failure("member-a"));
    await advanceUntil(f, () => f.host.requests.length === 1);
    const task = f.host.requests[0]!.task;
    expect(task.startsWith(`${HANDOFF_CONTEXT_OPEN}\n# Relay task (baton 1)\nYou are taking over the member Frontend in the group chat "Design"`)).toBe(true);
    expect(task.endsWith(`\n${HANDOFF_CONTEXT_CLOSE}`)).toBe(true);
    expect(count(task, HANDOFF_CONTEXT_OPEN)).toBe(1);
    expect(count(task, HANDOFF_CONTEXT_CLOSE)).toBe(1);
  });

  it("shows a rehearsal the package the same way, since it is built by the same code", async () => {
    const f = h = await fixture();
    await f.seed();
    f.host.add("origin", { task: "Finish the quarterly report." });
    await f.launch();
    await f.clock.advance(2_000);
    const job = await f.ok(RPC.dryRunStart, { threadId: "origin" });
    await f.clock.advance(1_000);
    const result = await f.ok(RPC.dryRunGet, job);
    expect(result.status).toBe("done");
    expect(result.text!.startsWith(`${HANDOFF_CONTEXT_OPEN}\n# Relay task (baton 1)\n`)).toBe(true);
    expect(result.text!.endsWith(`\n${HANDOFF_CONTEXT_CLOSE}`)).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength(result.text!));
  });
});
