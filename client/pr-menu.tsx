import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Project, Task } from "../shared/model";
import type { PrState } from "../shared/pr-rows";
import { laneName } from "../shared/lanes";
import * as rpc from "../shared/rpc";
import { msg, t, tn } from "../shared/i18n";
import { Modal } from "./modal";
import { Button, IconButton, Label, Row, Theme, Toggle, font, noFocusRing, space, touch, useTheme } from "./ui";
import { stateColors } from "./state-colors";
import { openQuickLink } from "./quick-links-row";
import { usePrListQuery } from "./queries";
import { hiddenPrRows, mineNote, prListRead, prMenuPage, prRowCards, prRowSubtext, prRowTitle, prSections, prStateCue, type PrListRow, type PrMenuPage, type PrSectionId } from "./pr-list";
import { useStableCallback } from "./stable";
import { useBoardView } from "./board-view";
import { prMenuClosesOn } from "./shortcuts";

/** At most this many projects per read (PR-MENU-SPEC §3.2). */
const maxProjects = 20;
const noRows: PrListRow[] = [];
const sectionTitles: Record<PrSectionId, string> = { open: msg("Open"), reviewing: msg("Reviewing"), closed: msg("Merged or closed"), unknown: msg("Author not known") };

/** RN-Web forwards React keyboard events on View; React Native's types omit them. */
type WebKeyEvent = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  nativeEvent?: { isComposing?: boolean };
  preventDefault(): void;
  stopPropagation(): void;
};

/** One card of a row (D28), as the Cards page lists it. */
type ShownCard = { taskId: string; title: string; detail: string };
/**
 * A row as shown. `cards` holds every card that references the PR (D28), furthest lane first; a row press opens the only
 * card, or the Cards page when there are several. Hide and show send the first card and the row's link; the daemon covers every card.
 */
type ShownRow = { hidden: boolean; key: string; taskId: string; url: string; state: PrState; title: string; detail: string; label: string; cards: ShownCard[] };

/**
 * The board's pull requests menu (PR-MENU-SPEC §2): the PRs of the cards in the projects the board shows, in three
 * sections. A row opens its card; its trailing button opens the PR in the browser. Read when it opens, or on load while a PR is shown (§3.2, D23); the
 * rows keep the cards' titles and lanes from that moment, so nothing moves while it is open.
 */
