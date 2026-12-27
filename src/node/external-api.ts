import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import { NOTIFY_MISMATCH_CODE } from "../core/children.js";
import { normalizeRoleSlug } from "../core/group.js";
import { validId } from "../core/host-id.js";
import { LINK_PROVIDER } from "../core/links.js";
import {
  HOST_CREDENTIALS_RETRY_MS,
  HOST_READ_TIMEOUT_MS,
  HOST_START_TIMEOUT_MS,
  MAX_HOST_RESPONSE_BYTES,
} from "../core/limits.js";
import type {
  AcceptedDelegation,
  DelegateStartRequest,
  DelegateStartResult,
  GroupRebindRequest,
  GroupRebindResult,
  GroupSeat,
  HandoffChain,
  HarnessBalance,
  HarnessInspection,
  HostApi,
  HostConnection,
  HostModelCatalog,
  HostReadError,
  ThreadListPage,
  ThreadMessagesView,
  ThreadResultView,
  ThreadStatus,
  ThreadWatchState,
} from "../core/ports.js";
import { createCredentialsReader, type CredentialsReadResult } from "./credentials.js";

type Route = "/v1/thread/send" | "/v1/thread/list" | "/v1/thread/read" | "/v1/thread/watch" | "/v1/delegate/start"
  | "/v1/harness/list" | "/v1/harness/inspect" | "/v1/harness/accounts" | "/v1/group/list" | "/v1/group/member/rebind" | "/v1/group/post"
  | "/v1/thread/handoff/link" | "/v1/thread/handoff/unlink" | "/v1/thread/handoff/chain";
type Credentials = Extract<CredentialsReadResult, { endpoint: URL }>;
type Unhealthy = "credentialsRejected" | "hostUnreachable";
type Reply = { status: number; body?: unknown };

export interface HostRequestLog {
  route: Route;
  elapsedMs: number;
  errorCategory?: string;
}

class RequestFailure extends Error implements HostReadError {
  readonly status?: number;

  constructor(readonly code: string, status?: number) {
    super(`Host request failed (${code})`);
    this.name = "HostReadError";
    if (status !== undefined) this.status = status;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hostErrorCodes = new Set([
  "INVALID_ARGUMENT", "HARNESS_NOT_FOUND", "ROLE_NOT_FOUND", "THREAD_NOT_FOUND", "MAILBOX_FULL", "THREAD_BUSY", "PARENT_THREAD_AMBIGUOUS",
  "RESPONSE_TOO_LARGE", "RUNTIME_UNREACHABLE", "DELEGATION_FAILED", "FORBIDDEN", "UNSUPPORTED",
  "UNAUTHORIZED", "CURSOR_EXPIRED", "QUESTION_NOT_PENDING", "INTERNAL_ERROR",
]);

const inspectionStatuses = new Set(["notInstalled", "unavailable", "error"]);
const harnessErrorCodes = new Set([
  "notInstalled", "unavailable", "authenticationRequired", "rateLimited", "quotaExhausted", "sessionNotFound",
  "sessionBusy", "checkpointNotFound", "unsupported", "invalidRequest", "invalidState", "protocolError",
  "processExited", "nativeFailure", "internalError",
]);

function replyError({ status, body }: Reply): RequestFailure {
  if (status === 401 || status === 403) return new RequestFailure("CREDENTIALS_REJECTED", status);
  if (status >= 300 && status < 400) return new RequestFailure("REDIRECT", status);
  if (status >= 200 && status < 300) return new RequestFailure("INVALID_RESPONSE", status);
  const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
  // Only an explicit client error on a read is proof of absence.
  if (typeof code === "string" && hostErrorCodes.has(code) &&
      (code !== "THREAD_NOT_FOUND" || status === 400 || status === 404)) return new RequestFailure(code, status);
  return new RequestFailure("HTTP_ERROR", status);
}

async function post(credentials: Credentials, route: Route, payload: string, signal: AbortSignal): Promise<Reply> {
  // A bare HTTP request has no redirect or automatic retry path.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    let connected = false;
    const outgoing = request(new URL(route, credentials.endpoint), {
      agent: false,
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      },
      signal,
    }, resolve);
    outgoing.once("socket", (socket) => {
      socket.once("connect", () => { connected = true; });
    });
    outgoing.once("error", () => {
      const code = signal.aborted ? "TIMEOUT" : !connected ? "HOST_UNREACHABLE" : "RESPONSE_INTERRUPTED";
      reject(new RequestFailure(code));
    });
    outgoing.end(payload);
  });

  const status = response.statusCode ?? 0;
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    response.destroy();
    return { status };
  }

  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > MAX_HOST_RESPONSE_BYTES) {
        response.destroy();
        throw new RequestFailure("RESPONSE_TOO_LARGE", status);
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof RequestFailure) throw error;
    throw new RequestFailure(signal.aborted ? "TIMEOUT" : "RESPONSE_INTERRUPTED", status);
  }

  try {
    return { status, body: JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown };
  } catch {
    throw new RequestFailure("INVALID_RESPONSE", status);
  }
}

