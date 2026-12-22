import { readdirSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadRoles } from "../../src/backend/thread-roles.js";
import { HOST_READ_TIMEOUT_MS } from "../../src/core/limits.js";
import type { Chain } from "../../src/core/model.js";
import type { DelegateStartRequest } from "../../src/core/ports.js";
import { createHostApi } from "../../src/node/external-api.js";
import { createStore } from "../../src/node/store.js";
import { deferred, eventually, fixture, groupTurnText, NOW, QUOTA, WORK } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { advanceUntil, MEMBER, ROOM } from "./g2-fixture.js";
import { matchesTest7StateSchema } from "./state-schema.js";

// W21 (design D26, §6.12, §10, §16): a start takes the role of the conversation it takes over from. For a group seat the seat's
// own role comes first, and the conversation's own role is used when the seat has none.
const ORIGIN = "origin-1";
const ADVISOR = "reviewer";
const CHECKER = "fact-checker";
const SEAT_ROLE = "copy-editor";
const SUCCESSOR = "successor-1";

const roleChain: Chain = {
  id: "default",
  name: "Thread role chain",
  whenExhausted: "wait",
  steps: [
    { id: "step-a", harnessId: "codex", modelId: "gpt-6.2-sol", thinkingOptionId: "low", pool: "pool-a", enabled: true },
    { id: "step-b", harnessId: "codex", modelId: "gpt-6.2-fast", thinkingOptionId: "medium", pool: "pool-b", enabled: true },
  ],
};

/** A memory that never remembers: every start has to read the conversation it takes over from (a backend that has just restarted). */
class ForgetfulRoles extends ThreadRoles {
  override note(): void {}
}

/** A memory that also records what it was told. */
class RecordingRoles extends ThreadRoles {
  readonly notes: { threadId: string; roleSlug?: string }[] = [];
  clears = 0;
  override note(entry: { threadId: string; roleSlug?: string }): void {
    this.notes.push({ threadId: entry.threadId, ...(entry.roleSlug === undefined ? {} : { roleSlug: entry.roleSlug }) });
    super.note(entry);
  }
  override clear(): void {
    this.clears++;
    super.clear();
  }
}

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

/** An ordinary (not seated) conversation that ran out of quota, with the role the host gives it, if any. */
async function ordinaryFixture(config: { role?: string; roles?: ThreadRoles } = {}): Promise<Fixture> {
  const f = await fixture(config.roles === undefined ? {} : { threadRoles: config.roles });
  await f.seed({ chains: [roleChain] });
  f.host.add(ORIGIN, {
    harnessId: "codex", title: "Ordinary", task: "Regular work", ...(config.role === undefined ? {} : { roleSlug: config.role }),
  });
  f.host.status(ORIGIN, "failed", QUOTA);
  await f.launch();
  return f;
}

/** A group member that ran out of quota: the seat's role and the member conversation's own role are separate. */
async function seatFixture(config: { seatRole?: string; threadRole?: string; roles?: ThreadRoles } = {}): Promise<Fixture> {
  const f = await fixture(config.roles === undefined ? {} : { threadRoles: config.roles });
  await f.seed({ chains: [roleChain] });
  f.host.add(MEMBER.thread, {
    harnessId: "codex", title: "Member A", task: groupTurnText({ room: ROOM.title, you: MEMBER.name, seqs: [12, 9] }),
    ...(config.threadRole === undefined ? {} : { roleSlug: config.threadRole }),
  });
  f.host.status(MEMBER.thread, "failed", QUOTA);
  f.host.addGroup(ROOM.id, ROOM.title, [{
    threadId: MEMBER.thread, memberId: MEMBER.id, displayName: MEMBER.name,
    ...(config.seatRole === undefined ? {} : { roleSlug: config.seatRole }),
  }]);
  await f.launch();
  return f;
}

const running = (f: Fixture, origin: string) => () => f.run(origin)?.state === "running";

/** The reads of `threadId` that the host got while the run was in `starting`, i.e. while the start request was being made. */
function readsWhileStarting(f: Fixture, origin: string, threadId: string): string[] {
  const reads: string[] = [];
  const note = (id: string) => { if (id === threadId && f.run(origin)?.state === "starting") reads.push(id); };
  f.host.onResult = (id) => { note(id); return f.host.result(id); };
  f.host.onMessages = (id) => { note(id); return f.host.messages(id); };
  return reads;
}

