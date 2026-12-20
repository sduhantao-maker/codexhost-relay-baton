import { execFile } from "node:child_process";
import { lstat, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  MAX_WORKSPACE_GIT_OUTPUT_BYTES,
  MAX_WORKSPACE_RECENT_FILES,
  MAX_WORKSPACE_SCAN_DEPTH,
  MAX_WORKSPACE_SCAN_ENTRIES,
  WORKSPACE_GIT_TIMEOUT_MS,
  WORKSPACE_SCAN_TIMEOUT_MS,
} from "../core/limits.js";
import type { WorkspaceProbe } from "../core/ports.js";

function readGit(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
      encoding: "buffer",
      timeout: WORKSPACE_GIT_TIMEOUT_MS,
      maxBuffer: MAX_WORKSPACE_GIT_OUTPUT_BYTES,
    }, (error, stdout) => {
      // Partial output can end inside a UTF-8 character or credential.
      resolve(error ? undefined : stdout.toString("utf8").replace(/\n$/u, ""));
    });
  });
}

async function recentFiles(cwd: string): Promise<string[]> {
  const files: { name: string; mtimeMs: number }[] = [];
  let remaining = MAX_WORKSPACE_SCAN_ENTRIES;
  const deadline = performance.now() + WORKSPACE_SCAN_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const withinTime = () => !stopped && performance.now() < deadline;
  const canRead = () => remaining > 0 && withinTime();

  async function visit(relativeDirectory: string, depth: number): Promise<void> {
    if (!canRead()) return;
    const path = join(cwd, relativeDirectory);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || !canRead()) return;
    const directory = await opendir(path).catch(() => undefined);
    if (!directory) return;
    try {
      while (canRead()) {
        const entry = await directory.read().catch(() => null);
        if (!entry || !canRead()) break;
        remaining -= 1;
        const name = join(relativeDirectory, entry.name);
        if (entry.isDirectory() && depth < MAX_WORKSPACE_SCAN_DEPTH) await visit(name, depth + 1);
        if (entry.isFile()) {
          const file = await lstat(join(cwd, name)).catch(() => undefined);
          if (file?.isFile() && withinTime()) files.push({ name, mtimeMs: file.mtimeMs });
        }
      }
    } finally {
      await directory.close().catch(() => undefined);
    }
  }

  try {
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, WORKSPACE_SCAN_TIMEOUT_MS);
    });
    await Promise.race([visit("", 1), timeout]);
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return files.slice(0, MAX_WORKSPACE_RECENT_FILES).map(({ name }) => name);
}

export function createWorkspaceProbe(): WorkspaceProbe {
  return {
    async resolve(cwd) {
      try {
        const cwdReal = await realpath(cwd);
        const info = await stat(cwdReal);
        if (info.isDirectory()) return { cwdReal, cwdId: { dev: info.dev, ino: info.ino } };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      }
      return undefined;
    },

    async snapshot(cwd) {
      const root = await readGit(cwd, ["rev-parse", "--show-toplevel"]);
      if (root) {
        const home = homedir();
        const [rootReal, homeReal] = await Promise.all([
          realpath(root).catch(() => root),
          realpath(home).catch(() => home),
        ]);
        if (rootReal !== homeReal) {
          const [branch, head, status, diffStat] = await Promise.all([
            readGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
            readGit(cwd, ["rev-parse", "HEAD"]),
            readGit(cwd, ["status", "--short"]),
            // Git diff can refresh the index even when optional locks are disabled.
            readGit(cwd, ["-c", "diff.autoRefreshIndex=false", "diff", "--stat", "--no-ext-diff", "--no-textconv"]),
          ]);
          return {
            kind: "git",
            ...(branch !== undefined && { branch }),
            ...(head !== undefined && { head }),
            ...(status !== undefined && { status }),
            ...(diffStat !== undefined && { diffStat }),
          };
        }
      }
      return { kind: "notGit", recentFiles: await recentFiles(cwd) };
    },
  };
}
