import {
  MAX_ATTEMPTS_PER_RUN,
  MAX_HANDLED_AGE_MS,
  MAX_HANDLED_ENTRIES,
  MAX_PERSISTED_ID_CHARS,
  MAX_PERSISTED_RULE_OR_CODE_CHARS,
  MAX_RETAINED_INCIDENTS,
  MAX_RETAINED_TERMINAL_RUNS,
  MAX_STATE_BYTES,
} from "../core/limits.js";
import type { Attempt, Baton, Incident, PersistedState, RelayRun } from "../core/model.js";
import { isTerminal } from "../core/machine.js";
import { CUSTOM_STEP_PREFIX } from "../core/chain.js";
import { poolName } from "../core/pools.js";
import { StoreError } from "../node/store.js";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const protectedRun = (run: RelayRun) => run.hold || !isTerminal(run.state);

interface HandledMeta {
  bytes: number;
  count: number;
  minAt: number;
  lastAt: number;
  sorted: boolean;
}

const handledMeta = new WeakMap<Record<string, number>, HandledMeta>();
const incidentMeta = new WeakMap<readonly Incident[], { bytes: number; sorted: boolean }>();

function entryBytes(key: string, value: number): number {
  return bytes(key) + 1 + bytes(value);
}

function isArrayIndexKey(key: string): boolean {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff && String(n) === key;
}

function analyzeHandled(handled: Record<string, number>, cutoff: number): {
  total: number; valid: number; hasExpired: boolean; sorted: boolean; minAt: number; lastAt: number;
} {
  let total = 0;
  let valid = 0;
  let hasExpired = false;
  let sorted = true;
  let minAt = Infinity;
  let lastAt = -Infinity;
  for (const key in handled) {
    if (!Object.hasOwn(handled, key)) continue;
    const at = handled[key]!;
    total++;
    if (at < cutoff) {
      hasExpired = true;
      continue;
    }
    if (valid > 0 && at < lastAt) sorted = false;
    if (at < minAt) minAt = at;
    lastAt = at;
    valid++;
  }
  return { total, valid, hasExpired, sorted, minAt, lastAt };
}

function exactHandledBytes(handled: Record<string, number>): number {
  const cached = handledMeta.get(handled);
  if (cached) return cached.bytes;
  const size = bytes(handled);
  const info = analyzeHandled(handled, -Infinity);
  handledMeta.set(handled, { bytes: size, count: info.total, minAt: info.minAt, lastAt: info.lastAt, sorted: info.sorted });
  return size;
}

function exactIncidentsBytes(incidents: readonly Incident[]): number {
  const cached = incidentMeta.get(incidents);
  if (cached) return cached.bytes;
  const size = bytes(incidents);
  let sorted = true;
  for (let i = 1; i < incidents.length; i++) {
    if (incidents[i]!.at < incidents[i - 1]!.at) { sorted = false; break; }
  }
  incidentMeta.set(incidents, { bytes: size, sorted });
  return size;
}

/** Add a claim immutably, maintaining the entry cap and exact byte metadata in one pass. */
export function claimHandled(handled: Record<string, number>, key: string, at: number, now: number): Record<string, number> {
  const cutoff = now - MAX_HANDLED_AGE_MS;
  const meta = handledMeta.get(handled);
  if (
    meta && meta.sorted && !isArrayIndexKey(key) && !Object.hasOwn(handled, key)
    && at >= cutoff && at >= meta.lastAt && (meta.count === 0 || meta.minAt >= cutoff)
  ) {
    if (meta.count < MAX_HANDLED_ENTRIES) {
      const next = { ...handled, [key]: at };
      const added = (meta.count > 0 ? 1 : 0) + entryBytes(key, at);
      handledMeta.set(next, {
        bytes: meta.bytes + added,
        count: meta.count + 1,
        minAt: meta.count === 0 ? at : meta.minAt,
        lastAt: at,
        sorted: true,
      });
      return next;
    }
    if (meta.count === MAX_HANDLED_ENTRIES && MAX_HANDLED_ENTRIES >= 2) {
      const next: Record<string, number> = {};
      let droppedKey: string | undefined;
      let droppedAt = 0;
      let nextMinAt = at;
      let sawSecond = false;
      for (const existingKey in handled) {
        if (!Object.hasOwn(handled, existingKey)) continue;
        if (droppedKey === undefined) {
          droppedKey = existingKey;
          droppedAt = handled[existingKey]!;
          continue;
        }
        const value = handled[existingKey]!;
        if (!sawSecond) {
          nextMinAt = value;
          sawSecond = true;
        }
        next[existingKey] = value;
      }
      next[key] = at;
      handledMeta.set(next, {
        bytes: meta.bytes - entryBytes(droppedKey!, droppedAt) + entryBytes(key, at),
        count: MAX_HANDLED_ENTRIES,
        minAt: nextMinAt,
        lastAt: at,
        sorted: true,
      });
      return next;
    }
  }
  return { ...handled, [key]: at };
}