export function PrMenu({
  open,
  warm,
  projects,
  tasks,
  theme,
  keyboard,
  onClose,
  onOpenCard,
  onChanged,
  onListed,
}: {
  open: boolean;
  /** The board shows a visible PR: read the list once on load so the chip's yours count shows without opening the menu (D23). */
  warm: boolean;
  /** The projects the board shows now (its filtered project, else every live member of the group shown). */
  projects: readonly Project[];
  tasks: readonly Task[];
  theme: PluginTheme;
  /** Web desktop with board shortcuts on: P closes the menu and focus moves into it on open (PR-MENU-SPEC D24). */
  keyboard: boolean;
  onClose(): void;
  onOpenCard(taskId: string): void;
  /** After a PR was hidden or shown again: refresh the board overview, whose card facts carry the chip's count. */
  onChanged(): void;
  /** After a list read arrives: refresh only the overview, whose `prMineKeys` that read may have changed (D20). */
  onListed(): void;
}) {
  const ids = useMemo(() => projects.slice(0, maxProjects).map((p) => p.id), [projects]);
  const read = prListRead({ open, prs: warm ? 1 : 0 });
  const query = usePrListQuery(ids, read.enabled);
  const rows = query.data?.rows ?? noRows;
  // Read when the list arrives or the menu opens, not on every overview poll.
  const board = useRef({ tasks, projects });
  board.current = { tasks, projects };
  // The read fills the daemon's "yours" index (D20); refresh the overview once per arrival so the chip updates now.
  const listedAt = query.dataUpdatedAt;
  const changed = useStableCallback(() => onListed());
  const refreshed = useRef(0);
  useEffect(() => {
    if (!read.refreshOnArrival || !listedAt || refreshed.current === listedAt) return;
    refreshed.current = listedAt;
    changed();
  }, [read.refreshOnArrival, listedAt, changed]);
  // A warm query stays enabled, so opening the menu no longer triggers React Query's refetch of a stale result: do it here.
  const reopen = useStableCallback(() => {
    if (query.isStale && !query.isFetching) void query.refetch();
  });
  useEffect(() => {
    if (open) reopen();
  }, [open, reopen]);
  const view = useBoardView();
  const mine = view.values?.prMine ?? false;
  const { sections, hiddenList, note } = useMemo(() => {
    const byTask = new Map(board.current.tasks.map((x) => [x.id, x]));
    const byProject = new Map(board.current.projects.map((p) => [p.id, p]));
    const several = board.current.projects.length > 1;
    const statusOf = (id: string) => byTask.get(id)?.status;
    const shown = (r: PrListRow): ShownRow => {
      const cards = prRowCards(r, statusOf).map((c) => {
        const card = byTask.get(c.taskId);
        const project = byProject.get(c.projectId);
        return { taskId: c.taskId, title: card?.title ?? "", lane: card ? laneName(project, card.status) : "", project: several ? project?.title : undefined };
      });
      const first = cards[0] ?? { taskId: "", title: "", lane: "" };
      const cardTitle = first.title;
      const title = prRowTitle(r, cardTitle);
      const cue = prStateCue(r.state);
      const word = cue ? t(cue.word) : "";
      return {
        hidden: r.hidden,
        key: r.key,
        taskId: first.taskId,
        url: r.url,
        state: r.state,
        title,
        detail: prRowSubtext(r, { cards: cards.map((c) => ({ card: c.title, lane: c.lane, project: c.project })), state: word }),
        label: rowLabel(r, cardTitle, word, cards.length),
        cards: cards.map((c) => ({ taskId: c.taskId, title: c.title, detail: [c.project ?? "", c.lane].filter(Boolean).join(" · ") })),
      };
    };
    return {
      sections: prSections(rows, (id) => byTask.get(id)?.status, { mine }).map((section) => ({ id: section.id, rows: section.rows.map(shown) })),
      hiddenList: hiddenPrRows(rows).map(shown),
      note: mine ? mineNote(rows) : null,
    };
  }, [rows, open, mine]);
  // The Hidden view (D14) and the Cards page of a PR on several cards (D28); the Hidden view falls back to the main list
  // once nothing is hidden, and every page starts over on every open.
  const [page, setView] = useState<PrMenuPage>("main");
  useEffect(() => {
    if (!open) setView("main");
  }, [open]);
  const showHidden = page === "hidden" && hiddenList.length > 0;
  const cardsOf = typeof page === "object" ? [...hiddenList, ...sections.flatMap((section) => section.rows)].find((row) => row.key === page.cards) : undefined;
  const openCards = useStableCallback((row: ShownRow) => setView({ cards: row.key, from: showHidden ? "hidden" : "main" }));
  // Once nothing is hidden, or the Cards page's row is gone, the page goes back, so it does not pop up again when that returns.
  const rowKeys = useMemo(() => new Set([...hiddenList, ...sections.flatMap((section) => section.rows)].map((row) => row.key)), [hiddenList, sections]);
  useEffect(() => {
    setView((v) => prMenuPage(v, rowKeys, hiddenList.length));
  }, [rowKeys, hiddenList.length]);
  const toast = useToast();
  const queryClient = useQueryClient();
  const hideRpc = useRpc(rpc.hidePr),
    restoreRpc = useRpc(rpc.restorePr);
  const busy = useRef(false);
  const [toggling, setToggling] = useState(false);
  const setHidden = useStableCallback(async (row: ShownRow, hide: boolean) => {
    if (busy.current) return;
    busy.current = true;
    setToggling(true);
    try {
      await (hide ? hideRpc : restoreRpc)({ taskId: row.taskId, url: row.url });
      if (hide) toast.show(t("Hidden from the pull requests list"), { variant: "success" });
      onChanged();
      // The list refetches in the background; the buttons are free again once the RPC has answered.
      void queryClient.invalidateQueries({ queryKey: ["flowly", "prs"] });
    } catch {
      toast.show(hide ? t("Could not hide the pull request.") : t("Could not show the pull request again."), { variant: "error" });
    } finally {
      busy.current = false;
      setToggling(false);
    }
  });
  // Board shortcuts are blocked while a Modal is open, so the menu takes P itself; Esc stays with the host Modal.
  const keysRef = useRef<View>(null);
  const keys = keyboard && Platform.OS === "web";
  useEffect(() => {
    if (!open || !keys) return;
    const timer = setTimeout(() => (keysRef.current as unknown as { focus?: () => void } | null)?.focus?.(), 0);
    return () => clearTimeout(timer);
  }, [open, keys]);
  const keyProps = keys
    ? {
        focusable: true,
        onKeyDown: (e: WebKeyEvent) => {
          if (!prMenuClosesOn({ ...e, isComposing: e.nativeEvent?.isComposing })) return;
          e.preventDefault();
          e.stopPropagation();
          onClose();
        },
      }
    : {};
  return (
    <Modal
      open={open}
      title={t("Pull requests")}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: space[3], gap: space[1] }}>
        <Theme.Provider value={theme}>
          <View ref={keysRef} {...(keyProps as {})} style={{ gap: space[1], ...noFocusRing }}>
            {query.isError && !query.data ? (
              <View style={{ gap: space[2], alignItems: "flex-start" }}>
                <Label muted size={font.md} selectable={false}>{t("Could not load pull requests.")}</Label>
                <Button small onPress={() => void query.refetch()}>{t("Retry")}</Button>
              </View>
            ) : !query.data ? (
              <Label muted size={font.md} selectable={false}>{t("Loading…")}</Label>
            ) : cardsOf ? (
              <View style={{ gap: space[1] }}>
                <Label muted size={font.sm} medium selectable={false}>{cardsOf.title}</Label>
                {cardsOf.cards.map((card) => (
                  <PrCardRow key={card.taskId} card={card} onClose={onClose} onOpenCard={onOpenCard} />
                ))}
                <View style={{ alignItems: "flex-start", paddingTop: space[1] }}>
                  <Button quiet small onPress={() => setView(typeof page === "object" && page.from === "hidden" && hiddenList.length > 0 ? "hidden" : "main")}>{t("Back")}</Button>
                </View>
              </View>
            ) : showHidden ? (
              <View style={{ gap: space[1] }}>
                <Label muted size={font.sm} medium selectable={false}>{t("Hidden ({n})", { n: hiddenList.length })}</Label>
                {hiddenList.map((row) => (
                  <PrRow key={row.key} row={row} onClose={onClose} onOpenCard={onOpenCard} onCards={openCards} onToggle={setHidden} disabled={toggling} />
                ))}
                <View style={{ alignItems: "flex-start", paddingTop: space[1] }}>
                  <Button quiet small onPress={() => setView("main")}>{t("Back")}</Button>
                </View>
              </View>
            ) : (
              <>
                <Toggle title={t("My PRs")} value={mine} onChange={(next) => void view.update({ prMine: next })} />
                {note === "none" && (
                  <Label muted size={font.md} selectable={false}>{t("None of these pull requests is known to be yours.")}</Label>
                )}
                {note === "noLogin" && (
                  <Label muted size={font.md} selectable={false}>
                    {t("Flowly can't tell which pull requests are yours: connect GitHub in Settings → Connectors, or sign in to the gh CLI.")}
                  </Label>
                )}
                {sections.length === 0 && !note && (
                  <Label muted size={font.md} selectable={false}>
                    {hiddenList.length > 0 ? t("All pull requests on this board are hidden.") : t("No pull requests on this board")}
                  </Label>
                )}
                {sections.map((section) => (
                  <View key={section.id} style={{ gap: space[1] }}>
                    <Label muted size={font.sm} medium selectable={false}>{t(sectionTitles[section.id])}</Label>
                    {section.rows.map((row) => (
                      <PrRow key={row.key} row={row} onClose={onClose} onOpenCard={onOpenCard} onCards={openCards} onToggle={setHidden} disabled={toggling} />
                    ))}
                  </View>
                ))}
                {hiddenList.length > 0 && (
                  <View style={{ alignItems: "flex-start", paddingTop: space[1] }}>
                    <Button quiet small onPress={() => setView("hidden")}>{t("Hidden ({n})", { n: hiddenList.length })}</Button>
                  </View>
                )}
              </>
            )}
          </View>
        </Theme.Provider>
      </Modal.Content>
    </Modal>
  );
}

