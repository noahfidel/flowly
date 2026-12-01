import { describe, expect, test } from "vitest";
import { blockerNotice, switchOffered } from "./workspace-switch-logic";

const base = { place: "local" as const, status: "development" as const, archived: false, projectArchived: false, linkedProject: false };

describe("switchOffered", () => {
  test("a local card goes to a worktree, a worktree card to local", () => {
    expect(switchOffered(base)).toBe("to_worktree");
    expect(switchOffered({ ...base, place: "worktree" })).toBe("to_local");
  });

  test("none for an unknown workspace, a finished or archived card, or an archived project", () => {
    expect(switchOffered({ ...base, place: null })).toBeNull();
    expect(switchOffered({ ...base, status: "done" })).toBeNull();
    expect(switchOffered({ ...base, status: "cancelled", place: "worktree" })).toBeNull();
    expect(switchOffered({ ...base, archived: true })).toBeNull();
    expect(switchOffered({ ...base, projectArchived: true })).toBeNull();
  });

  test("a linked project's local card has no worktree to go to, but a worktree card can still return", () => {
    expect(switchOffered({ ...base, linkedProject: true })).toBeNull();
    expect(switchOffered({ ...base, linkedProject: true, place: "worktree" })).toBe("to_local");
  });
});

describe("blockerNotice", () => {
  test("states every blocker so a disabled Switch button always says why", () => {
    expect(blockerNotice(["1 session is still running.", "The project root is not a Git repository."])).toBe(
      "Can't switch: 1 session is still running. The project root is not a Git repository.",
    );
  });

  test("is empty without blockers", () => {
    expect(blockerNotice([])).toBe("");
  });
});
