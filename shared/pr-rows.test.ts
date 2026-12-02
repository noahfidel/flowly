import { expect, test } from "vitest";
import { boardSchema, type Artifact, type Task } from "./model";
import { prReviewOperationId } from "./pr-review";
import { boardPrs, cardPrs, githubPrKey, prIdentity, prMenuCard, prRepoOf, splitHiddenPrs } from "./pr-rows";
import { boardOverview } from "../server/board-overview";

/** The pull requests menu's rows (PR-MENU-SPEC §3.1): which PRs each card contributes. */

const at = (s: number) => new Date(Date.parse("2026-11-18T10:00:00.000Z") + s * 1000).toISOString();
let n = 0;
const task = (id: string, over: Partial<Task> = {}): Task =>
  ({
    id,
    projectId: "p",
    workspaceId: `w-${id}`,
    sourcePath: "/fixture",
    repoPaths: ["/fixture"],
    title: `Card ${id}`,
    description: "",
    status: "in_review",
    priority: "normal",
    position: 0,
    revision: 1,
    operationId: id,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    ...over,
  }) as Task;
const artifact = (taskId: string, target: string, over: Partial<Artifact> = {}): Artifact =>
  ({
    id: `a${++n}`,
    taskId,
    projectId: "p",
    role: "output",
    kind: /^https?:/.test(target) ? "url" : "file",
    target,
    title: target,
    note: "",
    createdBy: "agent",
    createdAt: at(n),
    updatedAt: at(n),
    ...over,
  }) as Artifact;
const review = (id: string, prRef: string, over: Partial<Task> = {}) => task(id, { operationId: prReviewOperationId(`agent-${id}`), prRef, title: `PR review: ${prRef}`, ...over });

test("outputs only: inputs, plans and non-PR links give no row; GitHub and GitLab numbers", () => {
  const t = task("t");
  const list = [
    artifact("t", "https://github.com/Acme/Web/pull/42"),
    artifact("t", "https://gitlab.com/g/sub/r/-/merge_requests/7"),
    artifact("t", "https://github.com/acme/web/pull/43", { role: "input" }),
    artifact("t", "./plan.md", { plan: { approvedAt: null, source: "manual", setAt: at(0) } as Artifact["plan"] }),
    artifact("t", "https://example.com/report"),
    artifact("other", "https://github.com/acme/web/pull/44"),
  ];
  const rows = cardPrs(t, list);
  expect(rows.map((r) => [r.kind, r.number, r.repo])).toEqual([
    ["pr", "!7", "g/sub/r"],
    ["pr", "#42", "Acme/Web"],
  ]);
  expect(rows[1]).toMatchObject({ artifactId: list[0].id, url: "https://github.com/Acme/Web/pull/42", title: list[0].title, createdAt: list[0].createdAt });
});

test("one row per URL per card, newest kept", () => {
  const t = task("t");
  const older = artifact("t", "https://github.com/o/r/pull/1", { title: "older" });
  const newer = artifact("t", "https://github.com/o/r/pull/1", { title: "newer" });
  expect(cardPrs(t, [older, newer]).map((r) => r.title)).toEqual(["newer"]);
});

test("a connector-linked PR reads its number and repo from the key", () => {
  const t = task("t");
  const a = artifact("t", "https://ghe.example.com/o/r/pull/9", { external: { connectionId: "c", provider: "github", key: "o/r#9", remoteId: "", itemType: "pull" } as Artifact["external"] });
  expect(cardPrs(t, [a]).map((r) => [r.number, r.repo])).toEqual([["#9", "o/r"]]);
  expect(prRepoOf(artifact("t", "https://example.com/x"))).toBe("");
});