/** The row's accessibility label (§2.3): the card and PR for one card; the PR and how many cards reference it for several (D28). */
function rowLabel(r: PrListRow, cardTitle: string, word: string, cards: number): string {
  const yours = r.mine === true;
  if (cards > 1) {
    const params = { number: r.number, state: word };
    if (yours)
      return word
        ? tn(cards, "Pull request {number} · {state} on {n} card · your PR", "Pull request {number} · {state} on {n} cards · your PR", params)
        : tn(cards, "Pull request {number} on {n} card · your PR", "Pull request {number} on {n} cards · your PR", params);
    return word ? tn(cards, "Pull request {number} · {state} on {n} card", "Pull request {number} · {state} on {n} cards", params) : tn(cards, "Pull request {number} on {n} card", "Pull request {number} on {n} cards", params);
  }
  return yours
    ? word
      ? t("Open card {card}: pull request {number} · {state} · your PR", { card: cardTitle, number: r.number, state: word })
      : t("Open card {card}: pull request {number} · your PR", { card: cardTitle, number: r.number })
    : word
      ? t("Open card {card}: pull request {number} · {state}", { card: cardTitle, number: r.number, state: word })
      : t("Open card {card}: pull request {number}", { card: cardTitle, number: r.number });
}

/** One card on the Cards page of a PR on several cards (D28): its title and lane; a press opens it. */
const PrCardRow = memo(function PrCardRow({ card, onClose, onOpenCard }: { card: ShownCard; onClose(): void; onOpenCard(taskId: string): void }) {
  return (
    <Row
      title={card.title}
      titleLines={2}
      detail={card.detail}
      detailLines={touch ? 3 : 1}
      label={t("Open card {card}", { card: card.title })}
      testID={`pr-card-${card.taskId}`}
      onPress={() => {
        onClose();
        onOpenCard(card.taskId);
      }}
    />
  );
});

