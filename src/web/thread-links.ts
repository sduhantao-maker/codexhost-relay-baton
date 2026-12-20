import {
  MAX_LINK_HARNESS_ID_CODE_UNITS,
  MAX_LINK_THREAD_ID_CODE_UNITS,
  MAX_LINK_TITLE_CODE_UNITS,
  MAX_THREAD_LINK_ENDPOINTS,
  MAX_THREAD_LINKS,
} from "../core/limits.js";
import type { RelayThreadLinkEndpointV1, RelayThreadLinksV1 } from "../core/links.js";

type Link = RelayThreadLinksV1["links"][number];

export function createEmptyThreadLinks(): RelayThreadLinksV1 {
  return { version: 1, provider: "relay-baton", kind: "handoff", links: [], endpoints: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isLinkThreadId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= MAX_LINK_THREAD_ID_CODE_UNITS && value === value.trim() &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

export function isLinkTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function preferLink(candidate: Link, current: Link): boolean {
  return candidate.createdAtMs > current.createdAtMs ||
    (candidate.createdAtMs === current.createdAtMs && candidate.source < current.source);
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareLinkPriority(left: Link, right: Link): number {
  return right.createdAtMs - left.createdAtMs || compareIds(left.target, right.target);
}

/** Serialize the normalized form for change detection and hashing. */
export function canonicalThreadLinks(snapshot: RelayThreadLinksV1): string {
  return JSON.stringify(snapshot);
}

function parseEndpoint(value: unknown): RelayThreadLinkEndpointV1 | undefined {
  if (!isRecord(value)) return;
  const { status, harnessId, title, updatedAtMs } = value;
  if (status !== "running" && status !== "waiting" && status !== "idle" && status !== "unknown") return;
  if (harnessId !== undefined &&
    (typeof harnessId !== "string" || harnessId.length > MAX_LINK_HARNESS_ID_CODE_UNITS)) return;
  if (title !== undefined && (typeof title !== "string" || title.length > MAX_LINK_TITLE_CODE_UNITS)) return;
  if (updatedAtMs !== undefined && !isLinkTimestamp(updatedAtMs)) return;
  const endpoint: RelayThreadLinkEndpointV1 = { status };
  if (harnessId !== undefined) endpoint.harnessId = harnessId;
  if (title !== undefined) endpoint.title = title;
  if (updatedAtMs !== undefined) endpoint.updatedAtMs = updatedAtMs;
  return endpoint;
}

/** Accept a full event snapshot using only its own endpoint summaries. */
export function validateThreadLinks(value: unknown): RelayThreadLinksV1 | undefined {
  if (!isRecord(value) || value.version !== 1 || value.provider !== "relay-baton" || value.kind !== "handoff") return;
  const { links, endpoints } = value;
  if (!Array.isArray(links) || links.length > MAX_THREAD_LINKS || !isRecord(endpoints)) return;
  const endpointCount = Object.keys(endpoints).length;
  if (endpointCount > MAX_THREAD_LINK_ENDPOINTS) return;
  if (links.length === 0) return endpointCount === 0 ? createEmptyThreadLinks() : undefined;

  const linksByTarget = new Map<string, Link>();
  const validEndpoints = new Map<string, RelayThreadLinkEndpointV1>();
  for (const entry of links as unknown[]) {
    if (!isRecord(entry)) continue;
    const { target, source, createdAtMs } = entry;
    if (!isLinkThreadId(target) || !isLinkThreadId(source) || target === source || !isLinkTimestamp(createdAtMs)) continue;
    if (!Object.hasOwn(endpoints, source) || !Object.hasOwn(endpoints, target)) continue;
    const sourceEndpoint = parseEndpoint(endpoints[source]);
    const targetEndpoint = parseEndpoint(endpoints[target]);
    if (!sourceEndpoint || !targetEndpoint) continue;
    const link = { target, source, createdAtMs };
    const current = linksByTarget.get(target);
    if (current && !preferLink(link, current)) continue;
    linksByTarget.set(target, link);
    validEndpoints.set(source, sourceEndpoint);
    validEndpoints.set(target, targetEndpoint);
  }
  if (linksByTarget.size === 0) return;

  const snapshot = createEmptyThreadLinks();
  snapshot.links = Array.from(linksByTarget.values()).sort(compareLinkPriority);
  const endpointIds = new Set(snapshot.links.flatMap(({ source, target }) => [source, target]));
  snapshot.endpoints = Object.fromEntries(Array.from(validEndpoints)
    .filter(([id]) => endpointIds.has(id))
    .sort(([left], [right]) => compareIds(left, right)));
  return snapshot;
}
