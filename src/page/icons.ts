/** Line icons ported from docs/design/mockups/relay-page-v2.html (14px, 1.8 stroke, round caps). */

const SVG_NS = "http://www.w3.org/2000/svg";

type Shape =
  | { tag: "path"; d: string }
  | { tag: "circle"; cx: number; cy: number; r: number };

const p = (d: string): Shape => ({ tag: "path", d });
const c = (cx: number, cy: number, r: number): Shape => ({ tag: "circle", cx, cy, r });

const ICON_SHAPES = {
  chev: [p("m6 9 6 6 6-6")],
  updown: [p("m7 15 5 5 5-5"), p("m7 9 5-5 5 5")],
  plus: [p("M5 12h14"), p("M12 5v14")],
  minus: [p("M5 12h14")],
  more: [c(12, 12, 1), c(19, 12, 1), c(5, 12, 1)],
  grip: [c(9, 12, 1), c(9, 5, 1), c(9, 19, 1), c(15, 12, 1), c(15, 5, 1), c(15, 19, 1)],
  check: [p("M20 6 9 17l-5-5")],
  alert: [
    p("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"),
    p("M12 9v4"),
    p("M12 17h.01"),
  ],
  info: [c(12, 12, 10), p("M12 16v-4"), p("M12 8h.01")],
  users: [
    p("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"),
    c(9, 7, 4),
    p("M22 21v-2a4 4 0 0 0-3-3.87"),
    p("M16 3.13a4 4 0 0 1 0 7.75"),
  ],
  ext: [p("M15 3h6v6"), p("M10 14 21 3"), p("M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6")],
  x: [p("M18 6 6 18"), p("m6 6 12 12")],
  arrow: [p("M5 12h14"), p("m12 5 7 7-7 7")],
  folder: [p("M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z")],
} as const satisfies Record<string, readonly Shape[]>;

export type IconName = keyof typeof ICON_SHAPES;

export function icon(doc: Document, name: IconName, className?: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", className ? `rb-i ${className}` : "rb-i");
  for (const shape of ICON_SHAPES[name]) {
    const node = doc.createElementNS(SVG_NS, shape.tag);
    if (shape.tag === "path") {
      node.setAttribute("d", shape.d);
    } else {
      node.setAttribute("cx", String(shape.cx));
      node.setAttribute("cy", String(shape.cy));
      node.setAttribute("r", String(shape.r));
    }
    svg.append(node);
  }
  return svg;
}
