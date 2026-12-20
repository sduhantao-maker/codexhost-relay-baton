import { describe, expect, it } from "vitest";
import { parseAgentIcon } from "../../src/core/agent-icon.js";
import { MAX_AGENT_ICON_BYTES } from "../../src/core/limits.js";

/** A data URL whose payload decodes to exactly `bytes` bytes. */
const dataUrl = (bytes: number, mime = "image/png") => `data:${mime};base64,${Buffer.alloc(bytes, 7).toString("base64")}`;
const tiny = dataUrl(16);
const vector = (patch: Record<string, unknown> = {}) => ({
  viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h24v24H0z" }], ...patch,
});

describe("W17 agent icon validation (host limits, design §13)", () => {
  it("keeps a valid bitmap icon of every allowed image type", () => {
    for (const mime of ["image/png", "image/jpeg", "image/webp", "image/svg+xml"]) {
      const icon = dataUrl(32, mime);
      expect(parseAgentIcon({ id: "x", name: "X", icon })).toEqual({ icon });
    }
  });

  it("drops an icon that is not a base64 data URL of an allowed image type", () => {
    for (const icon of [
      "https://example.test/icon.png", "/v1/icon.png", "data:text/html;base64,PGI+", "data:image/gif;base64,R0lGOD",
      "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", "data:image/png;base64,", "data:image/png;base64,@@@@",
      "DATA:image/png;base64,AAAA", ` ${tiny}`, `${tiny}\n`, `${tiny}"><script>`, "", 5, null, {},
    ]) expect(parseAgentIcon({ icon }), String(icon)).toBeUndefined();
  });

  it("accepts an icon of exactly 128 KiB decoded and drops one byte more", () => {
    expect(MAX_AGENT_ICON_BYTES).toBe(128 * 1024);
    const exact = dataUrl(MAX_AGENT_ICON_BYTES);
    expect(parseAgentIcon({ icon: exact })).toEqual({ icon: exact });
    expect(parseAgentIcon({ icon: dataUrl(MAX_AGENT_ICON_BYTES + 1) })).toBeUndefined();
    // A padded payload is measured by what it decodes to, not by its length in characters.
    const padded = dataUrl(MAX_AGENT_ICON_BYTES - 1);
    expect(parseAgentIcon({ icon: padded })).toEqual({ icon: padded });
  });

  it("keeps a vector with currentColor or a hex color, per-path fill and fill rule", () => {
    const value = vector({ color: "#D97757", paths: [
      { d: "M1,2 L3.5-4e2 Zm0 0", fillRule: "evenodd" },
      { d: "M0 0h1v1z", fill: "currentColor", fillRule: "nonzero" },
      { d: "m0 0", fill: "#00ff7f" },
    ] });
    expect(parseAgentIcon({ iconStyle: { vector: value } })).toEqual({ iconStyle: { vector: value } });
    expect(parseAgentIcon({ iconStyle: { vector: vector() } })).toEqual({ iconStyle: { vector: vector() } });
  });

  it("drops a vector with a bad view box", () => {
    for (const viewBox of ["0 0 24", "0 0 24 24 1", "a b c d", "0,0,24,24", " 0 0 24 24", "0 0 24 24 ", "0 0 -.5 24", `0${" ".repeat(130)}0 24 24`, 24, undefined]) {
      expect(parseAgentIcon({ iconStyle: { vector: vector({ viewBox }) } }), String(viewBox)).toBeUndefined();
    }
    expect(parseAgentIcon({ iconStyle: { vector: vector({ viewBox: "-1.3 -1.3  26.6 26.6" }) } })).not.toBeUndefined();
  });

  it("drops a vector with a bad color or path fill", () => {
    for (const color of ["red", "#fff", "#12345g", "rgb(0,0,0)", "url(#a)", "var(--x)", "currentcolor ", 7, undefined]) {
      expect(parseAgentIcon({ iconStyle: { vector: vector({ color }) } }), String(color)).toBeUndefined();
    }
    for (const fill of ["red", "#abc", "none", 1, null]) {
      expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: [{ d: "M0 0", fill }] }) } }), String(fill)).toBeUndefined();
    }
  });

  it("drops a vector with a bad path, fill rule or path count", () => {
    for (const d of ["", "M0 0 <script>", "M0 0 \"/>", "M0 0 j", "url(#a)", "M0 0;", "x".repeat(8), "M".repeat(32_769), 7, undefined]) {
      expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: [{ d }] }) } }), String(d).slice(0, 20)).toBeUndefined();
    }
    expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: [{ d: "M".repeat(32_768) }] }) } })).not.toBeUndefined();
    for (const fillRule of ["even-odd", "EVENODD", "", 1, null]) {
      expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: [{ d: "M0 0", fillRule }] }) } }), String(fillRule)).toBeUndefined();
    }
    expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: [] }) } })).toBeUndefined();
    expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: "M0 0" }) } })).toBeUndefined();
    expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: [null] }) } })).toBeUndefined();
    const path = { d: "M0 0h1z" };
    expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: Array(32).fill(path) }) } })).not.toBeUndefined();
    expect(parseAgentIcon({ iconStyle: { vector: vector({ paths: Array(33).fill(path) }) } })).toBeUndefined();
  });

  it("drops a bad vector but keeps the bitmap, and the other way round", () => {
    expect(parseAgentIcon({ icon: tiny, iconStyle: { vector: vector({ color: "red" }) } })).toEqual({ icon: tiny });
    expect(parseAgentIcon({ icon: "nope", iconStyle: { vector: vector() } })).toEqual({ iconStyle: { vector: vector() } });
    expect(parseAgentIcon({ icon: tiny, iconStyle: { vector: vector() } })).toEqual({ icon: tiny, iconStyle: { vector: vector() } });
  });

  it("keeps the bitmap styling that is in range and drops the rest", () => {
    expect(parseAgentIcon({ icon: tiny, iconStyle: { background: "#FfFfFf", borderRadius: 22, paddingRatio: 0.125 } }))
      .toEqual({ icon: tiny, iconStyle: { background: "#FfFfFf", borderRadius: 22, paddingRatio: 0.125 } });
    expect(parseAgentIcon({ icon: tiny, iconStyle: { borderRadius: 0, paddingRatio: 0 } }))
      .toEqual({ icon: tiny, iconStyle: { borderRadius: 0, paddingRatio: 0 } });
    expect(parseAgentIcon({ icon: tiny, iconStyle: { borderRadius: 50, paddingRatio: 0.25 } }))
      .toEqual({ icon: tiny, iconStyle: { borderRadius: 50, paddingRatio: 0.25 } });
    for (const background of ["white", "#fff", "#gggggg", "rgb(1,2,3)", "url(x)", "currentColor", 5]) {
      expect(parseAgentIcon({ icon: tiny, iconStyle: { background } }), String(background)).toEqual({ icon: tiny });
    }
    for (const borderRadius of [-1, 50.5, 51, Number.NaN, Infinity, "20", null]) {
      expect(parseAgentIcon({ icon: tiny, iconStyle: { borderRadius } }), String(borderRadius)).toEqual({ icon: tiny });
    }
    for (const paddingRatio of [-0.01, 0.26, 1, Number.NaN, "0.1", null]) {
      expect(parseAgentIcon({ icon: tiny, iconStyle: { paddingRatio } }), String(paddingRatio)).toEqual({ icon: tiny });
    }
    // One bad field does not cost the good ones.
    expect(parseAgentIcon({ icon: tiny, iconStyle: { background: "white", borderRadius: 30, paddingRatio: 9 } }))
      .toEqual({ icon: tiny, iconStyle: { borderRadius: 30 } });
  });

  it("has nothing to draw without a valid bitmap or vector", () => {
    for (const value of [undefined, null, 5, "icon", [], [tiny], {}, { name: "Only a name" }, { iconStyle: { background: "#ffffff" } }, { iconStyle: {} }]) {
      expect(parseAgentIcon(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("copies only the known fields, and does not share the caller's objects", () => {
    const input = {
      id: "claude-code", name: "Claude Code", icon: tiny, extra: "x",
      iconStyle: { vector: vector({ extra: 1, paths: [{ d: "M0 0", extra: 1 }] }), onload: "alert(1)", borderRadius: 4 },
    };
    const parsed = parseAgentIcon(input)!;
    expect(parsed).toEqual({
      icon: tiny, iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0" }] }, borderRadius: 4 },
    });
    parsed.iconStyle!.vector!.paths[0]!.d = "changed";
    expect(input.iconStyle.vector.paths[0]!.d).toBe("M0 0");
  });
});
