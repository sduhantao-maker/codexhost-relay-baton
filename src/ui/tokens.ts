/**
 * Shared surface colors and type from Second Brain's terminal style.
 *
 * Three attributes on a surface's root choose among them:
 * - `data-scheme="dark"` (detectScheme, or the page's host): the dark set instead of the light one.
 * - `data-accent` (the `accent` setting): the one highlight color, `--sb-accent`, with its fill
 *   (bars) and its soft tint (the news band). Cyan when the attribute is missing or unknown.
 * - `data-glass="off"` (the `glass` setting): solid colors. Otherwise, where the browser can blur
 *   what lies behind (`backdrop-filter`) and the user has not asked for less transparency, floating
 *   layers are frosted glass (`--sb-surface` with `--sb-blur`), the overview paints no background
 *   of its own (`--sb-canvas`), and fills and hairlines are made from the text color so they work
 *   on any surface.
 *
 * Text is drawn in `fg` or `muted`, and in `accent`, `ok`, `warn`, `danger` and `merged`;
 * Second Brain's contrast tests check 4.5:1 for each pairing used (3:1 for
 * a glyph beside its word), solid and over the glass, for every accent and both schemes. `faint`
 * never draws text: it does not reach 3:1 in the light set, so it is kept for separators and the
 * resting cells of the dot matrix, which carry no meaning of their own.
 */
import type { Settings } from "../core/model.js";

type Accent = Settings["accent"];

export type TokenName =
  | "bg"
  | "page"
  | "fg"
  | "muted"
  | "faint"
  | "line"
  | "hover"
  | "accent"
  | "accent-fill"
  | "accent-soft"
  | "ok"
  | "warn"
  | "danger"
  | "merged"
  | "shadow"
  | "surface"
  | "canvas"
  | "field"
  | "blur";

export type Tokens = Readonly<Record<TokenName, string>>;

/** The tokens an accent choice sets. */
export type AccentToken = "accent" | "accent-fill" | "accent-soft";
/** The tokens the glass changes: where things float, the page's own background, fields, fills and hairlines. */
export type GlassToken = "surface" | "canvas" | "field" | "blur" | "hover" | "line" | "page";

/**
 * The solid look, light: a calm off-white instead of pure white. `surface` (floating layers),
 * `canvas` (the overview's own background) and `field` (inputs) are the background itself, with no
 * blur. Its values are also the tint of the glass.
 */
export const LIGHT: Tokens = {
  bg: "#f4f4f1",
  page: "#ebebe7",
  fg: "#1f2328",
  muted: "#5b6673",
  faint: "#97a0ab",
  line: "#dad9d3",
  hover: "#e9e9e4",
  accent: "#0e728e",
  "accent-fill": "#0891b2",
  "accent-soft": "rgba(8,145,178,.10)",
  ok: "#2f7d4f",
  warn: "#8f5f00",
  danger: "#b3403a",
  merged: "#7d56c2",
  shadow: "0 8px 24px rgba(15,23,42,.10)",
  surface: "#f4f4f1",
  canvas: "#f4f4f1",
  field: "#f4f4f1",
  blur: "none",
};

export const DARK: Tokens = {
  bg: "#21252b",
  page: "#282c34",
  fg: "#dcdfe4",
  muted: "#9aa2b1",
  faint: "#6b7280",
  line: "#3a3f4b",
  hover: "#2c313a",
  accent: "#5cc8d6",
  "accent-fill": "#3c9fb0",
  "accent-soft": "rgba(60,159,176,.14)",
  ok: "#98c379",
  warn: "#e5c07b",
  danger: "#e06c75",
  merged: "#c678dd",
  shadow: "0 8px 24px rgba(0,0,0,.35)",
  surface: "#21252b",
  canvas: "#21252b",
  field: "#21252b",
  blur: "none",
};

/**
 * The four highlight colors (setting `accent`), each with its fill for bars and its soft tint (the
 * fill at 10% in light, 14% in dark). `ink` highlights in violet and fills in ink, on purpose: an
 * ink highlight would be the text color itself, and nothing would stand out. Cyan is LIGHT's and
 * DARK's own. Lightness, never hue, was moved where a contrast test asked (cyan light #0e7490 →
 * #0e728e, for 4.5:1 on a hovered row).
 */
export const ACCENT_SETS: Readonly<Record<Accent, { light: Readonly<Record<AccentToken, string>>; dark: Readonly<Record<AccentToken, string>> }>> = {
  cyan: {
    light: { accent: "#0e728e", "accent-fill": "#0891b2", "accent-soft": "rgba(8,145,178,.10)" },
    dark: { accent: "#5cc8d6", "accent-fill": "#3c9fb0", "accent-soft": "rgba(60,159,176,.14)" },
  },
  blue: {
    light: { accent: "#2a5db0", "accent-fill": "#3b78d8", "accent-soft": "rgba(59,120,216,.10)" },
    dark: { accent: "#7fb2f5", "accent-fill": "#5a94e0", "accent-soft": "rgba(90,148,224,.14)" },
  },
  ink: {
    light: { accent: "#6a4fb3", "accent-fill": "#2b3037", "accent-soft": "rgba(106,79,179,.10)" },
    dark: { accent: "#b69cf0", "accent-fill": "#c9cdd4", "accent-soft": "rgba(182,156,240,.14)" },
  },
  amber: {
    light: { accent: "#a04a12", "accent-fill": "#c8611b", "accent-soft": "rgba(200,97,27,.10)" },
    dark: { accent: "#f0a56b", "accent-fill": "#d98545", "accent-soft": "rgba(217,133,69,.14)" },
  },
};

