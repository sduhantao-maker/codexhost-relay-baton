import { constants } from "node:fs";
import { access, open } from "node:fs/promises";
import { join } from "node:path";
import { HOST_LOG_READ_ATTEMPTS, HOST_LOG_RETRY_MS, MAX_HOST_LOG_TAIL_BYTES } from "../core/limits.js";
import type { Clock, HostLogFailure, HostLogReader } from "../core/ports.js";

const FAILURE_LINE = new RegExp(
  String.raw`^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[\d+\] codexhost Host Runtime: )?` +
  String.raw`External Turn failed \(harnessId=([^,\r\n]+), threadId=([^,\r\n]+), turnId=([^,\r\n]+), ` +
  String.raw`phase=[A-Za-z][\w-]*, code=([A-Za-z][A-Za-z0-9]{0,63})\)\r?$`,
  "u",
);

async function readTail(path: string): Promise<string> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("Host log is not a regular file");
    const length = Math.min(stats.size, MAX_HOST_LOG_TAIL_BYTES);
    const offset = stats.size - length;
    const bytes = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(bytes, total, length - total, offset + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const tail = bytes.subarray(0, total);
    // The first line may have started before the bounded read.
    const firstBreak = offset === 0 ? -1 : tail.indexOf(0x0a);
    return offset > 0 && firstBreak === -1 ? "" : tail.toString("utf8", firstBreak + 1);
  } finally {
    await handle.close();
  }
}

function findInTail(
  tail: string,
  query: Parameters<HostLogReader["findFailure"]>[0],
): { exact: HostLogFailure | undefined; alternate: HostLogFailure | undefined } {
  let exact: HostLogFailure | undefined;
  let alternate: HostLogFailure | undefined;
  const alternates = query.alternateTurnIds?.length ? new Set(query.alternateTurnIds) : undefined;
  for (const line of tail.split("\n")) {
    const match = FAILURE_LINE.exec(line);
    if (!match) continue;
    const [, harnessId, threadId, turnId, code] = match;
    if (harnessId !== query.harnessId || threadId !== query.threadId || !turnId || !code) continue;
    if (turnId === query.turnId) exact = { harnessId, threadId, turnId, code };
    else if (alternates?.has(turnId)) alternate = { harnessId, threadId, turnId, code };
  }
  return { exact, alternate };
}

export function createHostLogReader({ homeDir, clock }: { homeDir: string; clock: Clock }): HostLogReader {
  const directory = join(homeDir, ".codexhost", "logs");
  return {
    async findFailure(query, host) {
      if (!Number.isSafeInteger(host.pid) || host.pid <= 0) return { status: "unavailable" };
      const path = join(directory, `host-runtime-${host.pid}.log`);
      for (let attempt = 0; attempt < HOST_LOG_READ_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await new Promise<void>((resolve) => clock.setTimeout(resolve, HOST_LOG_RETRY_MS));
        try {
          await access(directory, constants.R_OK | constants.X_OK);
          const current = await readTail(path);
          const previous = await readTail(`${path}.1`);
          const inCurrent = findInTail(current, query);
          const inPrevious = findInTail(previous, query);
          const entry = inCurrent.exact ?? inPrevious.exact ?? inCurrent.alternate ?? inPrevious.alternate;
          if (entry) return { status: "ok", entry };
        } catch {
          return { status: "unavailable" };
        }
      }
      return { status: "ok" };
    },
  };
}
