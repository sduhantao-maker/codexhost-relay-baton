import type { Settings } from "./model.js";

function withTrailingSlash(path: string): string {
  return path.replace(/\/+$/, "") + "/";
}

/** The caller resolves symlinks in both the workspace and exclusion paths. */
export function isConversationExcluded(
  settings: Pick<Settings, "excludeThreads" | "excludeFolders">,
  threadId: string,
  cwdReal?: string,
): boolean {
  if (settings.excludeThreads.includes(threadId)) return true;
  if (!cwdReal?.startsWith("/")) return false;

  const cwd = withTrailingSlash(cwdReal);
  return settings.excludeFolders.some((folder) => folder.startsWith("/") && cwd.startsWith(withTrailingSlash(folder)));
}
