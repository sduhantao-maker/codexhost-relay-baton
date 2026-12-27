import type { AgentIcon } from "../../src/core/agent-icon.js";
import { defaultModelsOf, describeAsking } from "../../src/core/chain.js";
import type { RunSummary } from "../../src/core/rpc.js";
import type { PageApi } from "../../src/host/types.js";
import { mount } from "../../src/page/index.js";
import { installAskCard } from "../../src/web/ask-card.js";
import { createDemoSnapshot, createFakeBackend } from "./backend.js";

interface Scene {
  tab: "chains" | "records" | "settings";
  /** D27: a relay waits for the user's answer, and the records page opens "Custom…" in it. */
  ask?: "custom";
  /** D27: the floating confirmation card in place of the page: of a simulated failure, or of a rate limit with "Choose another" or "Custom…" open. */
  card?: "simulated" | "custom" | "choices";
  /** D27: Claude Code's model "lark-mid" is rate limited for 2h13m42s, and the pool of that model is in the table. */
  modelPool?: boolean;
  locale: "zh-CN" | "en";
  scheme: "dark" | "light";
  confirmation?: boolean;
  /** D22: the person has one chain. */
  single?: boolean;
  /** D23: the host did not answer for two agents. DeepSeek shows what it said at 16:34, and WorkBuddy has not been read yet. */
  unanswered?: boolean;
  /** D25: the backend read DeepSeek's balance at 16:34. `funded` is above 0, `spent` is used up (and the pool is marked). */
  balance?: "funded" | "spent";
  width: number;
}

const view = window as Window & { __demoScene?: Scene; __demoIcons?: Record<string, AgentIcon> };
const scene = view.__demoScene;
const root = document.getElementById("demo");
if (!scene || !root) throw new Error("The screenshot scene was not provided");