/** The first start gives the successor that role (or none), whatever the request asked for, like a host that has its own say. */
function successorGetsRole(f: Fixture, role: string | undefined): void {
  let first = true;
  f.host.onStart = (request) => {
    const accepted = f.host.accept(request);
    if (first && accepted.outcome === "accepted") {
      first = false;
      const { view } = f.host.threads.get(accepted.threadId)!;
      if (role === undefined) delete view.roleSlug;
      else view.roleSlug = role;
    }
    return accepted;
  };
}

describe("W21 (D26) an ordinary run takes the role of the conversation it takes over from", () => {
  it("passes the origin's own role on the first start", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ harnessId: "codex", roleSlug: ADVISOR, model: { id: "gpt-6.2-fast" }, thinkingOptionId: "medium" });
    expect(f.host.threads.get(SUCCESSOR)!.view.roleSlug).toBe(ADVISOR);
  });

  it("starts as before, with no roleSlug and no extra read, when the host gives the origin no role (a host before 0.49.0, or none)", async () => {
    const f = h = await ordinaryFixture();
    const reads = readsWhileStarting(f, ORIGIN, ORIGIN);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    expect(f.host.requests).toHaveLength(1);
    expect(Object.hasOwn(f.host.requests[0]!, "roleSlug")).toBe(false);
    expect(reads).toEqual([]);
  });

  it("asks for no more reads at start when the memory already holds the origin's role", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
    const reads = readsWhileStarting(f, ORIGIN, ORIGIN);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ADVISOR });
    expect(reads).toEqual([]);
  });

  it("still carries the role after the backend restarted while the run waited", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
    await f.active.reportFailure(f.host.failure(ORIGIN));
    expect(f.run(ORIGIN)?.state).toBe("grace");
    await f.launch();
    await advanceUntil(f, running(f, ORIGIN));
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ADVISOR });
  });

  it.each([
    ["a role of its own", CHECKER, { roleSlug: CHECKER }],
    ["no role", undefined, undefined],
  ])("takes the role of the baton it replaces, not the origin's: the first baton has %s", async (_name, batonRole, expected) => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
    successorGetsRole(f, batonRole);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ADVISOR });

    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f, ORIGIN)() && f.run(ORIGIN)!.batons.length === 3);
    expect(f.host.requests).toHaveLength(2);
    if (expected) expect(f.host.requests[1]).toMatchObject(expected);
    else expect(Object.hasOwn(f.host.requests[1]!, "roleSlug")).toBe(false);
  });

  it("hands the role down a whole chain when each baton is read with it", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f, ORIGIN)() && f.run(ORIGIN)!.batons.length === 3);
    expect(f.host.requests.map((request) => request.roleSlug)).toEqual([ADVISOR, ADVISOR]);
  });
});

