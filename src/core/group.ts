import { validId } from "./host-id.js";
import { MAX_GROUP_LABEL_CODE_UNITS } from "./limits.js";
import type { Incident } from "./model.js";
import type { PackageLanguage } from "./package.js";
import type { GroupSeat } from "./ports.js";
import { maskSecrets } from "./redact.js";
import { displayTitle } from "./title.js";

/** Incident rule recorded when a group-chat turn runs out of quota and the user only asked to be reminded (design §6.9). */
export const GROUP_MEMBER_RULE = "groupMember";
/** Incident rule recorded when the member's seat could not be found, so the user is only reminded (design §6.12). */
export const GROUP_SEAT_UNKNOWN_RULE = "groupSeatUnknown";

const GROUP_TAG_PREFIX = "<codexhost_group";

const XML_ENTITIES: Readonly<Record<string, string>> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
  "&apos;": "'",
};

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:lt|gt|amp|quot|apos);/g, (entity) => XML_ENTITIES[entity]!);
}

function normalizeLabel(raw: string, stripLeadingAt: boolean): string | undefined {
  let decoded = decodeXmlEntities(raw);
  if (stripLeadingAt && decoded.startsWith("@")) decoded = decoded.slice(1);
  const safe = displayTitle(decoded, MAX_GROUP_LABEL_CODE_UNITS);
  return safe.trim() ? safe : undefined;
}

/** The `room` and `you` attributes of the opening tag, as written (still escaped). */
interface RawGroupTag {
  room?: string;
  you?: string;
}

function scanGroupTag(text: string): RawGroupTag | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(GROUP_TAG_PREFIX)) return undefined;
  const boundary = trimmed[GROUP_TAG_PREFIX.length];
  if (boundary !== undefined && !/[\s/>]/.test(boundary)) return undefined;

  let rawRoom: string | undefined;
  let rawYou: string | undefined;
  let index = GROUP_TAG_PREFIX.length;

  while (index < trimmed.length) {
    while (index < trimmed.length && /\s/.test(trimmed[index]!)) index++;
    if (index >= trimmed.length || trimmed[index] === ">" || trimmed[index] === "/") break;

    const nameStart = index;
    while (index < trimmed.length && !/[\s=/>"']/.test(trimmed[index]!)) index++;
    const name = trimmed.slice(nameStart, index);
    if (!name) break;

    while (index < trimmed.length && /\s/.test(trimmed[index]!)) index++;
    if (trimmed[index] !== "=") continue;
    index++;

    while (index < trimmed.length && /\s/.test(trimmed[index]!)) index++;
    const quote = trimmed[index];
    if (quote === '"') {
      index++;
      const valueStart = index;
      const close = trimmed.indexOf('"', index);
      if (close === -1) break;
      const value = trimmed.slice(valueStart, close);
      index = close + 1;
      if (name === "room" && rawRoom === undefined) rawRoom = value;
      else if (name === "you" && rawYou === undefined) rawYou = value;
    } else if (quote === "'") {
      const close = trimmed.indexOf("'", index + 1);
      if (close === -1) break;
      index = close + 1;
    } else {
      while (index < trimmed.length && !/[\s/>]/.test(trimmed[index]!)) index++;
    }
  }

  return {
    ...(rawRoom === undefined ? {} : { room: rawRoom }),
    ...(rawYou === undefined ? {} : { you: rawYou }),
  };
}

export interface ParsedGroupTurn {
  group?: NonNullable<Incident["group"]>;
}

/**
 * Inspect the first user message of a turn and extract sanitized group metadata
 * when it starts with a `<codexhost_group` opening tag (design §6.9).
 */
export function parseGroupTurn(text: string): ParsedGroupTurn | undefined {
  const tag = scanGroupTag(text);
  if (tag === undefined) return undefined;
  const room = tag.room === undefined ? undefined : normalizeLabel(tag.room, false);
  const member = tag.you === undefined ? undefined : normalizeLabel(tag.you, true);
  if (room === undefined && member === undefined) return {};
  return {
    group: {
      ...(room === undefined ? {} : { room }),
      ...(member === undefined ? {} : { member }),
    },
  };
}

/**
 * §6.12. The room title and the member's display name as the tag carries them: entities decoded and the leading `@`
 * dropped, but neither masked nor shortened, so that they can be compared with what the host lists. Only for matching;
 * they are never stored or shown. The `you` attribute is the display name, not the `@handle`.
 */
export function groupTagNames(text: string): { room?: string; member?: string } | undefined {
  const tag = scanGroupTag(text);
  if (tag === undefined) return undefined;
  const room = tag.room === undefined ? "" : decodeXmlEntities(tag.room);
  let member = tag.you === undefined ? "" : decodeXmlEntities(tag.you);
  if (member.startsWith("@")) member = member.slice(1);
  return { ...(room === "" ? {} : { room }), ...(member === "" ? {} : { member }) };
}

/**
 * §6.12. The smallest `<msg seq="N"` in the first user message of a group-delivered turn: where a seat swap replays
 * from. Only a plain positive decimal integer counts. The host escapes `<` in message bodies, so a body cannot forge the
 * marker.
 */
export function minimumMessageSeq(text: string): number | undefined {
  let smallest: number | undefined;
  for (const match of text.matchAll(/<msg seq="([^"]*)"/g)) {
    const digits = match[1]!;
    if (!/^[1-9][0-9]*$/.test(digits)) continue;
    const seq = Number(digits);
    if (Number.isSafeInteger(seq) && (smallest === undefined || seq < smallest)) smallest = seq;
  }
  return smallest;
}