test("a PR review card gives its prRef row, unless an output already names the same PR", () => {
  const card = review("r", "acme/web#5", { createdAt: at(-5) });
  const rows = cardPrs(card, []);
  expect(rows).toEqual([{ key: "acme/web#5", kind: "review", url: "https://github.com/acme/web/pull/5", number: "#5", repo: "acme/web", title: card.title, createdAt: card.createdAt }]);
  const same = artifact("r", "https://github.com/Acme/Web/pull/5");
  expect(cardPrs(card, [same]).map((r) => r.kind)).toEqual(["pr"]);
  const other = artifact("r", "https://github.com/acme/web/pull/6");
  expect(cardPrs(card, [other]).map((r) => `${r.kind}:${r.number}`)).toEqual(["pr:#6", "review:#5"]);
  // An ordinary card with a stray prRef is not a PR review card.
  expect(cardPrs(task("x", { prRef: "acme/web#5" }), [])).toEqual([]);
});

test("archived cards and Done/Cancelled lanes are left out; every other lane counts", () => {
  expect(prMenuCard(task("a", { archivedAt: at(1) }))).toBe(false);
  expect(prMenuCard(task("d", { status: "done" }))).toBe(false);
  expect(prMenuCard(task("c", { status: "cancelled" }))).toBe(false);
  for (const status of ["backlog", "todo", "design", "development", "test", "in_review", "committed", "integrated", "blocked"] as const)
    expect(prMenuCard(task("s", { status }))).toBe(true);
});

test("board rows keep only the chosen projects' live cards", () => {
  const tasks = [task("a"), task("b", { projectId: "q" }), task("d", { status: "done" })];
  const artifacts = [artifact("a", "https://github.com/o/r/pull/1"), artifact("b", "https://github.com/o/r/pull/2", { projectId: "q" }), artifact("d", "https://github.com/o/r/pull/3")];
  expect(boardPrs({ tasks, artifacts }, ["p"]).map((r) => `${r.cards.map((c) => `${c.taskId}:${c.projectId}`).join(",")}:${r.number}`)).toEqual(["a:p:#1"]);
  expect(boardPrs({ tasks, artifacts }, ["p", "q"]).map((r) => r.number)).toEqual(["#1", "#2"]);
});

test("githubPrKey: owner/repo#n of a github.com pull URL, else null", () => {
  expect(githubPrKey("https://github.com/Acme/Web/pull/42/files")).toBe("Acme/Web#42");
  expect(githubPrKey("https://gitlab.com/g/r/-/merge_requests/1")).toBeNull();
  expect(githubPrKey("https://ghe.example.com/o/r/pull/1")).toBeNull();
});

test("the overview's prKeys per card match the rows rule", () => {
  const project = { id: "p", title: "Project", description: "", paseoProjectId: "n", primaryPath: "/fixture", repos: ["/fixture"], revision: 1, createdAt: at(0), updatedAt: at(0), archivedAt: null };
  const tasks = [task("a"), task("d", { status: "done" }), review("r", "acme/web#5"), task("none")];
  const artifacts = [artifact("a", "https://github.com/o/r/pull/1"), artifact("a", "https://github.com/o/r/pull/1"), artifact("a", "https://gitlab.com/g/r/-/merge_requests/2"), artifact("d", "https://github.com/o/r/pull/3")];
  const board = boardSchema.parse({ version: 5, revision: 1, events: [], projects: [project], tasks, artifacts });
  const keys = Object.fromEntries(boardOverview(board).cards.map((c) => [c.taskId, c.prKeys]));
  expect(keys).toEqual({ a: ["g/r!2", "o/r#1"], d: [], r: ["acme/web#5"], none: [] });
  const rows = boardPrs(board, ["p"]);
  for (const t of tasks) expect([...keys[t.id]].sort()).toEqual(rows.filter((r) => r.cards.some((c) => c.taskId === t.id)).map((r) => r.key).sort());
});