function decodeRead<T>(reply: Reply, valid: (value: unknown) => value is T): T {
  if (reply.status !== 200 || !valid(reply.body)) throw replyError(reply);
  return reply.body;
}

/**
 * W21 (D26, §9.3, §9.4). A read view or list row from host 0.49.0 on may carry the conversation's own `roleSlug` and `roleName`
 * (a host before that carries neither). A non-empty, non-blank string slug is kept; anything else is no role, and is not a read
 * failure either, so a role that cannot be used never costs the read. `roleName` is not kept.
 */
function withThreadRole<T extends object>(value: T): T {
  const { roleSlug, roleName: _roleName, ...rest } = value as T & { roleSlug?: unknown; roleName?: unknown };
  const slug = normalizeRoleSlug(roleSlug);
  return (slug === undefined ? rest : { ...rest, roleSlug: slug }) as T;
}

function threadPage(value: unknown): value is ThreadListPage {
  return isRecord(value) && Array.isArray(value.threads) &&
    value.threads.every((row: unknown) => isRecord(row) &&
      typeof row.threadId === "string" && typeof row.harnessId === "string" && typeof row.deepLink === "string" &&
      validThreadMetadata(row) &&
      (row.status === "creating" || threadStatus(row.status))) &&
    (value.nextCursor === null || typeof value.nextCursor === "string");
}