/** Append an incident immutably, keeping the cap and exact byte metadata when already ordered. */
export function appendIncident(incidents: readonly Incident[], incident: Incident): Incident[] {
  const meta = incidentMeta.get(incidents);
  if (meta && meta.sorted && (incidents.length === 0 || incident.at >= incidents[incidents.length - 1]!.at)) {
    const added = bytes(incident);
    if (incidents.length < MAX_RETAINED_INCIDENTS) {
      const next = [...incidents, incident];
      incidentMeta.set(next, { bytes: meta.bytes + (incidents.length > 0 ? 1 : 0) + added, sorted: true });
      return next;
    }
    if (incidents.length === MAX_RETAINED_INCIDENTS && MAX_RETAINED_INCIDENTS >= 2) {
      const removed = bytes(incidents[0]!);
      const next = [...incidents.slice(1), incident];
      incidentMeta.set(next, { bytes: meta.bytes - removed + added, sorted: true });
      return next;
    }
  }
  return [...incidents, incident];
}

export function compactState(state: PersistedState, now: number): PersistedState {
  let runs = state.runs;
  let unprotected = 0;
  for (const run of state.runs) if (!protectedRun(run)) unprotected++;
  if (unprotected > MAX_RETAINED_TERMINAL_RUNS) {
    const retainedRuns = new Set(state.runs.filter((run) => !protectedRun(run))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_RETAINED_TERMINAL_RUNS));
    runs = state.runs.filter((run) => protectedRun(run) || retainedRuns.has(run));
  }

  const cutoff = now - MAX_HANDLED_AGE_MS;
  let handled = state.handled;
  const cachedHandled = handledMeta.get(state.handled);
  if (!(cachedHandled && cachedHandled.count <= MAX_HANDLED_ENTRIES && (cachedHandled.count === 0 || cachedHandled.minAt >= cutoff))) {
    const info = analyzeHandled(state.handled, cutoff);
    if (!info.hasExpired && info.total <= MAX_HANDLED_ENTRIES) {
      if (!cachedHandled) {
        handledMeta.set(state.handled, {
          bytes: bytes(state.handled), count: info.total, minAt: info.minAt, lastAt: info.lastAt, sorted: info.sorted,
        });
      }
    } else if (info.sorted) {
      const next: Record<string, number> = {};
      let skip = Math.max(0, info.valid - MAX_HANDLED_ENTRIES);
      let count = 0;
      let totalBytes = 2;
      let minAt = Infinity;
      let lastAt = -Infinity;
      for (const key in state.handled) {
        if (!Object.hasOwn(state.handled, key)) continue;
        const at = state.handled[key]!;
        if (at < cutoff) continue;
        if (skip > 0) { skip--; continue; }
        next[key] = at;
        totalBytes += (count > 0 ? 1 : 0) + entryBytes(key, at);
        if (count === 0) minAt = at;
        lastAt = at;
        count++;
      }
      handledMeta.set(next, { bytes: totalBytes, count, minAt, lastAt, sorted: true });
      handled = next;
    } else {
      const entries = Object.entries(state.handled).filter(([, at]) => at >= cutoff);
      if (entries.length > MAX_HANDLED_ENTRIES) entries.sort((a, b) => a[1] - b[1]);
      const kept = entries.slice(-MAX_HANDLED_ENTRIES);
      handled = Object.fromEntries(kept);
      const keptInfo = analyzeHandled(handled, -Infinity);
      handledMeta.set(handled, {
        bytes: bytes(handled), count: keptInfo.total, minAt: keptInfo.minAt, lastAt: keptInfo.lastAt, sorted: keptInfo.sorted,
      });
    }
  }

  let incidents = state.incidents;
  if (state.incidents.length > MAX_RETAINED_INCIDENTS) {
    let sorted = true;
    for (let i = 1; i < state.incidents.length; i++) {
      if (state.incidents[i]!.at < state.incidents[i - 1]!.at) { sorted = false; break; }
    }
    incidents = sorted
      ? state.incidents.slice(-MAX_RETAINED_INCIDENTS)
      : state.incidents.toSorted((a, b) => a.at - b.at).slice(-MAX_RETAINED_INCIDENTS);
  }
  return runs === state.runs && handled === state.handled && incidents === state.incidents
    ? state : { ...state, runs, handled, incidents };
}

// Future host IDs and reported codes contain only characters that need no JSON escape.
const longestId = "x".repeat(MAX_PERSISTED_ID_CHARS);
const longestCode = "x".repeat(MAX_PERSISTED_RULE_OR_CODE_CHARS);
const hostGeneration = "f".repeat(64);
const largestNumber = Number.MAX_VALUE;
const hash = "f".repeat(16);