/**
 * §6.12 steps 1 and 2. From the rooms the thread sits in, the one seat that is meant. A single seat is taken as it is.
 * With several, only the one whose room title is the tag's `room` and whose member display name is the tag's `you`
 * counts, and only if exactly one does.
 */
export function pickGroupSeat(
  seats: readonly GroupSeat[],
  threadId: string,
  names: { room?: string; member?: string } | undefined,
): GroupSeat | undefined {
  const mine = seats.filter((seat) => seat.member.threadId === threadId && seat.member.status !== "removed");
  if (mine.length === 1) return mine[0];
  if (mine.length === 0 || names?.room === undefined || names.member === undefined) return undefined;
  const matching = mine.filter((seat) => seat.title === names.room && seat.member.displayName === names.member);
  return matching.length === 1 ? matching[0] : undefined;
}

/**
 * What the relay keeps of a seat. The names are masked and at most 160 code units, the ids are safe to store.
 * `redeliverFrom` is there only when the failed turn was delivered by the group (§6.12); a seat that follows a failure of
 * another kind (D18) has none, and nothing is replayed to the new session.
 * D24: `roleSlug` is kept in memory only (never persisted to `state.json`) so starts can carry the seat's role.
 */
export interface FoundGroupSeat {
  roomId: string;
  memberId: string;
  roomTitle: string;
  displayName: string;
  redeliverFrom?: number;
  roleSlug?: string;
}

