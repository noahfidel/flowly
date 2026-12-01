import { expect, test } from "vitest";
import { startFailure } from "./start-again";

test("a Start failure shows the daemon's text without its code, and only NEW_ATTEMPT_NEEDED asks for a new attempt (START-CARD-SPEC §4.4)", () => {
  expect(startFailure("NEW_ATTEMPT_NEEDED: The card changed while its worktree was made; it was not moved. Try again.")).toEqual({
    text: "The card changed while its worktree was made; it was not moved. Try again.",
    newAttempt: true,
  });
  // The same attempt converges: it is retried as it is.
  expect(startFailure("START_FAILED: Paseo did not create the worktree: socket closed. Try again.")).toEqual({
    text: "Paseo did not create the worktree: socket closed. Try again.",
    newAttempt: false,
  });
  // A root that cannot make a worktree keeps the daemon's reason (not Start again's used-folder text).
  expect(startFailure("NEEDS_WORKTREE: Flowly cannot make a worktree for this project: no branch").text).toBe("Flowly cannot make a worktree for this project: no branch");
  expect(startFailure("Task not found.")).toEqual({ text: "Task not found.", newAttempt: false });
});