const PrRow = memo(function PrRow({
  row,
  onClose,
  onOpenCard,
  onCards,
  onToggle,
  disabled,
}: {
  disabled: boolean;
  row: ShownRow;
  onClose(): void;
  onOpenCard(taskId: string): void;
  onCards(row: ShownRow): void;
  onToggle(row: ShownRow, hide: boolean): void;
}) {
  const { colors } = useTheme();
  const toast = useToast();
  const tones = stateColors(colors);
  const cue = prStateCue(row.state);
  const cueColor = cue ? { running: tones.running, success: colors.statusSuccess, danger: colors.statusDanger, muted: colors.foregroundMuted }[cue.tone] : "";
  return (
    <Row
      title={row.title}
      titleLines={2}
      detailLeading={cue ? <Icon name={cue.icon} size={14} color={cueColor} /> : undefined}
      detail={row.detail}
      detailLines={touch ? 3 : 1}
      label={row.label}
      testID={`pr-row-${row.taskId}`}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <IconButton
            icon={row.hidden ? "Eye" : "EyeOff"}
            label={row.hidden ? t("Show in list again") : t("Hide from this list")}
            size={touch ? 36 : undefined}
            disabled={disabled}
            onPress={() => onToggle(row, !row.hidden)}
          />
          <IconButton
            icon="ArrowUpRight"
            label={t("Open pull request")}
            size={touch ? 36 : undefined}
            onPress={() => {
              onClose();
              openQuickLink(row.url, toast);
            }}
          />
        </View>
      }
      onPress={() => {
        if (row.cards.length > 1) return onCards(row);
        onClose();
        onOpenCard(row.taskId);
      }}
    />
  );
});
