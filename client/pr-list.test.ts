import { expect, test } from "vitest";
import type { Status } from "../shared/model";
import { hiddenPrRows, mineNote, prChipText, prCount, prListRead, prMenuPage, prRowCards, prRowTitle, prRowSubtext, prSections, prStateCue, type PrListRow } from "./pr-list";

/** The pull requests menu (PR-MENU-SPEC §1 D5, §2.3): sections, their order and each row's text. */

const at = (s: number) => new Date(Date.parse("2026-11-18T10:00:00.000Z") + s * 1000).toISOString();
const row = (taskId: string, number: string, s: number, over: Partial<PrListRow> = {}): PrListRow => ({
  key: `o/r${number}`,
  cards: [{ taskId, projectId: "p" }],
  artifactId: `a-${taskId}-${number}`,
  kind: "pr",
  url: `https://github.com/o/r/pull/${number.slice(1)}`,
  number,
  repo: "o/r",
  title: "",
  prTitle: "",
  createdAt: at(s),
  state: "open",
  hidden: false,
  mine: null,
  author: "",
  ...over,
});
const lanes: Record<string, Status> = { dev: "development", review: "in_review", done: "integrated", todo: "todo", blocked: "blocked", design: "design" };
const statusOf = (id: string) => lanes[id];
const ids = (sections: ReturnType<typeof prSections>) => sections.map((s) => `${s.id}: ${s.rows.map((r) => `${r.cards[0].taskId}${r.number}`).join(" ")}`);

test("three sections, each only when it has rows; unknown state and drafts are Open", () => {
  expect(prSections([], statusOf)).toEqual([]);
  const rows = [
    row("dev", "#1", 1, { state: "" }),
    row("dev", "#2", 2, { state: "draft" }),
    row("review", "#3", 3, { state: "merged" }),
    row("review", "#4", 4, { state: "closed" }),
    row("todo", "#5", 5, { kind: "review", artifactId: undefined }),
  ];
  expect(ids(prSections(rows, statusOf))).toEqual(["open: dev#2 dev#1", "reviewing: todo#5", "closed: review#4 review#3"]);
  expect(ids(prSections([rows[0]], statusOf))).toEqual(["open: dev#1"]);
});

test("within a section: lane furthest along first, then newest PR first", () => {
  const rows = [
    row("todo", "#1", 9),
    row("blocked", "#2", 8),
    row("design", "#3", 7),
    row("dev", "#4", 1),
    row("dev", "#5", 2),
    row("review", "#6", 3),
    row("done", "#7", 0),
    row("gone", "#8", 10),
  ];
  expect(ids(prSections(rows, statusOf))).toEqual(["open: done#7 review#6 dev#5 dev#4 design#3 blocked#2 todo#1 gone#8"]);
});

test("row title: the number, then the artifact title unless it only repeats the number", () => {
  expect(prRowTitle(row("t", "#42", 0, { title: "Fix the menu" }), "Card")).toBe("#42 Fix the menu");
  expect(prRowTitle(row("t", "#42", 0, { title: "#42" }), "Card")).toBe("#42 Card");
  expect(prRowTitle(row("t", "#42", 0, { title: "PR #42" }), "Card")).toBe("#42 Card");
  expect(prRowTitle(row("t", "#42", 0, { title: "#42: Fix the menu" }), "Card")).toBe("#42 Fix the menu");
  expect(prRowTitle(row("t", "!7", 0, { title: "https://gitlab.com/g/r/-/merge_requests/7" , url: "https://gitlab.com/g/r/-/merge_requests/7" }), "Card")).toBe("!7 Card");
  expect(prRowTitle(row("t", "#42", 0, { title: "" }), "Card")).toBe("#42 Card");
  // A PR review card's row uses the card title.
  expect(prRowTitle(row("t", "#5", 0, { kind: "review", title: "PR review: o/r#5" }), "Review the API change")).toBe("#5 Review the API change");
});