describe("W21 (D26) a start reads the conversation once when the backend has no memory of it", () => {
  it("reads it once before the request is made and carries its role", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR, roles: new ForgetfulRoles() });
    const reads = readsWhileStarting(f, ORIGIN, ORIGIN);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ADVISOR });
    expect(reads).toEqual([ORIGIN]);
    const logs = await readBackendLog(f);
    expect(logs.some((entry) => typeof entry.taskName === "string" && entry.taskName.startsWith("relayThreadRole"))).toBe(false);
  });

  it("reads it once and starts without a role, and logs nothing, when it turns out to have none", async () => {
    const f = h = await ordinaryFixture({ roles: new ForgetfulRoles() });
    const reads = readsWhileStarting(f, ORIGIN, ORIGIN);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    expect(Object.hasOwn(f.host.requests[0]!, "roleSlug")).toBe(false);
    expect(reads).toEqual([ORIGIN]);
    const logs = await readBackendLog(f);
    expect(logs.some((entry) => typeof entry.taskName === "string" && entry.taskName.startsWith("relayThreadRole"))).toBe(false);
  });

  it("reads the baton it replaces, not the origin, for the second start", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR, roles: new ForgetfulRoles() });
    successorGetsRole(f, CHECKER);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    f.host.status(SUCCESSOR, "failed", QUOTA);
    const reads = readsWhileStarting(f, ORIGIN, SUCCESSOR);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f, ORIGIN)() && f.run(ORIGIN)!.batons.length === 3);
    expect(f.host.requests[1]).toMatchObject({ roleSlug: CHECKER });
    expect(reads).toEqual([SUCCESSOR]);
  });

  it.each([
    ["fails", (f: Fixture) => {
      f.host.onResult = (id) => {
        if (id === ORIGIN && f.run(ORIGIN)?.state === "starting") throw Object.assign(new Error("Synthetic read failure"), { code: "HTTP_ERROR" });
        return f.host.result(id);
      };
    }],
    ["times out after 8s", (f: Fixture) => {
      f.host.onResult = (id) => {
        if (id === ORIGIN && f.run(ORIGIN)?.state === "starting") return deferred<ReturnType<Fixture["host"]["result"]>>().promise;
        return f.host.result(id);
      };
    }],
    ["answers for another conversation", (f: Fixture) => {
      f.host.onResult = (id) => {
        const view = f.host.result(id);
        return id === ORIGIN && f.run(ORIGIN)?.state === "starting" ? { ...view, threadId: "other-thread", roleSlug: CHECKER } : view;
      };
    }],
  ])("starts without a role and logs one tag when the read %s", async (_name, arrange) => {
    const f = h = await ordinaryFixture({ role: ADVISOR, roles: new ForgetfulRoles() });
    arrange(f);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN), 300_000 + HOST_READ_TIMEOUT_MS);
    expect(f.host.requests).toHaveLength(1);
    expect(Object.hasOwn(f.host.requests[0]!, "roleSlug")).toBe(false);
    const logs = await readBackendLog(f);
    expect(logs.filter((entry) => entry.taskName === "relayThreadRoleReadFailed")).toHaveLength(1);
    // Task name only: no conversation id and no role in the log.
    const text = JSON.stringify(logs);
    for (const secret of [ADVISOR, CHECKER, ORIGIN, "other-thread"]) expect(text).not.toContain(secret);
  });
});

describe("W21 (D26) a group seat run: the seat's role first, then the member conversation's own", () => {
  it.each([
    ["the memory holds the member's role", undefined],
    ["the memory is empty", () => new ForgetfulRoles()],
  ])("uses the seat's role over the member's own, and reads nothing for it, when %s", async (_name, roles) => {
    const f = h = await seatFixture({ seatRole: SEAT_ROLE, threadRole: ADVISOR, ...(roles ? { roles: roles() } : {}) });
    const reads = readsWhileStarting(f, MEMBER.thread, MEMBER.thread);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f, MEMBER.thread));
    expect(f.host.requests).toHaveLength(1);
    expect(f.host.requests[0]).toMatchObject({ roleSlug: SEAT_ROLE });
    expect(reads).toEqual([]);
  });

  it.each([
    ["the memory holds the member's role", undefined, []],
    ["the memory is empty, so the member is read once", () => new ForgetfulRoles(), [MEMBER.thread]],
  ])("uses the member's own role when the seat has none, when %s", async (_name, roles, expectedReads) => {
    const f = h = await seatFixture({ threadRole: ADVISOR, ...(roles ? { roles: roles() } : {}) });
    const reads = readsWhileStarting(f, MEMBER.thread, MEMBER.thread);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f, MEMBER.thread));
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ADVISOR });
    expect(reads).toEqual(expectedReads);
    expect(f.run(MEMBER.thread)?.group?.seatedThreadId).toBe(SUCCESSOR);
  });

  it("carries no role when neither the seat nor the member has one", async () => {
    const f = h = await seatFixture();
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f, MEMBER.thread));
    expect(Object.hasOwn(f.host.requests[0]!, "roleSlug")).toBe(false);
  });

  it("does not take the member's role when the seat could not be read, since the seat may have a role of its own", async () => {
    const f = h = await seatFixture({ seatRole: SEAT_ROLE, threadRole: ADVISOR });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await f.launch(); // restart: the seat entry is no longer in memory, so #start reads it
    f.host.groupApi = "error";
    f.host.onStart = (request) => {
      f.host.groupApi = "ok";
      return f.host.accept(request);
    };
    await advanceUntil(f, running(f, MEMBER.thread), 300_000 + HOST_READ_TIMEOUT_MS);
    expect(f.host.requests).toHaveLength(1);
    expect(Object.hasOwn(f.host.requests[0]!, "roleSlug")).toBe(false);
    expect((await readBackendLog(f)).some((entry) => entry.taskName === "relaySeatRoleReadFailed")).toBe(true);
  });

  it("falls back to the member's role when the seat entry was read after a restart and has no role", async () => {
    const f = h = await seatFixture({ threadRole: ADVISOR });
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await f.launch();
    f.host.groupListReads.length = 0;
    await advanceUntil(f, running(f, MEMBER.thread));
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ADVISOR });
    expect(f.host.groupListReads[0]).toBe(MEMBER.thread);
  });

  it("takes the role of the baton that holds the seat for the next start", async () => {
    const f = h = await seatFixture({ threadRole: ADVISOR });
    successorGetsRole(f, CHECKER);
    await f.active.reportFailure(f.host.failure(MEMBER.thread));
    await advanceUntil(f, running(f, MEMBER.thread));
    expect(f.host.requests[0]).toMatchObject({ roleSlug: ADVISOR });
    f.host.threads.get(SUCCESSOR)!.task = "<subagent_notification>Child session finished.</subagent_notification>";
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f, MEMBER.thread)() && f.run(MEMBER.thread)!.batons.length === 3);
    expect(f.host.requests[1]).toMatchObject({ roleSlug: CHECKER });
  });
});

