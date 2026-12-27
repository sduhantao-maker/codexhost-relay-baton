import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { MAX_UI_LANGUAGE_BYTES } from "../core/limits.js";
import type { PackageLanguage } from "../core/package.js";

const FILE = "ui-language.json";

export class UiLanguageStoreError extends Error {
  constructor(readonly code: "CORRUPT_FILE" | "TOO_LARGE") {
    super(`${FILE}: ${code}`);
    this.name = "UiLanguageStoreError";
  }
}

export interface UiLanguageStore {
  /** `undefined` when there is no file; throws for one that cannot be taken as it is. */
  read(): Promise<PackageLanguage | undefined>;
  write(language: PackageLanguage): Promise<void>;
}

const hasOwner = (uid: number): boolean => process.getuid === undefined || uid === process.getuid();

async function privateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || !hasOwner(info.uid)) throw new Error("Invalid language store directory");
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

/** `{ "version": 1, "language": "zh" | "en" }` and nothing else. */
function parse(text: string): PackageLanguage {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UiLanguageStoreError("CORRUPT_FILE");
  }
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const { version, language } = record;
  if (Object.keys(record).length !== 2 || version !== 1 || (language !== "zh" && language !== "en")) {
    throw new UiLanguageStoreError("CORRUPT_FILE");
  }
  return language;
}

async function readLanguageFile(file: string): Promise<PackageLanguage | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || !hasOwner(info.uid)) throw new UiLanguageStoreError("CORRUPT_FILE");
    if (info.size > MAX_UI_LANGUAGE_BYTES) throw new UiLanguageStoreError("TOO_LARGE");
    const language = parse(await handle.readFile("utf8"));
    if ((info.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    return language;
  } finally {
    await handle.close();
  }
}

async function writeLanguageFile(dir: string, file: string, language: PackageLanguage): Promise<void> {
  await privateDirectory(dir);
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify({ version: 1, language })}\n`);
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

/** W28 (§16). The language an interface last reported, in ui-language.json, written the way links.json is. */
export function createUiLanguageStore(dir: string): UiLanguageStore {
  const file = path.join(dir, FILE);
  let writes = Promise.resolve();
  return {
    read: () => readLanguageFile(file),
    write(language) {
      const result = writes.then(() => writeLanguageFile(dir, file, language));
      writes = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
