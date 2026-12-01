import type { CardWorkspace } from "../shared/card-display";
import type { Task } from "../shared/model";
import { t } from "../shared/i18n";

export type SwitchDirection = "to_worktree" | "to_local";

/**
 * Which switch the card offers (WORKSPACE-SWITCH-SPEC §3.1): none when its workspace is unknown, it is finished or
 * archived, or its project is archived; a linked project's local card has no worktree to go to. The drawer and the
 * board's ⋯ menu share this rule.
 */
export function switchOffered(input: {
  place: CardWorkspace | null;
  status: Task["status"];
  archived: boolean;
  projectArchived: boolean;
  linkedProject: boolean;
}): SwitchDirection | null {
  const finished = input.status === "done" || input.status === "cancelled";
  if (!input.place || finished || input.archived || input.projectArchived) return null;
  if (input.place === "worktree") return "to_local";
  return input.linkedProject ? null : "to_worktree";
}

/** The notice under the dialog when blockers disable Switch: the reasons, in the server's own words. */
export function blockerNotice(blockers: readonly string[]): string {
  return blockers.length ? t("Can't switch: {reasons}", { reasons: blockers.join(" ") }) : "";
}