function threadStatus(value: unknown): value is ThreadStatus {
  return value === "running" || value === "completed" || value === "failed" || value === "interrupted";
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function validThreadMetadata(value: Record<string, unknown>): boolean {
  return optionalString(value.cwd) && optionalString(value.title) && (value.refs === undefined || stringArray(value.refs));
}

function resultView(value: unknown): value is ThreadResultView {
  if (!isRecord(value) || typeof value.threadId !== "string" || typeof value.harnessId !== "string" ||
      !threadStatus(value.status) || !isRecord(value.result) || !validThreadMetadata(value) ||
      !Array.isArray(value.progress) || !Array.isArray(value.pendingQuestions)) return false;
  if (value.turn !== null && (!isRecord(value.turn) || typeof value.turn.turnId !== "string" ||
      !threadStatus(value.turn.status))) return false;
  if (!value.progress.every((item: unknown) => isRecord(item) && typeof item.id === "string" &&
      typeof item.turnId === "string" && typeof item.text === "string")) return false;
  if (!value.pendingQuestions.every((item: unknown) => isRecord(item) && typeof item.interactionId === "string" &&
      typeof item.turnId === "string" && (item.kind === "requestUserInput" || item.kind === "requestUserInputAsync") &&
      "request" in item && optionalString(item.expiresAt))) return false;

  const result = value.result;
  return result.availability === "pending" ||
    (result.availability === "available" && typeof result.text === "string") ||
    (result.availability === "unavailable" && optionalString(result.message));
}

function messageView(value: unknown): value is ThreadMessagesView {
  return isRecord(value) && Number.isSafeInteger(value.totalTurns) && Array.isArray(value.turns) &&
    (value.from === null || Number.isSafeInteger(value.from)) && (value.to === null || Number.isSafeInteger(value.to)) &&
    value.turns.every((turn: unknown) => isRecord(turn) && (turn.turnId === null || typeof turn.turnId === "string") &&
      Number.isSafeInteger(turn.turnNumber) && threadStatus(turn.status) && Array.isArray(turn.messages) &&
      turn.messages.every((message: unknown) => isRecord(message) && typeof message.id === "string" &&
        typeof message.text === "string" && (message.role === "user" || (message.role === "agent" && message.phase === "final")))) &&
    resultView(value);
}

function harnessList(value: unknown): value is { harnesses: string[] } {
  return isRecord(value) && stringArray(value.harnesses);
}

function modelRef(value: unknown): boolean {
  return isRecord(value) && typeof value.id === "string" &&
    (value.serviceTier === undefined || value.serviceTier === "priority" || value.serviceTier === "ultrafast");
}

function modelCatalog(value: unknown): value is HostModelCatalog {
  return isRecord(value) && Array.isArray(value.models) && Array.isArray(value.thinkingOptions) &&
    value.models.every((model: unknown) => isRecord(model) && modelRef(model.ref) && typeof model.label === "string" &&
      (model.fastModel === undefined || modelRef(model.fastModel)) &&
      (model.supportedThinkingOptionIds === undefined || stringArray(model.supportedThinkingOptionIds))) &&
    value.thinkingOptions.every((option: unknown) => isRecord(option) &&
      typeof option.id === "string" && typeof option.label === "string") &&
    (value.defaultModel === undefined || modelRef(value.defaultModel)) && optionalString(value.defaultThinkingOptionId) &&
    (value.thinkingOptionsScope === undefined || value.thinkingOptionsScope === "catalog" || value.thinkingOptionsScope === "activeModel");
}

function decodeInspection(reply: Reply): HarnessInspection {
  const body = reply.body;
  if (reply.status !== 200 || !isRecord(body) || typeof body.harnessId !== "string" || !isRecord(body.inspection)) {
    throw replyError(reply);
  }
  const { status, error, catalog } = body.inspection;
  if (status === "ready" && modelCatalog(catalog)) {
    return { harnessId: body.harnessId, inspection: { status, catalog } };
  }
  if ((status === "notInstalled" || status === "unavailable" || status === "error") && isRecord(error)) {
    const code = typeof error.code === "string" && harnessErrorCodes.has(error.code) ? error.code : "internalError";
    return { harnessId: body.harnessId, inspection: { status, error: { code } } };
  }
  throw replyError(reply);
}

const CURRENCY = /^[A-Za-z]{1,8}$/u;

/**
 * W20 (D25, §13). The reply to `/v1/harness/accounts` lists accounts by agent. Only the entry of the agent that was asked for is
 * looked at, and only `balance.amount` and `balance.currency` are kept: a reply that was not asked for one agent carries other
 * agents' emails and plans, and the label and any other field are not the relay's to hold. An amount that is not a finite number
 * from 0 up, or a currency that is not one to eight letters, is no balance (not an error: the host did answer).
 */
function decodeBalance(reply: Reply, harnessId: string): HarnessBalance | undefined {
  const body = reply.body;
  if (reply.status !== 200 || !isRecord(body) || !Array.isArray(body.accounts)) throw replyError(reply);
  const entry = (body.accounts as unknown[]).find((item) => isRecord(item) && item.harnessId === harnessId);
  const balance = isRecord(entry) && isRecord(entry.account) ? entry.account.balance : undefined;
  if (!isRecord(balance)) return undefined;
  const { amount, currency } = balance;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || typeof currency !== "string" || !CURRENCY.test(currency)) {
    return undefined;
  }
  return { amount, currency };
}

const memberStatuses = new Set<string>(["active", "muted", "removed"]);
/** The host answers a seat swap it will not do with HTTP 400 and one of these codes. Any other failure leaves the seat unknown. */
const rebindRefusals = new Set<string>(["INVALID_ARGUMENT", "THREAD_NOT_FOUND", "FORBIDDEN"]);
/** What a host without the group routes says (host 0.33.0, `routeDelegationRequest`'s default case), with code INVALID_ARGUMENT. */
const UNKNOWN_ROUTE_MESSAGE = "Unknown Runtime control route";

/**
 * §6.12 and §11.6. A host that does not have a route, or cannot do what it is for, answers in one of three ways, and no
 * other error of these routes looks like any of them: a bare 404, code UNSUPPORTED (host 0.34.0: "Group Rooms are
 * unavailable on this Host"), or HTTP 400 INVALID_ARGUMENT with the unknown-route message of a host that predates the
 * route. All three become `ROUTE_UNSUPPORTED`. The message is only compared, never kept. It serves the group routes and
 * the handoff routes alike.
 */
