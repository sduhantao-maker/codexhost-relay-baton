import { createServer, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSubscriptionRejection } from "../../src/core/children.js";
import { HOST_CREDENTIALS_RETRY_MS, MAX_HOST_RESPONSE_BYTES } from "../../src/core/limits.js";
import type { DelegateStartRequest, HostApi } from "../../src/core/ports.js";
import { createHostApi } from "../../src/node/external-api.js";
import type { CredentialsReadResult } from "../../src/node/credentials.js";

const token = `chc_${"f".repeat(43)}`;
const host = { hostGeneration: "first-generation", pid: process.pid, startedAt: "2000-01-01T00:00:00.000Z" };
const start: DelegateStartRequest = {
  harnessId: "codex", cwd: "/example/../work folder/", task: "synthetic task", taskName: "synthetic title",
  requestId: "example-request", refs: ["codex://threads/example-origin"],
};
const page = { threads: [{ threadId: "example", harnessId: "codex", status: "running", deepLink: "codex://threads/example" }], nextCursor: "page-2" };
const snapshot = {
  threadId: "example", harnessId: "codex", status: "completed", turn: { turnId: "first", status: "completed" },
  progress: [], result: { availability: "available", text: "sample final" }, pendingQuestions: [],
};

type CapturedRequest = { route: string | undefined; method: string | undefined; authorization: string | undefined; body: unknown };
const servers = new Set<Server>();

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...servers].map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
  servers.clear();
});

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function localHost(reply: (response: ServerResponse, captured: CapturedRequest) => void) {
  const requests: CapturedRequest[] = [];
  const server = createServer((request, response) => {
    let payload = "";
    request.setEncoding("utf8");
    request.on("data", (part: string) => { payload += part; });
    request.on("end", () => {
      const captured = { route: request.url, method: request.method, authorization: request.headers.authorization, body: JSON.parse(payload) as unknown };
      requests.push(captured);
      reply(response, captured);
    });
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  const endpoint = new URL(`http://127.0.0.1:${address.port}/`);
  const credentials = { connection: { health: "ok", host }, endpoint, token } as const;
  const readCredentials = vi.fn<() => Promise<CredentialsReadResult>>(async () => credentials);
  const log = vi.fn();
  const api = createHostApi({ readCredentials, log });
  return { api, credentials, readCredentials, log, requests, server };
}

describe("public host API", () => {
  it("uses only the public routes and passes filters and range unchanged, one page per call", async () => {
    const ready = { harnessId: "codex", inspection: { status: "ready", catalog: { models: [], thinkingOptions: [] } } };
    const messages = { ...snapshot, totalTurns: 1, from: 1, to: 1, turns: [{ turnId: null, turnNumber: 1, status: "completed", messages: [] }] };
    const { api, requests, readCredentials } = await localHost((res, req) => {
      if (req.route === "/v1/thread/list") return json(res, 200, page);
      if (req.route === "/v1/harness/list") return json(res, 200, { harnesses: ["codex"] });
      if (req.route === "/v1/harness/inspect") return json(res, 200, ready);
      return json(res, 200, (req.body as { view: string }).view === "result" ? snapshot : messages);
    });
    const query = { cursor: "page-1", limit: 5, sort: "updated-desc" } as const;
    expect(await api.listThreads()).toEqual(page);
    expect(await api.listChildren("example-parent", query)).toEqual(page);
    expect(await api.listFolderThreads(start.cwd, query)).toEqual(page);
    expect(await api.readThreadResult("example")).toEqual(snapshot);
    expect(await api.readThreadMessages("example", { from: 1, to: 8 })).toEqual(messages);
    expect(await api.listHarnesses()).toEqual({ harnesses: ["codex"] });
    expect(await api.inspectHarness("codex", { cwd: start.cwd, refresh: true })).toEqual(ready);
    expect(requests.map(({ route, body }) => [route, body])).toEqual([
      ["/v1/thread/list", {}],
      ["/v1/thread/list", { ...query, parentThreadId: "example-parent" }],
      ["/v1/thread/list", { ...query, cwd: start.cwd }],
      ["/v1/thread/read", { threadId: "example", view: "result" }],
      ["/v1/thread/read", { threadId: "example", view: "messages", from: 1, to: 8 }],
      ["/v1/harness/list", {}],
      ["/v1/harness/inspect", { harnessId: "codex", cwd: start.cwd, refresh: true }],
    ]);
    expect(requests.every((req) => req.method === "POST" && req.authorization === `Bearer ${token}`)).toBe(true);
    expect(readCredentials).toHaveBeenCalledTimes(requests.length);
  });

  it("I19 forwards the parent on child starts and sends fixed text through the public mailbox route", async () => {
    const { api, requests } = await localHost((res, { route }) =>
      json(res, 200, route === "/v1/thread/send" ? { delivery: "mailbox" } : { threadId: "next" }));
    const childStart = { ...start, parentThreadId: "parent" };
    await api.startDelegation(childStart, () => true);
    await api.sendMailbox("parent", "Synthetic notice.");
    expect(requests.map(({ route, body }) => [route, body])).toEqual([
      ["/v1/delegate/start", childStart],
      ["/v1/thread/send", { threadId: "parent", message: "Synthetic notice.", mailbox: true }],
    ]);
  });

  it("I5 sends zero requests when the synchronous gate rejects the freshly read generation", async () => {
    const { api, credentials, readCredentials, requests } = await localHost((res) => json(res, 200, { threadId: "next" }));
    expect(await api.getConnection()).toEqual(credentials.connection);
    const updatedHost = { ...host, hostGeneration: "second-generation" };
    readCredentials.mockResolvedValue({ ...credentials, connection: { health: "ok", host: updatedHost } });
    const gate = vi.fn((generation: string) => generation === host.hostGeneration);
    const outcome = await api.startDelegation(start, gate);
    expect(requests).toHaveLength(0);
    expect(outcome).toEqual({ outcome: "notSent" });
    expect(gate.mock.calls).toEqual([[updatedHost.hostGeneration]]);
  });

  it.each([
    { status: 200, body: { threadId: "next", configuration: { effective: { effectiveModel: { id: "model" } } } }, result: { outcome: "accepted", threadId: "next", configuration: { effective: { effectiveModel: { id: "model" } } } } },
    { status: 400, body: { error: { code: "INVALID_ARGUMENT" } }, result: { outcome: "rejected", errorCode: "INVALID_ARGUMENT" } },
    { status: 400, body: { error: { code: "HARNESS_NOT_FOUND" } }, result: { outcome: "rejected", errorCode: "HARNESS_NOT_FOUND" } },
    { status: 400, body: { error: { code: "DELEGATION_FAILED", details: { status: "notInstalled" } } }, result: { outcome: "rejected", errorCode: "DELEGATION_FAILED", status: "notInstalled" } },
    { status: 400, body: { error: { code: "DELEGATION_FAILED", details: { status: "unavailable" } } }, result: { outcome: "rejected", errorCode: "DELEGATION_FAILED", status: "unavailable" } },
    { status: 400, body: { error: { code: "DELEGATION_FAILED", details: { status: "error" } } }, result: { outcome: "rejected", errorCode: "DELEGATION_FAILED", status: "error" } },
    { status: 400, body: { error: { code: "DELEGATION_FAILED" } }, result: { outcome: "unclear", httpStatus: 400 } },
    { status: 400, body: { error: { code: "DELEGATION_FAILED", details: { status: "" } } }, result: { outcome: "unclear", httpStatus: 400 } },
    { status: 400, body: { error: { code: "DELEGATION_FAILED", details: { status: "submitted" } } }, result: { outcome: "unclear", errorCode: "DELEGATION_FAILED", httpStatus: 400 } },
    { status: 400, body: { error: { code: "OTHER" } }, result: { outcome: "unclear", httpStatus: 400 } },
    { status: 200, body: { threadId: 4 }, result: { outcome: "unclear", httpStatus: 200 } },
    { status: 201, body: { threadId: "next" }, result: { outcome: "unclear", httpStatus: 201 } },
    { status: 401, body: {}, result: { outcome: "unclear", httpStatus: 401 } },
    { status: 403, body: {}, result: { outcome: "unclear", httpStatus: 403 } },
    { status: 421, body: {}, result: { outcome: "unclear", httpStatus: 421 } },
    { status: 500, body: { error: { code: "INVALID_ARGUMENT" } }, result: { outcome: "unclear", httpStatus: 500 } },
  ])("I6 dispatches once and classifies a start with HTTP $status and $body", async ({ status, body, result }) => {
    const { api, requests } = await localHost((res) => json(res, status, body));
    const gate = vi.fn(() => true);
    const input = { ...start, unrecognized: "should-not-be-forwarded" };
    expect(await api.startDelegation(input, gate)).toMatchObject(result);
    expect(gate.mock.calls).toEqual([[host.hostGeneration]]);
    expect(requests).toEqual([{ route: "/v1/delegate/start", method: "POST", authorization: `Bearer ${token}`, body: start }]);
  });

  it.each(["redirect", "bad JSON", "disconnect", "timeout"])("I6 never sends a second start after %s", async (scenario) => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const { api, requests } = await localHost((response) => {
      if (scenario === "disconnect") return response.destroy();
      if (scenario === "redirect") return response.writeHead(307, { location: "/v1/delegate/start?redirected" }).end();
      if (scenario === "bad JSON") return response.writeHead(200).end("{bad");
      abort.abort();
    });
    expect(await api.startDelegation(start, () => true)).toMatchObject({ outcome: "unclear" });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(120_000);
    expect(requests.map((req) => req.route)).toEqual(["/v1/delegate/start"]);
  });

  it("reports only explicit thread absence and refuses malformed or redirected reads", async () => {
    const failures = [
      { status: 400, code: "THREAD_NOT_FOUND", expected: "THREAD_NOT_FOUND" },
      { status: 400, code: "INTERNAL_ERROR", expected: "INTERNAL_ERROR" },
      { status: 404, code: undefined, expected: "HTTP_ERROR" },
      { status: 500, code: "THREAD_NOT_FOUND", expected: "HTTP_ERROR" },
      { status: 200, code: undefined, expected: "INVALID_RESPONSE" },
      { status: 307, code: undefined, expected: "REDIRECT" },
    ];
    const { api, requests } = await localHost((res) => {
      const failure = failures.shift();
      if (!failure) return json(res, 500, {});
      if (failure.status === 307) return res.writeHead(307, { location: "/v1/thread/read?redirected" }).end();
      return json(res, failure.status, { error: { code: failure.code, details: { externalThreadCode: -32079 } } });
    });
    for (const { status, expected } of [...failures]) {
      await expect(api.readThreadResult("example")).rejects.toMatchObject({ name: "HostReadError", status, code: expected });
    }
    expect(requests.map((req) => req.route)).toEqual(Array(6).fill("/v1/thread/read"));
  });

  it("rejects malformed nested view and catalog entries before downstream readers consume them", async () => {
    const replies = [
      { ...snapshot, pendingQuestions: [null] },
      { ...snapshot, progress: [null] },
      { ...snapshot, totalTurns: 1, from: 1, to: 1, turns: [null] },
      { harnessId: "codex", inspection: { status: "ready", catalog: { models: [null], thinkingOptions: [] } } },
    ];
    const { api } = await localHost((res) => json(res, 200, replies.shift()));
    await expect(api.readThreadResult("example")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(api.readThreadResult("example")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(api.readThreadMessages("example")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(api.inspectHarness("codex")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("uses an eight second deadline through completion of the response body", async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const { api } = await localHost((res) => {
      res.writeHead(200);
      res.write("{", () => setImmediate(() => abort.abort()));
    });
    await expect(api.listThreads()).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(8_000);
  });

  it("accepts the byte limit exactly and aborts an oversized chunked body before the server finishes", async () => {
    const exact = JSON.stringify({ threads: [], nextCursor: null });
    const { api, requests } = await localHost((res) => {
      res.writeHead(200);
      res.write(exact);
      const padding = Buffer.alloc(MAX_HOST_RESPONSE_BYTES - Buffer.byteLength(exact), " ");
      if (requests.length === 1) return res.end(padding);
      res.write(padding);
      res.write(" ");
      // Leave the body open. A reader that waits for end will hit its deadline.
    });
    expect(await api.listThreads()).toEqual({ threads: [], nextCursor: null });
    await expect(api.listThreads()).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
    expect(requests).toHaveLength(2);
  });

  it("I6 does not resend a start whose response exceeds the byte limit", async () => {
    const { api, requests } = await localHost((res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(MAX_HOST_RESPONSE_BYTES + 1, " "));
    });
    expect(await api.startDelegation(start, () => true)).toEqual({
      outcome: "unclear", errorCode: "RESPONSE_TOO_LARGE", httpStatus: 200,
    });
    expect(requests.map((req) => req.route)).toEqual(["/v1/delegate/start"]);
  });

  it.each([401, 403])("halts scans and starts after HTTP %s until the 30 second recovery probe", async (status) => {
    let time = 0;
    const { readCredentials, requests, credentials } = await localHost((res, req) => {
      if (req.route === "/v1/harness/list") return json(res, 200, { harnesses: ["codex"] });
      return json(res, status, {});
    });
    const api = createHostApi({ readCredentials, now: () => time });
    await expect(api.listThreads()).rejects.toMatchObject({ status, code: "CREDENTIALS_REJECTED" });
    time += HOST_CREDENTIALS_RETRY_MS - 1;
    expect(await api.getConnection()).toEqual({ health: "credentialsRejected" });
    await expect(api.listThreads()).rejects.toMatchObject({ code: "CREDENTIALS_REJECTED" });
    expect(await api.startDelegation(start, () => true)).toEqual({ outcome: "notSent" });
    expect(requests).toHaveLength(1);
    time += 1;
    expect(await api.getConnection()).toEqual(credentials.connection);
    expect(requests.map((req) => req.route)).toEqual(["/v1/thread/list", "/v1/harness/list"]);
  });

  it("reports unavailable credentials and connection refusals without dispatching again", async () => {
    const { api, readCredentials, credentials, server } = await localHost((res) => json(res, 200, page));
    readCredentials.mockResolvedValueOnce({ connection: { health: "noCredentials" } });
    expect(await api.getConnection()).toEqual({ health: "noCredentials" });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    servers.delete(server);
    await expect(api.listThreads()).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect(await api.getConnection()).toEqual({ health: "hostUnreachable" });
    expect(await api.startDelegation(start, () => true)).toEqual({ outcome: "notSent" });
    readCredentials.mockResolvedValue({ ...credentials, connection: { health: "ok", host: { ...host, hostGeneration: "new-generation" } } });
    expect(await api.getConnection()).toMatchObject({ health: "ok", host: { hostGeneration: "new-generation" } });
  });

  it("I17 excludes synthetic credentials, address, title and message from request logs and errors", async () => {
    const title = "private synthetic conversation title";
    const message = "private synthetic progress or reply";
    const { api, credentials, log } = await localHost((res, req) => {
      const secrets = { endpoint: credentials.endpoint.href, token, title, message };
      if (req.route === "/v1/harness/inspect") {
        return json(res, 200, { harnessId: "codex", inspection: { status: "error", error: { code: token, ...secrets } } });
      }
      if (req.route === "/v1/delegate/start") {
        return json(res, 400, { ...secrets, error: { code: "DELEGATION_FAILED", ...secrets, details: { status: token } } });
      }
      return json(res, 400, { ...secrets, error: { code: token, ...secrets, details: secrets } });
    });
    const error = await api.readThreadResult("example").catch((failure: unknown) => failure);
    const startResult = await api.startDelegation(start, () => true);
    const inspection = await api.inspectHarness("codex");
    const bytes = JSON.stringify({ error, stack: (error as Error).stack, startResult, inspection, entries: log.mock.calls });
    for (const secret of [token, credentials.endpoint.href, title, message]) expect(bytes).not.toContain(secret);
    expect(error).toMatchObject({ code: "HTTP_ERROR" });
    expect(startResult).toEqual({ outcome: "unclear", errorCode: "DELEGATION_FAILED", httpStatus: 400 });
    expect(log.mock.calls.map(([entry]) => Object.keys(entry).sort())).toEqual([
      ["elapsedMs", "errorCategory", "route"], ["elapsedMs", "errorCategory", "route"], ["elapsedMs", "route"],
    ]);
  });
});

describe("group routes (design §6.12)", () => {
  const room = {
    roomId: "room-1", title: "Synthetic room", memberCount: 3, updatedAt: "2026-01-01T00:00:00.000Z",
    member: {
      memberId: "member-1", threadId: "thread-1", handle: "frontend", displayName: "Frontend", status: "active",
      harnessId: "codex", roleName: "Reviewer",
    },
  };
  const seat = {
    roomId: "room-1", title: "Synthetic room",
    member: { memberId: "member-1", threadId: "thread-1", displayName: "Frontend", status: "active", harnessId: "codex" },
  };

  it("asks /v1/group/list about one thread and keeps only the fields the relay uses", async () => {
    const { api, requests } = await localHost((res) => json(res, 200, { rooms: [room] }));
    expect(await api.listGroupsForThread("thread-1")).toEqual([seat]);
    expect(requests).toEqual([{ route: "/v1/group/list", method: "POST", authorization: `Bearer ${token}`, body: { threadId: "thread-1" } }]);
  });

  it.each([
    ["an entry without its seat", { ...room, member: undefined }],
    ["a seat without a member id", { ...room, member: { ...room.member, memberId: 7 } }],
    ["a seat with an unknown status", { ...room, member: { ...room.member, status: "gone" } }],
    ["a room without a title", { ...room, title: undefined }],
    ["an entry that is not an object", null],
  ])("treats %s as a read failure", async (_name, entry) => {
    const { api } = await localHost((res) => json(res, 200, { rooms: [room, entry] }));
    await expect(api.listGroupsForThread("thread-1")).rejects.toMatchObject({ name: "HostReadError", code: "INVALID_RESPONSE" });
  });

  it.each([
    ["a body without rooms", {}],
    ["rooms that are not a list", { rooms: "none" }],
  ])("treats %s as a read failure", async (_name, body) => {
    const { api } = await localHost((res) => json(res, 200, body));
    await expect(api.listGroupsForThread("thread-1")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("tells a host without the group routes apart from every other error", async () => {
    const unknownRoute = { error: { code: "INVALID_ARGUMENT", message: "Unknown Runtime control route" } };
    const replies = [
      // The three ways a host that cannot do group rooms answers (host 0.33.0 says the unknown-route sentence).
      { status: 404, body: {} },
      { status: 400, body: unknownRoute },
      { status: 400, body: { error: { code: "UNSUPPORTED", message: "Group Rooms are unavailable on this Host" } } },
      // Everything else keeps its own code, including an INVALID_ARGUMENT that is not about the route.
      { status: 404, body: { error: { code: "THREAD_NOT_FOUND" } } },
      { status: 500, body: {} },
      { status: 400, body: { error: { code: "INVALID_ARGUMENT", message: "Invalid group list parameters" } } },
      { status: 400, body: { error: { code: "INVALID_ARGUMENT" } } },
      { status: 500, body: unknownRoute },
    ];
    const { api } = await localHost((res) => {
      const reply = replies.shift()!;
      json(res, reply.status, reply.body);
    });
    const codes: unknown[] = [];
    for (let i = 0; i < 8; i++) codes.push(await api.listGroupsForThread("thread-1").catch((error: { code?: string }) => error.code));
    expect(codes).toEqual([
      "ROUTE_UNSUPPORTED", "ROUTE_UNSUPPORTED", "ROUTE_UNSUPPORTED",
      // The unknown-route sentence only counts with HTTP 400, as the host sends it.
      "THREAD_NOT_FOUND", "HTTP_ERROR", "INVALID_ARGUMENT", "INVALID_ARGUMENT", "INVALID_ARGUMENT",
    ]);
  });

  it("swaps a seat with /v1/group/member/rebind and sends redeliverFrom only when there is one", async () => {
    const swapped = { room: {}, member: { memberId: "member-1", threadId: "thread-2" }, previousThreadId: "thread-1", awakened: true };
    const { api, requests } = await localHost((res) => json(res, 200, swapped));
    const base = { roomId: "room-1", memberId: "member-1", threadId: "thread-2" };
    expect(await api.rebindGroupMember({ ...base, redeliverFrom: 12 })).toEqual({ outcome: "rebound" });
    expect(await api.rebindGroupMember(base)).toEqual({ outcome: "rebound" });
    expect(requests.map(({ route, body }) => [route, body])).toEqual([
      ["/v1/group/member/rebind", { ...base, redeliverFrom: 12 }],
      ["/v1/group/member/rebind", base],
    ]);
  });

  it.each([
    { status: 400, body: { error: { code: "INVALID_ARGUMENT" } }, result: { outcome: "rejected", errorCode: "INVALID_ARGUMENT" } },
    { status: 400, body: { error: { code: "THREAD_NOT_FOUND" } }, result: { outcome: "rejected", errorCode: "THREAD_NOT_FOUND" } },
    { status: 400, body: { error: { code: "FORBIDDEN" } }, result: { outcome: "rejected", errorCode: "FORBIDDEN" } },
    { status: 400, body: { error: { code: "UNSUPPORTED" } }, result: { outcome: "rejected", errorCode: "ROUTE_UNSUPPORTED" } },
    { status: 400, body: { error: { code: "INVALID_ARGUMENT", message: "Unknown Runtime control route" } }, result: { outcome: "rejected", errorCode: "ROUTE_UNSUPPORTED" } },
    { status: 404, body: {}, result: { outcome: "rejected", errorCode: "ROUTE_UNSUPPORTED" } },
    { status: 500, body: { error: { code: "INTERNAL_ERROR" } }, result: { outcome: "unclear", errorCode: "INTERNAL_ERROR", httpStatus: 500 } },
    { status: 400, body: { error: { code: "RUNTIME_UNREACHABLE" } }, result: { outcome: "unclear", errorCode: "RUNTIME_UNREACHABLE", httpStatus: 400 } },
    { status: 401, body: {}, result: { outcome: "unclear", errorCode: "CREDENTIALS_REJECTED", httpStatus: 401 } },
    { status: 403, body: {}, result: { outcome: "unclear", errorCode: "CREDENTIALS_REJECTED", httpStatus: 403 } },
    { status: 200, body: { member: { memberId: "member-1", threadId: "someone-else" } }, result: { outcome: "unclear", errorCode: "INVALID_RESPONSE", httpStatus: 200 } },
    { status: 200, body: { room: {} }, result: { outcome: "unclear", errorCode: "INVALID_RESPONSE", httpStatus: 200 } },
  ])("classifies a seat swap answered with HTTP $status and $body as $result.outcome", async ({ status, body, result }) => {
    const { api, requests } = await localHost((res) => json(res, status, body));
    expect(await api.rebindGroupMember({ roomId: "room-1", memberId: "member-1", threadId: "thread-2" })).toEqual(result);
    expect(requests).toHaveLength(1);
  });

  it.each(["redirect", "bad JSON", "disconnect", "timeout"])("leaves the seat unknown after %s and sends the swap once", async (scenario) => {
    const abort = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const { api, requests } = await localHost((response) => {
      if (scenario === "disconnect") return response.destroy();
      if (scenario === "redirect") return response.writeHead(307, { location: "/v1/group/member/rebind?redirected" }).end();
      if (scenario === "bad JSON") return response.writeHead(200).end("{bad");
      abort.abort();
    });
    expect(await api.rebindGroupMember({ roomId: "room-1", memberId: "member-1", threadId: "thread-2" }))
      .toMatchObject({ outcome: "unclear" });
    expect(requests.map((req) => req.route)).toEqual(["/v1/group/member/rebind"]);
  });

  it("posts a system notice with notice: true and fails when the host did not accept it", async () => {
    const replies = [
      { status: 200, body: { room: {}, message: { seq: 3 }, awakenedMemberIds: [] } },
      { status: 400, body: { error: { code: "FORBIDDEN" } } },
      { status: 200, body: {} },
    ];
    const { api, requests } = await localHost((res) => {
      const reply = replies.shift()!;
      json(res, reply.status, reply.body);
    });
    await expect(api.postGroupNotice("room-1", "[Relay Baton] hello")).resolves.toBeUndefined();
    await expect(api.postGroupNotice("room-1", "again")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(api.postGroupNotice("room-1", "again")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(requests.map(({ route, body }) => [route, body])).toEqual([
      ["/v1/group/post", { roomId: "room-1", content: "[Relay Baton] hello", notice: true }],
      ["/v1/group/post", { roomId: "room-1", content: "again", notice: true }],
      ["/v1/group/post", { roomId: "room-1", content: "again", notice: true }],
    ]);
  });
});

describe("thread watch route (design §6.11, W10)", () => {
  const DAY_MS = 24 * 60 * 60 * 1_000;
  const pair = { threadId: "child-1", notifyThreadId: "baton-1" };
  /** What host 0.35.1 answers: the pair and the timeout back, the thread's status, and the state. */
  const reply = (state: unknown, extra: object = {}) => ({ ...pair, status: "running", timeoutMs: DAY_MS, state, ...extra });

  it("posts the conversation, the conversation to notify and the timeout to /v1/thread/watch and nothing else", async () => {
    const { api, requests, log } = await localHost((res) => json(res, 200, reply("watching")));
    expect(await api.watchThread("child-1", "baton-1", DAY_MS)).toBe("watching");
    expect(requests).toEqual([{
      route: "/v1/thread/watch", method: "POST", authorization: `Bearer ${token}`, body: { ...pair, timeoutMs: DAY_MS },
    }]);
    expect(log.mock.calls.map(([entry]) => [entry.route, Object.keys(entry).sort()])).toEqual([["/v1/thread/watch", ["elapsedMs", "route"]]]);
  });

  it.each(["watching", "alreadyTerminal", "alreadyNeedsInput"] as const)("returns the host's state %s", async (state) => {
    const { api } = await localHost((res) => json(res, 200, reply(state)));
    expect(await api.watchThread("child-1", "baton-1", DAY_MS)).toBe(state);
  });

  // Round 2: a reply may leave out the echo of the pair; only an echo that is there and differs is a failure.
  it.each([
    ["no echo at all", { status: "running", timeoutMs: DAY_MS }],
    ["no echo of the conversation watched", { notifyThreadId: "baton-1" }],
    ["no echo of the conversation to notify", { threadId: "child-1" }],
  ])("accepts a reply with %s", async (_name, echo) => {
    for (const state of ["watching", "alreadyTerminal", "alreadyNeedsInput"] as const) {
      const { api } = await localHost((res) => json(res, 200, { ...echo, state }));
      expect(await api.watchThread("child-1", "baton-1", DAY_MS)).toBe(state);
    }
  });

  it("keeps only the state: the pending questions of an alreadyNeedsInput reply are conversation content", async () => {
    const question = "private synthetic question";
    const pending = [{ interactionId: "question-1", kind: "requestUserInput", turnId: "turn-1", request: { question } }];
    const { api, log } = await localHost((res) => json(res, 200, reply("alreadyNeedsInput", { pendingQuestions: pending })));
    const result = await api.watchThread("child-1", "baton-1", DAY_MS);
    expect(result).toBe("alreadyNeedsInput");
    expect(JSON.stringify([result, log.mock.calls])).not.toContain(question);
  });

  it.each([
    ["a state the relay does not know", 200, reply("registered"), "INVALID_RESPONSE"],
    ["a reply with no state", 200, { ...pair, status: "running" }, "INVALID_RESPONSE"],
    ["a state that is not a string", 200, reply(1), "INVALID_RESPONSE"],
    ["a reply that is not an object", 200, null, "INVALID_RESPONSE"],
    // A host that notifies the calling client instead (as the 0.32.0 host of the S4 measurements did) never reaches the baton.
    // Round 3: a wrong conversation to notify has a code of its own, NOTIFY_MISMATCH, because it is the one echo that says the
    // host does not do what was asked. A wrong conversation watched is only an unusable reply.
    ["a watch that notifies someone else", 200, reply("watching", { notifyThreadId: "client://example" }), "NOTIFY_MISMATCH"],
    ["a watch of another conversation", 200, reply("watching", { threadId: "child-2" }), "INVALID_RESPONSE"],
    // An echo that is there has to be the right one: a null or a number is not a missing echo.
    ["an echo of the conversation to notify that is null", 200, reply("watching", { notifyThreadId: null }), "NOTIFY_MISMATCH"],
    ["an echo of the conversation watched that is a number", 200, reply("watching", { threadId: 7 }), "INVALID_RESPONSE"],
    ["both echoes wrong", 200, reply("watching", { threadId: "child-2", notifyThreadId: "client://example" }), "NOTIFY_MISMATCH"],
    ["a wrong conversation to notify and no state", 200, { notifyThreadId: "client://example" }, "NOTIFY_MISMATCH"],
    ["no echo and no state", 200, { status: "running" }, "INVALID_RESPONSE"],
    ["no echo and a state the relay does not know", 200, { state: "registered" }, "INVALID_RESPONSE"],
    ["a refusal of the arguments", 400, { error: { code: "INVALID_ARGUMENT" } }, "INVALID_ARGUMENT"],
    ["a missing conversation", 400, { error: { code: "THREAD_NOT_FOUND" } }, "THREAD_NOT_FOUND"],
    ["a client without the dispatch scope", 403, { error: { code: "FORBIDDEN" } }, "CREDENTIALS_REJECTED"],
    ["rejected credentials", 401, {}, "CREDENTIALS_REJECTED"],
    ["a host that does not know the route", 404, {}, "HTTP_ERROR"],
    ["a server error", 500, { error: { code: "INTERNAL_ERROR" } }, "INTERNAL_ERROR"],
  ])("fails on %s, with the host's code and no retry", async (_name, status, body, code) => {
    const { api, requests } = await localHost((res) => json(res, status, body));
    await expect(api.watchThread("child-1", "baton-1", DAY_MS)).rejects.toMatchObject({ name: "HostReadError", code, status });
    expect(requests.map((request) => request.route)).toEqual(["/v1/thread/watch"]);
  });

  it.each(["redirect", "bad JSON", "disconnect"])("fails after %s, once", async (scenario) => {
    const { api, requests } = await localHost((response) => {
      if (scenario === "disconnect") return response.destroy();
      if (scenario === "redirect") return response.writeHead(307, { location: "/v1/thread/watch?redirected" }).end();
      response.writeHead(200).end("{bad");
    });
    await expect(api.watchThread("child-1", "baton-1", DAY_MS)).rejects.toMatchObject({ name: "HostReadError" });
    expect(requests.map((request) => request.route)).toEqual(["/v1/thread/watch"]);
  });

  it("uses the eight second deadline of the other short calls", async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const { api } = await localHost((res) => {
      res.writeHead(200);
      res.write("{", () => setImmediate(() => abort.abort()));
    });
    await expect(api.watchThread("child-1", "baton-1", DAY_MS)).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(8_000);
  });

  // Round 3: what stops the rest of a hand-over is the host saying it does not accept this kind of subscription, and what
  // concerns one conversation or one call is skipped. The two are told apart by the failure's code, so this pins the codes the
  // real client gives to what host 0.35.1 answers: every control error is HTTP 400 with its own code, and only a bad token is
  // HTTP 401 (host-runtime.mjs, the external client listener).
  describe("whether the host accepts the subscription", () => {
    const failureOf = (api: HostApi) => api.watchThread("child-1", "baton-1", DAY_MS).then(() => undefined, (error: unknown) => error);
    const refusal = (code: string, message: string) => ({ error: { code, message } });

    it.each([
      ["an argument the host does not take", 400, refusal("INVALID_ARGUMENT", "notifyThreadId may name only the calling client"), "INVALID_ARGUMENT"],
      ["a Runtime without watches", 400, refusal("INVALID_ARGUMENT", "This Runtime does not support watches"), "INVALID_ARGUMENT"],
      ["a route the host does not know", 400, refusal("INVALID_ARGUMENT", "Unknown Runtime control route"), "INVALID_ARGUMENT"],
      ["something the host does not support", 400, refusal("UNSUPPORTED", "Cross-host notify target is not supported"), "UNSUPPORTED"],
      ["a client without the dispatch scope", 400, refusal("FORBIDDEN", "Client has read scope and cannot use /v1/thread/watch"), "FORBIDDEN"],
      ["a token the host does not accept", 401, refusal("UNAUTHORIZED", "Client token is missing or invalid"), "CREDENTIALS_REJECTED"],
      ["an HTTP 403 from anything in between", 403, {}, "CREDENTIALS_REJECTED"],
      ["a reply that echoes another conversation to notify", 200, reply("watching", { notifyThreadId: "client://example" }), "NOTIFY_MISMATCH"],
    ])("stops the hand-over on %s", async (_name, status, body, code) => {
      const { api } = await localHost((res) => json(res, status, body));
      const failure = await failureOf(api);
      expect(failure).toMatchObject({ code });
      expect(isSubscriptionRejection(failure)).toBe(true);
    });

    it.each([
      ["a conversation that is gone", 400, refusal("THREAD_NOT_FOUND", "Thread not found"), "THREAD_NOT_FOUND"],
      ["an agent that cannot be reached", 400, refusal("RUNTIME_UNREACHABLE", "Runtime is unavailable"), "RUNTIME_UNREACHABLE"],
      ["a watch the host could not save", 400, refusal("INTERNAL_ERROR", "Could not persist Thread watch"), "INTERNAL_ERROR"],
      ["a server error", 500, refusal("INTERNAL_ERROR", "Unexpected failure"), "INTERNAL_ERROR"],
      ["a code the relay does not know", 400, refusal("CONFLICT", "Version conflict"), "HTTP_ERROR"],
      ["a bare 404, which the host's own listener never sends", 404, {}, "HTTP_ERROR"],
      ["a state the relay does not know", 200, reply("registered"), "INVALID_RESPONSE"],
      ["a reply that echoes another conversation watched", 200, reply("watching", { threadId: "child-2" }), "INVALID_RESPONSE"],
    ])("skips the conversation and goes on after %s", async (_name, status, body, code) => {
      const { api } = await localHost((res) => json(res, status, body));
      const failure = await failureOf(api);
      expect(failure).toMatchObject({ code });
      expect(isSubscriptionRejection(failure)).toBe(false);
    });

    it("goes on after a connection that breaks, a refused connection and missing credentials: no answer says nothing about the next call", async () => {
      const broken = await localHost((response) => response.destroy());
      expect(await failureOf(broken.api)).toMatchObject({ code: "RESPONSE_INTERRUPTED" });
      expect(isSubscriptionRejection(await failureOf(broken.api))).toBe(false);

      const closed = await localHost((res) => json(res, 200, reply("watching")));
      await new Promise<void>((resolve) => closed.server.close(() => resolve()));
      servers.delete(closed.server);
      expect(await failureOf(closed.api)).toMatchObject({ code: "HOST_UNREACHABLE" });
      expect(isSubscriptionRejection(await failureOf(closed.api))).toBe(false);

      const none = await localHost((res) => json(res, 200, reply("watching")));
      none.readCredentials.mockResolvedValue({ connection: { health: "noCredentials" } });
      expect(await failureOf(none.api)).toMatchObject({ code: "NO_CREDENTIALS" });
      expect(isSubscriptionRejection(await failureOf(none.api))).toBe(false);
    });

    it.each(["with nothing received", "with the start of an answer on the wire"])("goes on after a timeout %s", async (when) => {
      const abort = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
      const { api } = await localHost((res) => {
        if (when === "with nothing received") return abort.abort();
        res.writeHead(200);
        res.write("{", () => setImmediate(() => abort.abort()));
      });
      // Whether the failure carries a status depends on how far the client got when the deadline ran out. The code decides.
      const failure = await failureOf(api);
      expect(failure).toMatchObject({ code: "TIMEOUT" });
      expect(isSubscriptionRejection(failure)).toBe(false);
    });
  });
});

describe("handoff routes (design §11.6; contract C3 and C4)", () => {
  const unknownRoute = { error: { code: "INVALID_ARGUMENT", message: "Unknown Runtime control route" } };
  const link = { sourceThreadId: "thread-1", targetThreadId: "thread-2", createdAtMs: 1_700_000_000_000 };
  const chain = {
    headThreadId: "thread-2",
    threads: [{ threadId: "thread-1" }, { threadId: "thread-2", receivedAtMs: 1_700_000_000_000 }],
    links: [{ kind: "handoff", sourceThreadId: "thread-1", targetThreadId: "thread-2", createdAtMs: 1_700_000_000_000, provider: "relay-baton" }],
  };

  it("registers a handoff with /v1/thread/handoff/link, naming the plugin as its provider", async () => {
    const { api, requests } = await localHost((res) => json(res, 200, { ok: true }));
    await expect(api.linkHandoff(link)).resolves.toBeUndefined();
    expect(requests).toEqual([{
      route: "/v1/thread/handoff/link", method: "POST", authorization: `Bearer ${token}`,
      body: { ...link, provider: "relay-baton" },
    }]);
  });

  it("withdraws one with /v1/thread/handoff/unlink, by its target and the same provider", async () => {
    const { api, requests } = await localHost((res) => json(res, 200, { ok: true }));
    await expect(api.unlinkHandoff("thread-2")).resolves.toBeUndefined();
    expect(requests).toEqual([{
      route: "/v1/thread/handoff/unlink", method: "POST", authorization: `Bearer ${token}`,
      body: { targetThreadId: "thread-2", provider: "relay-baton" },
    }]);
  });

  it("reads a chain with /v1/thread/handoff/chain and keeps the head and the times it received, nothing else", async () => {
    const { api, requests } = await localHost((res) => json(res, 200, chain));
    expect(await api.readHandoffChain("thread-1")).toEqual({
      headThreadId: "thread-2",
      threads: [{ threadId: "thread-1" }, { threadId: "thread-2", receivedAtMs: 1_700_000_000_000 }],
    });
    expect(requests).toEqual([{
      route: "/v1/thread/handoff/chain", method: "POST", authorization: `Bearer ${token}`, body: { threadId: "thread-1" },
    }]);
  });

  it("reads a member time that is null as no time, as a member that never received context has none", async () => {
    const { api } = await localHost((res) => json(res, 200, {
      headThreadId: "thread-2", threads: [{ threadId: "thread-1", receivedAtMs: null }, { threadId: "thread-2", receivedAtMs: 5 }],
    }));
    expect(await api.readHandoffChain("thread-1")).toEqual({
      headThreadId: "thread-2", threads: [{ threadId: "thread-1" }, { threadId: "thread-2", receivedAtMs: 5 }],
    });
  });

  it.each([
    ["no head", { threads: chain.threads }],
    ["a head that is not a string", { headThreadId: 7, threads: chain.threads }],
    ["an empty head", { headThreadId: "", threads: chain.threads }],
    ["no member list", { headThreadId: "thread-2" }],
    ["a member without an id", { headThreadId: "thread-2", threads: [{ receivedAtMs: 5 }] }],
    ["a member time that is not a number", { headThreadId: "thread-2", threads: [{ threadId: "thread-2", receivedAtMs: "5" }] }],
    ["a body that is not an object", []],
  ])("treats a chain reply with %s as a read failure", async (_name, body) => {
    const { api } = await localHost((res) => json(res, 200, body));
    await expect(api.readHandoffChain("thread-1")).rejects.toMatchObject({ name: "HostReadError", code: "INVALID_RESPONSE" });
  });

  it("tells a host without the handoff routes apart from every other error, on all three routes", async () => {
    const replies = [
      // The ways a host that does not have the routes answers (host 0.33.0 says the unknown-route sentence).
      { status: 404, body: {} },
      { status: 400, body: unknownRoute },
      { status: 400, body: { error: { code: "UNSUPPORTED" } } },
      // Everything else keeps its own code, including an INVALID_ARGUMENT that is not about the route and a conflict.
      { status: 404, body: { error: { code: "THREAD_NOT_FOUND" } } },
      { status: 409, body: { error: { code: "CONFLICT", message: "Thread already has a source" } } },
      { status: 400, body: { error: { code: "INVALID_ARGUMENT", message: "Invalid handoff parameters" } } },
      { status: 500, body: unknownRoute },
    ];
    const calls = [
      () => api.linkHandoff(link), () => api.unlinkHandoff("thread-2"), () => api.readHandoffChain("thread-1"),
    ];
    const { api } = await localHost((res) => {
      const reply = replies.shift()!;
      json(res, reply.status, reply.body);
    });
    const codes: unknown[] = [];
    for (let i = 0; i < 7; i++) {
      codes.push(await calls[i % 3]!().catch((error: { code?: string }) => error.code));
    }
    expect(codes).toEqual([
      "ROUTE_UNSUPPORTED", "ROUTE_UNSUPPORTED", "ROUTE_UNSUPPORTED",
      "THREAD_NOT_FOUND", "HTTP_ERROR", "INVALID_ARGUMENT",
      // The unknown-route sentence only counts with HTTP 400, as the host sends it.
      "INVALID_ARGUMENT",
    ]);
  });

  it.each(["link", "unlink", "chain"] as const)("sends %s once, and a refused or unreadable reply is a failure with a code", async (which) => {
    const call = (api: HostApi) => which === "link" ? api.linkHandoff(link)
      : which === "unlink" ? api.unlinkHandoff("thread-2") : api.readHandoffChain("thread-1");
    const refused = await localHost((res) => json(res, 401, {}));
    await expect(call(refused.api)).rejects.toMatchObject({ code: "CREDENTIALS_REJECTED" });
    expect(refused.requests).toHaveLength(1);
    const unreadable = await localHost((res) => { res.writeHead(200).end("{bad"); });
    await expect(call(unreadable.api)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(unreadable.requests).toHaveLength(1);
  });
});

describe("group seat roleSlug and ROLE_NOT_FOUND fallback (W19, design D24, §6.12, §10)", () => {
  const baseRoom = {
    roomId: "room-1", title: "Synthetic room", memberCount: 3, updatedAt: "2026-01-01T00:00:00.000Z",
    member: {
      memberId: "member-1", threadId: "thread-1", handle: "editor", displayName: "Editor", status: "active",
      harnessId: "claude-code", roleName: "Copy Editor",
    },
  };
  const baseSeat = {
    roomId: "room-1", title: "Synthetic room",
    member: { memberId: "member-1", threadId: "thread-1", displayName: "Editor", status: "active", harnessId: "claude-code" },
  };

  it("keeps a non-empty roleSlug string from /v1/group/list and drops roleName", async () => {
    const withRole = { ...baseRoom, member: { ...baseRoom.member, roleSlug: "copy-editor" } };
    const { api } = await localHost((res) => json(res, 200, { rooms: [withRole] }));
    expect(await api.listGroupsForThread("thread-1")).toEqual([
      { ...baseSeat, member: { ...baseSeat.member, roleSlug: "copy-editor" } },
    ]);
  });

  it("omits roleSlug when absent from /v1/group/list", async () => {
    const { api } = await localHost((res) => json(res, 200, { rooms: [baseRoom] }));
    const [decoded] = await api.listGroupsForThread("thread-1");
    expect(decoded).toEqual(baseSeat);
    expect(Object.hasOwn(decoded!.member, "roleSlug")).toBe(false);
  });

  it.each([
    ["empty string", ""],
    ["blank string", "   "],
    ["null", null],
    ["number", 42],
    ["boolean", true],
    ["object", { slug: "copy-editor" }],
    ["array", ["copy-editor"]],
  ])("ignores a %s roleSlug and still decodes the whole /v1/group/list reply", async (_name, roleSlug) => {
    const entry = { ...baseRoom, member: { ...baseRoom.member, roleSlug } };
    const { api } = await localHost((res) => json(res, 200, { rooms: [entry] }));
    const [decoded] = await api.listGroupsForThread("thread-1");
    expect(decoded).toEqual(baseSeat);
    expect(Object.hasOwn(decoded!.member, "roleSlug")).toBe(false);
  });

  it("still rejects /v1/group/list when another required field is wrong even if roleSlug is valid", async () => {
    const broken = { ...baseRoom, member: { ...baseRoom.member, roleSlug: "copy-editor", status: "gone" } };
    const { api } = await localHost((res) => json(res, 200, { rooms: [broken] }));
    await expect(api.listGroupsForThread("thread-1")).rejects.toMatchObject({ name: "HostReadError", code: "INVALID_RESPONSE" });
  });

  it("sends roleSlug in /v1/delegate/start only when present", async () => {
    const { api, requests } = await localHost((res) => json(res, 200, { threadId: "next" }));
    const withRole: DelegateStartRequest = { ...start, roleSlug: "copy-editor" };
    const acceptedWithRole = await api.startDelegation(withRole, () => true);
    expect(acceptedWithRole).toEqual({ outcome: "accepted", threadId: "next" });
    expect(Object.hasOwn(acceptedWithRole, "roleDropped")).toBe(false);

    await api.startDelegation(start, () => true);
    await api.startDelegation({ ...start, roleSlug: "" }, () => true);

    expect(requests.map((req) => req.body)).toEqual([withRole, start, start]);
  });

  it("resends once without roleSlug and with the same requestId and timeout budget on HTTP 400 ROLE_NOT_FOUND", async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const replies = [
      { status: 400, body: { error: { code: "ROLE_NOT_FOUND", message: "Role 'copy-editor' was not found" } } },
      { status: 200, body: { threadId: "next-no-role", configuration: { effective: { effectiveModel: { id: "model-x" } } } } },
    ];
    const { api, requests } = await localHost((res) => {
      const next = replies.shift()!;
      json(res, next.status, next.body);
    });
    const gate = vi.fn(() => true);
    const withRole: DelegateStartRequest = {
      ...start, roleSlug: "copy-editor", model: { id: "sonnet-5-5" }, thinkingOptionId: "low",
    };
    const result = await api.startDelegation(withRole, gate);

    expect(result).toEqual({
      outcome: "accepted",
      threadId: "next-no-role",
      configuration: { effective: { effectiveModel: { id: "model-x" } } },
      roleDropped: true,
    });
    expect(gate).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(120_000);
    const { roleSlug: _dropped, ...withoutRole } = withRole;
    expect(requests.map(({ route, body }) => [route, body])).toEqual([
      ["/v1/delegate/start", withRole],
      ["/v1/delegate/start", withoutRole],
    ]);
    expect((requests[0]!.body as DelegateStartRequest).requestId).toBe((requests[1]!.body as DelegateStartRequest).requestId);
  });

  it.each([
    { status: 400, body: { error: { code: "INVALID_ARGUMENT" } }, expected: { outcome: "rejected", errorCode: "INVALID_ARGUMENT", roleDropped: true } },
    { status: 400, body: { error: { code: "HARNESS_NOT_FOUND" } }, expected: { outcome: "rejected", errorCode: "HARNESS_NOT_FOUND", roleDropped: true } },
    { status: 400, body: { error: { code: "DELEGATION_FAILED", details: { status: "unavailable" } } }, expected: { outcome: "rejected", errorCode: "DELEGATION_FAILED", status: "unavailable", roleDropped: true } },
    { status: 500, body: { error: { code: "INTERNAL_ERROR" } }, expected: { outcome: "unclear", errorCode: "INTERNAL_ERROR", httpStatus: 500, roleDropped: true } },
    { status: 400, body: { error: { code: "ROLE_NOT_FOUND" } }, expected: { outcome: "unclear", errorCode: "ROLE_NOT_FOUND", httpStatus: 400, roleDropped: true } },
  ])("handles the second response ($status $body) normally after a ROLE_NOT_FOUND fallback without sending a third request", async ({ status, body, expected }) => {
    const replies = [
      { status: 400, body: { error: { code: "ROLE_NOT_FOUND" } } },
      { status, body },
    ];
    const { api, requests } = await localHost((res) => {
      const next = replies.shift()!;
      json(res, next.status, next.body);
    });
    const result = await api.startDelegation({ ...start, roleSlug: "copy-editor" }, () => true);
    expect(result).toEqual(expected);
    expect(requests).toHaveLength(2);
  });

  it("does NOT resend on HTTP 400 INVALID_ARGUMENT when roleSlug is sent, and treats it as rejected", async () => {
    const { api, requests } = await localHost((res) =>
      json(res, 400, { error: { code: "INVALID_ARGUMENT", message: "Model is unavailable" } }));
    const withRole: DelegateStartRequest = { ...start, roleSlug: "copy-editor" };
    const result = await api.startDelegation(withRole, () => true);
    expect(result).toEqual({ outcome: "rejected", errorCode: "INVALID_ARGUMENT" });
    expect(requests.map((req) => req.body)).toEqual([withRole]);
  });

  it.each([
    ["timeout", (res: ServerResponse, abort: AbortController) => { void res; abort.abort(); }],
    ["disconnect", (res: ServerResponse) => { res.destroy(); }],
    ["500 INTERNAL_ERROR", (res: ServerResponse) => { json(res, 500, { error: { code: "INTERNAL_ERROR" } }); }],
    ["500 ROLE_NOT_FOUND", (res: ServerResponse) => { json(res, 500, { error: { code: "ROLE_NOT_FOUND" } }); }],
    ["400 DELEGATION_FAILED without status", (res: ServerResponse) => { json(res, 400, { error: { code: "DELEGATION_FAILED" } }); }],
    ["400 OTHER", (res: ServerResponse) => { json(res, 400, { error: { code: "OTHER" } }); }],
  ])("never resends a start with roleSlug after %s and returns unclear", async (_name, respond) => {
    const abort = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const { api, requests } = await localHost((res) => respond(res, abort));
    const withRole: DelegateStartRequest = { ...start, roleSlug: "copy-editor" };
    const result = await api.startDelegation(withRole, () => true);
    expect(result).toMatchObject({ outcome: "unclear" });
    expect(Object.hasOwn(result, "roleDropped")).toBe(false);
    expect(requests.map((req) => req.body)).toEqual([withRole]);
  });

  it.each([
    { status: 400, body: { error: { code: "ROLE_NOT_FOUND" } }, expected: { outcome: "unclear", errorCode: "ROLE_NOT_FOUND", httpStatus: 400 } },
    { status: 400, body: { error: { code: "INVALID_ARGUMENT" } }, expected: { outcome: "rejected", errorCode: "INVALID_ARGUMENT" } },
    { status: 400, body: { error: { code: "HARNESS_NOT_FOUND" } }, expected: { outcome: "rejected", errorCode: "HARNESS_NOT_FOUND" } },
  ])("never resends when no roleSlug was supplied ($body.error.code)", async ({ status, body, expected }) => {
    const { api, requests } = await localHost((res) => json(res, status, body));
    expect(await api.startDelegation(start, () => true)).toEqual(expected);
    expect(requests).toHaveLength(1);
  });

  it("classifies a timeout that fires before connect as TIMEOUT without marking the host unreachable", async () => {
    const { api, credentials, requests } = await localHost((res) => json(res, 200, page));
    const aborted = new AbortController();
    aborted.abort();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(aborted.signal);

    await expect(api.listThreads()).rejects.toMatchObject({ name: "HostReadError", code: "TIMEOUT" });
    expect(await api.getConnection()).toEqual(credentials.connection);
    expect(await api.listThreads()).toEqual(page);
    expect(requests.map((req) => req.route)).toEqual(["/v1/thread/list"]);
  });
});

// W21 (design D26, §6.12, §9.3, §9.4): a conversation's own role on a read and on a list row.
describe("thread roleSlug on /v1/thread/read and /v1/thread/list (W21, design D26)", () => {
  const row = page.threads[0]!;
  const messages = { ...snapshot, totalTurns: 1, from: 1, to: 1, turns: [{ turnId: null, turnNumber: 1, status: "completed", messages: [] }] };
  const named = { roleSlug: "reviewer", roleName: "Reviewer" };

  /** One host that answers every read and list route with the given extra fields. */
  async function withFields(fields: Record<string, unknown>) {
    return localHost((res, req) => {
      if (req.route === "/v1/thread/list") return json(res, 200, { ...page, threads: [{ ...row, ...fields }] });
      return json(res, 200, (req.body as { view: string }).view === "result" ? { ...snapshot, ...fields } : { ...messages, ...fields });
    });
  }

  it("keeps a non-empty roleSlug on both read views and on list rows, and drops roleName", async () => {
    const { api } = await withFields(named);
    expect(await api.readThreadResult("example")).toEqual({ ...snapshot, roleSlug: "reviewer" });
    expect(await api.readThreadMessages("example")).toEqual({ ...messages, roleSlug: "reviewer" });
    expect((await api.listThreads()).threads).toEqual([{ ...row, roleSlug: "reviewer" }]);
    expect((await api.listChildren("example-parent")).threads).toEqual([{ ...row, roleSlug: "reviewer" }]);
    expect((await api.listFolderThreads(start.cwd)).threads).toEqual([{ ...row, roleSlug: "reviewer" }]);
    const view = await api.readThreadResult("example");
    expect(Object.hasOwn(view, "roleName")).toBe(false);
  });

  it("has no roleSlug when the host gives none (a host older than 0.49.0, or a conversation without a role)", async () => {
    const { api } = await withFields({});
    for (const decoded of [await api.readThreadResult("example"), await api.readThreadMessages("example"), (await api.listThreads()).threads[0]!]) {
      expect(Object.hasOwn(decoded, "roleSlug")).toBe(false);
    }
  });

  it.each([
    ["empty string", ""],
    ["blank string", "   "],
    ["null", null],
    ["number", 42],
    ["boolean", true],
    ["object", { slug: "reviewer" }],
    ["array", ["reviewer"]],
  ])("ignores a %s roleSlug and still decodes the whole reply", async (_name, roleSlug) => {
    const { api } = await withFields({ roleSlug, roleName: "Reviewer" });
    const result = await api.readThreadResult("example");
    expect(result).toEqual(snapshot);
    expect(Object.hasOwn(result, "roleSlug")).toBe(false);
    expect(await api.readThreadMessages("example")).toEqual(messages);
    const [listed] = (await api.listThreads()).threads;
    expect(listed).toEqual(row);
    expect(Object.hasOwn(listed!, "roleSlug")).toBe(false);
  });

  it("still fails a read or a list whose other fields are wrong, even when roleSlug is valid", async () => {
    const wrong = await localHost((res, req) => json(res, 200, req.route === "/v1/thread/list"
      ? { threads: [{ ...row, ...named, status: "gone" }], nextCursor: null }
      : { ...snapshot, ...named, status: "gone" }));
    await expect(wrong.api.readThreadResult("example")).rejects.toMatchObject({ name: "HostReadError", code: "INVALID_RESPONSE" });
    await expect(wrong.api.readThreadMessages("example")).rejects.toMatchObject({ name: "HostReadError", code: "INVALID_RESPONSE" });
    await expect(wrong.api.listThreads()).rejects.toMatchObject({ name: "HostReadError", code: "INVALID_RESPONSE" });
  });
});

describe("sending a turn to a conversation (design §10, W27)", () => {
  const accepted = {
    threadId: "origin", turnId: "turn-2", harnessId: "codex", status: "running",
    next: { read: "codexhost thread read origin", wait: "codexhost thread wait origin" },
  };

  it("posts only the conversation and the message to /v1/thread/send, and keeps the new turn", async () => {
    const { api, requests, credentials } = await localHost((res) => json(res, 200, accepted));
    const gate = vi.fn(() => true);
    expect(await api.sendTurn("origin", "Carry on.", gate)).toEqual({ outcome: "accepted", turnId: "turn-2" });
    expect(gate.mock.calls).toEqual([[credentials.connection.host.hostGeneration]]);
    expect(requests.map(({ route, body }) => [route, body])).toEqual([["/v1/thread/send", { threadId: "origin", message: "Carry on." }]]);
  });

  it.each([
    ["another conversation", 200, { ...accepted, threadId: "other" }, "INVALID_RESPONSE"],
    ["no turn", 200, { threadId: "origin" }, "INVALID_RESPONSE"],
    ["an empty turn", 200, { ...accepted, turnId: "" }, "INVALID_RESPONSE"],
    ["a turn that is not a string", 200, { ...accepted, turnId: 2 }, "INVALID_RESPONSE"],
    ["a refusal", 400, { error: { code: "DELEGATION_FAILED", message: "m" } }, "DELEGATION_FAILED"],
    ["a server error", 500, {}, "HTTP_ERROR"],
    ["a redirect", 302, {}, "REDIRECT"],
    ["a rejected token", 401, {}, "CREDENTIALS_REJECTED"],
  ])("says the message did not go through for %s", async (_name, status, body, errorCode) => {
    const { api } = await localHost((res) => json(res, status, body));
    expect(await api.sendTurn("origin", "Carry on.", () => true)).toEqual({ outcome: "failed", errorCode });
  });

  it("says the conversation is busy when the host says so", async () => {
    const { api } = await localHost((res) => json(res, 409, { error: { code: "THREAD_BUSY", message: "m" } }));
    expect(await api.sendTurn("origin", "Carry on.", () => true)).toEqual({ outcome: "busy" });
  });

  it("says so for a reply that cannot be read and for one that is cut off", async () => {
    const broken = await localHost((res) => { res.writeHead(200); res.end("{"); });
    expect(await broken.api.sendTurn("origin", "Carry on.", () => true)).toEqual({ outcome: "failed", errorCode: "INVALID_RESPONSE" });
    const cut = await localHost((res) => { res.writeHead(200); res.write("{", () => res.destroy()); });
    expect(await cut.api.sendTurn("origin", "Carry on.", () => true)).toEqual({ outcome: "failed", errorCode: "RESPONSE_INTERRUPTED" });
  });

  it("waits as long as a start does, for the turn may have to bring the agent up first", async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const { api } = await localHost(() => setImmediate(() => abort.abort()));
    expect(await api.sendTurn("origin", "Carry on.", () => true)).toEqual({ outcome: "failed", errorCode: "TIMEOUT" });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(120_000);
  });

  it("sends nothing when the gate refuses, or without credentials", async () => {
    const { api, requests, readCredentials } = await localHost((res) => json(res, 200, accepted));
    expect(await api.sendTurn("origin", "Carry on.", () => false)).toEqual({ outcome: "notSent" });
    readCredentials.mockResolvedValue({ connection: { health: "noCredentials" } });
    expect(await api.sendTurn("origin", "Carry on.", () => true)).toEqual({ outcome: "notSent" });
    expect(requests).toHaveLength(0);
  });

  it("keeps the message and the address out of its request log", async () => {
    const { api, log, credentials } = await localHost((res) => json(res, 500, {}));
    await api.sendTurn("origin", "Private synthetic message.", () => true);
    const bytes = JSON.stringify(log.mock.calls);
    for (const secret of [token, credentials.endpoint.href, "Private synthetic message."]) expect(bytes).not.toContain(secret);
    expect(log.mock.calls.map(([entry]) => [entry.route, entry.errorCategory])).toEqual([["/v1/thread/send", "HTTP_ERROR"]]);
  });
});
