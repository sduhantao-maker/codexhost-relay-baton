import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { crc32 } from "node:zlib";
import { afterAll, beforeAll, expect, expectTypeOf, it, vi } from "vitest";
import { RPC_METHODS } from "../src/core/rpc.js";
import type { HostActivityReader } from "../src/core/ports.js";
import type { BackendContext, DesktopApi, DesktopDefine, PageApi, WebApi } from "../src/host/types.js";

const source = fileURLToPath(new URL("..", import.meta.url));
// The public icon, P2 "卷浪相接" (option-2-256.png in the design record, docs/design/icon/public/, which the public repository does not carry). It is
// an original work and holds no mark of another product. assets/icon.png must be a byte-for-byte copy of it, so this holds its SHA-256. To change
// the icon, replace that file and change this constant in the same commit. It is also what stops the earlier icon, F3, from coming back.
const PUBLIC_ICON_SHA256 = "603b1b748f0522d98cf400e4888fc1fc74cd0fb319edef43886dcc91237b3cce";
let root: string;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const zipPath = () => path.join(root, "dist", "relay-baton.zip");
const packageIn = (cwd: string) => execFileSync(process.execPath, ["scripts/build.mjs", "--zip"], { cwd });

/** Read back the stored ZIP that scripts/package.mjs writes, checking every entry's CRC-32. */
function readZip(zip: Buffer): Map<string, Buffer> {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const entries = new Map<string, Buffer>();
  for (let index = 0; index < count; index++) {
    expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
    const nameLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    expect(zip.readUInt16LE(offset + 10), `${name} is stored`).toBe(0);
    const local = zip.readUInt32LE(offset + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = Buffer.from(zip.subarray(start, start + zip.readUInt32LE(offset + 24)));
    expect(crc32(data), `${name} CRC-32`).toBe(zip.readUInt32LE(offset + 16));
    entries.set(name, data);
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return entries;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "relay-baton-build-"));
  await Promise.all(["manifest.json", "package.json", "scripts", "src", "assets"].map((file) =>
    cp(path.join(source, file), path.join(root, file), { recursive: true }),
  ));
  await symlink(path.join(source, "node_modules"), path.join(root, "node_modules"), "junction");
  packageIn(root);
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

it("declares a manifest matching the host v2 schema, with the fields the market asks for", async () => {
  // host-runtime.mjs: hostExtensionManifestV2Schema and validateHostPackageEntries. The market (codexhost-extensions-registry,
  // runtime.mjs and validate-and-build-catalog.mjs, which read the same manifest) wants an author, and takes a repository, categories,
  // details in both languages and up to four screenshots.
  const bytes = await readFile(path.join(root, "manifest.json"));
  expect(bytes.length).toBeLessThanOrEqual(128 * 1024);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const { description, details, ...manifest } = JSON.parse(text);
  expect(manifest).toEqual({
    manifestVersion: 2,
    id: "relay-baton",
    version: "0.3.0",
    name: { en: "Relay Baton", "zh-CN": "接力棒" },
    author: "sduhantao-maker",
    repository: "https://github.com/sduhantao-maker/codexhost-relay-baton",
    categories: ["workflow"],
    icon: "assets/icon.png",
    screenshots: [
      "assets/screenshots/chains-zh-dark.png",
      "assets/screenshots/ask-custom-en-light.png",
      "assets/screenshots/records-zh-light.png",
      "assets/screenshots/settings-en-dark.png",
    ],
    page: { apiVersion: 1, entry: "page/index.mjs" },
    desktop: { apiVersion: 1, script: "desktop.js" },
    web: { apiVersion: 1, entry: "web/index.mjs" },
    backend: { apiVersion: 1, entry: "backend/index.mjs" },
  });
  expect(description).toEqual({ en: expect.any(String), "zh-CN": expect.any(String) });
  for (const translation of Object.values(description) as string[]) {
    expect(translation.trim().length).toBeGreaterThan(0);
    expect(translation.trim().length).toBeLessThanOrEqual(4096);
  }
  // The market: details have only these two languages, each up to 16 384 characters; the author up to 128; the repository a URL without credentials.
  expect(Object.keys(details)).toEqual(["en", "zh-CN"]);
  for (const translation of Object.values(details) as string[]) {
    expect(translation.trim().length).toBeGreaterThan(0);
    expect(translation.length).toBeLessThanOrEqual(16_384);
  }
  expect(manifest.author.length).toBeLessThanOrEqual(128);
  const repository = new URL(manifest.repository);
  expect([repository.protocol, repository.username, repository.password]).toEqual(["https:", "", ""]);
  // D28: the six sections of the listing, in the same order in both languages.
  const headings = (markdown: string) => [...markdown.matchAll(/^### (.+)$/gmu)].map(([, title]) => title);
  expect(headings(details.en)).toEqual(["What it does", "How it works", "Main features", "Requirements", "Privacy", "Known limitations"]);
  expect(headings(details["zh-CN"])).toEqual(["做什么", "怎么工作", "主要功能", "要求", "隐私", "已知限制"]);
});

it("packages the manifest, the four entries, the icon and the screenshots, and nothing else", async () => {
  const entries = readZip(await readFile(zipPath()));
  expect([...entries.keys()]).toEqual([
    "assets/icon.png",
    "assets/screenshots/ask-custom-en-light.png",
    "assets/screenshots/chains-zh-dark.png",
    "assets/screenshots/records-zh-light.png",
    "assets/screenshots/settings-en-dark.png",
    "backend/index.mjs",
    "desktop.js",
    "manifest.json",
    "page/index.mjs",
    "web/index.mjs",
  ]);
  // The packaged manifest is the one on disk, and every resource it names is in the package.
  const manifestBytes = entries.get("manifest.json")!;
  expect(sha256(manifestBytes)).toBe(sha256(await readFile(path.join(root, "manifest.json"))));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const named = [manifest.icon, ...manifest.screenshots, manifest.page.entry, manifest.desktop.script, manifest.web.entry, manifest.backend.entry];
  for (const resource of named) expect(entries.has(resource), `${resource} is in the package`).toBe(true);
});

it("ships the screenshots the manifest names, PNG files within the market's limits, byte for byte", async () => {
  const entries = readZip(await readFile(zipPath()));
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  const listed: string[] = manifest.screenshots;
  // The market: at most four, none twice. A Release carries each image again under the last segment of its path (the market compares
  // the bytes), so those names must differ from one another and from the icon's.
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.length).toBeLessThanOrEqual(4);
  expect(new Set(listed).size).toBe(listed.length);
  const assetNames = [manifest.icon, ...listed].map((file: string) => path.posix.basename(file));
  expect(new Set(assetNames).size).toBe(assetNames.length);
  for (const file of listed) {
    expect(file, "lowercase letters, digits and hyphens").toMatch(/^assets\/screenshots\/[a-z0-9]+(?:-[a-z0-9]+)*\.png$/u);
    const packaged = entries.get(file);
    if (!packaged) throw new Error(`${file} is not in the package`);
    expect(sha256(packaged), `${file} is the file in the repository`).toBe(sha256(await readFile(path.join(source, file))));
    // validate-and-build-catalog.mjs validateImage(): the PNG signature; DESKTOP_EXTENSION_SCREENSHOT_MAX_BYTES is 512 KiB.
    expect(packaged.subarray(0, 8).toString("hex"), `${file} signature`).toBe("89504e470d0a1a0a");
    expect(packaged.length, `${file} size`).toBeLessThanOrEqual(512 * 1024);
  }
});

it("passes the market's static scan, which stops eval, new Function and child_process, apart from child_process in the backend", async () => {
  // validate-and-build-catalog.mjs, `checks`, on every script of the package. The market lets child_process through for a backend that
  // its maintainer has approved (`allowChildProcess`), and never for a file of the frontend, so the backend is the one file that names it.
  // Every place that uses it, and what for, is listed in the README and in the manifest's details (test/child-process.test.ts).
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const checks: [string, RegExp][] = [["eval", /\beval\s*\(/u], ["Function constructor", /\bnew\s+Function\b/u], ["child_process", /\bchild_process\b/u]];
  const flagged: Record<string, string[]> = {};
  for (const [file, bytes] of readZip(await readFile(zipPath()))) {
    if (!/\.[cm]?[jt]sx?$/iu.test(file)) continue;
    const code = decoder.decode(bytes);
    const hits = checks.filter(([, pattern]) => pattern.test(code)).map(([label]) => label);
    if (hits.length) flagged[file] = hits;
  }
  expect(flagged).toEqual({ "backend/index.mjs": ["child_process"] });
});

it("carries the packaged Codex icon inside the backend bundle as a data URL, and in no other entry", async () => {
  // W17 (§13): assets/agents/codex.png becomes part of backend/index.mjs, so the package's list of files is the one above.
  const codex = (await readFile(path.join(source, "assets/agents/codex.png"))).toString("base64");
  expect(await readFile(path.join(root, "backend/index.mjs"), "utf8")).toContain(`"data:image/png;base64,${codex}"`);
  for (const file of ["page/index.mjs", "web/index.mjs", "desktop.js"]) {
    expect(await readFile(path.join(root, file), "utf8"), file).not.toContain(codex.slice(0, 200));
  }
});

// Nothing but this test depends on what the icon shows: not the manifest, the build, the readmes or the notice. So changing the icon is
// replacing assets/icon.png, the constant above, and packaging again.
it("ships the public icon byte for byte, a square PNG within the host's icon limit", async () => {
  const icon = readZip(await readFile(zipPath())).get("assets/icon.png");
  if (!icon) throw new Error("assets/icon.png is not in the package");
  expect(sha256(icon)).toBe(PUBLIC_ICON_SHA256);
  expect(sha256(await readFile(path.join(source, "assets/icon.png")))).toBe(PUBLIC_ICON_SHA256);
  // host-runtime.mjs image(): the PNG signature; DESKTOP_EXTENSION_ICON_MAX_BYTES is 128 KiB.
  expect(icon.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(icon.toString("ascii", 12, 16)).toBe("IHDR");
  const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
  expect(width).toBe(height);
  expect(width).toBeGreaterThanOrEqual(64);
  expect(icon.length).toBeLessThanOrEqual(128 * 1024);
});

it("packages to the same bytes every time", async () => {
  const first = await readFile(zipPath());
  await rm(path.join(root, "dist"), { recursive: true });
  packageIn(root);
  expect(sha256(await readFile(zipPath()))).toBe(sha256(first));
});

it("builds four loadable entries and registers every backend method", async () => {
  const readEntry = async (file: string) => {
    const bytes = await readFile(path.join(root, file));
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  };
  const desktop = await readEntry("desktop.js");
  const define = vi.fn();
  runInNewContext(`(function (define) {"use strict";\n${desktop}\n})(define)`, { define });
  expect(define).toHaveBeenCalledExactlyOnceWith({ activate: expect.any(Function) });

  const loadModule = async (file: string) => {
    const script = await readEntry(file);
    const module = `data:text/javascript;base64,${Buffer.from(script).toString("base64")}`;
    return import(/* @vite-ignore */ module);
  };
  const page = await loadModule("page/index.mjs");
  expect(page.mount).toBeTypeOf("function");
  const web = await loadModule("web/index.mjs");
  expect(web.activate).toBeTypeOf("function");
  const backend = await loadModule("backend/index.mjs");
  const handle = vi.fn<BackendContext["handle"]>();
  const controller = backend.activate({ dataDir: root, handle }, { homeDir: root, registerGuards: false, clock: { now: () => 0, setTimeout: () => () => {} } });
  try {
    expect(handle.mock.calls.map(([method]) => method).sort()).toEqual(Object.values(RPC_METHODS).sort());
    const health = handle.mock.calls.find(([method]) => method === RPC_METHODS.healthGet)?.[1];
    expect(await health?.(undefined)).toEqual({ ok: { health: "loading", heartbeatAt: 0, lastScanAt: 0, monitoring: false } });
  } finally {
    controller.dispose();
    await controller.ready;
  }
});

it("types the entry arguments using the host v1 APIs", () => {
  expectTypeOf<typeof import("../src/backend/index.js").activate>().parameter(0).toEqualTypeOf<BackendContext>();
  expectTypeOf<BackendContext["activity"]>().toExtend<HostActivityReader>();
  expectTypeOf<Parameters<DesktopDefine>[0]["activate"]>().parameter(0).toEqualTypeOf<DesktopApi>();
  expectTypeOf<typeof import("../src/web/entry.js").activate>().parameter(0).toEqualTypeOf<WebApi>();
  expectTypeOf<typeof import("../src/page/index.js").mount>().parameters.toEqualTypeOf<[HTMLElement, PageApi]>();
  expectTypeOf<WebApi["navigate"]["openThread"]>().toEqualTypeOf<(threadId: string) => Promise<void>>();
  expectTypeOf<DesktopApi["navigate"]>().toEqualTypeOf<WebApi["navigate"]>();
  expectTypeOf<PageApi["assets"]["url"]>().returns.toEqualTypeOf<Promise<string>>();
});