/** D24 (§6.12). A seat's role slug when the host gave a non-empty string; anything else is treated as absent. */
export function normalizeRoleSlug(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * D24 (§6.12). The role slug of the non-removed seat matching `roomId` and `memberId` (and `threadId` when supplied).
 * Missing or non-string values are ignored so seats without a role still start normally.
 */
export function seatRoleSlug(
  seats: readonly GroupSeat[],
  group: { roomId: string; memberId: string },
  threadId?: string,
): string | undefined {
  const match = seats.find(({ roomId, member }) =>
    roomId === group.roomId
    && member.memberId === group.memberId
    && member.status !== "removed"
    && (threadId === undefined || member.threadId === threadId),
  );
  return normalizeRoleSlug(match?.member.roleSlug);
}

export type GroupSeatLookup =
  | { found: true; seat: FoundGroupSeat }
  | { found: false; reason: "noSeat" | "muted" | "noSequence" | "unusableId" };

/**
 * §6.12 steps 1 to 4 on what the host answered: the seat, the sequence number to replay from, and whether the member
 * can be replaced at all. Any step that fails leaves the user with a reminder only.
 */
export function resolveGroupSeat(seats: readonly GroupSeat[], threadId: string, firstUserMessage: string): GroupSeatLookup {
  const seat = pickGroupSeat(seats, threadId, groupTagNames(firstUserMessage));
  if (seat === undefined) return { found: false, reason: "noSeat" };
  if (seat.member.status === "muted") return { found: false, reason: "muted" };
  const redeliverFrom = minimumMessageSeq(firstUserMessage);
  if (redeliverFrom === undefined) return { found: false, reason: "noSequence" };
  if (!validId(seat.roomId) || !validId(seat.member.memberId)) return { found: false, reason: "unusableId" };
  const roleSlug = normalizeRoleSlug(seat.member.roleSlug);
  return {
    found: true,
    seat: {
      roomId: seat.roomId,
      memberId: seat.member.memberId,
      roomTitle: displayTitle(seat.title, MAX_GROUP_LABEL_CODE_UNITS),
      displayName: displayTitle(seat.member.displayName, MAX_GROUP_LABEL_CODE_UNITS),
      redeliverFrom,
      ...(roleSlug !== undefined ? { roleSlug } : {}),
    },
  };
}

/**
 * D18 (§6.12). The seats a conversation holds: its seat in every room where it is a member that has not been removed.
 * The host lists only such rooms, so the filter is a second look, as in `pickGroupSeat`.
 */
export function heldSeats(seats: readonly GroupSeat[], threadId: string): GroupSeat[] {
  return seats.filter((seat) => seat.member.threadId === threadId && seat.member.status !== "removed");
}

export type FollowSeat =
  | { found: true; seat: FoundGroupSeat }
  | { found: false; reason: "noSeat" | "ambiguous" | "muted" | "unusableId" };

/**
 * D18 (§6.12). The seat that follows a quota failure of a conversation whose failed turn the group did not deliver (a
 * child session's notification, a private chat): the one seat it holds. Nothing tells which of several seats is meant,
 * so with more than one the relay goes on as for any conversation and no seat moves; the same for a muted member, whose
 * seat the group does not wake. There is no replay point: the group delivered nothing.
 */
export function resolveFollowSeat(held: readonly GroupSeat[]): FollowSeat {
  if (held.length === 0) return { found: false, reason: "noSeat" };
  if (held.length > 1) return { found: false, reason: "ambiguous" };
  const seat = held[0]!;
  if (seat.member.status === "muted") return { found: false, reason: "muted" };
  if (!validId(seat.roomId) || !validId(seat.member.memberId)) return { found: false, reason: "unusableId" };
  const roleSlug = normalizeRoleSlug(seat.member.roleSlug);
  return {
    found: true,
    seat: {
      roomId: seat.roomId,
      memberId: seat.member.memberId,
      roomTitle: displayTitle(seat.title, MAX_GROUP_LABEL_CODE_UNITS),
      displayName: displayTitle(seat.member.displayName, MAX_GROUP_LABEL_CODE_UNITS),
      ...(roleSlug !== undefined ? { roleSlug } : {}),
    },
  };
}

/** D18. The names of the one seat a conversation holds, for the incident of a member that is only reminded. */
export function heldSeatLabels(seat: GroupSeat): NonNullable<Incident["group"]> {
  const room = normalizeLabel(seat.title, false);
  const member = normalizeLabel(seat.member.displayName, false);
  return { ...(room === undefined ? {} : { room }), ...(member === undefined ? {} : { member }) };
}

/**
 * D18. Whether the failed turn that the run's latest hand-over replaces was delivered by the group: only then is there a
 * point to replay from. It decides which rules the new baton gets (the group's, or the usual ones), and whether the
 * hand-over also leaves a note and watches the children (§6.11).
 */
export function groupDelivered(run: { group?: { redeliverFrom?: number } }): boolean {
  return run.group?.redeliverFrom !== undefined;
}

function oneLine(text: string): string {
  return maskSecrets(text).replace(/\s+/gu, " ").trim();
}

/**
 * §6.12. The system notice posted to the group once the seat has been moved. The member name is masked; the agent name
 * is the host's own name for it; the model is only named when it is known.
 */
export function groupNoticeText(language: PackageLanguage, input: { name: string; agent: string; model?: string }): string {
  const name = oneLine(input.name);
  const agent = oneLine(input.agent);
  const model = input.model === undefined ? "" : ` · ${oneLine(input.model)}`;
  return language === "zh"
    ? `[接力棒] ${name} 的额度用完了，接下来由 ${agent}${model} 接替，名字和角色不变。`
    : `[Relay Baton] ${name} ran out of quota. ${agent}${model} takes over with the same name and role.`;
}
