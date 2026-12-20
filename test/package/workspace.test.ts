import { execFile } from "node:child_process";
import type { Dir } from "node:fs";
import { mkdir, mkdtemp, opendir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WORKSPACE_GIT_OUTPUT_BYTES,
  MAX_WORKSPACE_RECENT_FILES,
  MAX_WORKSPACE_SCAN_ENTRIES,
  WORKSPACE_SCAN_TIMEOUT_MS,
} from "../../src/core/limits.js";
import { createWorkspaceProbe } from "../../src/node/workspace.js";

vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return { ...fs, opendir: vi.fn(fs.opendir) };
});

vi.mock("node:os", async (load) => {
  const os = await load<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

const git = promisify(execFile);
const probe = createWorkspaceProbe();
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "relay-workspace-"));
  // Git setup and probing both use an isolated home and config.
  const home = join(directory, "home");
  await mkdir(home);
  vi.mocked(homedir).mockReturnValue(home);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, "gitconfig"));
  vi.stubEnv("GIT_CEILING_DIRECTORIES", await realpath(directory));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.mocked(opendir).mockReset();
  vi.mocked(homedir).mockReset();
  await rm(directory, { recursive: true, force: true });
});

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await git("git", args, { cwd });
  return stdout;
}

async function initRepository(cwd: string): Promise<void> {
  await runGit(cwd, "init", "--initial-branch=work");
  await writeFile(join(cwd, "tracked.txt"), "original\n");
  await writeFile(join(cwd, "touched.txt"), "same content\n");
  await runGit(cwd, "add", "tracked.txt", "touched.txt");
  await runGit(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture");
}

describe("workspace probe", () => {
  it("resolves aliases to the same directory identity and rejects missing paths and files", async () => {
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    const alias = join(directory, "alias");
    await symlink(workspace, alias, "junction");
    const item = join(workspace, "one.txt");
    await writeFile(item, "x");

    const { dev, ino } = await stat(workspace);
    expect(await probe.resolve(workspace)).toEqual({ cwdReal: await realpath(workspace), cwdId: { dev, ino } });
    expect(await probe.resolve(alias)).toEqual(await probe.resolve(workspace));
    expect(await probe.resolve(item)).toBeUndefined();
    expect(await probe.resolve(join(directory, "missing"))).toBeUndefined();
  });

  it("I17 preserves Git index bytes and modification time while collecting the snapshot", async () => {
    const workspace = join(directory, "work $ dir");
    await mkdir(workspace);
    await initRepository(workspace);
    const nested = join(workspace, "nested");
    await mkdir(nested);
    await writeFile(join(nested, "local.txt"), "untracked\n");
    await writeFile(join(workspace, "tracked.txt"), "changed\n");
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(join(workspace, "touched.txt"), old, old);
    const index = join(workspace, ".git", "index");
    const head = (await runGit(workspace, "rev-parse", "HEAD")).trim();
    const bytes = await readFile(index);
    const { mtimeNs } = await stat(index, { bigint: true });

    expect(await probe.snapshot(nested)).toEqual({
      kind: "git",
      head,
      branch: "work",
      status: expect.stringContaining(" M "),
      diffStat: expect.stringContaining("tracked.txt"),
    });
    expect(await readFile(index)).toEqual(bytes);
    expect((await stat(index, { bigint: true })).mtimeNs).toBe(mtimeNs);
  });

  it("omits overflowing Git output while retaining the successful fields", async () => {
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    await initRepository(workspace);
    await Promise.all(Array.from({ length: 270 }, (_, i) => writeFile(join(workspace, `${i}-${"x".repeat(240)}`), "")));
    const status = await runGit(workspace, "--no-optional-locks", "status", "--short");
    expect(Buffer.byteLength(status)).toBeGreaterThan(MAX_WORKSPACE_GIT_OUTPUT_BYTES);

    expect(await probe.snapshot(workspace)).toEqual({ kind: "git", branch: "work", head: expect.any(String), diffStat: "" });
  });

  it("treats a repository rooted at home as a non-Git workspace", async () => {
    const home = join(directory, "home");
    await runGit(home, "init", "--initial-branch=work");
    const workspace = join(home, "workspace");
    await mkdir(workspace);
    await writeFile(join(workspace, "one.txt"), "x");
    expect((await runGit(workspace, "rev-parse", "--show-toplevel")).trim()).toBe(await realpath(home));
    expect(await probe.snapshot(workspace)).toEqual({ kind: "notGit", recentFiles: ["one.txt"] });
  });

  it("limits the non-Git scan to the 20 newest files at depths one and two with no symlink traversal", async () => {
    const workspace = join(directory, "workspace");
    const nested = join(workspace, "nested");
    const deep = join(nested, "deep");
    const outside = join(directory, "outside");
    await mkdir(deep, { recursive: true });
    await mkdir(outside);
    await writeFile(join(deep, "deep.txt"), "x");
    await writeFile(join(outside, "outside.txt"), "x");
    await symlink(outside, join(workspace, "outside-alias"), "junction");
    await Promise.all(Array.from({ length: 22 }, async (_, i) => {
      const info = new Date(1_000 + i * 1_000);
      const path = join(i % 2 ? nested : workspace, `file-${i}.txt`);
      await writeFile(path, "x");
      await utimes(path, info, info);
    }));

    expect(await probe.snapshot(workspace)).toEqual({
      kind: "notGit",
      recentFiles: Array.from({ length: MAX_WORKSPACE_RECENT_FILES }, (_, i) => {
        const index = 21 - i;
        return index % 2 ? join("nested", `file-${index}.txt`) : `file-${index}.txt`;
      }),
    });
  });

  it("stops checking entries at the scan cap", async () => {
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    const read = vi.fn(async () => ({ name: "alias", isFile: () => false, isDirectory: () => false }));
    const close = vi.fn(async () => undefined);
    vi.mocked(opendir).mockResolvedValueOnce({ read, close } as unknown as Dir);

    expect(await probe.snapshot(workspace)).toEqual({ kind: "notGit", recentFiles: [] });
    expect(read).toHaveBeenCalledTimes(MAX_WORKSPACE_SCAN_ENTRIES);
    expect(close).toHaveBeenCalledOnce();
  });

  it("returns on the deadline even if a directory read is still pending", async () => {
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = Promise.withResolvers<void>();
    const entry = Promise.withResolvers<null>();
    const closed = Promise.withResolvers<void>();
    const read = vi.fn(() => {
      started.resolve();
      return entry.promise;
    });
    vi.mocked(opendir).mockResolvedValueOnce({ read, close: closed.resolve } as unknown as Dir);

    const snapshot = probe.snapshot(workspace);
    await started.promise;
    await vi.advanceTimersByTimeAsync(WORKSPACE_SCAN_TIMEOUT_MS);
    expect(await snapshot).toEqual({ kind: "notGit", recentFiles: [] });
    entry.resolve(null);
    await closed.promise;
    expect(read).toHaveBeenCalledOnce();
  });
});
