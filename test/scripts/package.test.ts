import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { packageFiles } from "../../scripts/package.mjs";

// The PNG signature starts with 0x89, which is not valid UTF-8: why a PNG used to be refused.
const png = Buffer.from("89504e470d0a1a0a", "hex");
const notUtf8 = Buffer.from([0x61, 0xff, 0xc3, 0x28]);

async function inTempDir(files: Record<string, Uint8Array | string>, run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "relay-baton-files-"));
  try {
    await Promise.all(Object.entries(files).map(([name, data]) => writeFile(path.join(dir, name), data)));
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("packageFiles", () => {
  it("reads a PNG as plain bytes, whatever the case of its extension", async () => {
    await inTempDir({ "manifest.json": "{}", "icon.png": png, "LOGO.PNG": png }, async (dir) => {
      const files = await packageFiles(dir, ["LOGO.PNG", "icon.png"]);
      expect(files.map(([name]) => name)).toEqual(["LOGO.PNG", "icon.png", "manifest.json"]);
      expect(files[0]![1].equals(png)).toBe(true);
      expect(files[1]![1].equals(png)).toBe(true);
    });
  });

  it.each(["bad.mjs", "bad.js", "bad.css"])("still rejects %s when it is not UTF-8", async (name) => {
    await inTempDir({ "manifest.json": "{}", [name]: notUtf8 }, async (dir) => {
      await expect(packageFiles(dir, [name])).rejects.toThrow(/utf-?8/i);
    });
  });

  it("still rejects a manifest that is not UTF-8", async () => {
    await inTempDir({ "manifest.json": notUtf8 }, async (dir) => {
      await expect(packageFiles(dir, [])).rejects.toThrow(/utf-?8/i);
    });
  });

  it("keeps the size limits, for an image too", async () => {
    const limit = 2 * 1024 * 1024;
    await inTempDir({ "manifest.json": "{}", "fits.png": Buffer.alloc(limit), "big.png": Buffer.alloc(limit + 1) }, async (dir) => {
      await expect(packageFiles(dir, ["fits.png"])).resolves.toHaveLength(2);
      await expect(packageFiles(dir, ["big.png"])).rejects.toThrow(/big\.png exceeds the host size limit/);
    });
    await inTempDir({ "manifest.json": Buffer.alloc(128 * 1024 + 1, 0x20) }, async (dir) => {
      await expect(packageFiles(dir, [])).rejects.toThrow(/manifest\.json exceeds the host size limit/);
    });
  });
});