test("a malformed card (no operationId, no description) never breaks the overview; it just counts no PRs", () => {
  const broken = { ...task("b"), operationId: undefined, description: undefined } as unknown as Task;
  expect(cardPrs(broken, [])).toEqual([]);
  const project = { id: "p", title: "Project", description: "", paseoProjectId: "n", primaryPath: "/fixture", repos: ["/fixture"], revision: 1, createdAt: at(0), updatedAt: at(0), archivedAt: null };
  const board = boardSchema.parse({ version: 5, revision: 1, events: [], projects: [project], tasks: [task("a")], artifacts: [artifact("a", "https://github.com/o/r/pull/1")] });
  const view = boardOverview({ ...board, tasks: [...board.tasks, broken] });
  expect(view.cards.map((c) => [c.taskId, c.prKeys])).toEqual([["a", ["o/r#1"]], ["b", []]]);
});

test("a hidden PR leaves the visible keys on every card that has it (D28); a new PR on the card still shows", () => {
  const project = { id: "p", title: "Project", description: "", paseoProjectId: "n", primaryPath: "/fixture", repos: ["/fixture"], revision: 1, createdAt: at(0), updatedAt: at(0), archivedAt: null };
  const tasks = [task("a"), task("b"), review("r", "acme/web#5")];
  const one = "https://github.com/o/r/pull/1";
  const artifacts = [artifact("a", one), artifact("a", "https://github.com/o/r/pull/2"), artifact("b", `${one}/files`)];
  const hiddenPrs = [
    { taskId: "a", url: one, hiddenAt: at(0) },
    { taskId: "r", url: "https://github.com/acme/web/pull/5", hiddenAt: at(0) },
  ];
  const board = boardSchema.parse({ version: 5, revision: 1, events: [], projects: [project], tasks, artifacts, hiddenPrs });
  const facts = Object.fromEntries(boardOverview(board).cards.map((c) => [c.taskId, [c.prKeys, c.prHiddenKeys]]));
  expect(facts).toEqual({ a: [["o/r#2"], ["o/r#1"]], b: [[], ["o/r#1"]], r: [[], ["acme/web#5"]] });
  const rows = boardPrs(board, ["p"]);
  expect(rows.filter((r) => r.hidden).map((r) => r.key)).toEqual(["o/r#1", "acme/web#5"]);
  const { visible, hidden } = splitHiddenPrs(rows);
  expect(visible.map((r) => r.key)).toEqual(["o/r#2"]);
  expect(hidden).toHaveLength(2);
  // A new PR on a card with a hidden one shows.
  const more = boardSchema.parse({ ...board, artifacts: [...artifacts, artifact("a", "https://github.com/o/r/pull/9")] });
  expect(boardOverview(more).cards.find((c) => c.taskId === "a")).toMatchObject({ prKeys: ["o/r#9", "o/r#2"], prHiddenKeys: ["o/r#1"] });
});

/** D28: one row per PR identity (repo + number), whatever URL form or card names it. */
test("one card: every URL form of one PR, and a connector ref beside a plain URL, give one row (newest link kept)", () => {
  const forms = [
    "https://github.com/Acme/Web/pull/5",
    "https://github.com/Acme/Web/pull/5/",
    "https://github.com/Acme/Web/pull/5/files",
    "https://github.com/Acme/Web/pull/5/commits",
    "http://github.com/Acme/Web/pull/5",
    "https://www.github.com/Acme/Web/pull/5",
    "https://github.com/acme/web/pull/5",
    "https://github.com/Acme/Web/pull/5?diff=split",
    "https://github.com/Acme/Web/pull/5#discussion_r1",
  ];
  for (const form of forms) {
    const rows = cardPrs(task("t"), [artifact("t", "https://github.com/Acme/Web/pull/5"), artifact("t", form, { title: "newest" })]);
    expect(rows.map((r) => [r.key, r.number, r.title, r.url])).toEqual([["acme/web#5", "#5", "newest", form]]);
  }
  const plain = artifact("t", "https://github.com/acme/web/pull/5/files");
  const ref = artifact("t", "https://github.com/Acme/Web/pull/5", { title: "via connector", external: { connectionId: "c", provider: "github", key: "Acme/Web#5", remoteId: "1", itemType: "pull" } as Artifact["external"] });
  expect(cardPrs(task("t"), [plain, ref]).map((r) => [r.key, r.title])).toEqual([["acme/web#5", "via connector"]]);
  // Two links of one self-hosted PR (its connector ref) are one row.
  const ghe = (target: string) => artifact("t", target, { external: { connectionId: "c", provider: "github", key: "o/r#9", remoteId: "", itemType: "pull" } as Artifact["external"] });
  expect(cardPrs(task("t"), [ghe("https://ghe.example.com/o/r/pull/9"), ghe("https://GHE.example.com/o/r/pull/9/files")]).map((r) => r.key)).toEqual(["ghe.example.com/o/r#9"]);
});

