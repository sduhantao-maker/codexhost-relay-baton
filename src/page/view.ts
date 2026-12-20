import { MAX_PERSISTED_ID_CHARS } from "../core/limits.js";
import type { Chain } from "../core/model.js";
import { RPC_METHODS } from "../core/rpc.js";
import type { RpcParams, StateSnapshot } from "../core/rpc.js";

const threadPrefix = "codex://threads/";

export type Language = "zh" | "en";
export type WriteMethod = typeof RPC_METHODS[
  "settingsUpdate" | "chainsSave" | "chainsDelete" | "threadsExclude" | "threadsSetChain" |
  "runsCancel" | "runsRelease" | "runsAnswer" | "poolsClear"];
export type WriteStatus = "ok" | "changed" | "unchanged" | "stale" | "error";
export type NoticeTone = "warn" | "danger";

/** Sizes of an agent's icon in pixels (design §14): the avatar of a chain step, beside a name in a line of text, and in a field or a menu. */
export const ICON_SIZE = { step: 28, text: 14, control: 16 } as const;

export interface ViewContext {
  doc: Document;
  lang: Language;
  snapshot: StateSnapshot;
  busy: boolean;
  notReady: boolean;
  backendStatus: string;
  backendTone: "ok" | "warn" | "danger";
  highlightedRunId: string | undefined;
  openMenu: string | undefined;
  setOpenMenu(key: string | undefined, restoreFocusKey?: string): void;
  render(focus?: string): void;
  write<M extends WriteMethod>(method: M, params: RpcParams[M]): Promise<WriteStatus>;
  simulateFailure(threadId: string): Promise<WriteStatus>;
  confirm(key: string, action: () => void, version?: number): void;
  isConfirming(key: string, version?: number): boolean;
  openThread(threadId: string): void;
  notice(text: string, tone?: NoticeTone): void;
  /** The agent's icon for a spot beside its name, or nothing when the agent has none (design §14). */
  agentIcon(harnessId: string, name: string, size: number, className?: string): HTMLElement | SVGElement | undefined;
  /** The agent's icon, or the lettered square the page has always shown when it has none: the avatar of a chain step. */
  agentAvatar(harnessId: string, name: string, size: number, className?: string): HTMLElement | SVGElement;
}

/** Parses a conversation link or bare thread ID using the design §10 character set (printable ASCII excluding quote, backslash, and colon). */
export function parseThreadId(input: string): string | undefined {
  const value = input.trim();
  let id: string;
  try {
    id = value.startsWith(threadPrefix) ? decodeURIComponent(value.slice(threadPrefix.length)) : value;
  } catch {
    return undefined;
  }
  if (!id || id.length > MAX_PERSISTED_ID_CHARS || /[^\x21\x23-\x39\x3b-\x5b\x5d-\x7e]/u.test(id)) return undefined;
  return id;
}

export function tr(lang: Language, zh: string, en: string): string {
  return lang === "zh" ? zh : en;
}

/**
 * D22 (§14). With one saved chain nothing is chosen between chains, so the page leaves out what chooses: the chain box of a
 * conversation, the chain's name in a line of text, and the assignment of agents to chains. A second saved chain brings them back.
 */
export function hasOneChain(snapshot: Pick<StateSnapshot, "chains">): boolean {
  return snapshot.chains.length === 1;
}

export function chainName(chain: Pick<Chain, "id" | "name">, lang: Language): string {
  if (chain.name.trim()) return chain.name;
  return chain.id === "default" ? tr(lang, "默认链", "Default chain") : tr(lang, "未命名的链", "Untitled chain");
}

/** Replaces standard user home prefixes (`/Users/<name>`, `/home/<name>`, `<drive>:\Users\<name>`) with `~`. */
export function abbreviateHome(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return trimmed;
  const posix = trimmed.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/u, "~");
  if (posix !== trimmed) return posix;
  return trimmed.replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/u, "~");
}

/** Returns only the final folder segment of a path, keeping root/tilde paths intact. */
export function folderName(raw: string): string {
  const display = abbreviateHome(raw);
  if (!display) return "";
  const stripped = display.replace(/[\\/]+$/u, "");
  if (!stripped) return display.startsWith("\\") ? "\\" : "/";
  const parts = stripped.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1) ?? stripped;
}

/** W20 (D25, §14). An amount with two decimals: `¥` for CNY, `$` for USD, and the currency code and a space for any other. */
export function moneyText(amount: number, currency: string): string {
  const figure = amount.toFixed(2);
  const code = currency.toUpperCase();
  return code === "CNY" ? `¥${figure}` : code === "USD" ? `$${figure}` : `${code} ${figure}`;
}

export function timeHM(value: number, lang: Language): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(value);
}

export function timeHMS(value: number, lang: Language): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).format(value);
}

export function dateTime(value: number, lang: Language): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).format(value);
}

export function dayKey(value: number): string {
  const d = new Date(value);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function dayLabel(value: number, now: number, lang: Language): string {
  const date = new Date(value);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()) {
    return tr(lang, "今天", "Today");
  }
  if (date.getFullYear() === yesterday.getFullYear() && date.getMonth() === yesterday.getMonth() && date.getDate() === yesterday.getDate()) {
    return tr(lang, "昨天", "Yesterday");
  }
  if (date.getFullYear() === today.getFullYear()) {
    if (lang === "zh") return `${date.getMonth() + 1}月${date.getDate()}日`;
    return new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(date);
  }
  if (lang === "zh") return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  return new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric" }).format(date);
}

export function waitUntilText(retryAt: number, now: number, lang: Language): string {
  const sameDay = dayKey(retryAt) === dayKey(now);
  if (sameDay) return `${tr(lang, "等到", "Wait until")} ${timeHM(retryAt, lang)}`;
  return `${tr(lang, "等到", "Wait until")} ${dayLabel(retryAt, now, lang)} ${timeHM(retryAt, lang)}`;
}

type Attributes = Record<string, string | boolean | number | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(
  doc: Document, tag: K, attrs?: Attributes, ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === false) continue;
    element.setAttribute(key, value === true ? "" : String(value));
  }
  element.append(...children);
  return element;
}
