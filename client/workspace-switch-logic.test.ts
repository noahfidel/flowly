import { describe, expect, test } from "vitest";
import { blockerNotice, keepSwitchCheck, startAfterSwitch, switchConfirmable, switchOffered } from "./workspace-switch-logic";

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

describe("keepSwitchCheck", () => {
  const key = ["flowly", "switch", "t1", 3, "to_worktree"];
  test("same card and direction, a new revision: keep showing the last answer", () => {
    expect(keepSwitchCheck(key, "t1", "to_worktree")).toBe(true);
  });
  test("another direction or card, or no previous query: Checking…", () => {
    expect(keepSwitchCheck(key, "t1", "to_local")).toBe(false);
    expect(keepSwitchCheck(key, "t2", "to_worktree")).toBe(false);
    expect(keepSwitchCheck(undefined, "t1", "to_worktree")).toBe(false);
  });
});

describe("switchConfirmable", () => {
  const ok = { blocked: false, busy: false, placeholder: false, fetching: false };
  test("only a settled, unblocked check on an idle dialog", () => {
    expect(switchConfirmable(ok)).toBe(true);
    expect(switchConfirmable({ ...ok, blocked: true })).toBe(false);
    expect(switchConfirmable({ ...ok, busy: true })).toBe(false);
  });
  test("a kept answer or a refetch behind it is shown but not confirmable", () => {
    expect(switchConfirmable({ ...ok, placeholder: true })).toBe(false);
    expect(switchConfirmable({ ...ok, fetching: true })).toBe(false);
  });
});

describe("startAfterSwitch", () => {
  const ready = { to: "w-new", workspaceId: "w-new", workspaceRead: true, contextSettled: true, available: true, startReady: true };
  test("opens once the new workspace, its context and the start inputs have resolved", () => {
    expect(startAfterSwitch(ready)).toBe("open");
  });
  test("waits while the card still shows the old workspace, or a read is pending or kept from before", () => {
    expect(startAfterSwitch({ ...ready, workspaceId: "w-old" })).toBe("wait");
    expect(startAfterSwitch({ ...ready, workspaceRead: false })).toBe("wait");
    expect(startAfterSwitch({ ...ready, contextSettled: false })).toBe("wait");
    expect(startAfterSwitch({ ...ready, startReady: false })).toBe("wait");
  });
  test("opens when the card already showed the new workspace at success time", () => {
    // The server writes the new id before archiving the old workspace, so a refresh may land first.
    expect(startAfterSwitch({ ...ready, workspaceId: "w-new", to: "w-new" })).toBe("open");
  });
  test("drops the pending start when the new workspace resolved unavailable", () => {
    expect(startAfterSwitch({ ...ready, available: false })).toBe("drop");
  });
});