test("row subtext: state, author, project (when several), repo, card, lane; unknown parts are left out; review rows omit the card", () => {
  const where = (card: string, lane: string, state: string, project?: string) => ({ cards: [{ card, lane, ...(project ? { project } : {}) }], state });
  expect(prRowSubtext(row("t", "#1", 0, { author: "ada" }), where("Card A", "In review", "Open"))).toBe("Open · ada · o/r · Card A · In review");
  expect(prRowSubtext(row("t", "#1", 0), where("Card A", "In review", ""))).toBe("o/r · Card A · In review");
  expect(prRowSubtext(row("t", "#1", 0, { author: "ada", repo: "" }), where("Card A", "In review", "Open", "Web"))).toBe("Open · ada · Web · Card A · In review");
  expect(prRowSubtext(row("t", "#1", 0, { kind: "review", author: "ada" }), where("Card A", "Todo", "Draft"))).toBe("Draft · ada · o/r · Todo");
});

/** D28: a PR on several cards is one row; the subtext lists every card, furthest lane first. */
test("row subtext with several cards: state, author, repo, then each card with its lane (project first when several are shown)", () => {
  const r = row("a", "#1", 0, { author: "ada", cards: [{ taskId: "a", projectId: "p" }, { taskId: "b", projectId: "q" }] });
  const cards = [
    { card: "Card A", lane: "In review" },
    { card: "Card B", lane: "Development" },
  ];
  expect(prRowSubtext(r, { cards, state: "Open" })).toBe("Open · ada · o/r · Card A · In review, Card B · Development");
  expect(prRowSubtext(r, { cards: cards.map((c, i) => ({ ...c, project: i ? "Api" : "Web" })), state: "" })).toBe("ada · o/r · Web · Card A · In review, Api · Card B · Development");
  // A review card among several still names its card.
  expect(prRowSubtext({ ...r, kind: "review", author: "" }, { cards, state: "Open" })).toBe("Open · o/r · Card A · In review, Card B · Development");
});

test("a row's cards in lane order, furthest along first; board order breaks ties; gone cards last", () => {
  const r = row("todo", "#1", 0, { cards: ["todo", "gone", "dev", "review", "dev2"].map((taskId) => ({ taskId, projectId: "p" })) });
  const status = (id: string) => (id === "dev2" ? "development" : statusOf(id));
  expect(prRowCards(r, status).map((c) => c.taskId)).toEqual(["review", "dev", "dev2", "todo", "gone"]);
});

test("sections rank a row with several cards by its furthest-along card", () => {
  const shared = row("todo", "#1", 1, { cards: [{ taskId: "todo", projectId: "p" }, { taskId: "done", projectId: "p" }] });
  const rows = [row("review", "#2", 9), shared, row("dev", "#3", 5)];
  expect(prSections(rows, statusOf).map((s) => s.rows.map((r) => r.number))).toEqual([["#1", "#2", "#3"]]);
});

test("the chip's count is the distinct PRs over the live cards of the shown projects", () => {
  const tasks = [
    { id: "a", projectId: "p", archivedAt: null },
    { id: "b", projectId: "q", archivedAt: null },
    { id: "c", projectId: "p", archivedAt: at(1) },
    { id: "d", projectId: "p", archivedAt: null },
  ];
  const facts = new Map<string, { prKeys?: string[]; prHiddenKeys?: string[]; prMineKeys?: string[] }>([
    ["a", { prKeys: ["o/r#1", "o/r#2"], prHiddenKeys: ["o/r#3"], prMineKeys: ["o/r#1"] }],
    ["b", { prKeys: ["o/r#4", "o/r#5", "o/r#6", "o/r#7", "o/r#8"], prHiddenKeys: [] }],
    ["c", { prKeys: ["o/r#9"] }],
  ]);
  expect(prCount([{ id: "p" }], tasks, facts)).toEqual({ shown: 2, hidden: 1, mine: 1 });
  expect(prCount([{ id: "p" }, { id: "q" }], tasks, facts)).toEqual({ shown: 7, hidden: 1, mine: 1 });
  expect(prCount([], tasks, facts)).toEqual({ shown: 0, hidden: 0, mine: 0 });
});

/** D28: the chip counts each PR once, however many cards (or projects) reference it. */
test("the chip counts a PR shared by two cards once, visible, hidden and yours alike", () => {
  const tasks = [
    { id: "a", projectId: "p", archivedAt: null },
    { id: "b", projectId: "q", archivedAt: null },
  ];
  const facts = new Map([
    ["a", { prKeys: ["o/r#1"], prHiddenKeys: ["o/r#2"], prMineKeys: ["o/r#1"] }],
    ["b", { prKeys: ["o/r#1"], prHiddenKeys: ["o/r#2"], prMineKeys: ["o/r#1"] }],
  ]);
  expect(prCount([{ id: "p" }, { id: "q" }], tasks, facts)).toEqual({ shown: 1, hidden: 1, mine: 1 });
});

