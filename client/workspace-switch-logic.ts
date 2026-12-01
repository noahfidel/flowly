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

/** The dialog's check keeps showing the last answer across a card revision, but only for the same card and direction. */
export function keepSwitchCheck(previousKey: readonly unknown[] | undefined, taskId: string, direction: SwitchDirection): boolean {
  return !!previousKey && previousKey[2] === taskId && previousKey[4] === direction;
}

/** Switch is pressable only on a settled answer for this opening: no blocker, nothing running, no kept or refetching check. */
export function switchConfirmable(input: { blocked: boolean; busy: boolean; placeholder: boolean; fetching: boolean }): boolean {
  return !input.blocked && !input.busy && !input.placeholder && !input.fetching;
}

/**
 * After a successful switch New session opens only once the card shows its new workspace (WORKSPACE-SWITCH-SPEC §14):
 * `to` is the workspace it moved to (from the switch result, so a refresh during the old one's archive cannot hide the
 * change). "wait" until the drawer's workspace, context (not a kept pre-switch one) and
 * start inputs have all resolved for the new workspace; "drop" when it resolved as unavailable, so the form does not
 * pop up later.
 */
export function startAfterSwitch(input: {
  to: string;
  workspaceId: string;
  workspaceRead: boolean;
  contextSettled: boolean;
  available: boolean;
  startReady: boolean;
}): "open" | "wait" | "drop" {
  if (input.workspaceId !== input.to || !input.workspaceRead || !input.contextSettled) return "wait";
  if (!input.available) return "drop";
  return input.startReady ? "open" : "wait";
}
