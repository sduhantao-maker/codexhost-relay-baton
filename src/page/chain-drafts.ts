import {
  MAX_CHAIN_ID_LENGTH, MAX_CHAIN_NAME_CODE_UNITS, MAX_PERSISTED_ID_CHARS, MAX_STEPS_PER_CHAIN,
} from "../core/limits.js";
import type { Chain, Step } from "../core/model.js";
import { maskSecrets } from "../core/redact.js";

export interface ChainDraft {
  chain: Chain;
  base: Chain | null;
  revision: number;
}

const prefix = "relay-baton:chain-draft:v2:";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function id(value: unknown, limit = MAX_PERSISTED_ID_CHARS): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value &&
    !/[\x00-\x1f\x7f]/u.test(value) && [...value].length <= limit && maskSecrets(value) === value;
}

function validStep(value: unknown): value is Step {
  return record(value) && id(value.id) && id(value.harnessId) && typeof value.enabled === "boolean" &&
    ["modelId", "thinkingOptionId", "pool"].every((key) => value[key] === undefined || id(value[key])) &&
    Object.keys(value).every((key) => ["id", "harnessId", "modelId", "thinkingOptionId", "pool", "enabled"].includes(key));
}

function validChain(value: unknown, chainId: string): value is Chain {
  return record(value) && value.id === chainId && id(value.id, MAX_CHAIN_ID_LENGTH) &&
    typeof value.name === "string" && value.name.length <= MAX_CHAIN_NAME_CODE_UNITS && maskSecrets(value.name) === value.name &&
    (value.whenExhausted === "wait" || value.whenExhausted === "stop") &&
    Array.isArray(value.steps) && value.steps.length <= MAX_STEPS_PER_CHAIN && value.steps.every(validStep) &&
    new Set(value.steps.map((step: Step) => step.id)).size === value.steps.length &&
    Object.keys(value).every((key) => ["id", "name", "steps", "whenExhausted"].includes(key));
}

function readDraft(raw: string, chainId: string): ChainDraft | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (record(value) && validChain(value.chain, chainId) && (value.base === null || validChain(value.base, chainId)) &&
        typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0) {
      return { chain: value.chain, base: value.base, revision: value.revision };
    }
  } catch {
    // A damaged draft must not keep other chains from opening.
  }
  return undefined;
}

export function sameChain(left: Chain | null, right: Chain | null): boolean {
  if (!left || !right) return left === right;
  return left.id === right.id && left.name === right.name && left.whenExhausted === right.whenExhausted &&
    left.steps.length === right.steps.length && left.steps.every((step, i) => {
      const other = right.steps[i]!;
      return step.id === other.id && step.harnessId === other.harnessId && step.enabled === other.enabled &&
        step.modelId === other.modelId && step.thinkingOptionId === other.thinkingOptionId && step.pool === other.pool;
    });
}

/** Plugin-local keys are independent of the host's whole-object settings and synchronous at teardown. */
export function createDraftStore(doc: Document) {
  const drafts = new Map<string, ChainDraft>();
  const lastWritten = new Map<string, string>();
  let storage: Storage | undefined;
  try {
    storage = doc.defaultView?.localStorage;
    if (storage) {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const raw = storage.getItem(key);
        if (!raw) continue;
        const chainId = key.slice(prefix.length);
        const draft = readDraft(raw, chainId);
        if (!draft) continue;
        drafts.set(chainId, draft);
        lastWritten.set(chainId, raw);
      }
    }
  } catch {
    // Keep editing available when the browser blocks persistent storage.
    storage = undefined;
  }
  return {
    drafts,
    put(draft: ChainDraft): boolean {
      const chainId = draft.chain.id;
      drafts.set(chainId, draft);
      if (!storage || !validChain(draft.chain, chainId) || (draft.base && !validChain(draft.base, chainId))) return false;
      try {
        const raw = JSON.stringify(draft);
        storage.setItem(prefix + chainId, raw);
        lastWritten.set(chainId, raw);
        return true;
      } catch {
        return false;
      }
    },
    forget(chainId: string): boolean {
      drafts.delete(chainId);
      const raw = lastWritten.get(chainId);
      if (!storage || raw === undefined) return true;
      try {
        // A different window may have written a newer draft since our last edit.
        if (storage.getItem(prefix + chainId) === raw) storage.removeItem(prefix + chainId);
        lastWritten.delete(chainId);
        return true;
      } catch {
        return false;
      }
    },
  };
}
