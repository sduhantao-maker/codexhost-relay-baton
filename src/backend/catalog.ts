import { createHash } from "node:crypto";
import { parseAgentIcon } from "../core/agent-icon.js";
import type { AgentIcon } from "../core/agent-icon.js";
import {
  HARNESS_REFRESH_INTERVAL_MS, MAX_CONCURRENT_HARNESS_DESCRIBES, MAX_PERSISTED_ID_CHARS, MAX_RPC_RETURN_BYTES, RPC_HANDLER_TIMEOUT_MS,
} from "../core/limits.js";
import type { Clock, HarnessInspection, HostApi, HostModelCatalog } from "../core/ports.js";
import { maskSecrets } from "../core/redact.js";
import type { HarnessIcons, HarnessInfo } from "../core/rpc.js";
import { displayTitle } from "../core/title.js";
import type { BackendContext } from "../host/types.js";
import { withTimeout } from "./background.js";
import type { BackendLog } from "./background.js";
import { packagedIcons } from "./packaged-icons.js";
import { ReadPriority } from "./scheduler.js";
import type { Scheduler } from "./scheduler.js";

const knownHarnesses = new Map<string, Pick<HarnessInfo, "name" | "permissionNote" | "quotaDetectable">>([
  ["codex", { name: "Codex", permissionNote: "fullAccess", quotaDetectable: true }],
  ["claude-code", { name: "Claude Code", permissionNote: "auto", quotaDetectable: true }],
  ["antigravity", { name: "Antigravity", permissionNote: "fullAccess", quotaDetectable: true }],
  ["workbuddy", { name: "WorkBuddy", permissionNote: "fullAccess", quotaDetectable: false }],
  ["deepseek-harness", { name: "DeepSeek Harness", permissionNote: "fullAccess", quotaDetectable: false }],
  ["pi", { name: "pi", permissionNote: "native", quotaDetectable: false }],
]);

function validCatalogId(id: string): boolean {
  return id.length > 0 && id === id.trim() && !/[\x00-\x1f\x7f]/u.test(id) &&
    (id.length <= MAX_PERSISTED_ID_CHARS || (id.length <= 2 * MAX_PERSISTED_ID_CHARS && [...id].length <= MAX_PERSISTED_ID_CHARS)) &&
    maskSecrets(id) === id;
}

function catalogModels(catalog: HostModelCatalog, info: HarnessInfo, budget: number): void {
  const defaultModel = catalog.defaultModel?.id;
  if (defaultModel && validCatalogId(defaultModel)) info.defaultModelId = defaultModel;
  const defaultThinking = catalog.defaultThinkingOptionId;
  if (defaultThinking && validCatalogId(defaultThinking)) info.defaultThinkingOptionId = defaultThinking;
  budget -= Buffer.byteLength(JSON.stringify(info)) + 1;
  const models = new Set<string>();
  const optionIds = (ids: string[]) => [...new Set(ids.filter(validCatalogId))];
  const sharedThinking = optionIds(catalog.thinkingOptions.map(({ id }) => id));
  for (const model of catalog.models) {
    const { id, serviceTier } = model.ref;
    if (serviceTier !== undefined || !validCatalogId(id) || models.has(id)) continue;
    const thinking = model.supportedThinkingOptionIds
      ? optionIds(model.supportedThinkingOptionIds)
      : catalog.thinkingOptionsScope !== "activeModel" || id === catalog.defaultModel?.id ? sharedThinking : [];
    const entry = { id, label: displayTitle(model.label, 160), thinking };
    budget -= Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (budget < 0) break;
    info.models.push(entry);
    models.add(id);
  }
  if (defaultModel && !models.has(defaultModel)) delete info.defaultModelId;
}

/** The size of a `harnesses.icons` reply with no icon in it: what the room for icons is counted from. */
const ICONS_REPLY_BASE_BYTES = Buffer.byteLength(JSON.stringify({ ok: { version: "0".repeat(12), icons: {} } }));

/**
 * The icons that go in one `harnesses.icons` reply, one agent at a time in catalog order: an icon that no longer fits under the
 * return limit is left out (its agent shows the placeholder) and the ones after it still get their turn. No call fails for size.
 */
function packIcons(icons: readonly (readonly [string, AgentIcon])[]): HarnessIcons {
  const fitting: [string, AgentIcon][] = [];
  let bytes = ICONS_REPLY_BASE_BYTES;
  for (const entry of icons) {
    // The key, the icon, the colon and the comma.
    const size = Buffer.byteLength(JSON.stringify(entry[0])) + Buffer.byteLength(JSON.stringify(entry[1])) + 2;
    if (bytes + size > MAX_RPC_RETURN_BYTES) continue;
    bytes += size;
    fitting.push([...entry]);
  }
  const version = createHash("sha256").update(JSON.stringify(fitting)).digest("hex").slice(0, 12);
  return { version, icons: Object.fromEntries(fitting) };
}

