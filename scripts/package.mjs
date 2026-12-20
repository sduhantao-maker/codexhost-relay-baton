// @ts-check
import { readFile } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";

/** Image resources: the host reads them as bytes and checks their signature, not as UTF-8 text. */
const IMAGE_EXTENSIONS = new Set([".png"]);

/**
 * Read the package, with the host's UTF-8 check on every file that is not an image and a
 * size limit on every file (the manifest 128 KiB, the rest 2 MiB). The entries are the four scripts, the
 * icon and the screenshots that the manifest names (scripts/build.mjs). The market holds the icon to
 * 128 KiB and each screenshot to 512 KiB; test/build.test.ts checks both, and build.mjs refuses a screenshot over its limit.
 * @param {string} root
 * @param {readonly string[]} entries
 * @returns {Promise<[string, Buffer][]>}
 */
export async function packageFiles(root, entries) {
  const files = ["manifest.json", ...entries].sort();
  return Promise.all(files.map(async (file) => {
    const bytes = await readFile(path.join(root, file));
    const limit = file === "manifest.json" ? 128 * 1024 : 2 * 1024 * 1024;
    if (bytes.length > limit) throw new Error(`${file} exceeds the host size limit`);
    if (!IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())) new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return [file, bytes];
  }));
}

/**
 * A stored (uncompressed) ZIP dated 2026-01-01, like codexhost's own seed packages: the same files
 * always give the same bytes.
 * @param {ReadonlyArray<readonly [string, Buffer]>} entries
 * @returns {Buffer}
 */
export function zip(entries) {
  const date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  /** @type {Buffer[]} */
  const parts = [];
  /** @type {Buffer[]} */
  const directory = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const fileName = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(0o100644 * 0x10000, 38);
    central.writeUInt32LE(offset, 42);
    parts.push(local, fileName, data);
    directory.push(central, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralDirectory, end]);
}
