import { describe, expect, it } from "vitest";
import type { RelayThreadLinksV1 } from "../../src/core/links.js";
import { canonicalThreadLinks, createEmptyThreadLinks, validateThreadLinks } from "../../src/web/thread-links.js";

const at = (source: string, target: string, createdAtMs = 1) => ({ target, source, createdAtMs });
const idle = { status: "idle" } as const;
const running = { status: "running" } as const;
const input = (links: unknown, endpoints: unknown) => ({ ...createEmptyThreadLinks(), links, endpoints });

describe("v1 link snapshots", () => {
  it("accepts a link even when neither endpoint is in the host thread tree", () => {
    const snapshot = input([at("origin", "successor", 0)], {
      origin: { status: "unknown" }, successor: { status: "waiting", updatedAtMs: 0 },
    });
    expect(validateThreadLinks(snapshot)).toEqual(snapshot);
  });

  it.each([
    { version: 2 },
    { provider: "other" },
    { kind: "parent" },
    { links: {} },
    { endpoints: [] },
    { endpoints: new Map() },
    { endpoints: null },
  ])("ignores an unsupported or malformed envelope %j", (override) => {
    expect(validateThreadLinks({ ...createEmptyThreadLinks(), ...override })).toBeUndefined();
  });

  it("accepts exactly 256 links and 512 endpoint keys, then rejects either count above its limit", () => {
    const links = Array.from({ length: 256 }, (_, index) => at(`source-${index}`, `target-${index}`));
    const endpoints = Object.fromEntries(links.flatMap(({ source, target }) => [[source, idle], [target, running]]));
    expect(validateThreadLinks(input(links, endpoints))?.links).toHaveLength(256);
    expect(validateThreadLinks(input([...links, links[0]], endpoints))).toBeUndefined();
    expect(validateThreadLinks(input(links, { ...endpoints, extra: idle }))).toBeUndefined();
  });

  it.each([
    ["empty source", at("", "right"), { "": idle, right: idle }],
    ["non-string source", { ...at("left", "right"), source: 12 }, { "12": idle, right: idle }],
    ["long target", at("left", "😀".repeat(129)), { left: idle, ["😀".repeat(129)]: idle }],
    ["leading source whitespace", at(" left", "right"), { " left": idle, right: idle }],
    ["trailing target whitespace", at("left", "right\t"), { left: idle, "right\t": idle }],
    ["embedded control", at("left\u0000part", "right"), { "left\u0000part": idle, right: idle }],
    ["self edge", at("left", "left"), { left: idle }],
    ["missing target", at("left", "right"), { left: idle }],
    ["inherited endpoint", at("left", "constructor"), { left: idle }],
    ["negative edge time", at("left", "right", -1), { left: idle, right: idle }],
    ["fractional edge time", at("left", "right", 1.5), { left: idle, right: idle }],
    ["unsafe edge time", at("left", "right", Number.MAX_SAFE_INTEGER + 1), { left: idle, right: idle }],
    ["invalid status", at("left", "right"), { left: idle, right: { status: "archived" } }],
    ["absent status", at("left", "right"), { left: idle, right: {} }],
    ["invalid updatedAtMs", at("left", "right"), { left: idle, right: { ...idle, updatedAtMs: "1" } }],
    ["negative updatedAtMs", at("left", "right"), { left: idle, right: { ...idle, updatedAtMs: -1 } }],
    ["fractional updatedAtMs", at("left", "right"), { left: idle, right: { ...idle, updatedAtMs: 0.5 } }],
    ["unsafe updatedAtMs", at("left", "right"), { left: idle, right: { ...idle, updatedAtMs: Number.MAX_SAFE_INTEGER + 1 } }],
    ["non-string harnessId", at("left", "right"), { left: idle, right: { ...idle, harnessId: 1 } }],
    ["long harnessId", at("left", "right"), { left: idle, right: { ...idle, harnessId: "a".repeat(129) } }],
    ["non-string title", at("left", "right"), { left: idle, right: { ...idle, title: null } }],
    ["long title", at("left", "right"), { left: idle, right: { ...idle, title: "😀".repeat(81) } }],
  ] as const)("skips an edge with %s and ignores an all-invalid snapshot", (_label, link, endpoints) => {
    expect(validateThreadLinks(input([link], endpoints))).toBeUndefined();
    const surviving = at("other-source", "other-target");
    const summaries = { "other-source": idle, "other-target": running };
    expect(validateThreadLinks(input([link, surviving], { ...endpoints, ...summaries })))
      .toEqual(input([surviving], summaries));
  });

  it("accepts boundary-length fields, copies only contract fields, and treats special own keys as IDs", () => {
    const target = "😀".repeat(128);
    const maximum = Number.MAX_SAFE_INTEGER;
    const source = "__proto__";
    const targetEndpoint = { status: "unknown", harnessId: "a".repeat(128), title: "😀".repeat(80), updatedAtMs: maximum };
    const snapshot = validateThreadLinks(input(
      [{ ...at(source, target, maximum), cwd: "/private-folder" }],
      { [source]: { ...idle, progress: "private text" }, [target]: targetEndpoint, unused: running },
    ));
    expect(snapshot).toEqual(input([at(source, target, maximum)], { [source]: idle, [target]: targetEndpoint }));
    expect(Object.hasOwn(snapshot?.endpoints ?? {}, source)).toBe(true);
    expect(snapshot?.endpoints[target]).not.toBe(targetEndpoint);
  });

  it("takes the newest edge per target, breaks ties by source, and normalizes insertion order", () => {
    const links = [at("a", "z", 1), at("b", "z", 4), at("c", "z", 4), at("a", "y", 4), at("a", "b", 0)];
    const endpoints = { d: idle, c: idle, b: running, a: { title: "A", status: "idle" }, z: idle, y: idle };
    const actual = validateThreadLinks(input(links, endpoints)) as RelayThreadLinksV1;
    const reordered = validateThreadLinks(input([...links].reverse(), {
      y: idle, z: idle, a: { status: "idle", title: "A" }, b: running, c: idle, d: idle,
    })) as RelayThreadLinksV1;
    expect(actual).toEqual(input(
      [at("a", "y", 4), at("b", "z", 4), at("a", "b", 0)],
      { a: endpoints.a, b: running, y: idle, z: idle },
    ));
    expect(canonicalThreadLinks(actual)).toBe(canonicalThreadLinks(reordered));
  });

  it("clears only when both links and endpoints are empty", () => {
    expect(validateThreadLinks(createEmptyThreadLinks())).toEqual(createEmptyThreadLinks());
    expect(validateThreadLinks(input([], { unused: idle }))).toBeUndefined();
  });
});