/** A call to `describe` that waits for a free place. `current` says whether the catalog it was made for, and its host, are still the ones. */
interface DescribeJob {
  entry: HarnessInfo;
  published: number;
  current: () => boolean;
  host: string | undefined;
}

interface CatalogOptions {
  clock: Clock;
  api: Pick<HostApi, "listHarnesses" | "inspectHarness">;
  scheduler: Scheduler;
  describe: BackendContext["harnesses"]["describe"];
  canRefresh: () => boolean;
  generation?: () => string | undefined;
  log?: BackendLog;
}

export function createHarnessCatalog({ clock, api, scheduler, describe, canRefresh, generation, log }: CatalogOptions) {
  let cache = { harnesses: [] as HarnessInfo[], harnessesAt: 0 };
  let lifecycle: object | undefined;
  let cancel: (() => void) | undefined;
  let inFlight = false;
  let retry: boolean | undefined;
  let publishId = 0;
  let describedHost: string | undefined;
  const describedNames = new Map<string, string>();
  // W18 (D23): the entry the host's last answer about each agent made, and when it came. Like the names, kept per host generation: what
  // an earlier generation said is not used for the current one. An entry here is replaced only by a newer answer, never by silence.
  let answeredHost: string | undefined;
  const answers = new Map<string, { at: number; info: HarnessInfo }>();
  // W17: the icons the host described, checked again, kept per host like the names. They never go into `cache`, which `state.get` returns.
  const describedIcons = new Map<string, AgentIcon>();
  let iconSet = packIcons([]);
  const describeTimers = new Set<() => void>();
  // W17 part 3: the calls waiting for a place, and how many are on their way. `describeStops` counts the stops: a call that was on its
  // way at a stop and answers later has no place to give back.
  let describeQueue: DescribeJob[] = [];
  let describing = 0;
  let describeStops = 0;

  /**
   * The icons of the agents listed now: the host's own where it gave one, the plugin's packaged icon otherwise. What an earlier
   * host generation described is not used, as with the names, until the current one has described the agent.
   */
  function packCatalogIcons(host: string | undefined): void {
    const listed: [string, AgentIcon][] = [];
    for (const { id } of cache.harnesses) {
      const icon = (describedHost === host ? describedIcons.get(id) : undefined) ?? packagedIcons.get(id);
      if (icon) listed.push([id, icon]);
    }
    const next = packIcons(listed);
    if (next.version !== iconSet.version) iconSet = next;
  }

  /** Asks the host about one agent and keeps what it says. It never rejects: an agent the host cannot describe is shown as it was. */
  async function describeAgent({ entry, published, current, host }: DescribeJob): Promise<void> {
    let query: Promise<Awaited<ReturnType<typeof describe>>>;
    try {
      query = Promise.resolve(describe(entry.id));
    } catch (error) {
      query = Promise.reject(error);
    }
    await withTimeout(clock, RPC_HANDLER_TIMEOUT_MS, query, describeTimers).then((presentation) => {
      if (!current() || published !== publishId) return;
      if (presentation?.id !== entry.id) return;
      if (describedHost !== host) {
        describedHost = host;
        describedNames.clear();
        describedIcons.clear();
      }
      const icon = parseAgentIcon(presentation);
      if (icon) describedIcons.set(entry.id, icon);
      else describedIcons.delete(entry.id);
      packCatalogIcons(host);
      if (!presentation.name) return;
      const name = displayTitle(presentation.name, 160);
      if (!name) return;
      describedNames.set(entry.id, name);
      if (name === entry.name) return;
      const updated = cache.harnesses.map((item) => item.id === entry.id ? { ...item, name } : item);
      if (Buffer.byteLength(JSON.stringify(updated)) <= MAX_RPC_RETURN_BYTES) {
        cache = { ...cache, harnesses: updated };
      }
    }).catch(() => {
      // Optional presentation metadata can time out or fail without blocking catalog publication.
    });
  }

  /**
   * Sends the waiting calls in catalog order, as many as there are free places (`MAX_CONCURRENT_HARNESS_DESCRIBES`, design §13). A call
   * gives its place back when it answers, fails or is given up on at its time limit, so a stalled call holds nothing up for long.
   */
  function sendDescribes(): void {
    while (describing < MAX_CONCURRENT_HARNESS_DESCRIBES) {
      const job = describeQueue.shift();
      if (!job) return;
      // A call for a catalog that has since been published over, for a host that has since restarted, or after stop() is not sent.
      if (!job.current() || job.published !== publishId) continue;
      describing++;
      const stops = describeStops;
      void describeAgent(job).finally(() => {
        if (stops !== describeStops) return;
        describing--;
        sendDescribes();
      });
    }
  }

  function enrichPresentation(entries: readonly HarnessInfo[], published: number, current: () => boolean, host: string | undefined): void {
    // The calls of an earlier catalog that were not sent are out of date now, so the new catalog's calls replace them.
    describeQueue = entries.map((entry) => ({ entry, published, current, host }));
    sendDescribes();
  }

  async function fetchCatalog(force: boolean, current: () => boolean, host: string | undefined) {
    const result = await scheduler.read(ReadPriority.Harnesses, async () => current() ? api.listHarnesses() : undefined);
    if (!result || !current()) return;
    const ids = [...new Set(result.harnesses)].filter(validCatalogId);

    // W18 (D23). The host answered for an agent when it gave a status for it. It did not answer when the call failed, ran out of time or
    // was not understood, or when the reply was for another agent. Only what the host answered is in `readings`.
    const readings = new Map<string, { inspection: HarnessInspection["inspection"]; at: number }>();
    const ask = async (id: string): Promise<void> => {
      let inspection: HarnessInspection | undefined;
      try {
        inspection = await scheduler.read(ReadPriority.Harnesses,
          async () => current() ? api.inspectHarness(id, force ? { refresh: true } : undefined) : undefined);
      } catch {
        // A single unavailable harness should not discard the rest of the catalog.
      }
      if (inspection?.harnessId === id) readings.set(id, { inspection: inspection.inspection, at: clock.now() });
    };
    for (const id of ids) {
      if (!current()) return;
      await ask(id);
    }
    // An agent that did not answer is asked once more, in order, after all the others have been asked, so the second call comes some time
    // after the first and one slow agent does not hold up the rest of the round. The second try has the same time limit as the first and
    // goes through the same read slots, one at a time: it is never a third, and it takes no more of the monitor's reads.
    for (const id of ids) {
      if (!current()) return;
      if (!readings.has(id)) await ask(id);
    }
    if (!current()) return;

    if (answeredHost !== host) {
      answeredHost = host;
      answers.clear();
    }
    const harnesses: HarnessInfo[] = [];
    let bytes = 0;
    let kept = 0;
    let unread = 0;
    for (const id of ids) {
      const known = knownHarnesses.get(id);
      const name = (describedHost === host ? describedNames.get(id) : undefined) ?? known?.name ?? displayTitle(id, 160);
      const reading = readings.get(id);
      const last = reading ? undefined : answers.get(id);
      let info: HarnessInfo;
      if (last) {
        // The host did not answer, but did at an earlier refresh of this generation: that entry stands, with the name as it is now.
        info = { ...last.info, name, keptFrom: last.at };
      } else {
        info = {
          id, name, available: reading?.inspection.status === "ready", models: [],
          permissionNote: known?.permissionNote ?? "unverified",
          quotaDetectable: known?.quotaDetectable ?? "unverified",
        };
        if (reading?.inspection.status === "ready") catalogModels(reading.inspection.catalog, info, MAX_RPC_RETURN_BYTES - bytes);
        else info.unavailableReason = reading?.inspection.status ?? "unreachable";
      }
      bytes += Buffer.byteLength(JSON.stringify(info)) + 1;
      if (bytes > MAX_RPC_RETURN_BYTES) break;
      harnesses.push(info);
      if (reading) answers.set(id, { at: reading.at, info });
      else if (last) kept++;
      else unread++;
    }
    const published = ++publishId;
    cache = { harnesses, harnessesAt: clock.now() };
    packCatalogIcons(host);
    enrichPresentation(harnesses, published, current, host);
    // Only how many: which agents they are stays out of the log, as a conversation's ID does.
    if (kept) log?.({ taskName: "harnessesKept", count: kept });
    if (unread) log?.({ taskName: "harnessesUnread", count: unread });
  }

  function refresh(force = false): void {
    if (!lifecycle || !canRefresh()) return;
    if (inFlight) {
      retry = force || retry === true;
      return;
    }
    const scope = lifecycle;
    const host = generation?.();
    inFlight = true;
    void fetchCatalog(force, () => lifecycle === scope && canRefresh() && generation?.() === host, host).catch(() => {
      // Retain the previous catalog when the host list cannot be read.
    }).finally(() => {
      inFlight = false;
      if (retry !== undefined) {
        const force = retry;
        retry = undefined;
        refresh(force);
      }
    });
  }

  function schedule(): void {
    cancel = clock.setTimeout(() => {
      refresh();
      schedule();
    }, HARNESS_REFRESH_INTERVAL_MS);
  }

  return {
    start(): void {
      if (lifecycle) return;
      lifecycle = {};
      refresh();
      schedule();
    },
    stop(): void {
      lifecycle = undefined;
      retry = undefined;
      publishId++;
      describedHost = undefined;
      describedNames.clear();
      describedIcons.clear();
      packCatalogIcons(undefined);
      // No new call goes out after a stop, and the ones on their way no longer count.
      describeQueue = [];
      describeStops++;
      describing = 0;
      for (const stopTimer of describeTimers) stopTimer();
      describeTimers.clear();
      cancel?.();
    },
    refresh,
    snapshot: () => cache,
    icons: () => iconSet,
    name: (id: string) => cache.harnesses.find((harness) => harness.id === id)?.name
      ?? knownHarnesses.get(id)?.name ?? displayTitle(id, 160),
  };
}