/** Loopback HTTP server paired with the real `createHostApi`, so `startDelegation` runs end to end. */
async function loopbackStartApi(f: Fixture, handleStart: (res: ServerResponse, body: DelegateStartRequest) => void) {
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

describe("W21 (D26) the fallback when the host does not know the role, on an ordinary run", () => {
  it("resends once without roleSlug and with the same requestId on HTTP 400 ROLE_NOT_FOUND, and logs one tag", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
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
      res.end(JSON.stringify({ threadId: "http-successor-1", configuration: { effective: { effectiveModel: { id: "gpt-6.2-fast" } } } }));
    });

    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));

    expect(httpRequests).toHaveLength(2);
    expect(httpRequests[0]).toMatchObject({ roleSlug: ADVISOR });
    expect(Object.hasOwn(httpRequests[1]!, "roleSlug")).toBe(false);
    expect(httpRequests[1]!.requestId).toBe(httpRequests[0]!.requestId);
    expect(f.run(ORIGIN)?.attempts).toHaveLength(1);
    expect(f.run(ORIGIN)?.attempts[0]).toMatchObject({ outcome: "accepted", threadId: "http-successor-1" });
    expect((await readBackendLog(f)).filter((entry) => entry.taskName === "relayStartRoleDropped")).toHaveLength(1);
  });

  it("treats HTTP 400 INVALID_ARGUMENT on a role start as a normal rejection and does not resend", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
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

    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));

    // Attempt 1 got INVALID_ARGUMENT, so it was rejected without a resend under its requestId; step-a is tried next, again with the role.
    expect(httpRequests).toHaveLength(2);
    expect(httpRequests[0]).toMatchObject({ roleSlug: ADVISOR, model: { id: "gpt-6.2-fast" } });
    expect(httpRequests[1]).toMatchObject({ roleSlug: ADVISOR, model: { id: "gpt-6.2-sol" } });
    expect(httpRequests[1]!.requestId).not.toBe(httpRequests[0]!.requestId);
    expect(f.run(ORIGIN)?.attempts[0]).toMatchObject({ outcome: "rejected", errorCode: "INVALID_ARGUMENT", stepId: "step-b" });
    expect((await readBackendLog(f)).some((entry) => entry.taskName === "relayStartRoleDropped")).toBe(false);
  });

  it.each(["timeout", "disconnect"] as const)(
    "does not resend a role start after %s, marks the attempt unclear, and holds in needsUser",
    async (scenario) => {
      const f = h = await ordinaryFixture({ role: ADVISOR });
      const abort = new AbortController();
      if (scenario === "timeout") vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
      const { httpRequests } = await loopbackStartApi(f, (res) => {
        if (scenario === "disconnect") {
          res.destroy();
          return;
        }
        abort.abort();
      });

      await f.active.reportFailure(f.host.failure(ORIGIN));
      await advanceUntil(f, () => f.run(ORIGIN)?.state === "needsUser");

      expect(httpRequests).toHaveLength(1);
      expect(httpRequests[0]).toMatchObject({ roleSlug: ADVISOR });
      const run = f.run(ORIGIN)!;
      expect(run.state).toBe("needsUser");
      expect(run.hold).toBe(true);
      expect(run.attempts).toHaveLength(1);
      expect(run.attempts[0]).toMatchObject({ outcome: "unclear" });
    },
  );
});

