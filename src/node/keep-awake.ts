import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { KeepAwake } from "../core/ports.js";

export function createKeepAwake({
  platform = process.platform,
  spawnProcess = spawn,
}: {
  platform?: NodeJS.Platform;
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
} = {}): KeepAwake {
  let child: ChildProcess | undefined;

  return {
    acquire() {
      if (platform !== "darwin" || child) return;
      try {
        const started = spawnProcess("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
        child = started;
        const clear = () => {
          if (child === started) child = undefined;
        };
        started.on("error", clear);
        started.once("exit", clear);
        started.unref();
      } catch {
        child = undefined;
      }
    },
    release() {
      const started = child;
      child = undefined;
      started?.kill();
    },
  };
}
