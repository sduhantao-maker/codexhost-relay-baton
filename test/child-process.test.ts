import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// D28. The market stops `child_process` in a package, and a plugin that uses it goes to a person for review. The README, the manifest's
// details and the review request list every place that starts a program, and what for. This test keeps that list true: another place,
// another program or another git command makes it fail, and then those texts and the review request are brought up to date first.
const source = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : /\.ts$/u.test(entry.name) ? [file] : [];
  });
}
const inSource = sourceFiles(source).map((file) => ({ name: path.relative(path.dirname(source), file).split(path.sep).join("/"), text: readFileSync(file, "utf8") }));
const text = (name: string) => inSource.find((file) => file.name === name)!.text;

it("starts a program in three files only, and in each of them one program", () => {
  const using = inSource.filter(({ text: code }) => /\bchild_process\b/u.test(code)).map(({ name }) => name);
  expect(using).toEqual(["src/node/keep-awake.ts", "src/node/notify.ts", "src/node/workspace.ts"]);
  // The program that each one starts, as the first argument of its one call.
  expect([...text("src/node/notify.ts").matchAll(/\bspawnProcess\(\s*"([^"]+)"/gu)].map(([, command]) => command)).toEqual(["/usr/bin/osascript"]);
  expect([...text("src/node/keep-awake.ts").matchAll(/\bspawnProcess\(\s*"([^"]+)"/gu)].map(([, command]) => command)).toEqual(["/usr/bin/caffeinate"]);
  expect([...text("src/node/workspace.ts").matchAll(/\bexecFile\(\s*"([^"]+)"/gu)].map(([, command]) => command)).toEqual(["git"]);
  // Nothing goes through a shell. (A method called `exec`, such as a regular expression's, is not the function of that name.)
  for (const { name, text: code } of inSource) {
    expect(/(?<![.\w$])(?:exec|execSync|spawnSync|execFileSync|fork)\(/u.test(code), `${name} starts nothing through a shell or synchronously`).toBe(false);
    expect(/shell:\s*true/u.test(code), `${name} uses no shell`).toBe(false);
  }
});

it("runs git only to read: the branch, the head, the status and the change summary of the working folder", () => {
  const calls = [...text("src/node/workspace.ts").matchAll(/\breadGit\(cwd, \[([^\]]*)\]/gu)]
    .map(([, args]) => args!.replace(/"/gu, "").split(",").map((argument) => argument.trim()).join(" "));
  expect(calls).toEqual([
    "rev-parse --show-toplevel",
    "rev-parse --abbrev-ref HEAD",
    "rev-parse HEAD",
    "status --short",
    "-c diff.autoRefreshIndex=false diff --stat --no-ext-diff --no-textconv",
  ]);
  // No optional lock, no file system monitor, no lazy fetch: git does not write to the repository or reach out for objects.
  const workspace = text("src/node/workspace.ts");
  expect(workspace).toContain('"--no-optional-locks"');
  expect(workspace).toContain('"core.fsmonitor=false"');
  expect(workspace).toContain('GIT_NO_LAZY_FETCH: "1"');
});

it("sends nothing over the network but its requests to the CodexHost on this computer", () => {
  // The README and the details say the backend talks only to the local public interface of CodexHost.
  const networked = inSource.filter(({ text: code }) => /\bfetch\(|node:https?\b|node:net\b|node:tls\b|node:dgram\b|new WebSocket\(|XMLHttpRequest|sendBeacon/u.test(code));
  expect(networked.map(({ name }) => name)).toEqual(["src/node/external-api.ts"]);
  const api = text("src/node/external-api.ts");
  expect([...new Set([...api.matchAll(/from "(node:https?|node:net|node:tls)"/gu)].map(([, module]) => module))]).toEqual(["node:http"]);
  // The address is the one in the credentials file, which the credentials reader accepts only as http://127.0.0.1:<port>/.
  expect(api).toContain("new URL(route, credentials.endpoint)");
  expect(text("src/node/credentials.ts")).toContain(String.raw`/^http:\/\/127\.0\.0\.1:(\d+)\/?$/u`);
});