describe("W21 (D26) where the backend learns a conversation's role", () => {
  it("takes it from the rows of a directory scan without reading the conversation", async () => {
    const roles = new RecordingRoles();
    const f = h = await ordinaryFixture({ role: ADVISOR, roles });
    f.host.add("bystander", { roleSlug: CHECKER });
    f.host.complete("bystander", "Finished.");
    await f.clock.advance(300_000);
    expect(roles.notes).toContainEqual({ threadId: "bystander", roleSlug: CHECKER });
    expect(f.host.resultReads).not.toContain("bystander");
    expect(f.host.messageReads).not.toContain("bystander");
  });

  it("takes it from the children rows that packing reads, without reading the children", async () => {
    const roles = new RecordingRoles();
    const f = h = await ordinaryFixture({ role: ADVISOR, roles });
    f.host.add("child-1", { roleSlug: CHECKER });
    f.host.complete("child-1", "Finished.");
    f.host.children.set(ORIGIN, ["child-1"]);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    expect(roles.notes).toContainEqual({ threadId: "child-1", roleSlug: CHECKER });
    expect(f.host.resultReads).not.toContain("child-1");
  });

  it("takes it from the rows of a folder scan without reading the conversation", async () => {
    const roles = new RecordingRoles();
    const f = h = await ordinaryFixture({ role: ADVISOR, roles });
    f.host.add("folder-mate", { roleSlug: CHECKER, cwd: WORK });
    f.host.complete("folder-mate", "Finished.");
    let listed = false;
    f.host.onFolderList = async (cwd) => { listed = true; return { threads: f.host.rows(cwd), nextCursor: null }; };
    await f.active.reportFailure(f.host.failure(ORIGIN));
    await f.clock.advance(145_000);
    await f.clock.advance(300_000);
    expect(listed).toBe(true);
    expect(roles.notes).toContainEqual({ threadId: "folder-mate", roleSlug: CHECKER });
    expect(f.host.resultReads).not.toContain("folder-mate");
  });

  it("forgets what it learned when the host generation changes, so an upgraded host is asked again", async () => {
    const roles = new RecordingRoles();
    const f = h = await ordinaryFixture({ role: ADVISOR, roles });
    await f.clock.advance(60_000);
    await f.active.reportFailure(f.host.failure(ORIGIN));
    expect(roles.recall(ORIGIN)).toBe(ADVISOR);
    const clears = roles.clears;
    f.host.generation = "second-generation";
    await f.clock.advance(60_000);
    expect(roles.clears).toBe(clears + 1);
  });
});

describe("W21 (D26) the persisted state does not change", () => {
  it("writes a state.json that 0.2.4-test.1 (f18e120) accepts, with no role anywhere and no extra files", async () => {
    const f = h = await ordinaryFixture({ role: ADVISOR });
    successorGetsRole(f, CHECKER);
    let startCount = 0;
    const accept = f.host.onStart;
    f.host.onStart = (request) => {
      startCount++;
      const result = accept(request);
      return startCount === 1 && result instanceof Promise === false && result.outcome === "accepted" ? { ...result, roleDropped: true } : result;
    };

    await f.active.reportFailure(f.host.failure(ORIGIN));
    await advanceUntil(f, running(f, ORIGIN));
    f.host.status(SUCCESSOR, "failed", QUOTA);
    await advanceUntil(f, () => f.host.requests.length === 2 && running(f, ORIGIN)() && f.run(ORIGIN)!.batons.length === 3);
    expect(f.host.requests.map((request) => request.roleSlug)).toEqual([ADVISOR, CHECKER]);

    const rawText = await readFile(path.join(f.dataDir, "state.json"), "utf8");
    expect(matchesTest7StateSchema(JSON.parse(rawText))).toBe(true);
    for (const text of ["roleSlug", "roleName", "roleDropped", ADVISOR, CHECKER]) expect(rawText).not.toContain(text);
    await expect(createStore(f.dataDir).readState()).resolves.toMatchObject({
      runs: [expect.objectContaining({ state: "running" })],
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
