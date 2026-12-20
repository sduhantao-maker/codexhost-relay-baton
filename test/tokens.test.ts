import { expect, it } from "vitest";
import {
  ACCENT_SETS,
  DARK,
  GLASS,
  GLASS_SUPPORTS,
  LIGHT,
  MONO,
  SANS,
  SOLID_MEDIA,
} from "../src/ui/tokens.js";

it("keeps Second Brain's token names and values", () => {
  expect({ LIGHT, DARK, ACCENT_SETS, GLASS, MONO, SANS, GLASS_SUPPORTS, SOLID_MEDIA }).toMatchInlineSnapshot(`
    {
      "ACCENT_SETS": {
        "amber": {
          "dark": {
            "accent": "#f0a56b",
            "accent-fill": "#d98545",
            "accent-soft": "rgba(217,133,69,.14)",
          },
          "light": {
            "accent": "#a04a12",
            "accent-fill": "#c8611b",
            "accent-soft": "rgba(200,97,27,.10)",
          },
        },
        "blue": {
          "dark": {
            "accent": "#7fb2f5",
            "accent-fill": "#5a94e0",
            "accent-soft": "rgba(90,148,224,.14)",
          },
          "light": {
            "accent": "#2a5db0",
            "accent-fill": "#3b78d8",
            "accent-soft": "rgba(59,120,216,.10)",
          },
        },
        "cyan": {
          "dark": {
            "accent": "#5cc8d6",
            "accent-fill": "#3c9fb0",
            "accent-soft": "rgba(60,159,176,.14)",
          },
          "light": {
            "accent": "#0e728e",
            "accent-fill": "#0891b2",
            "accent-soft": "rgba(8,145,178,.10)",
          },
        },
        "ink": {
          "dark": {
            "accent": "#b69cf0",
            "accent-fill": "#c9cdd4",
            "accent-soft": "rgba(182,156,240,.14)",
          },
          "light": {
            "accent": "#6a4fb3",
            "accent-fill": "#2b3037",
            "accent-soft": "rgba(106,79,179,.10)",
          },
        },
      },
      "DARK": {
        "accent": "#5cc8d6",
        "accent-fill": "#3c9fb0",
        "accent-soft": "rgba(60,159,176,.14)",
        "bg": "#21252b",
        "blur": "none",
        "canvas": "#21252b",
        "danger": "#e06c75",
        "faint": "#6b7280",
        "fg": "#dcdfe4",
        "field": "#21252b",
        "hover": "#2c313a",
        "line": "#3a3f4b",
        "merged": "#c678dd",
        "muted": "#9aa2b1",
        "ok": "#98c379",
        "page": "#282c34",
        "shadow": "0 8px 24px rgba(0,0,0,.35)",
        "surface": "#21252b",
        "warn": "#e5c07b",
      },
      "GLASS": {
        "dark": {
          "blur": "blur(20px) saturate(1.4)",
          "canvas": "transparent",
          "field": "rgba(220,223,228,.05)",
          "hover": "rgba(220,223,228,.06)",
          "line": "rgba(220,223,228,.12)",
          "page": "rgba(220,223,228,.06)",
          "surface": "rgba(33,37,43,.92)",
        },
        "light": {
          "blur": "blur(20px) saturate(1.4)",
          "canvas": "transparent",
          "field": "rgba(31,35,40,.04)",
          "hover": "rgba(31,35,40,.05)",
          "line": "rgba(31,35,40,.12)",
          "page": "rgba(31,35,40,.05)",
          "surface": "rgba(244,244,241,.82)",
        },
      },
      "GLASS_SUPPORTS": "@supports (backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))",
      "LIGHT": {
        "accent": "#0e728e",
        "accent-fill": "#0891b2",
        "accent-soft": "rgba(8,145,178,.10)",
        "bg": "#f4f4f1",
        "blur": "none",
        "canvas": "#f4f4f1",
        "danger": "#b3403a",
        "faint": "#97a0ab",
        "fg": "#1f2328",
        "field": "#f4f4f1",
        "hover": "#e9e9e4",
        "line": "#dad9d3",
        "merged": "#7d56c2",
        "muted": "#5b6673",
        "ok": "#2f7d4f",
        "page": "#ebebe7",
        "shadow": "0 8px 24px rgba(15,23,42,.10)",
        "surface": "#f4f4f1",
        "warn": "#8f5f00",
      },
      "MONO": "ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace",
      "SANS": "-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif",
      "SOLID_MEDIA": "@media (prefers-reduced-transparency: reduce)",
    }
  `);
});