test("a self-hosted PR is not the github.com or gitlab.com PR with the same repo and number", () => {
  const ghe = artifact("t", "https://ghe.example.com/o/r/pull/9", { external: { connectionId: "c", provider: "github", key: "o/r#9", remoteId: "", itemType: "pull" } as Artifact["external"] });
  expect(cardPrs(task("t"), [artifact("t", "https://github.com/o/r/pull/9"), ghe]).map((r) => r.key).sort()).toEqual(["ghe.example.com/o/r#9", "o/r#9"]);
  const lab = artifact("t", "https://gitlab.example.com/g/r/-/merge_requests/3", { external: { connectionId: "l", provider: "gitlab", key: "g/r!3", remoteId: "", itemType: "merge_request" } as Artifact["external"] });
  expect(cardPrs(task("t"), [artifact("t", "https://gitlab.com/g/r/-/merge_requests/3"), lab]).map((r) => r.key).sort()).toEqual(["g/r!3", "gitlab.example.com/g/r!3"]);
  // A connector ref of a github.com PR keeps the plain key, so it still matches the plain URL.
  const cloud = artifact("t", "https://github.com/o/r/pull/9", { external: { connectionId: "c", provider: "github", key: "o/r#9", remoteId: "", itemType: "pull" } as Artifact["external"] });
  expect(prIdentity(cloud)).toBe("o/r#9");
});

test("leading zeros in the number name the same PR", () => {
  expect(cardPrs(task("t"), [artifact("t", "https://github.com/o/r/pull/07"), artifact("t", "https://github.com/o/r/pull/7")]).map((r) => r.key)).toEqual(["o/r#7"]);
  expect(prIdentity(artifact("t", "https://gitlab.com/g/r/-/merge_requests/007"))).toBe("g/r!7");
});

test("GitLab URL forms of one merge request give one row; a fork's PR and another number stay separate", () => {
  const gl = cardPrs(task("t"), [artifact("t", "https://gitlab.com/g/sub/r/-/merge_requests/7"), artifact("t", "https://gitlab.com/G/Sub/R/-/merge_requests/7/diffs")]);
  expect(gl.map((r) => r.key)).toEqual(["g/sub/r!7"]);
  const rows = cardPrs(task("t"), [artifact("t", "https://github.com/acme/web/pull/5"), artifact("t", "https://github.com/fork/web/pull/5"), artifact("t", "https://github.com/acme/web/pull/6")]);
  expect(rows.map((r) => r.key).sort()).toEqual(["acme/web#5", "acme/web#6", "fork/web#5"]);
  expect(prIdentity(artifact("t", "https://example.com/x"))).toBeNull();
});

