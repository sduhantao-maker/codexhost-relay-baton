import { describe, expect, it } from "vitest";
import { childrenToWatch, childScope, isSubscriptionRejection } from "../../src/core/children.js";
import { MAX_CHILD_WATCHES } from "../../src/core/limits.js";
import type { Attempt, Baton, RelayRun } from "../../src/core/model.js";
import type { PackageChild } from "../../src/core/package.js";

// W10 (§6.11): which children a baton's package lists, and which of those the new baton is subscribed to.
const baton = (threadId: string): Baton => ({
  threadId, attemptN: null, harnessId: "codex", pool: "codex", watchedTurnId: `turn-${threadId}`, startedAt: 0,
});
const attempt = (n: number, patch: Partial<Attempt> = {}): Attempt => ({
  n, stepId: "next", harnessId: "claude-code", pool: "claude-code", poolVersionSeen: 0, packageHash: "hash",
  requestId: `rb-run-${n}`, hostGeneration: "generation", outcome: "accepted", ...patch,
});
const run = (batons: Baton[], attempts: Attempt[] = []): Pick<RelayRun, "origin" | "batons" | "attempts"> => ({
  origin: { threadId: "origin", title: "Origin", harnessId: "codex", failedTurnId: "turn-origin" }, batons, attempts,
});
const child = (id: string, state: PackageChild["state"]): PackageChild => ({ threadId: id, harnessId: "codex", state });

describe("childScope", () => {
  const threeBatons = run(
    [baton("origin"), baton("first"), baton("second")],
    [
      attempt(1, { threadId: "first" }),
      attempt(2, { threadId: "second" }),
      attempt(3, { outcome: "rejected", errorCode: "INVALID_ARGUMENT" }),
      attempt(4, { threadId: "empty", outcome: "emptySession" }),
    ],
  );

  it("asks for the origin and the batons before the one the list is for, each once", () => {
    expect(childScope(threeBatons, 1).owners).toEqual(["origin"]);
    expect(childScope(threeBatons, 2).owners).toEqual(["origin", "first"]);
  });

  it("defaults to every baton the run has: the list a package is made from, before its own baton exists", () => {
    expect(childScope(threeBatons).owners).toEqual(["origin", "first", "second"]);
  });

  it("leaves out every baton of the run, also the later ones, and every session a start attempt created", () => {
    // The sessions are the same whichever baton the list is for: the new baton and its start attempts are never children.
    for (const before of [1, 2, 3]) {
      expect([...childScope(threeBatons, before).own].sort()).toEqual(["empty", "first", "origin", "second"]);
    }
  });

  it("counts the origin once, though it is the run's first baton too", () => {
    expect(childScope(run([baton("origin")])).owners).toEqual(["origin"]);
    expect(childScope(run([])).owners).toEqual(["origin"]);
  });
});

describe("childrenToWatch", () => {
  it("keeps the children that are running or waiting for an answer, in the order given, and drops the idle ones", () => {
    const list = [child("a", "idle"), child("b", "running"), child("c", "idle"), child("d", "waiting"), child("e", "running")];
    expect(childrenToWatch(list)).toEqual(["b", "d", "e"]);
  });

  it("is empty when every child is idle or there are none", () => {
    expect(childrenToWatch([child("a", "idle"), child("b", "idle")])).toEqual([]);
    expect(childrenToWatch([])).toEqual([]);
  });

  it("names a thread once, the first entry winning", () => {
    expect(childrenToWatch([child("a", "running"), child("b", "running"), child("a", "running")])).toEqual(["a", "b"]);
    // The first entry decides the state, as it does for the package's own list.
    expect(childrenToWatch([child("a", "idle"), child("a", "running")])).toEqual([]);
  });

  it(`takes at most ${MAX_CHILD_WATCHES}, the first ones of the list`, () => {
    const crowded = Array.from({ length: MAX_CHILD_WATCHES + 5 }, (_, index) => child(`kid-${index + 1}`, "running"));
    const picked = childrenToWatch(crowded);
    expect(picked).toHaveLength(MAX_CHILD_WATCHES);
    expect(picked).toEqual(crowded.slice(0, MAX_CHILD_WATCHES).map(({ threadId }) => threadId));
  });

  it("counts only the children it takes against the cap: idle ones ahead of them do not use up a place", () => {
    const list = [
      ...Array.from({ length: 5 }, (_, index) => child(`idle-${index + 1}`, "idle")),
      ...Array.from({ length: MAX_CHILD_WATCHES + 5 }, (_, index) => child(`kid-${index + 1}`, "running")),
    ];
    const picked = childrenToWatch(list);
    expect(picked).toHaveLength(MAX_CHILD_WATCHES);
    expect(picked[0]).toBe("kid-1");
    expect(picked.at(-1)).toBe(`kid-${MAX_CHILD_WATCHES}`);
  });

  it("leaves out a thread id the host could not have given: it has a colon or a character outside printable ASCII", () => {
    expect(childrenToWatch([child("a:b", "running"), child("with space", "running"), child("é", "running"), child("ok", "running")]))
      .toEqual(["ok"]);
  });
});

