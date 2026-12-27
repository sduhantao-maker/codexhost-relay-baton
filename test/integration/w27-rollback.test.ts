import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PersistedState } from "../../src/core/model.js";
import type { StateStore } from "../../src/core/ports.js";
import type { SendTurnResult } from "../../src/core/ports.js";
import { RPC_METHODS as RPC } from "../../src/core/rpc.js";
import { hasCommits } from "./earlier-commits.js";
import { fixture } from "./fixture.js";
import type { Fixture } from "./fixture.js";

/**
 * W27, rule 6: what this package writes has to be read by 0.3.2, the release the user goes back to. The store of that release is taken
 * from its own commit (`9dd7412`), with the three files it needs, so no copy of its rules can drift from them.
 */
const RELEASE = "9dd7412";
const available = hasCommits(RELEASE);
const FILES = ["src/node/store.ts", "src/core/host-id.ts", "src/core/limits.ts", "src/core/redact.ts"];
const root = fileURLToPath(new URL("../..", import.meta.url));

let scratch: string;
let createStore032: (dir: string) => StateStore;

beforeAll(async () => {
  if (!available) return;
  scratch = await mkdtemp(path.join(tmpdir(), "relay-w27-"));
  for (const file of FILES) {
    await mkdir(path.join(scratch, path.dirname(file)), { recursive: true });
    await writeFile(path.join(scratch, file), execFileSync("git", ["show", `${RELEASE}:${file}`], { cwd: root }));
  }
  const outfile = path.join(scratch, "store-0.3.2.mjs");
  await build({ entryPoints: [path.join(scratch, "src/node/store.ts")], bundle: true, format: "esm", platform: "node", outfile, logLevel: "silent" });
  ({ createStore: createStore032 } = await import(/* @vite-ignore */ pathToFileURL(outfile).href) as { createStore: (dir: string) => StateStore });
});
afterAll(async () => { if (available) await rm(scratch, { recursive: true, force: true }); });

let h: Fixture | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

/** The state on disk, read by the store of 0.3.2: it throws for a file it cannot read. */
async function readBy032(dataDir: string): Promise<PersistedState> {
  const dir = await mkdtemp(path.join(scratch, "data-"));
  await copyFile(path.join(dataDir, "state.json"), path.join(dir, "state.json"));
  return createStore032(dir).readState();
}
const onDisk = async (dataDir: string): Promise<PersistedState> => JSON.parse(await readFile(path.join(dataDir, "state.json"), "utf8")) as PersistedState;

const HOUR = 3_600_000;

async function launched() {
  const f = h = await fixture({ settings: { askBeforeRelay: true } });
  await f.seed({ chains: [{ id: "default", name: "Main", whenExhausted: "wait", steps: [{ id: "step-pi", harnessId: "pi", enabled: true }] }] });
  await f.launch();
  f.host.add("origin", { task: "A synthetic task." });
  f.host.status("origin", "failed");
  await f.active.reportFailure(f.host.failure("origin"));
  await f.ok(RPC.runsAnswer, { runId: f.run("origin")!.id, choice: { kind: "resume" } });
  return f;
}

async function expectReadable(f: Fixture, expected: Partial<PersistedState["runs"][number]>): Promise<void> {
  const written = await onDisk(f.dataDir);
  expect(written.runs[0]).toMatchObject(expected);
  await expect(readBy032(f.dataDir)).resolves.toEqual(written);
}

describe.skipIf(!available)("0.3.2 reads every run this package writes", () => {
  it("reads a run waiting in place, one running in place, and one that is done", async () => {
    const f = await launched();
    await expectReadable(f, { state: "waitingReset", chosenStepId: "in-place" });
    await f.clock.advance(HOUR);
    await expectReadable(f, { state: "running" });
    f.host.complete("origin", "Done.");
    await f.clock.advance(20_000);
    await expectReadable(f, { state: "done", noteCode: "resumed" });
  });

  it("reads a run whose origin names the model it waits for", async () => {
    const f = h = await fixture({ settings: { askBeforeRelay: true, readHostLog: true } });
    await f.seed({ chains: [{ id: "default", name: "Main", whenExhausted: "wait", steps: [{ id: "step-pi", harnessId: "pi", enabled: true }] }] });
    await f.launch();
    f.host.add("origin", { harnessId: "claude-code", task: "A synthetic task." });
    f.host.status("origin", "failed", "External Harness execution failed");
    f.host.threads.get("origin")!.reply = "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 2h)";
    f.host.logEntries.set("origin", { harnessId: "claude-code", threadId: "origin", turnId: "turn-origin", code: "rateLimited" });
    await f.active.reportFailure(f.host.failure("origin"));
    await f.ok(RPC.runsAnswer, { runId: f.run("origin")!.id, choice: { kind: "resume" } });
    await expectReadable(f, { state: "waitingReset", chosenStepId: "in-place", batons: [{ modelId: "claude-opus-5-5" }] } as never);
  });

  it("reads a run whose message could not be sent", async () => {
    const f = await launched();
    f.host.onSend = (): SendTurnResult => ({ outcome: "failed", errorCode: "HTTP_ERROR" });
    await f.clock.advance(HOUR);
    await expectReadable(f, { state: "needsUser", noteCode: "resumeFailed" });
  });

  it("would not read a file with a field of its own, so the reading above is a real check", async () => {
    const f = await launched();
    const written = await onDisk(f.dataDir);
    const dir = await mkdtemp(path.join(scratch, "data-"));
    await writeFile(path.join(dir, "state.json"), JSON.stringify({ ...written, runs: written.runs.map((run) => ({ ...run, inPlace: true })) }));
    await expect(createStore032(dir).readState()).rejects.toMatchObject({ code: "CORRUPT_FILE" });
  });
});