test("row title never repeats the PR, and never drops a bare leading number that is part of the title", () => {
  expect(prRowTitle(row("t", "#42", 0, { kind: "review" }), "PR review: a/b#42")).toBe("#42");
  expect(prRowTitle(row("t", "#42", 0, { kind: "review" }), "PR review: a/b#42 tighten auth")).toBe("#42 tighten auth");
  expect(prRowTitle(row("t", "#42", 0, { kind: "review" }), "PR review: #42")).toBe("#42");
  expect(prRowTitle(row("t", "#2024", 0, { title: "2024 roadmap" }), "Card")).toBe("#2024 2024 roadmap");
  expect(prRowTitle(row("t", "#2024", 0, { title: "#2024 — roadmap" }), "Card")).toBe("#2024 roadmap");
  expect(prRowTitle(row("t", "#42", 0, { title: "#420 other" }), "Card")).toBe("#42 #420 other");
  expect(prRowTitle(row("t", "!7", 0, { title: "!7 - Fix" }), "Card")).toBe("!7 Fix");
});

test("hidden PRs leave the sections; the hidden view lists them, newest first", () => {
  const rows = [row("dev", "#1", 1), row("dev", "#2", 2, { hidden: true }), row("review", "#3", 3, { hidden: true, state: "merged" }), row("todo", "#4", 4, { kind: "review", hidden: true })];
  expect(ids(prSections(rows, statusOf))).toEqual(["open: dev#1"]);
  expect(hiddenPrRows(rows).map((r) => `${r.cards[0].taskId}${r.number}`)).toEqual(["todo#4", "review#3", "dev#2"]);
  expect(hiddenPrRows([rows[0]])).toEqual([]);
  // A PR hidden by identity is one hidden row, gone from every section, whatever cards it is on.
  const shared = row("dev", "#5", 5, { hidden: true, cards: [{ taskId: "dev", projectId: "p" }, { taskId: "review", projectId: "p" }] });
  expect(ids(prSections([shared, rows[0]], statusOf))).toEqual(["open: dev#1"]);
  expect(hiddenPrRows([shared])).toHaveLength(1);
});

test("My PRs on: only own PRs in Open and Merged or closed, review rows dropped, unknown author in its own last section", () => {
  const rows = [
    row("dev", "#1", 1, { mine: true }),
    row("dev", "#2", 2, { mine: false }),
    row("dev", "#3", 3, { mine: null }),
    row("review", "#4", 4, { mine: true, state: "merged" }),
    row("done", "#5", 5, { mine: null, state: "closed" }),
    row("todo", "#6", 6, { kind: "review", artifactId: undefined, mine: true }),
    row("dev", "#7", 7, { mine: true, hidden: true }),
  ];
  expect(ids(prSections(rows, statusOf, { mine: true }))).toEqual(["open: dev#1", "closed: review#4", "unknown: done#5 dev#3"]);
  expect(ids(prSections(rows, statusOf, { mine: false }))).toEqual(ids(prSections(rows, statusOf)));
  expect(ids(prSections(rows, statusOf))).toEqual(["open: dev#3 dev#2 dev#1", "reviewing: todo#6", "closed: done#5 review#4"]);
});

test("My PRs note: none known to be yours, or no login known at all", () => {
  const mineRow = row("dev", "#1", 1, { mine: true });
  const other = row("dev", "#2", 2, { mine: false });
  const unknown = row("dev", "#3", 3, { mine: null });
  const review = row("todo", "#4", 4, { kind: "review", artifactId: undefined, mine: false });
  expect(mineNote([mineRow, other])).toBeNull();
  expect(mineNote([other])).toBe("none");
  expect(mineNote([other, unknown])).toBe("none");
  expect(mineNote([unknown, review])).toBe("noLogin");
  expect(mineNote([review])).toBe("none");
  expect(mineNote([unknown, row("dev", "#5", 5, { mine: true, hidden: true })])).toBe("noLogin");
  expect(mineNote([])).toBeNull();
});

