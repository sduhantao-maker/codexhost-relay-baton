import { parseAgentIcon } from "../core/agent-icon.js";
import type { AgentIconStyle, AgentIconVector } from "../core/agent-icon.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface AgentIconOptions {
  /** Kept on the node as `data-agent-icon`, so a test or an inspector can tell whose icon it is. */
  id: string;
  /** The agent's name. Only the fallback uses it, for its initial. */
  name: string;
  /** What the backend gave for this agent. It is checked again here, and what fails the check is not drawn. */
  data: unknown;
  size: number;
  /** `initial` puts the page's lettered square in place of an icon that is missing, invalid or fails to load. `none` draws nothing. */
  fallback: "initial" | "none";
  className?: string | undefined;
}

/** The first code point of the name, in capitals. */
export function agentInitial(name: string): string {
  return [...name][0]?.toUpperCase() ?? "";
}

function initialSquare(doc: Document, name: string): HTMLElement {
  const square = doc.createElement("span");
  square.className = "rb-avatar";
  square.setAttribute("aria-hidden", "true");
  square.textContent = agentInitial(name);
  return square;
}

/** The vector branch of CodexHost's RemotePluginIcon: the paths are drawn as primitives, `currentColor` follows the text. */
function drawVector(doc: Document, vector: AgentIconVector, size: number): SVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", vector.viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.style.setProperty("fill", vector.color);
  for (const { d, fillRule, fill } of vector.paths) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    if (fillRule !== undefined) path.setAttribute("fill-rule", fillRule);
    if (fill !== undefined) path.setAttribute("fill", fill);
    svg.append(path);
  }
  return svg;
}

/**
 * The bitmap branch: contained in its box, with the radius, background and padding the host asks for. An image that does not
 * load is swapped for `fallback()`, or taken out when there is none.
 */
function drawBitmap(
  doc: Document, src: string, style: AgentIconStyle | undefined, size: number, fallback: () => HTMLElement | undefined,
): HTMLImageElement {
  const img = doc.createElement("img");
  img.addEventListener("error", () => {
    const replacement = fallback();
    if (replacement) img.replaceWith(replacement);
    else img.remove();
  }, { once: true });
  img.setAttribute("src", src);
  img.setAttribute("width", String(size));
  img.setAttribute("height", String(size));
  img.setAttribute("alt", "");
  img.setAttribute("aria-hidden", "true");
  img.setAttribute("draggable", "false");
  if (style?.borderRadius !== undefined) img.style.setProperty("border-radius", `${style.borderRadius}%`);
  if (style?.background !== undefined) img.style.setProperty("background", style.background);
  if (style?.paddingRatio) {
    img.style.setProperty("box-sizing", "border-box");
    img.style.setProperty("padding", `${Math.max(1, Math.round(size * style.paddingRatio))}px`);
  }
  return img;
}

/**
 * An agent's icon, drawn the way CodexHost draws it (design §14). Only DOM calls build it: no markup is parsed, and an SVG
 * document is never inserted, only shown as an image from its data URL. An icon that is missing, fails its checks or does not
 * load is replaced by `fallback`.
 */
export function createAgentIcon(doc: Document, options: AgentIconOptions & { fallback: "initial" }): HTMLElement | SVGElement;
export function createAgentIcon(doc: Document, options: AgentIconOptions): HTMLElement | SVGElement | undefined;
export function createAgentIcon(doc: Document, options: AgentIconOptions): HTMLElement | SVGElement | undefined {
  const { id, name, data, size, className } = options;
  const fallback = () => options.fallback === "initial" ? initialSquare(doc, name) : undefined;
  const icon = parseAgentIcon(data);
  const vector = icon?.iconStyle?.vector;
  const node = vector ? drawVector(doc, vector, size)
    : icon?.icon ? drawBitmap(doc, icon.icon, icon.iconStyle, size, fallback) : undefined;
  if (!node) return fallback();
  node.setAttribute("class", className ? `rb-agent-icon ${className}` : "rb-agent-icon");
  node.setAttribute("data-agent-icon", id);
  return node;
}

/** Rules for the icon nodes, limited to `root` because the page is not inside a shadow root. The root defines `--rb-text`. */
export function agentIconCss(root: string): string {
  return `${root} .rb-agent-icon {
  display: inline-block;
  flex: none;
  object-fit: contain;
  vertical-align: -0.22em;
  color: var(--rb-text);
}
${root} .rb-agent-icon-lead {
  margin-inline-end: 5px;
}
`;
}
