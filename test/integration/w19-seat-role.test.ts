import { readdirSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_READ_TIMEOUT_MS } from "../../src/core/limits.js";
import type { Chain, PersistedState } from "../../src/core/model.js";
import type { DelegateStartRequest, GroupSeat } from "../../src/core/ports.js";
import { createHostApi } from "../../src/node/external-api.js";
import { createStore } from "../../src/node/store.js";
import { deferred, eventually, fixture, groupTurnText, NOW, QUOTA } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, MEMBER, ROOM } from "./g2-fixture.js";
import { matchesTest7StateSchema } from "./state-schema.js";

// W19 (design D24, §6.12, §10, §16): starting a successor for a group seat passes the seat's roleSlug.
const ROLE = "copy-editor";
const SUCCESSOR = "successor-1";
const SECOND = "successor-2";
const CHILD_NOTE = "<subagent_notification>Child session finished.</subagent_notification>";

const roleChain: Chain = {
  id: "default",
  name: "Seat role chain",
  whenExhausted: "wait",
  steps: [
    { id: "step-a", harnessId: "codex", modelId: "gpt-6.2-sol", thinkingOptionId: "low", pool: "pool-a", enabled: true },
    { id: "step-b", harnessId: "codex", modelId: "gpt-6.2-fast", thinkingOptionId: "medium", pool: "pool-b", enabled: true },
  ],
};

let h: Fixture | undefined;
const servers = new Set<Server>();

afterEach(async () => {
  vi.restoreAllMocks();
  await h?.cleanup();
  h = undefined;
  await Promise.all([...servers].map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
  servers.clear();
});

async function readBackendLog(f: Fixture): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(f.dataDir, "backend.log"), "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function roleMemberFixture(
  options: Parameters<typeof fixture>[0] = {},
  config: { roleSlug?: string; task?: string; seed?: Partial<PersistedState> } = {},
): Promise<Fixture> {
  const f = await fixture(options);
  await f.seed({ chains: [roleChain], ...config.seed });
  f.host.add(MEMBER.thread, {
    harnessId: "codex",
    title: "Member A",
    task: config.task ?? groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [12, 9] }),
  });
  f.host.status(MEMBER.thread, "failed", QUOTA);
  f.host.addGroup(ROOM.id, ROOM.title, [{
    threadId: MEMBER.thread,
    memberId: MEMBER.id,
    displayName: MEMBER.name,
    ...(config.roleSlug !== undefined ? { roleSlug: config.roleSlug } : {}),
  }]);
  await f.launch();
  return f;
}

const running = (f: Fixture) => () => f.run(MEMBER.thread)?.state === "running";

/** Loopback HTTP server paired with the real `createHostApi`, used to test startDelegation end-to-end. */
async function loopbackStartApi(
  f: Fixture,
  handleStart: (res: ServerResponse, body: DelegateStartRequest) => void,
) {
  const token = `chc_${"a".repeat(43)}`;
  const httpRequests: DelegateStartRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { raw += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(raw) as DelegateStartRequest;
      httpRequests.push(parsed);
      handleStart(res, parsed);
    });
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  const endpoint = new URL(`http://127.0.0.1:${address.port}/`);
  const realApi = createHostApi({
    readCredentials: async () => ({
      connection: { health: "ok", host: { hostGeneration: f.host.generation, pid: process.pid, startedAt: new Date(NOW).toISOString() } },
      endpoint,
      token,
    }),
  });
  f.host.startDelegation = (request, permitSend) => realApi.startDelegation(request, permitSend);
  return { httpRequests };
}

