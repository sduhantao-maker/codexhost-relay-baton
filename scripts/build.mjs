import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build } from "esbuild";
import { packageFiles, zip } from "./package.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
if (manifest.id !== "relay-baton") throw new Error("Expected the relay-baton extension ID");
const icon = "assets/icon.png";
if (manifest.icon !== icon) throw new Error(`Expected manifest.icon to be ${icon}`);
// D28: the screenshots that the manifest names go into the package, which is where the market takes them from. Its limits are four at
// most, none twice, and 512 KiB each. The icon's limit, 128 KiB, is checked by test/build.test.ts.
const screenshots = manifest.screenshots ?? [];
if (screenshots.length > 4 || new Set(screenshots).size !== screenshots.length) throw new Error("Expected at most four screenshots, none twice");
const targets = [
  ["desktop", "script", "desktop.js", "src/desktop/entry.ts", "browser", "iife"],
  ["web", "entry", "web/index.mjs", "src/web/entry.ts", "browser", "esm"],
  ["page", "entry", "page/index.mjs", "src/page/index.ts", "browser", "esm"],
  ["backend", "entry", "backend/index.mjs", "src/backend/index.ts", "node", "esm"],
];

for (const [kind, field, file, source, platform, format] of targets) {
  if (manifest[kind]?.[field] !== file) throw new Error(`Expected manifest.${kind}.${field} to be ${file}`);
  const { outputFiles: [output] } = await build({
    absWorkingDir: root,
    entryPoints: [source],
    bundle: true,
    write: false,
    tsconfigRaw: {},
    legalComments: "inline",
    // The backend's packaged agent icon becomes part of its code, so that the package lists no extra file (design §13).
    loader: { ".png": "dataurl" },
    platform,
    format,
    target: platform === "node" ? "node22" : "es2022",
  });
  if (kind === "desktop") {
    new Script(`(function (define) {"use strict";\n${output.text}\n})`);
  } else if (platform === "browser") {
    // The host loads each frontend as a self-contained module.
    if (/^\s*import[\s{*"']/mu.test(output.text) || /\bimport\s*\(/u.test(output.text))
      throw new Error(`${file} must be a single self-contained module`);
  } else {
    for (const [, specifier] of output.text.matchAll(/\bfrom\s*["']([^"']+)["']/gu)) {
      if (!specifier.startsWith("node:")) throw new Error(`${file} imports ${specifier}; expected a node: builtin`);
    }
  }
  const outputPath = path.join(root, file);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, output.contents);
}

const files = await packageFiles(root, [...targets.map(([, , file]) => file), icon, ...screenshots]);
for (const [file, bytes] of files) {
  if (screenshots.includes(file) && bytes.length > 512 * 1024) throw new Error(`${file} exceeds the market's screenshot size limit`);
}
if (process.argv.includes("--zip")) {
  const outputPath = path.join(root, "dist", `${manifest.id}.zip`);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, zip(files));
  console.log(path.relative(root, outputPath));
}