test("the chip shows the yours count after a person icon only when it is above 0 (D20–D22)", () => {
  expect(prChipText(8, 3)).toEqual({ text: "8 PRs", mine: "3 yours", label: "Show 8 pull requests, 3 yours", tooltip: "Show 8 pull requests, 3 yours" });
  expect(prChipText(1, 1)).toEqual({ text: "1 PR", mine: "1 yours", label: "Show 1 pull request, 1 yours", tooltip: "Show 1 pull request, 1 yours" });
  expect(prChipText(8, 0)).toEqual({ text: "8 PRs", mine: null, label: "Show 8 pull requests", tooltip: null });
  expect(prChipText(1, 0)).toEqual({ text: "1 PR", mine: null, label: "Show 1 pull request", tooltip: null });
});

/** D23: the board reads the list on load when it shows a visible PR, so the chip's yours part needs no menu open. */
test("prListRead reads while closed only when the board shows a visible PR", () => {
  expect(prListRead({ open: false, prs: 3 })).toEqual({ enabled: true, refreshOnArrival: true });
  expect(prListRead({ open: false, prs: 0 })).toEqual({ enabled: false, refreshOnArrival: false });
  expect(prListRead({ open: true, prs: 0 })).toEqual({ enabled: true, refreshOnArrival: true });
});

test("row title: the PR's own title is shown verbatim after the number (D25)", () => {
  expect(prRowTitle(row("t", "#42", 0, { prTitle: "  Fix the menu " , title: "PR #42" }), "Card")).toBe("#42 Fix the menu");
  expect(prRowTitle(row("t", "#42", 0, { prTitle: "#42 fix the menu" }), "Card")).toBe("#42 #42 fix the menu");
  expect(prRowTitle(row("t", "#2024", 0, { prTitle: "2024 roadmap" }), "Card")).toBe("#2024 2024 roadmap");
  expect(prRowTitle(row("t", "#5", 0, { kind: "review", prTitle: "Add the API" }), "Review the API change")).toBe("#5 Add the API");
  expect(prRowTitle(row("t", "#5", 0, { kind: "review" }), "PR review: o/r#5 Review the API change")).toBe("#5 Review the API change");
});

test("row title: with no PR title the artifact title, then the card title when that leaves only the number", () => {
  expect(prRowTitle(row("t", "#42", 0, { title: "Fix the menu" }), "Card")).toBe("#42 Fix the menu");
  expect(prRowTitle(row("t", "#42", 0, { title: "" }), "Card title")).toBe("#42 Card title");
  expect(prRowTitle(row("t", "#42", 0, { title: "https://github.com/o/r/pull/42" }), "Card title")).toBe("#42 Card title");
  expect(prRowTitle(row("t", "#42", 0, { title: "PR #42" }), "Card title")).toBe("#42 Card title");
  expect(prRowTitle(row("t", "#42", 0, { title: "PR #42" }), "")).toBe("#42");
});

test("state cue: a distinct icon, tone and word per state; none when unknown (D26)", () => {
  expect(prStateCue("open")).toEqual({ icon: "GitPullRequest", tone: "running", word: "Open" });
  expect(prStateCue("draft")).toEqual({ icon: "GitPullRequestDraft", tone: "muted", word: "Draft" });
  expect(prStateCue("merged")).toEqual({ icon: "GitMerge", tone: "success", word: "Merged" });
  expect(prStateCue("closed")).toEqual({ icon: "GitPullRequestClosed", tone: "danger", word: "Closed" });
  expect(prStateCue("")).toBeNull();
});

/** D14, D28: a page whose content is gone goes back, so it never pops up again when the content returns. */
test("menu page: a Cards page whose row is gone returns to the view it came from; an empty Hidden view to the main one", () => {
  const rows = (...keys: string[]) => new Set(keys);
  const cards = { cards: "o/r#1", from: "hidden" as const };
  expect(prMenuPage(cards, rows("o/r#1"), 2)).toBe(cards);
  expect(prMenuPage(cards, rows("o/r#2"), 2)).toBe("hidden");
  expect(prMenuPage(cards, rows(), 0)).toBe("main");
  expect(prMenuPage({ cards: "o/r#1", from: "main" }, rows(), 3)).toBe("main");
  expect(prMenuPage("hidden", rows(), 0)).toBe("main");
  expect(prMenuPage("hidden", rows(), 1)).toBe("hidden");
  expect(prMenuPage("main", rows(), 0)).toBe("main");
});