test("the same PR on two cards, and on cards of two projects, is one row listing every card", () => {
  const tasks = [task("a", { status: "development" }), task("b", { status: "in_review" }), task("c", { projectId: "q", status: "todo" }), task("d", { status: "done" })];
  const artifacts = [
    artifact("a", "https://github.com/o/r/pull/1", { title: "older" }),
    artifact("b", "https://github.com/o/r/pull/1/", { title: "newer" }),
    artifact("c", "http://www.github.com/O/R/pull/1", { projectId: "q", title: "other project" }),
    artifact("d", "https://github.com/o/r/pull/1"),
  ];
  const one = boardPrs({ tasks, artifacts }, ["p"]);
  expect(one).toHaveLength(1);
  expect(one[0]).toMatchObject({ key: "o/r#1", title: "newer", url: "https://github.com/o/r/pull/1/", artifactId: artifacts[1].id, createdAt: artifacts[1].createdAt });
  expect(one[0].cards.map((c) => `${c.taskId}:${c.projectId}`)).toEqual(["a:p", "b:p"]);
  const both = boardPrs({ tasks, artifacts }, ["p", "q"]);
  expect(both).toHaveLength(1);
  expect(both[0].cards.map((c) => `${c.taskId}:${c.projectId}`)).toEqual(["a:p", "b:p", "c:q"]);
  expect(both[0].createdAt).toBe(artifacts[2].createdAt);
});

test("an output link wins over another card's review link of the same PR; kind is pr", () => {
  const rows = boardPrs({ tasks: [review("r", "acme/web#5"), task("a")], artifacts: [artifact("a", "https://github.com/acme/web/pull/5", { title: "Ship it" })] }, ["p"]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "pr", title: "Ship it" });
  expect(rows[0].cards.map((c) => `${c.taskId}:${c.kind}`)).toEqual(["r:review", "a:pr"]);
});

test("a PR hidden on one card is hidden on every card, in any URL form or connector ref", () => {
  const tasks = [task("a"), task("b"), task("c")];
  const ghe = artifact("c", "https://ghe.example.com/o/r/pull/9", { external: { connectionId: "c", provider: "github", key: "o/r#9", remoteId: "", itemType: "pull" } as Artifact["external"] });
  const gheB = artifact("b", "https://ghe.example.com/o/r/pull/9/files", { external: { connectionId: "c", provider: "github", key: "o/r#9", remoteId: "", itemType: "pull" } as Artifact["external"] });
  const artifacts = [artifact("a", "https://github.com/o/r/pull/1"), artifact("b", "https://github.com/O/R/pull/1/commits"), ghe, gheB, artifact("a", "https://github.com/o/r/pull/9")];
  const rows = boardPrs({ tasks, artifacts, hiddenPrs: [{ taskId: "a", url: "https://github.com/o/r/pull/1" }, { taskId: "c", url: ghe.target }] }, ["p"]);
  // The github.com o/r#9 is another PR than the self-hosted one, so it stays shown.
  expect(rows.map((r) => `${r.key}:${r.hidden}`).sort()).toEqual(["ghe.example.com/o/r#9:true", "o/r#1:true", "o/r#9:false"]);
});

test("a PR hidden on a card outside the listed projects is hidden in the list too, as in the chip's count", () => {
  const ref = (taskId: string, target: string, projectId = "p") => artifact(taskId, target, { projectId, external: { connectionId: "c", provider: "github", key: "o/r#9", remoteId: "", itemType: "pull" } as Artifact["external"] });
  const tasks = [task("a"), task("b", { projectId: "q" })];
  const a = ref("a", "https://ghe.example.com/o/r/pull/9");
  const board = { tasks, artifacts: [a, ref("b", "https://ghe.example.com/o/r/pull/9/files", "q")], hiddenPrs: [{ taskId: "a", url: a.target }] };
  expect(boardPrs(board, ["q"]).map((r) => `${r.key}:${r.hidden}`)).toEqual(["ghe.example.com/o/r#9:true"]);
});

test("a board without hiddenPrs reads as none hidden", () => {
  const project = { id: "p", title: "Project", description: "", paseoProjectId: "n", primaryPath: "/fixture", repos: ["/fixture"], revision: 1, createdAt: at(0), updatedAt: at(0), archivedAt: null };
  const board = boardSchema.parse({ version: 5, revision: 1, events: [], projects: [project], tasks: [task("a")], artifacts: [artifact("a", "https://github.com/o/r/pull/1")] });
  expect(board.hiddenPrs).toEqual([]);
  expect(boardPrs(board, ["p"]).map((r) => r.hidden)).toEqual([false]);
});