/** The most a run that is not finished can still add to `state.json` (I16). */
export function futureRunBytes(run: RelayRun): number {
  if (isTerminal(run.state)) return 0;
  // Three slots cover the final note and timestamps, the selection and completion of the current baton.
  const attempt = (step: RelayRun["chain"]["steps"][number]): Attempt => ({
    n: MAX_ATTEMPTS_PER_RUN,
    stepId: step.id,
    harnessId: step.harnessId,
    ...(step.modelId !== undefined && { modelId: step.modelId }),
    ...(step.thinkingOptionId !== undefined && { thinkingOptionId: step.thinkingOptionId }),
    pool: poolName(step),
    poolVersionSeen: largestNumber,
    packageHash: hash,
    requestId: `rb-${run.id}-${MAX_ATTEMPTS_PER_RUN}`,
    hostGeneration,
    sentAt: largestNumber,
    outcome: "emptySession",
    threadId: longestId,
    errorCode: longestCode,
    effectiveModelId: longestId,
    confirmationRead: "missingTurnId",
  });
  const baton = (step: RelayRun["chain"]["steps"][number]): Baton => ({
    threadId: longestId, watchedTurnId: longestId, harnessId: step.harnessId, modelId: longestId,
    pool: poolName(step), attemptN: MAX_ATTEMPTS_PER_RUN, startedAt: largestNumber,
    endedAt: largestNumber, outcome: "interrupted", failureRule: longestCode,
  });
  const maxAttempt = Math.max(0, ...run.chain.steps.map((step) => bytes(attempt(step)) + 1));
  const maxBaton = Math.max(0, ...run.chain.steps.map((step) => bytes(baton(step)) + 1));
  const pendingAttempt = run.attempts.at(-1);
  const unfinishedAttempt = pendingAttempt?.outcome === "pending" || run.state === "confirming" ? 1 : 0;
  // G2 (§6.12). The seat gains the thread that took it and the time, and the replay point may be set later: the
  // largest of each, even if the run already holds some of them.
  const seat = run.group === undefined ? 0
    : bytes({ redeliverFrom: largestNumber, seatedThreadId: longestId, seatedAt: largestNumber }) + 1;
  // D27 (§6.4). A baton still to come may be the user's own choice: one more step in the run's own copy of the chain, with ids as long as
  // they may be.
  const customStep = bytes({ id: `${CUSTOM_STEP_PREFIX}12`, harnessId: longestId, modelId: longestId, thinkingOptionId: longestId, enabled: true }) + 1;
  const batonsToCome = Math.max(0, run.maxHops + 1 - run.batons.length);
  return (Math.max(0, MAX_ATTEMPTS_PER_RUN - run.attempts.length) + unfinishedAttempt) * maxAttempt
    + batonsToCome * (maxBaton + customStep)
    + seat + 5_120 + 2 * run.chain.steps.reduce((sum, step) => sum + bytes(step.id) + 1, 0);
}

export function fitState(state: PersistedState, now: number, admitting: boolean): PersistedState {
  const compacted = compactState(state, now);
  const handledBytes = exactHandledBytes(compacted.handled);
  const incidentsBytes = exactIncidentsBytes(compacted.incidents);
  const restBytes = bytes({ ...compacted, revision: compacted.revision + 1, handled: {}, incidents: [] });
  const size = restBytes - 4 + handledBytes + incidentsBytes + 1;
  const reserve = admitting ? compacted.runs.reduce((sum, run) => sum + futureRunBytes(run), 0) : 0;
  if (size + reserve <= MAX_STATE_BYTES) return compacted;

  const optional: { at: number; size: number; run?: RelayRun; incident?: PersistedState["incidents"][number] }[] = [];
  for (const run of compacted.runs) {
    if (!protectedRun(run)) optional.push({ at: run.updatedAt, size: bytes(run), run });
  }
  for (const incident of compacted.incidents) optional.push({ at: incident.at, size: bytes(incident), incident });
  optional.sort((a, b) => a.at - b.at);
  const removedRuns = new Set<RelayRun>();
  const removedIncidents = new Set<PersistedState["incidents"][number]>();
  let projected = size + reserve;
  for (const item of optional) {
    if (item.run) removedRuns.add(item.run);
    if (item.incident) removedIncidents.add(item.incident);
    projected -= item.size;
    if (projected <= MAX_STATE_BYTES) {
      return {
        ...compacted,
        runs: compacted.runs.filter((run) => !removedRuns.has(run)),
        incidents: compacted.incidents.filter((incident) => !removedIncidents.has(incident)),
      };
    }
  }
  if (!admitting) {
    // Preserve room to finish admitted runs even if later failures filled the claim history.
    const handled = Object.entries(compacted.handled).sort((a, b) => a[1] - b[1]);
    for (const [index, entry] of handled.entries()) {
      const [key, at] = entry;
      projected -= bytes(key) + bytes(at) + 1;
      if (projected <= MAX_STATE_BYTES) {
        return {
          ...compacted,
          runs: compacted.runs.filter((run) => protectedRun(run)),
          handled: Object.fromEntries(handled.slice(index + 1)),
          incidents: [],
        };
      }
    }
  }
  throw new StoreError("STATE_FULL");
}