function routeFailure(reply: Reply): RequestFailure {
  const failure = replyError(reply);
  const message = isRecord(reply.body) && isRecord(reply.body.error) ? reply.body.error.message : undefined;
  const unsupported = failure.code === "UNSUPPORTED"
    || (reply.status === 404 && failure.code === "HTTP_ERROR")
    || (reply.status === 400 && failure.code === "INVALID_ARGUMENT" && message === UNKNOWN_ROUTE_MESSAGE);
  return unsupported ? new RequestFailure("ROUTE_UNSUPPORTED", reply.status) : failure;
}

/** §6.12. Strict on required seat fields; D24: optional `member.roleSlug` is kept when a non-empty string and otherwise ignored. */
function decodeGroupSeats(reply: Reply): GroupSeat[] {
  const body = reply.body;
  if (reply.status !== 200 || !isRecord(body) || !Array.isArray(body.rooms)) throw routeFailure(reply);
  return (body.rooms as unknown[]).map((entry): GroupSeat => {
    if (!isRecord(entry) || typeof entry.roomId !== "string" || typeof entry.title !== "string" || !isRecord(entry.member)) {
      throw new RequestFailure("INVALID_RESPONSE", reply.status);
    }
    const { memberId, threadId, displayName, status, harnessId, roleSlug } = entry.member;
    if (typeof memberId !== "string" || typeof threadId !== "string" || typeof displayName !== "string" ||
        typeof harnessId !== "string" || typeof status !== "string" || !memberStatuses.has(status)) {
      throw new RequestFailure("INVALID_RESPONSE", reply.status);
    }
    const validRoleSlug = typeof roleSlug === "string" && roleSlug.trim() !== "" ? roleSlug : undefined;
    return {
      roomId: entry.roomId, title: entry.title,
      member: {
        memberId, threadId, displayName, status: status as GroupSeat["member"]["status"], harnessId,
        ...(validRoleSlug !== undefined ? { roleSlug: validRoleSlug } : {}),
      },
    };
  });
}

/** A 200 only counts when it names the seat that was asked for. */
function decodeRebind(reply: Reply, request: GroupRebindRequest): void {
  const body = reply.body;
  if (reply.status !== 200 || !isRecord(body) || !isRecord(body.member) ||
      body.member.threadId !== request.threadId || body.member.memberId !== request.memberId) throw routeFailure(reply);
}

const watchStates = new Set<string>(["watching", "alreadyTerminal", "alreadyNeedsInput"]);

/** A reply that echoes a field has to echo what was asked. One that leaves the field out is taken as it comes. */
const echoes = (value: unknown, asked: string) => value === undefined || value === asked;

/**
 * §6.11 (W10). Strict about what the relay depends on: a 200 only counts when it gives one of the three states. The pair
 * is checked where the reply echoes it (round 2: a missing echo is accepted, only an echo that is there and differs
 * fails). An echo of another conversation to notify is a host that does not do what was asked (the 0.32.0 host measured
 * in S4 notified only the calling client), so the baton would never hear of the child. It has a failure code of its own,
 * NOTIFY_MISMATCH (round 3), because it is the one echo that says the host does not accept this kind of subscription, which
 * ends the hand-over's subscriptions; any other unusable reply only costs the one child. Only the state is returned: an
 * `alreadyNeedsInput` reply carries the pending questions, which are conversation content.
 */
function decodeWatch(reply: Reply, threadId: string, notifyThreadId: string): ThreadWatchState {
  const body = reply.body;
  if (reply.status === 200 && isRecord(body) && !echoes(body.notifyThreadId, notifyThreadId)) {
    throw new RequestFailure(NOTIFY_MISMATCH_CODE, reply.status);
  }
  if (reply.status !== 200 || !isRecord(body) || !echoes(body.threadId, threadId) ||
      typeof body.state !== "string" || !watchStates.has(body.state)) throw replyError(reply);
  return body.state as ThreadWatchState;
}

/** §11.6. The registration routes say nothing but yes or no: a 200 with a JSON body is yes. */
function decodeHandoffAck(reply: Reply): void {
  if (reply.status !== 200) throw routeFailure(reply);
}

/**
 * §6.4 (C4). Strict about what the relay depends on: the head, and each member with the time it received context (absent
 * for a member that never did; a null is read as absent). Anything else the host adds, the links among it, is dropped.
 */
