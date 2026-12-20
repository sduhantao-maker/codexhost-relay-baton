/**
 * Page v2 design variables (docs/design/ui-v2.md §2).
 *
 * Host-provided `--cx-page-*` variables take precedence when present; values below are fallbacks.
 * The legacy Second Brain tokens in `./tokens.ts` remain untouched for `src/web/health.ts` and
 * `test/tokens.test.ts`.
 */
import type { Settings } from "../core/model.js";
import { MONO, SOLID_MEDIA } from "./tokens.js";

export type PageAccent = Settings["accent"];

export const DEFAULT_PAGE_ACCENT: PageAccent = "ink";

export interface PageAccentColors {
  readonly accent: string;
  readonly accentSoft: string;
}

export const PAGE_ACCENTS: Readonly<Record<PageAccent, { light: PageAccentColors; dark: PageAccentColors }>> = {
  cyan: {
    dark: { accent: "#3cc4be", accentSoft: "rgba(60, 196, 190, .16)" },
    light: { accent: "#12908b", accentSoft: "rgba(18, 144, 139, .12)" },
  },
  blue: {
    dark: { accent: "#5b9cff", accentSoft: "rgba(91, 156, 255, .16)" },
    light: { accent: "#2f6fe0", accentSoft: "rgba(47, 111, 224, .12)" },
  },
  ink: {
    dark: { accent: "#9a8cff", accentSoft: "rgba(154, 140, 255, .16)" },
    light: { accent: "#6a56e0", accentSoft: "rgba(106, 86, 224, .12)" },
  },
  amber: {
    dark: { accent: "#f0a14a", accentSoft: "rgba(240, 161, 74, .16)" },
    light: { accent: "#c06f12", accentSoft: "rgba(192, 111, 18, .12)" },
  },
};

export const PAGE_DARK = {
  surface: "rgba(28, 30, 36, .68)",
  "surface-solid": "var(--cx-page-surface, #1e2026)",
  "surface-raised": "rgba(44, 47, 56, .96)",
  control: "rgba(255, 255, 255, .06)",
  "control-hover": "rgba(255, 255, 255, .10)",
  hover: "rgba(255, 255, 255, .035)",
  border: "var(--cx-page-border, rgba(255, 255, 255, .09))",
  "border-strong": "rgba(255, 255, 255, .16)",
  divider: "rgba(255, 255, 255, .07)",
  text: "var(--cx-page-text, #eceef1)",
  "text-2": "var(--cx-page-text-muted, rgba(236, 238, 241, .62))",
  "text-3": "rgba(236, 238, 241, .40)",
  accent: PAGE_ACCENTS.ink.dark.accent,
  "accent-text": "#ffffff",
  "accent-soft": PAGE_ACCENTS.ink.dark.accentSoft,
  ok: "#3fd08f",
  warn: "#f3b23d",
  danger: "var(--cx-page-danger, #f47068)",
  "switch-off": "rgba(255, 255, 255, .18)",
  shadow: "0 10px 30px rgba(0, 0, 0, .28)",
} as const;

export const PAGE_LIGHT = {
  surface: "rgba(255, 255, 255, .74)",
  "surface-solid": "var(--cx-page-surface, #ffffff)",
  "surface-raised": "rgba(255, 255, 255, .98)",
  control: "rgba(0, 0, 0, .04)",
  "control-hover": "rgba(0, 0, 0, .07)",
  hover: "rgba(0, 0, 0, .025)",
  border: "var(--cx-page-border, rgba(0, 0, 0, .09))",
  "border-strong": "rgba(0, 0, 0, .16)",
  divider: "rgba(0, 0, 0, .065)",
  text: "var(--cx-page-text, #1d1d1f)",
  "text-2": "var(--cx-page-text-muted, rgba(29, 29, 31, .62))",
  "text-3": "rgba(29, 29, 31, .42)",
  accent: PAGE_ACCENTS.ink.light.accent,
  "accent-text": "#ffffff",
  "accent-soft": PAGE_ACCENTS.ink.light.accentSoft,
  ok: "#1e9e5a",
  warn: "#b7791f",
  danger: "var(--cx-page-danger, #d4473f)",
  "switch-off": "rgba(0, 0, 0, .16)",
  shadow: "0 10px 30px rgba(20, 20, 40, .12)",
} as const;

const declarations = (values: Readonly<Record<string, string>>, indent: string): string =>
  Object.entries(values)
    .map(([name, value]) => `${indent}--rb-${name}: ${value};`)
    .join("\n");

const block = (selector: string, values: Readonly<Record<string, string>>, indent = "", extra = ""): string =>
  `${indent}${selector} {\n${declarations(values, `${indent}  `)}${extra}\n${indent}}\n`;

export function pageAccentOf(value: unknown): PageAccent {
  return value === "cyan" || value === "blue" || value === "ink" || value === "amber" ? value : DEFAULT_PAGE_ACCENT;
}

export function applyPageLook(root: Element, settings: Partial<Pick<Settings, "accent" | "glass">> | undefined): void {
  const accent = pageAccentOf(settings?.accent);
  if (root.getAttribute("data-accent") !== accent) root.setAttribute("data-accent", accent);
  const glass = settings?.glass === false ? "off" : "on";
  if (root.getAttribute("data-glass") !== glass) root.setAttribute("data-glass", glass);
}

export function pageTokenCss(root = ".relay-baton-page"): string {
  const light = `${root}[data-scheme="light"]`;
  const dark = `${root}[data-scheme="dark"]`;
  const accentBlocks = (Object.keys(PAGE_ACCENTS) as PageAccent[]).flatMap((accent) => [
    block(`${light}[data-accent="${accent}"]`, {
      accent: PAGE_ACCENTS[accent].light.accent,
      "accent-soft": PAGE_ACCENTS[accent].light.accentSoft,
    }),
    block(`${dark}[data-accent="${accent}"]`, {
      accent: PAGE_ACCENTS[accent].dark.accent,
      "accent-soft": PAGE_ACCENTS[accent].dark.accentSoft,
    }),
  ]);
  return [
    `${root} {\n  --rb-radius: var(--cx-page-radius, 12px);\n  --rb-ctl-radius: 7px;\n  --rb-mono: ${MONO};\n}\n`,
    block(root, PAGE_LIGHT, "", "\n  color-scheme: light;"),
    block(light, PAGE_LIGHT, "", "\n  color-scheme: light;"),
    block(dark, PAGE_DARK, "", "\n  color-scheme: dark;"),
    ...accentBlocks,
    `${root}[data-glass="off"][data-scheme="dark"] {\n  --rb-surface: var(--cx-page-surface, #1e2026);\n}\n`,
    `${root}[data-glass="off"][data-scheme="light"] {\n  --rb-surface: var(--cx-page-surface, #ffffff);\n}\n`,
    `${SOLID_MEDIA} {\n` +
      `  ${root}[data-scheme="dark"] {\n    --rb-surface: var(--cx-page-surface, #1e2026);\n  }\n` +
      `  ${root}[data-scheme="light"] {\n    --rb-surface: var(--cx-page-surface, #ffffff);\n  }\n` +
      `  ${root}[data-glass="on"] .rb-card {\n    backdrop-filter: none;\n    -webkit-backdrop-filter: none;\n  }\n` +
      `}\n`,
  ].join("");
}