/**
 * Frosted glass: floating layers are the background at 82% (light) or 92% (dark), blurred and a
 * little saturated behind; the page paints nothing; fields, fills and hairlines are the text color
 * at a few percent. The opacities are the lowest (in steps of 2%) at which, with black behind light
 * glass or white behind dark glass, the text color still reads at 7:1 and every other text color at
 * 3:1, on the card, a hovered row and the news band, for every accent. Over
 * a host-like surface every text reads at 4.5:1. Dark needs more: the violet band of `ink` over
 * white is what decides it.
 */
export const GLASS: Readonly<Record<"light" | "dark", Readonly<Record<GlassToken, string>>>> = {
  light: {
    surface: "rgba(244,244,241,.82)",
    canvas: "transparent",
    field: "rgba(31,35,40,.04)",
    blur: "blur(20px) saturate(1.4)",
    hover: "rgba(31,35,40,.05)",
    line: "rgba(31,35,40,.12)",
    page: "rgba(31,35,40,.05)",
  },
  dark: {
    surface: "rgba(33,37,43,.92)",
    canvas: "transparent",
    field: "rgba(220,223,228,.05)",
    blur: "blur(20px) saturate(1.4)",
    hover: "rgba(220,223,228,.06)",
    line: "rgba(220,223,228,.12)",
    page: "rgba(220,223,228,.06)",
  },
};

const GLASS_TOKENS = Object.keys(GLASS.light) as GlassToken[];

/** Labels, counts, ids, times, states and keys. No font files are shipped. */
export const MONO = 'ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace';
/** Titles and sentences, often Chinese. */
export const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif';

/** Where the glass is possible at all; elsewhere every surface stays solid. */
export const GLASS_SUPPORTS = "@supports (backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))";
/** Asked for less transparency: solid. */
export const SOLID_MEDIA = "@media (prefers-reduced-transparency: reduce)";

const declarations = (values: Readonly<Record<string, string>>, indent: string) =>
  Object.entries(values)
    .map(([name, value]) => `${indent}--sb-${name}: ${value};`)
    .join("\n");
const block = (selector: string, values: Readonly<Record<string, string>>, indent = "", extra = "") => `${indent}${selector} {\n${declarations(values, `${indent}  `)}${extra}\n${indent}}\n`;
const pick = (tokens: Tokens, names: readonly GlassToken[]) => Object.fromEntries(names.map((name) => [name, tokens[name]]));

/**
 * The custom properties of `root`: light, dark, each accent in both, the glass where it is
 * possible, and solid again for those who asked for less transparency.
 */
export function tokenCss(root = ".root"): string {
  const dark = `${root}[data-scheme="dark"]`;
  const on = ':not([data-glass="off"])';
  return [
    block(root, LIGHT, "", `\n  --sb-mono: ${MONO};\n  --sb-sans: ${SANS};`),
    block(dark, DARK),
    ...(Object.keys(ACCENT_SETS) as Accent[])
      .filter((accent) => accent !== "cyan")
      .flatMap((accent) => [block(`${root}[data-accent="${accent}"]`, ACCENT_SETS[accent].light), block(`${dark}[data-accent="${accent}"]`, ACCENT_SETS[accent].dark)]),
    `${GLASS_SUPPORTS} {\n${block(`${root}${on}`, GLASS.light, "  ")}${block(`${dark}${on}`, GLASS.dark, "  ")}}\n`,
    `${SOLID_MEDIA} {\n${block(`${root}${on}`, pick(LIGHT, GLASS_TOKENS), "  ")}${block(`${dark}${on}`, pick(DARK, GLASS_TOKENS), "  ")}}\n`,
  ].join("");
}

/** The accent a setting names; the default for anything else. */
export function accentOf(value: unknown): Accent {
  return value === "blue" || value === "ink" || value === "amber" ? value : "cyan";
}

/**
 * Puts the user's look on a surface's root: `data-accent` (always written, cyan included, so that
 * what a surface shows can be read off it) and `data-glass="off"` when the glass is turned off.
 */
export function applyLook(root: Element, settings: Partial<Pick<Settings, "accent" | "glass">> | undefined): void {
  const accent = accentOf(settings?.accent);
  if (root.getAttribute("data-accent") !== accent) root.setAttribute("data-accent", accent);
  const glass = settings?.glass === false ? "off" : "on";
  if (root.getAttribute("data-glass") !== glass) root.setAttribute("data-glass", glass);
}
