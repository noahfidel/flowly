import type { z } from "zod";
import type { Status } from "../shared/model";
import type { listPrs } from "../shared/rpc";
import type { PrState } from "../shared/pr-rows";
import { msg, t, tn } from "../shared/i18n";

/** The board's pull requests menu (PR-MENU-SPEC): pure rules for its chip count, sections, order and row text. */

export type PrListRow = z.infer<typeof listPrs.output>["rows"][number];
export type PrSectionId = "open" | "reviewing" | "closed" | "unknown";
export type PrSection = { id: PrSectionId; rows: PrListRow[] };

/**
 * The chip's counts (§2.1, D12, D20, D28): the distinct PR identities in the overview's per-card `prKeys` (visible),
 * `prHiddenKeys` and `prMineKeys` (the visible ones the menu's last read found to be the user's) over the live cards of the
 * projects the board shows, so a PR on several cards counts once.
 */
export function prCount(
  projects: readonly { id: string }[],
  tasks: readonly { id: string; projectId: string; archivedAt: string | null }[],
  facts: ReadonlyMap<string, { prKeys?: readonly string[]; prHiddenKeys?: readonly string[]; prMineKeys?: readonly string[] }>,
): { shown: number; hidden: number; mine: number } {
  const ids = new Set(projects.map((p) => p.id));
  const shown = new Set<string>(),
    hidden = new Set<string>(),
    mine = new Set<string>();
  for (const t of tasks)
    if (!t.archivedAt && ids.has(t.projectId)) {
      const f = facts.get(t.id);
      f?.prKeys?.forEach((k) => shown.add(k));
      f?.prHiddenKeys?.forEach((k) => hidden.add(k));
      f?.prMineKeys?.forEach((k) => mine.add(k));
    }
  return { shown: shown.size, hidden: hidden.size, mine: mine.size };
}

/**
 * The chip's parts (§2.1, D20–D22): `text` is the total; `mine` is the text *{m} yours* shown after a person icon, null while
 * none is known to be the user's (the chip is then the total alone). `label` is the full sentence for screen readers;
 * `tooltip` repeats it on web hover, only when the person icon is shown.
 */
export function prChipText(prs: number, mine: number): { text: string; mine: string | null; label: string; tooltip: string | null } {
  const text = tn(prs, "{n} PR", "{n} PRs");
  const label = tn(prs, "Show {n} pull request", "Show {n} pull requests");
  if (mine <= 0) return { text, mine: null, label, tooltip: null };
  const full = t("{prs}, {mine} yours", { prs: label, mine });
  return { text, mine: t("{mine} yours", { mine }), label: full, tooltip: full };
}

// Board lane order, furthest along first (D5); a card no longer on the board sorts last.
const laneRank: Partial<Record<Status, number>> = { integrated: 0, committed: 1, in_review: 2, test: 3, development: 4, design: 5, blocked: 6, todo: 7, backlog: 8 };
const rankOf = (status: Status | undefined) => (status ? laneRank[status] ?? 9 : 10);
/** A row's rank is its furthest-along card's (D5, D28). */
const rowRank = (r: PrListRow, statusOf: (taskId: string) => Status | undefined) => Math.min(10, ...r.cards.map((c) => rankOf(statusOf(c.taskId))));
const baseSectionOf = (r: PrListRow): PrSectionId => (r.kind === "review" ? "reviewing" : r.state === "merged" || r.state === "closed" ? "closed" : "open");
const sectionOrder: PrSectionId[] = ["open", "reviewing", "closed", "unknown"];

/** The hidden view's rows (D14): the hidden ones, newest PR first. */
export function hiddenPrRows(rows: readonly PrListRow[]): PrListRow[] {
  return rows.filter((r) => r.hidden).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.key.localeCompare(b.key) || a.url.localeCompare(b.url));
}

