import { createServer, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostApi } from "../../src/core/ports.js";
import { createHostApi } from "../../src/node/external-api.js";
import type { CredentialsReadResult } from "../../src/node/credentials.js";

// W20 (design D25, §13): `readHarnessBalance` reads one agent's balance from the host's `/v1/harness/accounts`.
const token = `chc_${"f".repeat(43)}`;
const host = { hostGeneration: "first-generation", pid: process.pid, startedAt: "2000-01-01T00:00:00.000Z" };
const ID = "deepseek-harness";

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
  const api: HostApi = createHostApi({ readCredentials, log });
  return { api, credentials, readCredentials, log, requests };
}

/** What the real host answers for one agent (checked against host 0.48 on 2026-12-16), plus the personal fields other agents carry. */
const entry = (harnessId: string, balance: unknown, extra: Record<string, unknown> = {}) => ({
  harnessId, harnessName: `Name of ${harnessId}`,
  account: { label: "Synthetic API", ...extra, ...(balance === undefined ? {} : { balance }) },
});

describe("W20 readHarnessBalance (D25, §13)", () => {
  it("asks /v1/harness/accounts for the one agent, with the refresh flag as given, and keeps only amount and currency", async () => {
    const { api, requests } = await localHost((res) => json(res, 200, {
      accounts: [entry(ID, { amount: 12.34, currency: "CNY", label: "Synthetic API", total: "12.34" }, { email: "someone@example.invalid", plan: "pro" })],
    }));
    expect(await api.readHarnessBalance(ID, { refresh: true })).toEqual({ amount: 12.34, currency: "CNY" });
    expect(await api.readHarnessBalance(ID)).toEqual({ amount: 12.34, currency: "CNY" });
    expect(requests.map(({ route, method, authorization, body }) => [route, method, authorization, body])).toEqual([
      ["/v1/harness/accounts", "POST", `Bearer ${token}`, { harnessId: ID, refresh: true }],
      ["/v1/harness/accounts", "POST", `Bearer ${token}`, { harnessId: ID }],
    ]);
  });

  it("takes only the requested agent's entry and drops everything else the host sent", async () => {
    const { api } = await localHost((res) => json(res, 200, {
      accounts: [
        entry("claude-code", { amount: 99, currency: "USD" }, { email: "other@example.invalid", plan: "max" }),
        entry(ID, { amount: 5, currency: "USD" }, { email: "me@example.invalid", plan: "pro" }),
      ],
    }));
    const balance = await api.readHarnessBalance(ID);
    expect(balance).toEqual({ amount: 5, currency: "USD" });
    expect(Object.keys(balance!).sort()).toEqual(["amount", "currency"]);
    expect(JSON.stringify(balance)).not.toMatch(/example\.invalid|pro|max|99/u);
  });

  it("answers no balance when the reply has no entry for the agent", async () => {
    const { api } = await localHost((res) => json(res, 200, { accounts: [entry("claude-code", { amount: 99, currency: "USD" })] }));
    expect(await api.readHarnessBalance(ID)).toBeUndefined();
  });

  it("answers no balance for an empty list, a null account, an account without a balance, or a balance that is not an object", async () => {
    const replies: unknown[] = [
      { accounts: [] },
      { accounts: [{ harnessId: ID, harnessName: "DeepSeek", account: null }] },
      { accounts: [{ harnessId: ID, harnessName: "DeepSeek" }] },
      { accounts: [entry(ID, undefined)] },
      { accounts: [entry(ID, null)] },
      { accounts: [entry(ID, "12.34")] },
      { accounts: [entry(ID, [12.34, "CNY"])] },
    ];
    const { api } = await localHost((res) => json(res, 200, replies.shift()));
    for (let reply = 0; reply < 7; reply++) expect(await api.readHarnessBalance(ID)).toBeUndefined();
  });

  it.each([
    ["a negative amount", -0.01],
    ["an amount that is a string", "12.34"],
    ["an amount that is null (JSON cannot carry NaN or Infinity)", null],
    ["a missing amount", undefined],
    ["an amount that is an object", { value: 1 }],
  ])("answers no balance for %s", async (_name, amount) => {
    const { api } = await localHost((res) => json(res, 200, { accounts: [entry(ID, { amount, currency: "CNY" })] }));
    expect(await api.readHarnessBalance(ID)).toBeUndefined();
  });

  it("answers no balance for an amount that overflows to Infinity when parsed", async () => {
    const { api } = await localHost((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"accounts":[{"harnessId":"${ID}","account":{"balance":{"amount":1e999,"currency":"CNY"}}}]}`);
    });
    expect(await api.readHarnessBalance(ID)).toBeUndefined();
  });

  it.each([
    ["an empty currency", ""],
    ["a currency of nine letters", "ABCDEFGHI"],
    ["a currency with a digit", "CN1"],
    ["a currency with a symbol", "¥"],
    ["a currency with a space", "CN Y"],
    ["a currency that is a number", 156],
    ["a missing currency", undefined],
  ])("answers no balance for %s", async (_name, currency) => {
    const { api } = await localHost((res) => json(res, 200, { accounts: [entry(ID, { amount: 1, currency })] }));
    expect(await api.readHarnessBalance(ID)).toBeUndefined();
  });

  it.each([
    ["zero", 0, "CNY"],
    ["a currency of one letter", 12, "X"],
    ["a currency of eight letters", 12, "abcdEFGH"],
    ["a very large amount", 1e15, "USD"],
  ])("accepts %s", async (_name, amount, currency) => {
    const { api } = await localHost((res) => json(res, 200, { accounts: [entry(ID, { amount, currency })] }));
    expect(await api.readHarnessBalance(ID)).toEqual({ amount, currency });
  });

  it.each([
    ["no accounts field", {}],
    ["accounts that is not a list", { accounts: "none" }],
    ["a body that is a list", []],
  ])("fails with INVALID_RESPONSE when the host's 200 has %s", async (_name, body) => {
    const { api } = await localHost((res) => json(res, 200, body));
    await expect(api.readHarnessBalance(ID)).rejects.toMatchObject({ name: "HostReadError", code: "INVALID_RESPONSE", status: 200 });
  });

  it("fails on a reply that is not JSON, and does not follow a redirect", async () => {
    const replies = [
      (res: ServerResponse) => res.writeHead(200).end("not json"),
      (res: ServerResponse) => res.writeHead(307, { location: "/v1/harness/accounts?redirected" }).end(),
    ];
    const { api, requests } = await localHost((res) => replies.shift()!(res));
    await expect(api.readHarnessBalance(ID)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(api.readHarnessBalance(ID)).rejects.toMatchObject({ code: "REDIRECT", status: 307 });
    expect(requests.map(({ route }) => route)).toEqual(["/v1/harness/accounts", "/v1/harness/accounts"]);
  });

  it.each([
    ["UNSUPPORTED on a 400", 400, { error: { code: "UNSUPPORTED", message: "Not supported on this Host" } }, "UNSUPPORTED"],
    ["a bare 404 from a host without the route", 404, {}, "HTTP_ERROR"],
    ["the host not knowing the agent", 400, { error: { code: "HARNESS_NOT_FOUND" } }, "HARNESS_NOT_FOUND"],
    ["a server error", 500, {}, "HTTP_ERROR"],
  ])("fails without touching the connection health on %s", async (_name, status, body, code) => {
    const { api, credentials } = await localHost((res) => json(res, status, body));
    await expect(api.readHarnessBalance(ID)).rejects.toMatchObject({ code, status });
    // §9.1: a host that cannot say is not a host that cannot be reached.
    expect(await api.getConnection()).toEqual(credentials.connection);
  });

  it("goes through the same eight second deadline as the other reads", async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    const { api, credentials } = await localHost((res) => {
      res.writeHead(200);
      res.write("{", () => setImmediate(() => abort.abort()));
    });
    await expect(api.readHarnessBalance(ID, { refresh: true })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(8_000);
    // A timeout is TIMEOUT, not a host that cannot be reached (§9.1).
    expect(await api.getConnection()).toEqual(credentials.connection);
  });

  it("logs the route, the time and the error category, and never an amount, a currency or the token", async () => {
    const replies = [
      (res: ServerResponse) => json(res, 200, { accounts: [entry(ID, { amount: 12.34, currency: "CNY" }, { email: "me@example.invalid" })] }),
      (res: ServerResponse) => json(res, 400, { error: { code: "UNSUPPORTED", message: "balance 12.34 CNY" } }),
    ];
    const { api, log } = await localHost((res) => replies.shift()!(res));
    await api.readHarnessBalance(ID, { refresh: true });
    await api.readHarnessBalance(ID).catch(() => undefined);
    expect(log.mock.calls.map(([logged]) => Object.keys(logged).sort())).toEqual([
      ["elapsedMs", "route"], ["elapsedMs", "errorCategory", "route"],
    ]);
    expect(log.mock.calls.map(([logged]) => logged.route)).toEqual(["/v1/harness/accounts", "/v1/harness/accounts"]);
    const bytes = JSON.stringify(log.mock.calls);
    for (const secret of ["12.34", "CNY", token, "example.invalid", ID]) expect(bytes).not.toContain(secret);
  });
});
