import type { Artifact, Task } from "./model";
import { prReviewCardUrl } from "./pr-review";

/**
 * Pull request recognition (DRAWER-SPEC "Quick links") and the pull requests menu's rows (PR-MENU-SPEC §3.1).
 * Pure and shared: the Quick links chips, the board overview's per-card count and `prs.list` use the same rules.
 */

export type PrState = "draft" | "open" | "merged" | "closed" | "";

// Plain links: github.com and gitlab.com only; self-hosted PRs are recognized through their connector ref.
const githubPull = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/pull\/(\d{1,9})(?:[/?#]|$)/i;
const gitlabMerge = /^https?:\/\/(?:www\.)?gitlab\.com\/(.+?)\/-\/merge_requests\/(\d{1,9})(?:[/?#]|$)/i;
const isPullRef = (ext: Artifact["external"]) => !!ext && (ext.itemType === "pull" || ext.itemType === "merge_request");

/** "#42" for a GitHub pull request, "!7" for a GitLab merge request; null for anything else. */
export function prNumberOf(artifact: Pick<Artifact, "kind" | "target" | "external">): string | null {
  const ext = artifact.external;
  if (ext && isPullRef(ext)) {
    const m = /([#!])(\d+)$/.exec(ext.key);
    if (m) return `${ext.itemType === "merge_request" ? "!" : "#"}${m[2]}`;
  }
  if (artifact.kind !== "url") return null;
  const pull = githubPull.exec(artifact.target);
  if (pull) return `#${pull[3]}`;
  const merge = gitlabMerge.exec(artifact.target);
  return merge ? `!${merge[2]}` : null;
}

/** The connector's status word (GitHub/GitLab summaries: Draft, Open, Merged, Closed) as a chip state. */
export function prStateOf(status: string | undefined): PrState {
  switch (status) {
    case "Draft":
      return "draft";
    case "Open":
      return "open";
    case "Merged":
      return "merged";
    case "Closed":
      return "closed";
    default:
      return "";
  }
}

/** `owner/repo` (GitHub) or the project path (GitLab) of a PR artifact, from its connector key or its URL; "" when unknown. */
export function prRepoOf(artifact: Pick<Artifact, "kind" | "target" | "external">): string {
  const ext = artifact.external;
  if (ext && isPullRef(ext)) {
    const m = /^(.+)[#!]\d+$/.exec(ext.key.trim());
    if (m) return m[1];
  }
  if (artifact.kind !== "url") return "";
  const pull = githubPull.exec(artifact.target.trim());
  if (pull) return `${pull[1]}/${pull[2]}`;
  const merge = gitlabMerge.exec(artifact.target.trim());
  return merge ? merge[1] : "";
}

/** `owner/repo#n` (original case) of a github.com pull request URL, the key a GitHub connection reads it by; else null. */
export function githubPrKey(url: string): string | null {
  const m = githubPull.exec(url.trim());
  return m ? `${m[1]}/${m[2]}#${Number(m[3])}` : null;
}

const cloudHosts = new Set(["github.com", "gitlab.com"]);

/**
 * The host part of a connector ref's identity: "" for a github.com or gitlab.com PR (plain links of it agree), else the
 * link's host (`ghe.corp`), else the connection when the link has no host, so a self-hosted PR never merges with the
 * cloud PR of the same repo and number.
 */
function refHost(artifact: Pick<Artifact, "target" | "external">): string {
  try {
    const host = new URL(artifact.target.trim()).host.toLowerCase().replace(/^www\./, "");
    return cloudHosts.has(host) ? "" : `${host}/`;
  } catch {
    return `conn:${artifact.external?.connectionId ?? ""}/`;
  }
}

/**
 * A PR's identity (PR-MENU-SPEC D28): `repo<sep>n` in lower case with the number as a plain integer (`owner/repo#5`,
 * `group/project!7`), so every URL form of one PR (trailing slash, `/files`, `/commits`, `http`, `www.`, case, query,
 * fragment or leading zeros) and a connector ref of it agree. A PR on a self-hosted host (a connector ref) is prefixed
 * with that host (`ghe.corp/owner/repo#5`). A fork's `/<fork>/<repo>/pull/n` is a different PR. Null when the artifact
 * names no PR with a readable repo.
 */
export function prIdentity(artifact: Pick<Artifact, "kind" | "target" | "external">): string | null {
  const number = prNumberOf(artifact);
  const repo = prRepoOf(artifact);
  if (!number || !repo) return null;
  const host = artifact.external && isPullRef(artifact.external) && /[#!]\d+$/.test(artifact.external.key) ? refHost(artifact) : "";
  return `${host}${repo}${number[0]}${Number(number.slice(1))}`.toLowerCase();
}

/** The fallback key of a link whose PR identity cannot be read: its trimmed URL in lower case. */
export const prUrlKey = (url: string) => `url:${url.trim().toLowerCase()}`;

/** The identity of a PR named by a plain URL (a hidden entry, a hide request), else its URL key. */
export const prUrlIdentity = (url: string) => prIdentity({ kind: "url", target: url.trim(), external: undefined }) ?? prUrlKey(url);

/** Whether a card's PRs are listed (PR-MENU-SPEC D2): live, and not in Done or Cancelled. */
export const prMenuCard = (task: Pick<Task, "archivedAt" | "status">) => !task.archivedAt && task.status !== "done" && task.status !== "cancelled";

/** One PR a card contributes: an output artifact (`pr`), or a PR review card's own PR (`review`). */
export type CardPr = {
  /** The PR's identity (`prIdentity`, else `prUrlKey`): one row per key. */
  key: string;
  kind: "pr" | "review";
  artifactId?: string;
  url: string;
  number: string;
  repo: string;
  title: string;
  createdAt: string;
};

/**
 * The card's PRs (§3.1), newest first: every output artifact (not a plan) that names a PR, one per PR identity (D28; the
 * newest artifact kept), then, for a PR review card, its own PR unless an output already names it. `artifacts` may hold other cards' artifacts too.
 * The D2 card rule is the caller's (`prMenuCard`).
 */
export function cardPrs(task: Pick<Task, "id" | "title" | "description" | "prRef" | "operationId" | "createdAt">, artifacts: readonly Artifact[]): CardPr[] {
  const outputs = artifacts
    .filter((a) => a.taskId === task.id && a.role === "output" && !a.plan)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const rows: CardPr[] = [];
  const keys = new Set<string>();
  for (const a of outputs) {
    const number = prNumberOf(a);
    if (!number) continue;
    const url = a.target.trim();
    const key = prIdentity(a) ?? prUrlKey(url);
    if (keys.has(key)) continue;
    keys.add(key);
    rows.push({ key, kind: "pr", artifactId: a.id, url, number, repo: prRepoOf(a), title: a.title, createdAt: a.createdAt });
  }
  const reviewUrl = prReviewCardUrl(task);
  if (reviewUrl) {
    const asArtifact = { kind: "url" as const, target: reviewUrl, external: undefined };
    const key = prIdentity(asArtifact) ?? prUrlKey(reviewUrl);
    const number = prNumberOf(asArtifact);
    if (number && !keys.has(key)) rows.push({ key, kind: "review", url: reviewUrl, number, repo: prRepoOf(asArtifact), title: task.title, createdAt: task.createdAt });
  }
  return rows;
}

/** One card that references a board row's PR, with its own link to it. */
export type PrCardRef = { taskId: string; projectId: string; kind: "pr" | "review"; url: string; artifactId?: string };

/** One row per PR identity across the chosen projects (D28); `cards` holds every card that references it, in board card order. */
export type BoardPr = CardPr & { cards: PrCardRef[]; hidden: boolean };

/**
 * What the stored hidden entries hide (PR-MENU-SPEC D11, D28): the identity of each entry's URL and its URL key, so a
 * connector-linked PR whose URL no plain rule reads is still matched by its own link.
 */
export function hiddenPrSet(entries: readonly { url: string }[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const e of entries ?? []) {
    out.add(prUrlIdentity(e.url));
    out.add(prUrlKey(e.url));
  }
  return out;
}

/** Whether one card's PR link is hidden: its identity or its own URL is in the hidden set. */
export const prIsHidden = (hidden: ReadonlySet<string>, row: { key: string; url: string }) => hidden.has(row.key) || hidden.has(prUrlKey(row.url));

/** Splits rows into the ones the menu shows and the hidden ones, order kept. */
export function splitHiddenPrs<T extends { hidden: boolean }>(rows: readonly T[]): { visible: T[]; hidden: T[] } {
  return { visible: rows.filter((r) => !r.hidden), hidden: rows.filter((r) => r.hidden) };
}

/** The menu cards' PR links of the given projects (or every project), each with its card, in board card order. */
export function cardPrLinks(
  board: { tasks: readonly Task[]; artifacts: readonly Artifact[] },
  projectIds?: Iterable<string>,
): { task: Task; row: CardPr }[] {
  const ids = projectIds ? new Set(projectIds) : null;
  const byTask = new Map<string, Artifact[]>();
  for (const a of board.artifacts) {
    const list = byTask.get(a.taskId);
    if (list) list.push(a);
    else byTask.set(a.taskId, [a]);
  }
  return board.tasks.flatMap((task) => ((!ids || ids.has(task.projectId)) && prMenuCard(task) ? cardPrs(task, byTask.get(task.id) ?? []).map((row) => ({ task, row })) : []));
}

/** The identities of the hidden PRs among `links`: a PR is hidden on every card once any card's link to it is (D28). */
export function hiddenPrIdentities(links: readonly { row: { key: string; url: string } }[], hiddenPrs: readonly { url: string }[] | undefined): Set<string> {
  const set = hiddenPrSet(hiddenPrs);
  const out = new Set<string>();
  if (!set.size) return out;
  for (const { row } of links) if (prIsHidden(set, row)) out.add(row.key);
  return out;
}

/**
 * One row per PR of the D2 cards in the given projects (D28), in the board card order of its first card. The row shows
 * the newest output link (else the review link) and the newest date; `hidden` when the PR is hidden by identity.
 */
export function boardPrs(board: { tasks: readonly Task[]; artifacts: readonly Artifact[]; hiddenPrs?: readonly { taskId: string; url: string }[] }, projectIds: Iterable<string>): BoardPr[] {
  const links = cardPrLinks(board, projectIds);
  // Hidden by identity over every menu card on the board, as the overview's count is, not only the listed projects' (D28).
  const hidden = board.hiddenPrs?.length ? hiddenPrIdentities(cardPrLinks(board), board.hiddenPrs) : new Set<string>();
  const rows = new Map<string, { best: CardPr; createdAt: string; cards: PrCardRef[] }>();
  for (const { task, row } of links) {
    const card: PrCardRef = { taskId: task.id, projectId: task.projectId, kind: row.kind, url: row.url, ...(row.artifactId ? { artifactId: row.artifactId } : {}) };
    const hit = rows.get(row.key);
    if (!hit) {
      rows.set(row.key, { best: row, createdAt: row.createdAt, cards: [card] });
      continue;
    }
    hit.cards.push(card);
    if (row.createdAt > hit.createdAt) hit.createdAt = row.createdAt;
    // An output link wins over a review link; between two of a kind, the newer one.
    const better = (row.kind === "pr" && hit.best.kind === "review") || (row.kind === hit.best.kind && row.createdAt > hit.best.createdAt);
    if (better) hit.best = row;
  }
  return [...rows.values()].map(({ best, createdAt, cards }) => ({ ...best, createdAt, cards, hidden: hidden.has(best.key) }));
}

/**
 * The PR a hide or restore names (D28) and every card's link to it, in any lane: the identity of that card's own link with
 * this URL, else of any card's link with it, else of the URL itself. Archived cards are left out unless `archived` (a
 * hide fans out to live cards only; a restore clears every card's entry). A malformed card has no links.
 */
export function prLinksTo(
  board: { tasks: readonly Task[]; artifacts: readonly Artifact[] },
  taskId: string,
  url: string,
  options: { archived?: boolean } = {},
): { key: string; links: { taskId: string; url: string }[] } {
  const byTask = new Map<string, Artifact[]>();
  for (const a of board.artifacts) {
    const list = byTask.get(a.taskId);
    if (list) list.push(a);
    else byTask.set(a.taskId, [a]);
  }
  const all = board.tasks.flatMap((task) => {
    if (task.archivedAt && !options.archived) return [];
    try {
      return cardPrs(task, byTask.get(task.id) ?? []).map((row) => ({ taskId: task.id, row }));
    } catch {
      return [];
    }
  });
  const same = (l: { row: CardPr }) => prUrlKey(l.row.url) === prUrlKey(url);
  const own = all.find((l) => l.taskId === taskId && same(l)) ?? all.find(same);
  const key = own?.row.key ?? prUrlIdentity(url);
  return { key, links: all.filter((l) => l.row.key === key).map((l) => ({ taskId: l.taskId, url: l.row.url })) };
}