// Keep fixtures deterministic, including local day headings.
const now = Date.parse("2026-12-03T16:40:00+08:00");
Date.now = () => now;
const snapshot = createDemoSnapshot(scene.locale, now);
snapshot.settings = { ...snapshot.settings, enabled: !scene.confirmation, glass: true, accent: "ink" };
snapshot.harnesses.push({
  id: "antigravity", name: "Antigravity CLI", available: true, permissionNote: "fullAccess", quotaDetectable: true,
  models: [{ id: "neon", label: "Gemini Neon", thinking: ["high", "xhigh"] }],
}, {
  id: "deepseek-harness", name: "DeepSeek Harness", available: true, permissionNote: "fullAccess", quotaDetectable: false,
  models: [{ id: "reason", label: "Reason Pro", thinking: [] }],
}, {
  id: "workbuddy", name: "WorkBuddy", available: true, permissionNote: "fullAccess", quotaDetectable: false,
  models: [{ id: "buddy", label: "Buddy Plus", thinking: [] }],
});
if (scene.unanswered) {
  snapshot.harnesses = snapshot.harnesses.map((item) => item.id === "deepseek-harness" ? { ...item, keptFrom: now - 6 * 60_000 }
    : item.id === "workbuddy" ? { ...item, available: false, unavailableReason: "unreachable", models: [] }
    : item);
}
if (scene.balance) {
  const at = now - 6 * 60_000;
  snapshot.harnesses = snapshot.harnesses.map((item) => item.id === "deepseek-harness"
    ? { ...item, balance: { amount: scene.balance === "spent" ? 0 : 12.34, currency: "CNY", at } } : item);
  if (scene.balance === "spent") {
    snapshot.pools["deepseek-harness"] = { version: 12, tries: 1, exhaustedAt: at, retryAt: at, noAutoRecovery: true };
  }
}
const steps = snapshot.chains[0]!.steps;
// Six steps of six agents, so that the icons can be told apart: Claude Code, Antigravity, pi, Codex (or the agent that has no icon), DeepSeek, WorkBuddy.
snapshot.chains[0]!.steps = [
  steps[1]!,
  { id: "step-neon", harnessId: "antigravity", modelId: "neon", thinkingOptionId: "high", enabled: true },
  steps[2]!,
  scene.width <= 720 ? steps[3]! : steps[0]!,
  { id: "step-reason", harnessId: "deepseek-harness", modelId: "reason", enabled: true },
  { id: "step-buddy", harnessId: "workbuddy", modelId: "buddy", enabled: true },
];
if (scene.single) {
  // D22: one chain, nothing pinned to it, and every conversation on it. The runs keep the name of the chain they were made on.
  snapshot.chains = [snapshot.chains[0]!];
  snapshot.settings = { ...snapshot.settings, chainByHarness: {}, chainByThread: {} };
  for (const thread of snapshot.watching.threads) {
    thread.chainId = "default";
    thread.chainSource = "default";
  }
}
const held = snapshot.runs[0]!;
const done = snapshot.runs[1]!;
done.state = "done";
done.stateSince = now - 90 * 60_000;
for (const baton of done.batons) {
  baton.startedAt -= 2 * 3_600_000;
  if (baton.endedAt) baton.endedAt -= 2 * 3_600_000;
}
done.batons[1]!.outcome = "completed";
done.batons[1]!.endedAt = done.stateSince;
done.attempts[0]!.sentAt = done.batons[1]!.startedAt - 2_000;
// G2 (design §6.12): yesterday a group member's relay stopped before the seat moved, because someone had already replaced
// the member in the group. The new session was started, but it never became a baton and only has its start attempt.
const DAY = 86_400_000;
const yesterday = snapshot.runs[2]!;
yesterday.id = "demo-seat-changed";
yesterday.state = "stopped";
yesterday.noteCode = "groupSeatChanged";
yesterday.note = "The member was already replaced in the group, so the relay stopped.";
yesterday.group = { roomTitle: "样例评审", displayName: "采样" };
delete yesterday.graceUntil;
yesterday.stateSince = now - 10_000 - DAY;
yesterday.batons[0]!.startedAt -= DAY;
if (yesterday.batons[0]!.endedAt) yesterday.batons[0]!.endedAt -= DAY;
yesterday.attempts = [{
  n: 1, harnessId: "claude-code", modelId: "lark-mid", outcome: "accepted", threadId: "demo-table-next", sentAt: now - 25_000 - DAY,
}];
// G2 (design §6.12): a relay that took over the seat of a group chat member, with the seat taken after the handoff.
const groupSeat: RunSummary = {
  id: "demo-group-seat", state: "running", stateSince: now - 2 * 60_000, hold: false, sendRevoked: false,
  originThreadId: "demo-proofreader", originTitle: "核对图集页码", cwd: "~/example/atlas-review",
  chainName: "", chainId: "default",
  group: { roomTitle: "图集校对", displayName: "校对", seatedAt: now - 2 * 60_000, seatedThreadId: "demo-proofreader-next" },
  batons: [
    { threadId: "demo-proofreader", harnessId: "claude-code", startedAt: now - 14 * 60_000, endedAt: now - 5 * 60_000, outcome: "quota", failureRule: "claude-usage" },
    { threadId: "demo-proofreader-next", harnessId: "codex", modelId: "cedar-lite", startedAt: now - 3 * 60_000 - 20_000 },
  ],
  attempts: [{ n: 1, harnessId: "codex", modelId: "cedar-lite", outcome: "accepted", threadId: "demo-proofreader-next", sentAt: now - 3 * 60_000 - 20_000 }],
};
snapshot.runs.push(groupSeat);
// A pool whose recovery time has passed is written as recovered (ui-v2 §7), next to one that is still waiting and one
// that only a person can clear.
snapshot.pools.antigravity = { version: 7, tries: 1, exhaustedAt: now - 4 * 3_600_000, retryAt: now - 25 * 60_000 };
snapshot.incidents = [{
  ...snapshot.incidents[0]!, kind: "notRelayed", rule: "groupMember", at: held.stateSince - 8 * 60_000,
  group: { room: "图集校对", member: "制图" }, harnessId: "claude-code",
}, {
  // The seat of this member could not be found in its group, so the user was only reminded.
  ...snapshot.incidents[0]!, id: "demo-seat-unknown", kind: "notRelayed", rule: "groupSeatUnknown", at: now - 12 * 60_000,
  group: { room: "发布准备", member: "排版" }, harnessId: "codex",
}, {
  // The conversation the finished relay started from failed again after its handover, so it was not relayed a second time.
  ...snapshot.incidents[0]!, id: "demo-handed-off", threadId: done.originThreadId, title: done.originTitle,
  kind: "notRelayed", rule: "alreadyHandedOff", at: now - 20 * 60_000, harnessId: "claude-code",
  handedOffTo: done.batons.at(-1)!.threadId,
}];
if (scene.modelPool || scene.ask || scene.card) {
  // D27: Claude Code has a second model, and the first one is rate limited for the time the original text of 2026-12-16 gave (2h13m42s).
  snapshot.harnesses = snapshot.harnesses.map((item) => item.id === "claude-code"
    ? { ...item, models: [...item.models, { id: "lark-max", label: "Lark Max", thinking: ["low", "high"] }] } : item);
  const failedAt = now - 40_000;
  snapshot.pools["claude-code:lark-mid"] = { version: 13, tries: 1, exhaustedAt: failedAt, retryAt: failedAt + ((2 * 60 + 13) * 60 + 42) * 1_000 };
}
if (scene.ask || scene.card) {
  // D27: the question that asks where to relay. Its options are what the backend would offer for this chain and these pools.
  const failedAt = now - 40_000;
  const origin = { threadId: "demo-ask-origin", title: "校对野外图册的图例", harnessId: "claude-code", failedTurnId: "turn-ask" };
  const chain = snapshot.chains[0]!;
  // W27: the conversation that failed, as the run has it, so that the question offers to carry on in it too.
  const batons = [{ threadId: origin.threadId, watchedTurnId: origin.failedTurnId, attemptN: null, harnessId: "claude-code", pool: "claude-code",
    startedAt: now - 9 * 60_000, endedAt: failedAt, ...(scene.card === "simulated" ? {} : { modelId: "lark-mid" }) }];
  const run = { chain, origin, batons, usedSteps: [], deadSteps: [], cycle: 0, askReminderAt: now + 9 * 60_000 };
  snapshot.runs.push({
    id: "demo-ask", state: "asking", stateSince: failedAt, hold: false, sendRevoked: false,
    originThreadId: origin.threadId, originTitle: origin.title, cwd: "~/example/field-atlas", chainName: "", chainId: "default",
    batons: [{
      threadId: origin.threadId, harnessId: "claude-code", startedAt: now - 9 * 60_000, endedAt: failedAt, outcome: "quota", pool: "claude-code",
      failureRule: scene.card === "simulated" ? "simulated" : "external-log-rate",
    }],
    attempts: [],
    asking: describeAsking(run, snapshot.pools, now, defaultModelsOf(snapshot.harnesses)),
  });
}
const backend = createFakeBackend(snapshot, () => now, view.__demoIcons);
const unsubscribe = () => {};
const api: PageApi = {
  id: "relay-baton", apiVersion: 1, hostTarget: "web", locale: scene.locale, colorScheme: scene.scheme,
  onLocaleChange: () => unsubscribe, onColorSchemeChange: () => unsubscribe, signal: new AbortController().signal,
  assets: { url: async () => { throw new Error("Unexpected host asset request"); } },
  storage: {
    get: async () => ({}),
    set: async () => { throw new Error("Settings must use the backend RPC"); },
    onChange: () => unsubscribe,
  },
  backend,
};
if (scene.card) {
  // The confirmation card is the host's own, drawn at the top right of the window. It reads the same fictional backend.
  installAskCard({ backend, navigate: { openThread: async () => {} } }, document, (region) => {
    root.append(region);
    return () => region.remove();
  });
} else {
  mount(root, api);
}
