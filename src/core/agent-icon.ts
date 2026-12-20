import { MAX_AGENT_ICON_BYTES } from "./limits.js";

/**
 * An agent's icon as the host describes it (`harnesses.describe`, design §13, §14). It is display data only: a bitmap that is
 * a data URL, or bounded vector paths, plus the styling CodexHost applies. Nothing in it is markup.
 */
export interface AgentIconPath {
  d: string;
  fillRule?: "evenodd" | "nonzero";
  fill?: string;
}

export interface AgentIconVector {
  viewBox: string;
  color: string;
  paths: AgentIconPath[];
}

export interface AgentIconStyle {
  background?: string;
  borderRadius?: number;
  paddingRatio?: number;
  vector?: AgentIconVector;
}

export interface AgentIcon {
  icon?: string;
  iconStyle?: AgentIconStyle;
}

// The host's own limits (codex-host `harness-plugins.ts`), checked again here so that nothing unexpected is ever drawn.
const BITMAP = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,([A-Za-z0-9+/]+)(={0,2})$/u;
const VIEW_BOX = /^-?\d+(?:\.\d+)?(?: +-?\d+(?:\.\d+)?){3}$/u;
const COLOR = /^(?:currentColor|#[a-f0-9]{6})$/iu;
const BACKGROUND = /^#[a-f0-9]{6}$/iu;
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz\d.,+eE\s-]+$/u;
const MAX_VIEW_BOX_CHARS = 128;
const MAX_PATH_CHARS = 32_768;
const MAX_PATHS = 32;
const MAX_BORDER_RADIUS = 50;
const MAX_PADDING_RATIO = 0.25;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function inRange(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
}

function parseBitmap(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = BITMAP.exec(value);
  if (!match) return undefined;
  const [, payload, padding] = match;
  const characters = payload!.length + padding!.length;
  return Math.floor((characters * 3) / 4) - padding!.length <= MAX_AGENT_ICON_BYTES ? value : undefined;
}

function parsePath(value: unknown): AgentIconPath | undefined {
  const source = record(value);
  if (!source) return undefined;
  const { d, fillRule, fill } = source;
  if (typeof d !== "string" || d.length === 0 || d.length > MAX_PATH_CHARS || !PATH_DATA.test(d)) return undefined;
  if (fillRule !== undefined && fillRule !== "evenodd" && fillRule !== "nonzero") return undefined;
  if (fill !== undefined && (typeof fill !== "string" || !COLOR.test(fill))) return undefined;
  return { d, ...(fillRule === undefined ? {} : { fillRule }), ...(fill === undefined ? {} : { fill }) };
}

/** A vector is drawn whole or not at all: a glyph with a path missing would be wrong, not just plainer. */
function parseVector(value: unknown): AgentIconVector | undefined {
  const source = record(value);
  if (!source) return undefined;
  const { viewBox, color, paths } = source;
  if (typeof viewBox !== "string" || viewBox.length > MAX_VIEW_BOX_CHARS || !VIEW_BOX.test(viewBox)) return undefined;
  if (typeof color !== "string" || !COLOR.test(color)) return undefined;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_PATHS) return undefined;
  const parsed: AgentIconPath[] = [];
  for (const item of paths) {
    const path = parsePath(item);
    if (!path) return undefined;
    parsed.push(path);
  }
  return { viewBox, color, paths: parsed };
}

function parseStyle(value: unknown): AgentIconStyle | undefined {
  const source = record(value);
  if (!source) return undefined;
  const { background, borderRadius, paddingRatio } = source;
  const vector = parseVector(source.vector);
  const style: AgentIconStyle = {
    ...(typeof background === "string" && BACKGROUND.test(background) ? { background } : {}),
    ...(inRange(borderRadius, MAX_BORDER_RADIUS) ? { borderRadius } : {}),
    ...(inRange(paddingRatio, MAX_PADDING_RATIO) ? { paddingRatio } : {}),
    ...(vector === undefined ? {} : { vector }),
  };
  return Object.keys(style).length === 0 ? undefined : style;
}

/**
 * The part of `value` that is safe to draw, as a new object, or `undefined` when there is nothing to draw. A field that fails
 * its check is dropped on its own, and a vector that fails any check goes whole. Without a bitmap or a vector nothing is left.
 */
export function parseAgentIcon(value: unknown): AgentIcon | undefined {
  const source = record(value);
  if (!source) return undefined;
  const icon = parseBitmap(source.icon);
  const style = parseStyle(source.iconStyle);
  if (icon === undefined && style?.vector === undefined) return undefined;
  return { ...(icon === undefined ? {} : { icon }), ...(style === undefined ? {} : { iconStyle: style }) };
}
