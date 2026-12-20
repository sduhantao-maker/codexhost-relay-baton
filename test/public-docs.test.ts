import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// D28. The files that a visitor of the public repository reads first. They are the same files in the repository of the author, so they
// are checked there and in the public copy.
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("manifest.json")) as { version: string; screenshots: string[] };
const packageJson = JSON.parse(read("package.json")) as { version: string; license: string };
const readmes = ["README.md", "README.zh-CN.md"];

/** The targets of the Markdown links and images of a file, without the web addresses, the anchors and the mail addresses. */
function localTargets(markdown: string): string[] {
  return [...markdown.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)|<img\b[^>]*\bsrc="([^"]+)"/gu)]
    .map((match) => (match[1] ?? match[2])!)
    .filter((target) => !/^(?:[a-z][a-z0-9+.-]*:|#)/iu.test(target))
    .map((target) => decodeURIComponent(target.split("#")[0]!));
}

describe.each([...readmes, "NOTICE.md"])("%s", (file) => {
  it("links only to files that are in the repository", () => {
    const targets = localTargets(read(file));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(existsSync(path.join(root, target)), `${file} links to ${target}`).toBe(true);
  });
});

describe.each(readmes)("%s, the picture of the listing", (file) => {
  it("shows every screenshot of the manifest", () => {
    const shown = localTargets(read(file));
    for (const screenshot of manifest.screenshots) expect(shown, `${file} shows ${screenshot}`).toContain(screenshot);
  });
});

it("has the two readmes side by side: the same sections, the same pictures, a link to each other", () => {
  const [english, chinese] = readmes.map(read) as [string, string];
  const outline = (markdown: string) => [...markdown.replace(/```[\s\S]*?```/gu, "").matchAll(/^(#{2,3}) /gmu)].map(([, level]) => level);
  expect(outline(chinese)).toEqual(outline(english));
  expect(localTargets(chinese).filter((target) => target.startsWith("assets/"))).toEqual(localTargets(english).filter((target) => target.startsWith("assets/")));
  expect(english).toContain("(README.zh-CN.md)");
  expect(chinese).toContain("(README.md)");
});

it("says in both readmes where the plugin starts programs, as many as the sources do (test/child-process.test.ts)", () => {
  for (const file of readmes) {
    const text = read(file);
    for (const needle of ["`osascript`", "`caffeinate -i -w", "`git`", "src/node/notify.ts", "src/node/keep-awake.ts", "src/node/workspace.ts"]) {
      expect(text, `${file} names ${needle}`).toContain(needle);
    }
  }
});

it("starts the changelog with the version of the manifest, and the version agrees everywhere", () => {
  expect(packageJson.version).toBe(manifest.version);
  expect(/^## (\S+) \((\d{4}-\d{2}-\d{2})\)$/mu.exec(read("CHANGELOG.md"))?.[1]).toBe(manifest.version);
});

it("holds the licenses that package.json names: the LGPL-3.0, and the GPL-3.0 that it refers to", () => {
  expect(packageJson.license).toBe("LGPL-3.0-only");
  expect(read("LICENSE")).toMatch(/^\s*GNU LESSER GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/u);
  expect(read("COPYING.txt")).toMatch(/^\s*GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/u);
  for (const file of [...readmes, "NOTICE.md"]) expect(read(file), file).toContain("LGPL-3.0-only");
});
