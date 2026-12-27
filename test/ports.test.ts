import { expectTypeOf, test } from "vitest";
import type { Chain, FailureEvidence, PersistedState } from "../src/core/model.js";
import type {
  DelegateStartRequest,
  DelegateStartResult,
  FailureObservation,
  FailureObservationSink,
  GroupSeat,
  HostApi,
  HostIdentity,
  ListedThread,
  RunningEvidence,
  SendTurnResult,
  StateStore,
  ThreadMessagesView,
  ThreadResultView,
} from "../src/core/ports.js";

test("keeps the send gate synchronous and separate from the HTTP response", () => {
  expectTypeOf<Parameters<HostApi["startDelegation"]>>().toEqualTypeOf<
    [DelegateStartRequest, (hostGeneration: string) => boolean]
  >();
  expectTypeOf<Awaited<ReturnType<HostApi["startDelegation"]>>>().toEqualTypeOf<
    DelegateStartResult | { outcome: "notSent" }
  >();
  expectTypeOf<DelegateStartResult["outcome"]>().toEqualTypeOf<"accepted" | "rejected" | "unclear">();
  expectTypeOf<Extract<DelegateStartResult, { errorCode: "DELEGATION_FAILED" }>>().toEqualTypeOf<
    { outcome: "rejected"; errorCode: "DELEGATION_FAILED"; status: string; roleDropped?: true }
  >();
  expectTypeOf<Extract<DelegateStartResult, { outcome: "unclear" }>["httpStatus"]>()
    .toEqualTypeOf<number | undefined>();
  expectTypeOf<DelegateStartResult["roleDropped"]>().toEqualTypeOf<true | undefined>();
  expectTypeOf<DelegateStartRequest["parentThreadId"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<DelegateStartRequest["roleSlug"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<GroupSeat["member"]["roleSlug"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<HostIdentity>().not.toHaveProperty("token");
});

test("describes the two read views and a null turn identity independently", () => {
  expectTypeOf<Awaited<ReturnType<HostApi["readThreadResult"]>>>().toEqualTypeOf<ThreadResultView>();
  expectTypeOf<Awaited<ReturnType<HostApi["readThreadMessages"]>>>().toEqualTypeOf<ThreadMessagesView>();
  expectTypeOf<ThreadMessagesView["turns"][number]["turnId"]>().toEqualTypeOf<string | null>();
  expectTypeOf<ThreadMessagesView["from"]>().toEqualTypeOf<number | null>();
  expectTypeOf<ThreadMessagesView["to"]>().toEqualTypeOf<number | null>();
});

test("W21 (D26): a conversation's own role is an optional slug on read views and list rows, with no role name", () => {
  expectTypeOf<ThreadResultView["roleSlug"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<ThreadMessagesView["roleSlug"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<ListedThread["roleSlug"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<ThreadResultView>().not.toHaveProperty("roleName");
  expectTypeOf<ListedThread>().not.toHaveProperty("roleName");
});

test("ordinary and baton observations share failure evidence and differ in running prerequisites", () => {
  expectTypeOf<FailureObservation["evidence"]>().toEqualTypeOf<FailureEvidence>();
  expectTypeOf<Extract<FailureObservation, { source: "ordinary" }>["running"]>().toEqualTypeOf<RunningEvidence>();
  expectTypeOf<Extract<FailureObservation, { source: "baton" }>>().not.toHaveProperty("running");
  expectTypeOf<ReturnType<StateStore["writeState"]>>().toEqualTypeOf<Promise<PersistedState>>();
  expectTypeOf<Awaited<ReturnType<StateStore["readState"]>>["chains"]>().toEqualTypeOf<Chain[]>();
  expectTypeOf<keyof StateStore>().toEqualTypeOf<"readState" | "writeState">();
  expectTypeOf<FailureObservationSink["reportFailure"]>()
    .toEqualTypeOf<(observation: FailureObservation) => void | Promise<void>>();
  expectTypeOf<FailureObservationSink["isHandled"]>()
    .toEqualTypeOf<(threadId: string, turnId: string) => boolean>();
});

test("W27: a message that starts a turn has its own send gate and a result of its own", () => {
  expectTypeOf<Parameters<HostApi["sendTurn"]>>().toEqualTypeOf<[string, string, (hostGeneration: string) => boolean]>();
  expectTypeOf<Awaited<ReturnType<HostApi["sendTurn"]>>>().toEqualTypeOf<SendTurnResult>();
  expectTypeOf<SendTurnResult["outcome"]>().toEqualTypeOf<"accepted" | "busy" | "failed" | "notSent">();
});
