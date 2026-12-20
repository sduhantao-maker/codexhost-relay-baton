// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_AGENT_ICON_BYTES } from "../../src/core/limits.js";
import { agentIconCss, createAgentIcon } from "../../src/ui/agent-icon.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const dataUrl = (bytes: number) => `data:image/png;base64,${Buffer.alloc(bytes, 3).toString("base64")}`;
const png = dataUrl(24);
const draw = (data: unknown, size = 24, extra: { fallback?: "initial" | "none"; className?: string; name?: string } = {}) =>
  createAgentIcon(document, { id: "claude-code", name: "Claude Code", data, size, fallback: "initial", ...extra });

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("W17 agent icon drawing (design §14, CodexHost RemotePluginIcon rules)", () => {
  describe("vector icons", () => {
    it("draws an svg that follows the text color for currentColor", () => {
      const node = draw({ iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h24v24H0z" }] } } }, 22)!;
      expect(node.namespaceURI).toBe(SVG_NS);
      expect(node.tagName.toLowerCase()).toBe("svg");
      expect(node.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(node.getAttribute("width")).toBe("22");
      expect(node.getAttribute("height")).toBe("22");
      expect(node.getAttribute("aria-hidden")).toBe("true");
      expect(node.getAttribute("focusable")).toBe("false");
      expect((node as SVGElement).style.getPropertyValue("fill").toLowerCase()).toBe("currentcolor");
      expect(node.classList.contains("rb-agent-icon")).toBe(true);
      expect(node.dataset.agentIcon).toBe("claude-code");
    });

    it("fills with a fixed color, and keeps each path's fill and fill rule", () => {
      const node = draw({ iconStyle: { vector: { viewBox: "-1.3 -1.3 26.6 26.6", color: "#D97757", paths: [
        { d: "M4.7 15.9l4.7-2.6", fillRule: "evenodd" },
        { d: "M1 1h1", fill: "currentColor", fillRule: "nonzero" },
        { d: "M2 2h1", fill: "#111111" },
        { d: "M3 3h1" },
      ] } } })!;
      expect((node as SVGElement).style.getPropertyValue("fill")).toBe("rgb(217, 119, 87)");
      const paths = [...node.querySelectorAll("path")];
      expect(paths.map((path) => path.namespaceURI)).toEqual([SVG_NS, SVG_NS, SVG_NS, SVG_NS]);
      expect(paths.map((path) => path.getAttribute("d"))).toEqual(["M4.7 15.9l4.7-2.6", "M1 1h1", "M2 2h1", "M3 3h1"]);
      expect(paths.map((path) => path.getAttribute("fill-rule"))).toEqual(["evenodd", "nonzero", null, null]);
      expect(paths.map((path) => path.getAttribute("fill"))).toEqual([null, "currentColor", "#111111", null]);
      expect(node.children).toHaveLength(4);
    });

    it("prefers the vector over the bitmap, as CodexHost does", () => {
      const node = draw({ icon: png, iconStyle: { background: "#ffffff", vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0" }] } } })!;
      expect(node.tagName.toLowerCase()).toBe("svg");
      expect(document.createElement("div").appendChild(node).querySelector("img")).toBeNull();
    });
  });

  describe("bitmap icons", () => {
    it("draws an img that is contained in its box", () => {
      const node = draw({ icon: png }, 24) as HTMLImageElement;
      expect(node.tagName.toLowerCase()).toBe("img");
      expect(node.getAttribute("src")).toBe(png);
      expect(node.getAttribute("width")).toBe("24");
      expect(node.getAttribute("height")).toBe("24");
      expect(node.getAttribute("alt")).toBe("");
      expect(node.getAttribute("aria-hidden")).toBe("true");
      expect(node.getAttribute("draggable")).toBe("false");
      expect(node.classList.contains("rb-agent-icon")).toBe(true);
      expect(node.style.getPropertyValue("border-radius")).toBe("");
      expect(node.style.getPropertyValue("background")).toBe("");
      expect(node.style.getPropertyValue("padding")).toBe("");
    });

    it("applies the border radius as a percentage, including zero", () => {
      expect((draw({ icon: png, iconStyle: { borderRadius: 22 } }) as HTMLElement).style.getPropertyValue("border-radius")).toBe("22%");
      expect((draw({ icon: png, iconStyle: { borderRadius: 0 } }) as HTMLElement).style.getPropertyValue("border-radius")).toBe("0%");
      expect((draw({ icon: png, iconStyle: { borderRadius: 50 } }) as HTMLElement).style.getPropertyValue("border-radius")).toBe("50%");
    });

    it("paints the background color under the image", () => {
      const node = draw({ icon: png, iconStyle: { background: "#1A2B3C" } }) as HTMLElement;
      expect(node.style.getPropertyValue("background")).toBe("rgb(26, 43, 60)");
    });

    it("pads by max(1, round(size x ratio)) pixels inside a border box", () => {
      const pad = (size: number, paddingRatio: number) => {
        const node = draw({ icon: png, iconStyle: { paddingRatio } }, size) as HTMLElement;
        return [node.style.getPropertyValue("padding"), node.style.getPropertyValue("box-sizing")];
      };
      expect(pad(24, 0.125)).toEqual(["3px", "border-box"]);
      expect(pad(32, 0.25)).toEqual(["8px", "border-box"]);
      expect(pad(22, 0.1)).toEqual(["2px", "border-box"]);
      // round(16 x 0.02) is 0, and CodexHost still leaves one pixel.
      expect(pad(16, 0.02)).toEqual(["1px", "border-box"]);
      expect(pad(14, 0.0001)).toEqual(["1px", "border-box"]);
      // A ratio of zero is no padding at all.
      expect(pad(24, 0)).toEqual(["", ""]);
    });

    it("adds a caller's class next to the shared one", () => {
      const node = draw({ icon: png }, 24, { className: "rb-step-icon" })!;
      expect(node.className).toBe("rb-agent-icon rb-step-icon");
    });
  });

  describe("what is not drawn", () => {
    const bad: [string, unknown][] = [
      ["an icon that is not a data URL", { icon: "https://example.test/a.png" }],
      ["an svg that is percent-encoded", { icon: "data:image/svg+xml,%3Csvg%3E" }],
      ["an icon over 128 KiB", { icon: dataUrl(MAX_AGENT_ICON_BYTES + 1) }],
      ["a vector with a path that carries markup", { iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0\"/><script>" }] } } }],
      ["a vector with a named color", { iconStyle: { vector: { viewBox: "0 0 24 24", color: "red", paths: [{ d: "M0 0" }] } } }],
      ["a vector without paths", { iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [] } } }],
      ["a style without an image", { iconStyle: { background: "#ffffff", borderRadius: 20 } }],
      ["a missing icon", undefined],
      ["null", null],
      ["a string", "data:image/png;base64,AAAA"],
    ];

    it.each(bad)("falls back to the initial for %s", (_label, data) => {
      const node = draw(data)!;
      expect(node.tagName.toLowerCase()).toBe("span");
      expect(node.classList.contains("rb-avatar")).toBe(true);
      expect(node.textContent).toBe("C");
      expect(node.getAttribute("aria-hidden")).toBe("true");
      expect(node.querySelector("svg, img")).toBeNull();
    });

    it.each(bad)("draws nothing for %s when there is no fallback", (_label, data) => {
      expect(draw(data, 16, { fallback: "none" })).toBeUndefined();
    });

    it("draws the good bitmap when only the vector is bad", () => {
      const node = draw({ icon: png, iconStyle: { vector: { viewBox: "x", color: "currentColor", paths: [{ d: "M0 0" }] } } })!;
      expect(node.tagName.toLowerCase()).toBe("img");
    });

    it("takes the initial from the first code point, in upper case", () => {
      expect(draw(undefined, 24, { name: "pi" })!.textContent).toBe("P");
      expect(draw(undefined, 24, { name: "示例智能体" })!.textContent).toBe("示");
      expect(draw(undefined, 24, { name: "𝒜gent" })!.textContent).toBe("𝒜");
      expect(draw(undefined, 24, { name: "" })!.textContent).toBe("");
    });
  });

  describe("an image that fails to load", () => {
    it("is replaced by the initial in the same place", () => {
      const host = document.createElement("div");
      const before = document.createElement("i");
      host.append(before, draw({ icon: png })!);
      const node = host.querySelector("img")!;
      node.dispatchEvent(new Event("error"));
      expect(host.querySelector("img")).toBeNull();
      expect(host.children[1]!.className).toBe("rb-avatar");
      expect(host.children[1]!.textContent).toBe("C");
      expect(host.children[0]).toBe(before);
    });

    it("is removed when the caller has no fallback", () => {
      const host = document.createElement("div");
      host.append(draw({ icon: png }, 16, { fallback: "none" })!);
      host.querySelector("img")!.dispatchEvent(new Event("error"));
      expect(host.childElementCount).toBe(0);
    });

    it("does nothing when the image was already detached", () => {
      const node = draw({ icon: png })!;
      expect(() => node.dispatchEvent(new Event("error"))).not.toThrow();
    });
  });

  it("builds every node through the DOM and never parses markup", () => {
    const innerHtml = vi.spyOn(Element.prototype, "innerHTML", "set");
    const outerHtml = vi.spyOn(Element.prototype, "outerHTML", "set");
    const insert = vi.spyOn(Element.prototype, "insertAdjacentHTML");
    draw({ icon: png });
    draw({ iconStyle: { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0" }] } } });
    draw(undefined);
    expect(innerHtml).not.toHaveBeenCalled();
    expect(outerHtml).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it("scopes its style rules to the root it is given", () => {
    const css = agentIconCss(".rb-ask-host");
    expect(css).toContain(".rb-ask-host .rb-agent-icon");
    expect(css).not.toMatch(/(^|\})\s*\.rb-agent-icon/u);
    expect(css).toMatch(/object-fit:\s*contain/u);
  });
});