function decodeHandoffChain(reply: Reply): HandoffChain {
  const body = reply.body;
  if (reply.status !== 200) throw routeFailure(reply);
  if (!isRecord(body) || typeof body.headThreadId !== "string" || body.headThreadId === "" || !Array.isArray(body.threads)) {
    throw new RequestFailure("INVALID_RESPONSE", reply.status);
  }
  const threads = (body.threads as unknown[]).map((entry): HandoffChain["threads"][number] => {
    if (!isRecord(entry) || typeof entry.threadId !== "string" || entry.threadId === "") {
      throw new RequestFailure("INVALID_RESPONSE", reply.status);
    }
    const at = entry.receivedAtMs;
    if (at === undefined || at === null) return { threadId: entry.threadId };
    if (typeof at !== "number" || !Number.isFinite(at)) throw new RequestFailure("INVALID_RESPONSE", reply.status);
    return { threadId: entry.threadId, receivedAtMs: at };
  });
  return { headThreadId: body.headThreadId, threads };
}

function rebindOutcome(failure: RequestFailure): GroupRebindResult {
  if (failure.code === "ROUTE_UNSUPPORTED" || (failure.status === 400 && rebindRefusals.has(failure.code))) {
    return { outcome: "rejected", errorCode: failure.code };
  }
  return { outcome: "unclear", errorCode: failure.code, ...(failure.status === undefined ? {} : { httpStatus: failure.status }) };
}

/** §10, W27: the reply to a message that started a turn: the conversation it was sent to, and the turn. Nothing else is kept. */
function decodeSend({ status, body }: Reply, threadId: string): { outcome: "accepted"; turnId: string } {
  if (status !== 200 || !isRecord(body) || body.threadId !== threadId || !validId(body.turnId)) throw replyError({ status, body });
  return { outcome: "accepted", turnId: body.turnId };
}

function decodeStart(reply: Reply): DelegateStartResult {
  const body = reply.body;
  if (reply.status === 200 && isRecord(body) && typeof body.threadId === "string") {
    const accepted: AcceptedDelegation = { outcome: "accepted", threadId: body.threadId };
    for (const field of ["delegationId", "turnId", "harnessId", "deepLink", "parentThreadId", "cwd", "title"] as const) {
      const value = body[field];
      if (typeof value === "string") accepted[field] = value;
    }
    if (body.status === "creating" || threadStatus(body.status)) accepted.status = body.status;
    if (stringArray(body.refs)) accepted.refs = body.refs;
    if (isRecord(body.configuration)) accepted.configuration = body.configuration as NonNullable<AcceptedDelegation["configuration"]>;
    return accepted;
  }

  const failure = replyError(reply);
  if (reply.status === 400) {
    if (failure.code === "INVALID_ARGUMENT" || failure.code === "HARNESS_NOT_FOUND") {
      return { outcome: "rejected", errorCode: failure.code };
    }
    if (failure.code === "DELEGATION_FAILED" && isRecord(body) && isRecord(body.error) && isRecord(body.error.details)) {
      const status = body.error.details.status;
      if (typeof status === "string" && inspectionStatuses.has(status)) {
        return { outcome: "rejected", errorCode: failure.code, status };
      }
    }
  }
  throw failure;
}

interface HostApiOptions {
  readCredentials?: () => Promise<CredentialsReadResult>;
  log?: (entry: HostRequestLog) => void | Promise<void>;
  now?: () => number;
}

