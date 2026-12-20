import { describe, expect, it } from "vitest";
import { MAX_THREAD_ROLES, ThreadRoles } from "../../src/backend/thread-roles.js";

// W21 (design D26, §10, §16): what this backend process has read of each conversation's own role, in memory only.
describe("ThreadRoles", () => {
  it("tells a conversation that was never read from one that was read and has no role", () => {
    const roles = new ThreadRoles();
    expect(roles.recall("never-read")).toBeUndefined();
    roles.note({ threadId: "plain" });
    roles.note({ threadId: "advised", roleSlug: "reviewer" });
    expect(roles.recall("plain")).toBeNull();
    expect(roles.recall("advised")).toBe("reviewer");
  });

  it("takes the latest read of a conversation", () => {
    const roles = new ThreadRoles();
    roles.note({ threadId: "a", roleSlug: "reviewer" });
    roles.note({ threadId: "a" });
    expect(roles.recall("a")).toBeNull();
    roles.note({ threadId: "a", roleSlug: "fact-checker" });
    expect(roles.recall("a")).toBe("fact-checker");
  });

  it("forgets everything on clear", () => {
    const roles = new ThreadRoles();
    roles.note({ threadId: "a", roleSlug: "reviewer" });
    roles.note({ threadId: "b" });
    roles.clear();
    expect(roles.recall("a")).toBeUndefined();
    expect(roles.recall("b")).toBeUndefined();
  });

  it("holds at most MAX_THREAD_ROLES conversations and drops the one read longest ago", () => {
    const roles = new ThreadRoles();
    for (let index = 0; index < MAX_THREAD_ROLES; index++) roles.note({ threadId: `t-${index}`, roleSlug: `role-${index}` });
    roles.note({ threadId: "t-0", roleSlug: "role-0" }); // read again: now the newest
    roles.note({ threadId: "extra" });
    expect(roles.recall("t-0")).toBe("role-0");
    expect(roles.recall("t-1")).toBeUndefined();
    expect(roles.recall("t-2")).toBe("role-2");
    expect(roles.recall("extra")).toBeNull();
  });
});
