import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_HOST_CREDENTIALS_BYTES } from "../core/limits.js";
import type { HostConnection } from "../core/ports.js";

export type CredentialsReadResult =
  | { connection: Extract<HostConnection, { health: "ok" }>; endpoint: URL; token: string }
  | { connection: { health: "noCredentials" } };

const noCredentials = { connection: { health: "noCredentials" } } as const;

/** Only the transport consumes endpoint and token. Publish connection alone. */
export function createCredentialsReader({
  homeDir = homedir(),
  isProcessAlive = (pid: number) => process.kill(pid, 0),
}: { homeDir?: string; isProcessAlive?: (pid: number) => boolean } = {}): () => Promise<CredentialsReadResult> {
  const path = join(homeDir, ".codexhost", "cli-credentials.json");
  const noFollow = constants.O_NOFOLLOW ?? 0;

  return async () => {
    try {
      const file = await open(path, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_HOST_CREDENTIALS_BYTES) return noCredentials;
        if (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)) {
          return noCredentials;
        }
        if (!noFollow) {
          const entry = await lstat(path);
          if (!entry.isFile() || entry.dev !== info.dev || entry.ino !== info.ino) return noCredentials;
        }

        // A file can grow after stat. Bound the read on the same handle.
        const bytes = Buffer.alloc(MAX_HOST_CREDENTIALS_BYTES + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length > MAX_HOST_CREDENTIALS_BYTES) return noCredentials;

        const raw = JSON.parse(bytes.toString("utf8", 0, length)) as Record<string, unknown> | null;
        if (raw?.schemaVersion !== 1) return noCredentials;
        const { endpoint, token, pid, startedAt } = raw;
        if (typeof endpoint !== "string" || typeof token !== "string" || !/^chc_[A-Za-z0-9_-]{43}$/u.test(token)) {
          return noCredentials;
        }
        const port = /^http:\/\/127\.0\.0\.1:(\d+)\/?$/u.exec(endpoint)?.[1];
        if (port === undefined || Number(port) < 1 || Number(port) > 65535) return noCredentials;
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return noCredentials;
        if (typeof startedAt !== "string" || new Date(startedAt).toISOString() !== startedAt) return noCredentials;
        if (!isProcessAlive(pid)) return noCredentials;

        const hostGeneration = createHash("sha256").update(`${pid}:${startedAt}`).digest("hex");
        return {
          connection: { health: "ok", host: { pid, startedAt, hostGeneration } },
          endpoint: new URL(endpoint),
          token,
        };
      } finally {
        await file.close();
      }
    } catch {
      return noCredentials;
    }
  };
}
