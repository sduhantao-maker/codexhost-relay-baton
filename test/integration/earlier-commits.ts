import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Whether this repository holds these commits. The tests that take an earlier version's sources from its own commit need the author's
 * history. The public repository has one commit for each release, so there they are skipped.
 */
export function hasCommits(...revisions: string[]): boolean {
  const cwd = fileURLToPath(new URL("../..", import.meta.url));
  return revisions.every((revision) => {
    try {
      execFileSync("git", ["cat-file", "-e", `${revision}^{commit}`], { cwd, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
}
