import { ChildProcess } from "node:child_process";
import { expect, test, vi } from "vitest";
import { createKeepAwake } from "../../src/node/keep-awake.js";

test("holds one macOS inhibitor tied to the backend PID and releases it once", () => {
  const child = new ChildProcess();
  const kill = vi.spyOn(child, "kill").mockReturnValue(true);
  const unref = vi.spyOn(child, "unref");
  const spawnProcess = vi.fn().mockReturnValue(child);
  const keepAwake = createKeepAwake({ platform: "darwin", spawnProcess });

  keepAwake.release();
  keepAwake.acquire();
  keepAwake.acquire();
  expect(spawnProcess.mock.calls).toEqual([
    ["/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" }],
  ]);
  expect(unref).toHaveBeenCalledOnce();

  keepAwake.release();
  keepAwake.release();
  expect(kill).toHaveBeenCalledOnce();
});

test("can reacquire after an error or exit, and ignores a released child's late exit", () => {
  const first = new ChildProcess();
  const second = new ChildProcess();
  const third = new ChildProcess();
  const fourth = new ChildProcess();
  const kill = vi.spyOn(second, "kill").mockReturnValue(true);
  const spawnProcess = vi.fn()
    .mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third).mockReturnValueOnce(fourth);
  const keepAwake = createKeepAwake({ platform: "darwin", spawnProcess });

  keepAwake.acquire();
  first.emit("error", new Error());
  keepAwake.acquire();
  keepAwake.release();
  expect(kill).toHaveBeenCalledOnce();

  keepAwake.acquire();
  second.emit("exit", 0, null);
  keepAwake.acquire();
  expect(spawnProcess).toHaveBeenCalledTimes(3);

  third.emit("exit", 0, null);
  keepAwake.acquire();
  expect(spawnProcess).toHaveBeenCalledTimes(4);
});

test("handles a spawn failure and retries only when called again", () => {
  const child = new ChildProcess();
  const spawnProcess = vi.fn().mockReturnValue(child).mockImplementationOnce(() => { throw new Error(); });
  const keepAwake = createKeepAwake({ platform: "darwin", spawnProcess });

  expect(() => keepAwake.acquire()).not.toThrow();
  expect(spawnProcess).toHaveBeenCalledOnce();
  keepAwake.acquire();
  expect(spawnProcess).toHaveBeenCalledTimes(2);
});

test("does not spawn a sleep inhibitor on other platforms", () => {
  const spawnProcess = vi.fn();
  const keepAwake = createKeepAwake({ platform: "linux", spawnProcess });

  keepAwake.acquire();
  keepAwake.release();
  expect(spawnProcess).not.toHaveBeenCalled();
});