export function createHostApi({
  readCredentials = createCredentialsReader(), log, now = () => performance.now(),
}: HostApiOptions = {}): HostApi {
  let current: Credentials | undefined;
  let failure: { health: Unhealthy; retryAt: number } | undefined;
  let credentialRead = 0;
  let lastApplied = 0;

  async function loadCredentials(): Promise<void> {
    const read = ++credentialRead;
    const result = await readCredentials().catch(() => undefined);
    // A file read started before a rotation must not overwrite a newer completed read.
    if (read < lastApplied) return;
    lastApplied = read;
    const next = result && "endpoint" in result ? result : undefined;
    if (next && current && next.connection.host.hostGeneration === current.connection.host.hostGeneration &&
        next.endpoint.href === current.endpoint.href && next.token === current.token) return;
    current = next;
    failure = undefined;
  }

  function recordFailure(credentials: Credentials, code: string): void {
    if (current !== credentials) return;
    if (code === "CREDENTIALS_REJECTED") failure = { health: "credentialsRejected", retryAt: now() + HOST_CREDENTIALS_RETRY_MS };
    if (code === "HOST_UNREACHABLE" && failure?.health !== "credentialsRejected") {
      failure = { health: "hostUnreachable", retryAt: now() + HOST_CREDENTIALS_RETRY_MS };
    }
  }

  async function send<T>(credentials: Credentials, route: Route, payload: string, signal: AbortSignal,
    decode: (reply: Reply) => T, begunAt = now()): Promise<T> {
    let errorCategory: string | undefined;
    try {
      const reply = await post(credentials, route, payload, signal);
      if (reply.status !== 200) errorCategory = replyError(reply).code;
      return decode(reply);
    } catch (error) {
      const safe = error instanceof RequestFailure ? error : new RequestFailure("REQUEST_FAILED");
      errorCategory = safe.code;
      recordFailure(credentials, safe.code);
      throw safe;
    } finally {
      if (log) {
        const entry = { route, elapsedMs: Math.max(0, now() - begunAt), ...(errorCategory ? { errorCategory } : {}) };
        try { void Promise.resolve(log(entry)).catch(() => undefined); } catch { /* Logging cannot change the result. */ }
      }
    }
  }

  async function getConnection(): Promise<HostConnection> {
    await loadCredentials();
    const credentials = current;
    if (!credentials) return { health: "noCredentials" };
    const previous = failure;
    if (previous && now() >= previous.retryAt) {
      previous.retryAt = now() + HOST_CREDENTIALS_RETRY_MS;
      try {
        await send(credentials, "/v1/harness/list", "{}", AbortSignal.timeout(HOST_READ_TIMEOUT_MS),
          (reply) => decodeRead(reply, harnessList));
        if (current === credentials && failure === previous) failure = undefined;
      } catch { /* Retain the last unhealthy state until the probe succeeds. */ }
    }
    return failure ? { health: failure.health } : current?.connection ?? { health: "noCredentials" };
  }

  async function call<T>(route: Route, body: object, decode: (reply: Reply) => T): Promise<T> {
    await loadCredentials();
    if (!current) throw new RequestFailure("NO_CREDENTIALS");
    if (failure) throw new RequestFailure(failure.health === "credentialsRejected" ? "CREDENTIALS_REJECTED" : "HOST_UNREACHABLE");
    return send(current, route, JSON.stringify(body), AbortSignal.timeout(HOST_READ_TIMEOUT_MS), decode);
  }

  const list = (body: object) => call("/v1/thread/list", body, (reply) => {
    const decoded = decodeRead(reply, threadPage);
    return { ...decoded, threads: decoded.threads.map(withThreadRole) };
  });
  return {
    getConnection,
    listThreads: (query = {}) => list(query),
    listChildren: (parentThreadId, query) => list({ ...query, parentThreadId }),
    listFolderThreads: (cwd, query) => list({ ...query, cwd }),
    readThreadResult: (threadId) => call("/v1/thread/read", { threadId, view: "result" },
      (reply) => withThreadRole(decodeRead(reply, resultView))),
    readThreadMessages: (threadId, range) => call("/v1/thread/read", { ...range, threadId, view: "messages" },
      (reply) => withThreadRole(decodeRead(reply, messageView))),
    sendMailbox: (threadId, message) => call("/v1/thread/send", { threadId, message, mailbox: true }, (reply) => {
      if (reply.status !== 200 || !isRecord(reply.body) ||
        (reply.body.delivery !== "started" && reply.body.delivery !== "mailbox")) throw replyError(reply);
    }),
    async sendTurn(threadId, message, permitSend) {
      await loadCredentials();
      const credentials = current;
      if (!credentials || failure) return { outcome: "notSent" };
      // The host answers once the turn has started, which may mean bringing the agent up: as long as a start is given.
      const signal = AbortSignal.timeout(HOST_START_TIMEOUT_MS);
      const begunAt = now();
      if (!permitSend(credentials.connection.host.hostGeneration)) return { outcome: "notSent" };
      try {
        return await send(credentials, "/v1/thread/send", JSON.stringify({ threadId, message }), signal,
          (reply) => decodeSend(reply, threadId), begunAt);
      } catch (error) {
        const { code } = error instanceof RequestFailure ? error : new RequestFailure("REQUEST_FAILED");
        return code === "THREAD_BUSY" ? { outcome: "busy" } : { outcome: "failed", errorCode: code };
      }
    },
    watchThread: (threadId, notifyThreadId, timeoutMs) => call("/v1/thread/watch", { threadId, notifyThreadId, timeoutMs },
      (reply) => decodeWatch(reply, threadId, notifyThreadId)),
    listHarnesses: () => call("/v1/harness/list", {}, (reply) => decodeRead(reply, harnessList)),
    inspectHarness: (harnessId, options) => call("/v1/harness/inspect", { ...options, harnessId }, decodeInspection),
    readHarnessBalance: (harnessId, options) => call("/v1/harness/accounts", { ...options, harnessId },
      (reply) => decodeBalance(reply, harnessId)),
    listGroupsForThread: (threadId) => call("/v1/group/list", { threadId }, decodeGroupSeats),
    async rebindGroupMember(request) {
      const { roomId, memberId, threadId, redeliverFrom } = request;
      const payload = { roomId, memberId, threadId, ...(redeliverFrom === undefined ? {} : { redeliverFrom }) };
      try {
        await call("/v1/group/member/rebind", payload, (reply) => decodeRebind(reply, request));
        return { outcome: "rebound" };
      } catch (error) {
        return rebindOutcome(error instanceof RequestFailure ? error : new RequestFailure("REQUEST_FAILED"));
      }
    },
    postGroupNotice: (roomId, content) => call("/v1/group/post", { roomId, content, notice: true }, (reply) => {
      if (reply.status !== 200 || !isRecord(reply.body) || !isRecord(reply.body.message)) throw routeFailure(reply);
    }),
    linkHandoff: ({ sourceThreadId, targetThreadId, createdAtMs }) => call("/v1/thread/handoff/link",
      { sourceThreadId, targetThreadId, createdAtMs, provider: LINK_PROVIDER }, decodeHandoffAck),
    unlinkHandoff: (targetThreadId) => call("/v1/thread/handoff/unlink", { targetThreadId, provider: LINK_PROVIDER }, decodeHandoffAck),
    readHandoffChain: (threadId) => call("/v1/thread/handoff/chain", { threadId }, decodeHandoffChain),
    async startDelegation({ parentThreadId, harnessId, roleSlug, model, thinkingOptionId, cwd, task, taskName, requestId, refs }: DelegateStartRequest, permitSend) {
      const validRoleSlug = typeof roleSlug === "string" && roleSlug.trim() !== "" ? roleSlug : undefined;
      const base = { parentThreadId, harnessId, model: model && { id: model.id }, thinkingOptionId, cwd, task, taskName, requestId, refs };
      const payload = JSON.stringify(validRoleSlug !== undefined ? { ...base, roleSlug: validRoleSlug } : base);
      await loadCredentials();
      const credentials = current;
      if (!credentials || failure) return { outcome: "notSent" };
      const signal = AbortSignal.timeout(HOST_START_TIMEOUT_MS);
      const begunAt = now();
      if (!permitSend(credentials.connection.host.hostGeneration)) return { outcome: "notSent" };
      const dispatch = async (body: string, startedAt: number): Promise<DelegateStartResult> => {
        try {
          return await send(credentials, "/v1/delegate/start", body, signal, decodeStart, startedAt);
        } catch (error) {
          const safe = error instanceof RequestFailure ? error : new RequestFailure("REQUEST_FAILED");
          return { outcome: "unclear", errorCode: safe.code, ...(safe.status === undefined ? {} : { httpStatus: safe.status }) };
        }
      };
      const first = await dispatch(payload, begunAt);
      // D24 (§10): only an explicit HTTP 400 ROLE_NOT_FOUND (thrown before the host looks up requestId or creates any
      // record) resends once without roleSlug under the same requestId and timeout budget.
      if (validRoleSlug === undefined || first.outcome !== "unclear" || first.httpStatus !== 400 || first.errorCode !== "ROLE_NOT_FOUND") {
        return first;
      }
      if (signal.aborted) return { outcome: "unclear", errorCode: "TIMEOUT", roleDropped: true };
      const second = await dispatch(JSON.stringify(base), now());
      return { ...second, roleDropped: true };
    },
  };
}