// W10 round 3: a failed subscription either says the host does not accept this kind of subscription, which stops the rest
// of the hand-over wherever it comes, or concerns one conversation or one call, which is skipped. The codes are what the
// client of src/node/external-api.ts gives to what host 0.35.1 answers: every control error is HTTP 400 with its own code,
// and only a bad token is HTTP 401 (which the client calls CREDENTIALS_REJECTED).
describe("isSubscriptionRejection", () => {
  const failure = (code: string | undefined, extra: object = {}) => Object.assign(new Error("Private failure text"), code === undefined ? {} : { code }, extra);

  it.each([
    ["INVALID_ARGUMENT", "an argument the host does not take, a Runtime without watches, an unknown route"],
    ["UNSUPPORTED", "something the host does not support"],
    ["FORBIDDEN", "a client without the dispatch scope"],
    ["UNAUTHORIZED", "a token the host does not accept"],
    ["CREDENTIALS_REJECTED", "an HTTP 401 or 403"],
    ["NOTIFY_MISMATCH", "a reply that echoes another conversation to notify"],
  ])("takes %s as the host not accepting the subscription: %s", (code) => {
    expect(isSubscriptionRejection(failure(code, { status: 400 }))).toBe(true);
    // The status does not decide it: the code does.
    expect(isSubscriptionRejection(failure(code))).toBe(true);
  });

  it.each([
    // The host answered about one conversation or one call, not about the kind of subscription.
    "THREAD_NOT_FOUND", "RUNTIME_UNREACHABLE", "INTERNAL_ERROR", "THREAD_BUSY", "MAILBOX_FULL", "HARNESS_NOT_FOUND",
    "DELEGATION_FAILED", "PARENT_THREAD_AMBIGUOUS", "CURSOR_EXPIRED", "QUESTION_NOT_PENDING",
    // A reply the relay could not use.
    "HTTP_ERROR", "INVALID_RESPONSE", "RESPONSE_TOO_LARGE", "REDIRECT",
    // No answer at all: nothing was sent, or the request timed out or broke off.
    "NO_CREDENTIALS", "HOST_UNREACHABLE", "TIMEOUT", "RESPONSE_INTERRUPTED", "REQUEST_FAILED",
  ])("takes %s as no reason to stop: it concerns one conversation or one call", (code) => {
    expect(isSubscriptionRejection(failure(code))).toBe(false);
    // A timeout in the middle of a body still carries the status of the answer that had begun.
    expect(isSubscriptionRejection(failure(code, { status: 200 }))).toBe(false);
    expect(isSubscriptionRejection(failure(code, { status: 400 }))).toBe(false);
  });

  it("takes a failure without a code, and anything that is not a failure with a code, as no reason to stop", () => {
    for (const value of [failure(undefined), failure(undefined, { status: 400 }), new Error("x"), "INVALID_ARGUMENT", 400, null, undefined, {}, { code: 400 }]) {
      expect(isSubscriptionRejection(value)).toBe(false);
    }
  });
});
