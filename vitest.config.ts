import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [{
    // The same as esbuild's `dataurl` loader for a PNG in scripts/build.mjs: the module's default export is the data URL.
    name: "png-data-url",
    enforce: "pre",
    load(id) {
      const file = id.split("?")[0]!;
      return file.endsWith(".png")
        ? `export default ${JSON.stringify(`data:image/png;base64,${readFileSync(file).toString("base64")}`)};`
        : null;
    },
  }],
  test: {
    // Let jsdom supply localStorage on Node versions that have their own.
    execArgv: process.allowedNodeEnvironmentFlags.has("--no-experimental-webstorage")
      ? ["--no-experimental-webstorage"]
      : [],
  },
});
