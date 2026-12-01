import type { Status, Task } from "../shared/model";
import type { MenuEntry } from "./context-menu";
import { t } from "../shared/i18n";
import type { SwitchDirection } from "./workspace-switch-logic";

export type CardMenuInput = {
  card: Task;
  /** The lanes the card's own project has. */
  statuses: Status[];
  laneName(status: Status): string;
  /** The card's own project is archived. */
  ownArchived: boolean;
  /** A write is in flight. */
  pending: boolean;
  /** Phone sheet: no card drag, so Move up / Move down stay. */
  compact: boolean;
  /** The board shows several projects (an unfiltered group board, or a board whose group is not known yet). */
  allView: boolean;
  /** The board is a group's: one order per column across its projects (BOARD-GROUPS-SPEC §4), so Move up / Move down
   * step through it even unfiltered. Without it a board of several projects has no shared order and no Move up / down. */
  groupOrder?: boolean;
  /** The switch the card offers (`switchOffered`, WORKSPACE-SWITCH-SPEC §3.1); null or absent: no item. */
  switchTo?: SwitchDirection | null;
  actions: {
    open(): void;
    start(): void;
    move(status: Status): void;
    reorder(direction: "up" | "down"): void;
    archive(): void;
    remove(): void;
    switch(direction: SwitchDirection): void;
  };
};

/** The board card's menu: the ⋯ button, right-click and long-press all open this one. */
export function boardCardMenu({ card, statuses, laneName, ownArchived, pending, compact, allView, groupOrder = false, switchTo = null, actions }: CardMenuInput): MenuEntry[] {
  const locked = pending || ownArchived || !!card.archivedAt;
  const reorder: MenuEntry[] =
    compact && (!allView || groupOrder)
      ? [
          { id: "up", label: t("Move up"), icon: "ArrowUp", disabled: locked, onPress: () => actions.reorder("up") },
          { id: "down", label: t("Move down"), icon: "ArrowDown", disabled: locked, onPress: () => actions.reorder("down") },
        ]
      : [];
  return [
    { id: "open", label: t("Open details"), icon: "PanelRightOpen", onPress: actions.open },
    { id: "start", label: t("Start session"), icon: "Play", disabled: locked, onPress: actions.start },
    ...(switchTo
      ? [
          {
            id: "switch",
            label: switchTo === "to_local" ? t("Switch to local…") : t("Switch to worktree…"),
            icon: switchTo === "to_local" ? "Folder" : "GitBranch",
            disabled: locked,
            onPress: () => actions.switch(switchTo),
          } satisfies MenuEntry,
        ]
      : []),
    {
      kind: "submenu",
      id: "move",
      label: t("Move to"),
      icon: "ArrowRight",
      entries: statuses.map((status) => ({
        id: `status-${status}`,
        label: laneName(status),
        checked: status === card.status,
        disabled: locked,
        onPress: () => {
          if (status !== card.status) actions.move(status);
        },
      })),
    },
    ...reorder,
    { kind: "separator", id: "s1" },
    {
      id: "archive",
      label: card.archivedAt ? t("Restore card") : t("Archive card"),
      icon: card.archivedAt ? "ArchiveRestore" : "Archive",
      danger: !card.archivedAt,
      disabled: pending || ownArchived,
      onPress: actions.archive,
    },
    { id: "delete", label: t("Delete permanently…"), icon: "Trash2", danger: true, disabled: pending || ownArchived, onPress: actions.remove },
  ];
}
