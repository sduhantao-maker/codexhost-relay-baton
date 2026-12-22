import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { MAX_LINKS_BYTES } from "../core/limits.js";
import type { RelayThreadLinksV1 } from "../core/links.js";
import { canonicalThreadLinks, validateThreadLinks } from "../web/thread-links.js";

const LINKS_FILE = "links.json";
type LinksStoreErrorCode = "CORRUPT_FILE" | "TOO_LARGE" | "INVALID_DATA";

export class LinksStoreError extends Error {
  readonly file = LINKS_FILE;

  constructor(readonly code: LinksStoreErrorCode) {
    super(`${LINKS_FILE}: ${code}`);
    this.name = "LinksStoreError";
  }
}

export interface LinksStore {
  readLinks(): Promise<RelayThreadLinksV1 | undefined>;
  writeLinks(snapshot: RelayThreadLinksV1): Promise<void>;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function hasOwner(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

async function privateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || !hasOwner(info.uid)) throw new Error("Invalid links store directory");
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

async function readLinksFile(file: string): Promise<RelayThreadLinksV1 | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile() || !hasOwner(info.uid)) throw new LinksStoreError("CORRUPT_FILE");
    if (info.size > MAX_LINKS_BYTES) throw new LinksStoreError("TOO_LARGE");

    const text = await handle.readFile("utf8");
    if (Buffer.byteLength(text, "utf8") > MAX_LINKS_BYTES) throw new LinksStoreError("TOO_LARGE");

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LinksStoreError("CORRUPT_FILE");
    }
    const validated = validateThreadLinks(parsed);
    if (!validated) throw new LinksStoreError("CORRUPT_FILE");
    if ((info.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    return validated;
  } finally {
    await handle.close();
  }
}

async function writeLinksFile(dir: string, file: string, snapshot: RelayThreadLinksV1): Promise<void> {
  const validated = validateThreadLinks(snapshot);
  if (!validated) throw new LinksStoreError("INVALID_DATA");
  const text = `${canonicalThreadLinks(validated)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_LINKS_BYTES) throw new LinksStoreError("TOO_LARGE");

  await privateDirectory(dir);
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** W26 (§11.2, §16). Persists the latest published thread-links snapshot atomically as 0600 links.json. */
export function createLinksStore(dir: string): LinksStore {
  const file = path.join(dir, LINKS_FILE);
  let writes = Promise.resolve();

  return {
    readLinks: () => readLinksFile(file),
    writeLinks(snapshot) {
      const copy = structuredClone(snapshot);
      const result = writes.then(() => writeLinksFile(dir, file, copy));
      writes = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