describe("W19 (D24) group seat roleSlug on relay start", () => {
  it.each([
    ["a group-delivered turn", groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [12, 9] })],
    ["a non-group turn (D18 child notification)", CHILD_NOTE],
  ])("passes the seat's roleSlug from the in-memory seat entry on %s without an extra /v1/group/list read", async (_name, task) => {
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE, task });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.host.groupListReads).toEqual([MEMBER.thread]);

    await advanceUntil(f, running(f));
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({
      harnessId: "codex",
      roleSlug: ROLE,
      model: { id: "gpt-6.2-fast" },
      thinkingOptionId: "medium",
    });
    // One read at run creation, one read in #lookSeat before rebind — no redundant read during #start.
    expect(f.host.groupLog).toEqual([
      `list:${MEMBER.thread}`,
      `list:${MEMBER.thread}`,
      `rebind:${SUCCESSOR}`,
      `notice:${ROOM.id}`,
    ]);
  });

  it("reads /v1/group/list once before starting when the backend restarted and has no in-memory seat entry, matching both roomId and memberId", async () => {
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE });
    // Put the member in another room with a different role to prove both roomId and memberId are matched.
    f.host.addGroup("room-other", "Other Room", [{
      threadId: MEMBER.thread, memberId: "member-other", displayName: "Other", roleSlug: "wrong-role",
    }]);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    expect(f.run(MEMBER.thread)?.state).toBe("grace");

    // Simulate backend restart: clears all in-memory Live state while keeping state.json.
    f.host.groupListReads.length = 0;
    f.host.groupLog.length = 0;
    await f.launch();

    await advanceUntil(f, running(f));
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ROLE });
    // Fresh read for origin before start, then #lookSeat before rebind.
    expect(f.host.groupLog).toEqual([
      `list:${MEMBER.thread}`,
      `list:${MEMBER.thread}`,
      `rebind:${SUCCESSOR}`,
      `notice:${ROOM.id}`,
    ]);
  });

  it.each([
    ["fresh seat read fails with error", (f: Fixture) => { f.host.groupApi = "error"; }, "relaySeatRoleReadFailed"],
    ["fresh seat read times out after 8s", (f: Fixture) => {
      let failedOnce = false;
      f.host.onGroupList = async (threadId) => {
        if (!failedOnce) {
          failedOnce = true;
          return await deferred<GroupSeat[]>().promise;
        }
        return f.host.seatsFor(threadId);
      };
    }, "relaySeatRoleReadFailed"],
    ["seat entry has no roleSlug", (f: Fixture) => {
      delete f.host.groups.get(ROOM.id)!.members[0]!.roleSlug;
    }, "relaySeatRoleAbsent"],
    ["seat entry has non-string roleSlug", (f: Fixture) => {
      f.host.groups.get(ROOM.id)!.members[0]!.roleSlug = 123 as unknown as string;
    }, "relaySeatRoleAbsent"],
  ])("starts without roleSlug and logs a tag when %s", async (_name, arrange, expectedLog) => {
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await f.launch(); // restart so #start must do a fresh read
    f.host.groupListReads.length = 0;

    arrange(f);
    // For the error case, restore groupApi once #start has dispatched so rebind can finish normally.
    const restoreAfterStart = f.host.groupApi === "error";
    if (restoreAfterStart) {
      f.host.onStart = (request) => {
        f.host.groupApi = "ok";
        return f.host.accept(request);
      };
    }

    await advanceUntil(f, running(f), 300_000 + HOST_READ_TIMEOUT_MS);
    expect(f.host.requests).toHaveLength(1);
    expect(Object.hasOwn(f.host.requests[0]!, "roleSlug")).toBe(false);
    expect(f.host.rebinds).toEqual([{ roomId: ROOM.id, memberId: MEMBER.id, threadId: SUCCESSOR, redeliverFrom: 9 }]);

    const logs = await readBackendLog(f);
    expect(logs.some((entry) => entry.taskName === expectedLog)).toBe(true);
    // Log must not leak ids or role slugs.
    expect(JSON.stringify(logs)).not.toContain(ROLE);
    expect(JSON.stringify(logs)).not.toContain(ROOM.id);
    expect(JSON.stringify(logs)).not.toContain(MEMBER.thread);
  });

  it("never reads /v1/group/list at start and never attaches roleSlug for an ordinary non-seated run", async () => {
    const f = h = await fixture();
    await f.seed({ chains: [roleChain] });
    f.host.add("ordinary-1", { harnessId: "codex", title: "Ordinary", task: "Regular work" });
    f.host.status("ordinary-1", "failed", QUOTA);
    await f.launch();

    await f.active.reportFailure(f.host.failure("ordinary-1"));
    // One seat check during failure routing (D18), zero seats held -> ordinary run without `group`.
    expect(f.run("ordinary-1")).not.toHaveProperty("group");
    f.host.groupListReads.length = 0;

    await advanceUntil(f, () => f.run("ordinary-1")?.state === "running");
    expect(f.host.groupListReads).toEqual([]);
    expect(f.host.requests).toHaveLength(1);
    expect(Object.hasOwn(f.host.requests[0]!, "roleSlug")).toBe(false);
  });

  it("carries the same seat roleSlug across multiple batons, including after a restart while running", async () => {
    const threeStepChain: Chain = {
      id: "default",
      name: "Three step chain",
      whenExhausted: "wait",
      steps: [
        { id: "step-a", harnessId: "codex", modelId: "gpt-6.2-sol", pool: "pool-a", enabled: true },
        { id: "step-b", harnessId: "codex", modelId: "gpt-6.2-fast", pool: "pool-b", enabled: true },
        { id: "step-c", harnessId: "codex", modelId: "gpt-6.2-mini", pool: "pool-c", enabled: true },
      ],
    };
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE, seed: { chains: [threeStepChain] } });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ROLE });
    expect(f.run(MEMBER.thread)?.group?.seatedThreadId).toBe(SUCCESSOR);

    // Baton 1 fails -> Baton 2 starts in same process (uses cached roleSlug, no extra group/list before start).
    f.host.groupLog.length = 0;
    f.host.threads.get(SUCCESSOR)!.task = CHILD_NOTE;
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f)() && f.run(MEMBER.thread)!.batons.length === 3);
    expect(f.host.requests[1]).toMatchObject({ roleSlug: ROLE });
    expect(f.host.groupLog).toEqual([`list:${SUCCESSOR}`, `rebind:${SECOND}`, `notice:${ROOM.id}`]);

    // Restart backend while baton 2 (SECOND) is running, then let baton 2 fail:
    // fresh read must query seatedThreadId (SECOND), NOT origin.threadId (MEMBER.thread).
    await f.launch();
    f.host.groupListReads.length = 0;
    f.host.threads.get(SECOND)!.task = CHILD_NOTE;
    f.host.status(SECOND, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 3 && running(f)() && f.run(MEMBER.thread)!.batons.length === 4);
    expect(f.host.requests[2]).toMatchObject({ roleSlug: ROLE });
    expect(f.host.groupListReads[0]).toBe(SECOND);
  });

  it("caches the seat roleSlug observed in #lookSeat after a restart during confirming so the next baton needs no extra read", async () => {
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE });
    // Hold the first confirmation read so we can restart while in `confirming`.
    const holdConfirm = deferred<void>();
    let held = false;
    f.host.onMessages = async (id, range) => {
      if (id === SUCCESSOR && !held) {
        held = true;
        await holdConfirm.promise;
      }
      return f.host.messages(id);
    };
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "confirming");
    delete f.host.onMessages;
    holdConfirm.resolve();

    // Restart while in confirming: #lookSeat reads the seat and caches roleSlug in memory.
    await f.launch();
    await advanceUntil(f, running(f));
    expect(f.run(MEMBER.thread)?.group?.seatedThreadId).toBe(SUCCESSOR);

    // Baton 1 fails -> baton 2 starts using the roleSlug cached by #lookSeat, with no extra group/list before start.
    f.host.groupLog.length = 0;
    f.host.threads.get(SUCCESSOR)!.task = CHILD_NOTE;
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f)() && f.run(MEMBER.thread)!.batons.length === 3);
    expect(f.host.requests[1]).toMatchObject({ roleSlug: ROLE });
    expect(f.host.groupLog).toEqual([`list:${SUCCESSOR}`, `rebind:${SECOND}`, `notice:${ROOM.id}`]);
  });

  it("end-to-end: falls back without roleSlug on HTTP 400 ROLE_NOT_FOUND with same requestId, logs relayStartRoleDropped, and completes seat handoff", async () => {
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE });
    let count = 0;
    const { httpRequests } = await loopbackStartApi(f, (res, body) => {
      count++;
      if (count === 1) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "ROLE_NOT_FOUND", message: "Role not found" } }));
        return;
      }
      f.host.add("http-successor-1", { cwd: body.cwd, harnessId: body.harnessId, task: body.task });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        threadId: "http-successor-1",
        configuration: { effective: { effectiveModel: { id: "gpt-6.2-fast" } } },
      }));
    });

    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));

    expect(httpRequests).toHaveLength(2);
    expect(httpRequests[0]).toMatchObject({ roleSlug: ROLE });
    expect(Object.hasOwn(httpRequests[1]!, "roleSlug")).toBe(false);
    expect(httpRequests[1]!.requestId).toBe(httpRequests[0]!.requestId);
    expect(f.run(MEMBER.thread)?.group?.seatedThreadId).toBe("http-successor-1");
    expect(f.host.rebinds).toEqual([{ roomId: ROOM.id, memberId: MEMBER.id, threadId: "http-successor-1", redeliverFrom: 9 }]);

    const logs = await readBackendLog(f);
    expect(logs.some((entry) => entry.taskName === "relayStartRoleDropped")).toBe(true);
  });

  it("end-to-end (correction): treats HTTP 400 INVALID_ARGUMENT on a role start as a normal rejection without resending", async () => {
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE });
    let count = 0;
    const { httpRequests } = await loopbackStartApi(f, (res, body) => {
      count++;
      if (count === 1) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INVALID_ARGUMENT", message: "Model is unavailable" } }));
        return;
      }
      f.host.add("http-successor-2", { cwd: body.cwd, harnessId: body.harnessId, task: body.task });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ threadId: "http-successor-2" }));
    });

    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));

    // Attempt 1 (step-b) got INVALID_ARGUMENT -> rejected, NO same-requestId resend -> moved to step-a with new requestId.
    expect(httpRequests).toHaveLength(2);
    expect(httpRequests[0]).toMatchObject({ roleSlug: ROLE, model: { id: "gpt-6.2-fast" } });
    expect(httpRequests[1]).toMatchObject({ roleSlug: ROLE, model: { id: "gpt-6.2-sol" } });
    expect(httpRequests[1]!.requestId).not.toBe(httpRequests[0]!.requestId);
    const run = f.run(MEMBER.thread)!;
    expect(run.attempts[0]).toMatchObject({ outcome: "rejected", errorCode: "INVALID_ARGUMENT", stepId: "step-b" });
    expect(run.deadSteps).toContain("step-b");
    expect(run.attempts[1]).toMatchObject({ outcome: "accepted", threadId: "http-successor-2", stepId: "step-a" });
  });

  it.each(["timeout", "disconnect"] as const)(
    "end-to-end (correction): does not resend a role start after %s, marks attempt unclear, and holds in needsUser",
    async (scenario) => {
      const f = h = await roleMemberFixture({}, { roleSlug: ROLE });
      const abort = new AbortController();
      if (scenario === "timeout") vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
      const { httpRequests } = await loopbackStartApi(f, (res) => {
        if (scenario === "disconnect") {
          res.destroy();
          return;
        }
        abort.abort();
      });

      await f.active.reportFailure(f.host.failure(MEMBER.thread));
      await advanceUntil(f, () => f.run(MEMBER.thread)?.state === "needsUser");

      expect(httpRequests).toHaveLength(1);
      expect(httpRequests[0]).toMatchObject({ roleSlug: ROLE });
      const run = f.run(MEMBER.thread)!;
      expect(run.state).toBe("needsUser");
      expect(run.hold).toBe(true);
      expect(run.attempts).toHaveLength(1);
      expect(run.attempts[0]).toMatchObject({ outcome: "unclear" });
      expect(f.host.rebinds).toEqual([]);
    },
  );

  it("writes state.json strictly compatible with test.7 (26b3f87) and persists no role fields or extra files", async () => {
    const f = h = await roleMemberFixture({}, { roleSlug: ROLE });
    // Simulate a role-dropped start on baton 1 and a normal role start on baton 2.
    let startCount = 0;
    f.host.onStart = (request) => {
      startCount++;
      const accepted = f.host.accept(request);
      if (startCount === 1 && accepted.outcome === "accepted") return { ...accepted, roleDropped: true };
      return accepted;
    };

    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f));

    f.host.threads.get(SUCCESSOR)!.task = CHILD_NOTE;
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f)() && f.run(MEMBER.thread)!.batons.length === 3);

    const rawText = await readFile(path.join(f.dataDir, "state.json"), "utf8");
    const parsed = JSON.parse(rawText) as unknown;
    expect(matchesTest7StateSchema(parsed)).toBe(true);
    expect(rawText).not.toContain("roleSlug");
    expect(rawText).not.toContain("roleDropped");
    expect(rawText).not.toContain(ROLE);
    await expect(createStore(f.dataDir).readState()).resolves.toMatchObject({
      runs: [expect.objectContaining({ state: "running", group: expect.objectContaining({ seatedThreadId: SECOND }) })],
    });
    let files: string[] = [];
    await eventually(() => {
      files = readdirSync(f.dataDir);
      expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);
    });
    expect(files.filter((name) => name !== "state.json" && name !== "links.json")).toEqual(
      files.filter((name) => name.startsWith("backend.log")),
    );
  });
});