/** A row's cards (D28) in board lane order, furthest along first; board card order breaks ties, cards no longer on the board last. */
export function prRowCards(row: PrListRow, statusOf: (taskId: string) => Status | undefined): PrListRow["cards"] {
  return row.cards
    .map((card, i) => ({ card, i, rank: rankOf(statusOf(card.taskId)) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.card);
}

/**
 * Open (Open, Draft or unknown), Reviewing (PR review cards), Merged or closed; each only with rows, hidden ones left out
 * (D5, D14). A row ranks by its furthest-along card (D28). With `mine` on (D15, D17): own PRs only in Open and Merged or closed, review rows dropped, and PRs whose
 * author is not known in a last "unknown" section; PRs known to be someone else's are left out.
 */
export function prSections(allRows: readonly PrListRow[], statusOf: (taskId: string) => Status | undefined, options: { mine?: boolean } = {}): PrSection[] {
  const rows = allRows.filter((r) => !r.hidden && (!options.mine || (r.kind !== "review" && r.mine !== false)));
  const sectionOf = (r: PrListRow): PrSectionId => (options.mine && r.mine === null ? "unknown" : baseSectionOf(r));
  const sorted = [...rows].sort(
    (a, b) =>
      rowRank(a, statusOf) - rowRank(b, statusOf) ||
      b.createdAt.localeCompare(a.createdAt) ||
      a.key.localeCompare(b.key) ||
      a.url.localeCompare(b.url),
  );
  return sectionOrder.flatMap((id) => {
    const list = sorted.filter((r) => sectionOf(r) === id);
    return list.length ? [{ id, rows: list }] : [];
  });
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `#n` / `!n`, then the PR's own title exactly as the host has it when known (D25); otherwise the artifact title unless it is empty, the URL or only the number; a review row uses the card title
 * without its "PR review:" lead (§2.3). The row's own number is dropped from the front only when written as a number
 * (`#42`, `!7`, `PR #42`, or on a review row `owner/repo#42`) and followed by the end, a separator or a space; a bare
 * leading number ("2024 roadmap" on #2024) is part of the title and stays. When that leaves only the number, the card
 * title (cleaned the same way) follows it.
 */
export function prRowTitle(row: PrListRow, cardTitle: string): string {
  const exact = row.prTitle.trim();
  if (exact) return `${row.number} ${exact}`;
  const own = cleanTitle(row, row.kind === "review" ? cardTitle : row.title);
  if (own !== row.number || row.kind === "review") return own;
  return cleanTitle(row, cardTitle);
}

function cleanTitle(row: PrListRow, title: string): string {
  let rest = title.trim();
  if (!rest || rest === row.url) return row.number;
  const number = `${escape(row.number)}(?!\\d)(?:\\s*[:·\\-–—]\\s*|\\s+|$)`;
  if (row.kind === "review") {
    rest = rest.replace(/^PR review:\s*/i, "");
    rest = rest.replace(new RegExp(`^[\\w.-]+/[\\w.-]+${number}`), "");
  }
  rest = rest.replace(new RegExp(`^(?:(?:PR|MR|Pull request|Merge request)\\s*)?${number}`, "i"), "").trim();
  return rest ? `${row.number} ${rest}` : row.number;
}

const stateWords: Record<Exclude<PrState, "">, string> = { draft: msg("Draft"), open: msg("Open"), merged: msg("Merged"), closed: msg("Closed") };
const stateCues: Record<Exclude<PrState, "">, { icon: "GitPullRequest" | "GitPullRequestDraft" | "GitMerge" | "GitPullRequestClosed"; tone: "running" | "muted" | "success" | "danger" }> = {
  open: { icon: "GitPullRequest", tone: "running" },
  draft: { icon: "GitPullRequestDraft", tone: "muted" },
  merged: { icon: "GitMerge", tone: "success" },
  closed: { icon: "GitPullRequestClosed", tone: "danger" },
};

/** The state icon of a row (D26): its shape, colour tone and English word (the caller translates it with `t()`); null when the state is unknown. */
export function prStateCue(state: PrState): { icon: (typeof stateCues)[Exclude<PrState, "">]["icon"]; tone: (typeof stateCues)[Exclude<PrState, "">]["tone"]; word: string } | null {
  return state ? { ...stateCues[state], word: stateWords[state] } : null;
}

/**
 * `state · author · project · owner/repo · card · lane` (§2.3, D27): the state word first (`where.state`, already translated, "" when unknown),
 * the author's login when known, the project only when several are shown, the repo when known, no card on a review row. Unknown parts are left out.
 * With several cards (D28): `state · author · owner/repo · ` then each card as `project · card · lane` (project only when given), joined by ", ",
 * in the order given (the caller passes `prRowCards` order); every card is named, a review card too.
 */
export function prRowSubtext(row: PrListRow, where: { cards: readonly { card: string; lane: string; project?: string }[]; state: string }): string {
  if (where.cards.length <= 1) {
    const one = where.cards[0] ?? { card: "", lane: "" };
    return [where.state, row.author, one.project ?? "", row.repo, row.kind === "review" ? "" : one.card, one.lane].filter(Boolean).join(" · ");
  }
  const list = where.cards.map((c) => [c.project ?? "", c.card, c.lane].filter(Boolean).join(" · ")).filter(Boolean).join(", ");
  return [where.state, row.author, row.repo, list].filter(Boolean).join(" · ");
}

/** The menu's page: the main list, the Hidden view (D14), or the Cards page of a PR on several cards and the view it came from (D28). */
export type PrMenuPage = "main" | "hidden" | { cards: string; from: "main" | "hidden" };

/**
 * The page to keep (D14, D28): a Cards page whose row is no longer listed goes back to the view it came from, and the
 * Hidden view with nothing hidden to the main list, so neither pops back when its content returns. Unchanged pages are
 * returned as they are.
 */
export function prMenuPage(page: PrMenuPage, rowKeys: ReadonlySet<string>, hidden: number): PrMenuPage {
  if (typeof page === "object") return rowKeys.has(page.cards) ? page : page.from === "hidden" && hidden > 0 ? "hidden" : "main";
  return page === "hidden" && hidden === 0 ? "main" : page;
}

/**
 * The line under "My PRs" (D17): "none" when no visible pull request is known to be the user's, "noLogin" when none of
 * them has a known author or login at all; null when the list shows something of the user's or there is nothing to show.
 */
export function mineNote(allRows: readonly PrListRow[]): "none" | "noLogin" | null {
  const rows = allRows.filter((r) => !r.hidden);
  if (!rows.length || rows.some((r) => r.kind !== "review" && r.mine === true)) return null;
  const own = rows.filter((r) => r.kind !== "review");
  return own.length && own.every((r) => r.mine === null) ? "noLogin" : "none";
}

/**
 * Whether the list read (`prs.list`) runs, and whether its arrival refreshes the overview (PR-MENU-SPEC D23): while the
 * menu is open, or while the board shows a visible PR, so the chip's yours count shows without opening the menu. Every
 * arrival refreshes the overview, because that read is what fills the daemon's "yours" index (D20).
 */
export function prListRead(input: { open: boolean; prs: number }): { enabled: boolean; refreshOnArrival: boolean } {
  const enabled = input.open || input.prs > 0;
  return { enabled, refreshOnArrival: enabled };
}
