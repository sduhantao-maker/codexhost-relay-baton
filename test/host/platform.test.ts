import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKeepAwake } from "../../src/node/keep-awake.js";
import { createNotifier } from "../../src/node/notify.js";
import { createWorkspaceProbe } from "../../src/node/workspace.js";

// D28. The package says it was used on macOS, and that elsewhere the system notifications and the prevention of sleep are unavailable.
// "Unavailable" has to mean quiet: nothing is started, nothing is thrown, nothing is logged. These are the other platforms of Node.
const others: NodeJS.Platform[] = ["win32", "linux", "freebsd", "openbsd", "sunos", "aix", "android", "cygwin", "netbsd", "haiku"];

describe.each(others)("on %s", (platform) => {
  it("sends no system notification and starts nothing, whatever the notice", () => {
    const spawnProcess = vi.fn();
    const notifier = createNotifier({ platform, spawnProcess, env: { LANG: "en_US.UTF-8" } });
    for (const notification of [
      { kind: "faulted" }, { kind: "grace", harnessName: "Agent", graceMs: 90_000 }, { kind: "asking", harnessName: "Agent" },
      { kind: "done", harnessName: "Agent" }, { kind: "incident", harnessName: "Agent" },
    ] as const) expect(() => notifier.notify(notification)).not.toThrow();
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("holds no sleep inhibitor, however often it is asked", () => {
    const spawnProcess = vi.fn();
    const keepAwake = createKeepAwake({ platform, spawnProcess });
    for (let round = 0; round < 3; round += 1) {
      expect(() => { keepAwake.acquire(); keepAwake.release(); }).not.toThrow();
    }
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});

describe("on a computer without git", () => {
  const original = process.env.PATH;
  let dir: string | undefined;
  afterEach(async () => {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("describes the working folder by its recent files, without an error", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "relay-baton-nogit-"));
    const workspace = path.join(dir, "work");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "notes.txt"), "synthetic");
    const empty = path.join(dir, "empty-path");
    await mkdir(empty);
    // `git` is looked up in the PATH that the call is made with. Here it is a folder with nothing in it.
    process.env.PATH = empty;
    expect(await createWorkspaceProbe().snapshot(workspace)).toEqual({ kind: "notGit", recentFiles: ["notes.txt"] });
  });
});
