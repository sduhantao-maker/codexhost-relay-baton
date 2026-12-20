import { expect, test } from "vitest";
import { isConversationExcluded } from "../../src/core/exclusion.js";

test.each([
  ["/a", "/a", true],
  ["/a", "/a/b/c", true],
  ["/a", "/ab", false],
  ["/a", "/ab/b", false],
  ["/a/b", "/a", false],
  ["/a/", "/a", true],
  ["/a", "/a/", true],
  ["/a/", "/a/b/", true],
  ["/a/", "/ab/", false],
  ["/", "/", true],
  ["/", "/a/b", true],
])("compares the exclusion %s with the resolved directory %s", (folder, cwdReal, excluded) => {
  expect(isConversationExcluded({ excludeThreads: [], excludeFolders: [folder] }, "thread", cwdReal)).toBe(excluded);
});

test("matches either the conversation ID or any resolved directory exclusion", () => {
  const settings = { excludeThreads: ["excluded"], excludeFolders: ["/first", "/second"] };
  expect(isConversationExcluded(settings, "excluded")).toBe(true);
  expect(isConversationExcluded(settings, "active")).toBe(false);
  expect(isConversationExcluded(settings, "active", "/second/child")).toBe(true);
  expect(isConversationExcluded(settings, "active", "/third")).toBe(false);
});
