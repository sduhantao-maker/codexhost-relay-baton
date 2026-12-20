import { afterEach, expect, it } from "vitest";
import { fixture, NOW, type Fixture } from "./fixture.js";

let h: Fixture;
afterEach(async () => { await h?.cleanup(); });

it("I20 relays a new five-second Antigravity failure and leaves pre-baseline failures alone", async () => {
  h = await fixture();
  await h.seed();
  h.host.add("old", { createdAt: NOW - 60_000 });
  h.host.status("old", "failed");
  await h.launch();
  await h.clock.advance(2_000);
  h.host.add("new", { harnessId: "antigravity" });
  await h.clock.advance(5_000);
  h.host.complete("new", "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached.", { unavailableResult: true });
  h.host.threads.get("old")!.updatedAt = h.clock.now();
  await h.clock.advance(15_000);
  expect(h.host.resultReads).not.toContain("old");
  expect(h.latest.handled).not.toHaveProperty("old:turn-old");
  expect(h.run("new")).toMatchObject({ state: "grace", origin: { failedTurnId: "turn-new" } });
  await h.clock.advance(25_000);
  expect(h.run("new")?.state).toBe("running");
  expect(h.host.requests).toHaveLength(1);
});

it.each([true, false])("I20 catches a changed five-second turn after the prior watch ended: %s", async ended => {
  h = await fixture();
  await h.seed();
  const known = h.host.add("known", { createdAt: NOW - 60_000 });
  await h.launch();
  if (ended) {
    h.host.complete("known", "A completed turn.");
    await h.clock.advance(20_000);
  }
  await h.clock.advance(2_000);
  known.view.turn = { turnId: "fast-next", status: "running" };
  h.host.status("known", "running");
  await h.clock.advance(5_000);
  h.host.status("known", "failed");
  await h.clock.advance(15_000);
  expect(h.run("known")).toMatchObject({ state: "grace", origin: { failedTurnId: "fast-next" } });
  await h.clock.advance(25_000);
  expect(h.run("known")?.state).toBe("running");
});
