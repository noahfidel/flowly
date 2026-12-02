import type { z } from "zod";
import type { boardSchema, BoardEvent } from "../shared/model";
import type { BoardOverview, SessionFacts } from "../shared/overview";
import { currentWrapup } from "../shared/wrapup-state";
import { cardQuestions, openQuestion, openReport, silentTurn } from "../shared/progress";
import { workpadSignal } from "../shared/workpad";
import { hasOpenNextMoves } from "../shared/next-moves";
import { faceKey, familyOf } from "../shared/connectors";
import { overviewCollections, overviewKeys, type OverviewCollection, type OverviewPatch } from "../shared/overview";
import type { PrMineIndex } from "./pr-menu";
import { cardPrs, hiddenPrIdentities, prMenuCard, type CardPr } from "../shared/pr-rows";
import { etagOf } from "./etag";
import { umbrellaSummary } from "../shared/umbrella";

type Board = z.infer<typeof boardSchema>;

/**
 * Preserve rule results; no history/body is removed from storage. Pass the full board (`store.read()`), not
 * `store.view()`: umbrella summaries count the feed entries, which the view leaves out.
 */
export function boardOverview(board: Board, mine?: PrMineIndex): BoardOverview {
  const events = new Map<string, BoardEvent[]>();
  for (const e of board.events) {
    const list = events.get(e.taskId);
    if (list) list.push(e); else events.set(e.taskId, [e]);
  }
  const workpads = new Map(board.workpads.map(w => [w.taskId, w]));
  const prRows = cardPrRows(board);
  // A PR is hidden on every card once any card's link to it is (PR-MENU-SPEC D28).
  const hiddenPrs = hiddenPrIdentities([...prRows.values()].flatMap(rows => rows.map(row => ({ row }))), board.hiddenPrs);
  const cards = board.tasks.map(task => {
    const own = events.get(task.id) || [];
    const actors = [...new Set(own.flatMap(e => e.agentId ? [e.agentId] : []))];
    const sessions: SessionFacts[] = actors.map(agentId => {
      const mine = own.filter(e => e.agentId === agentId);
      const turn = mine.filter(e => e.action === "agent.turn_started" || e.action === "agent.turn_ended").at(-1);
      return {
        agentId,
        ...(turn ? { latestTurn: { action: turn.action as "agent.turn_started" | "agent.turn_ended", at: turn.at } } : {}),
        questionEventId: openQuestion(own, agentId)?.id ?? null,
        blockerEventId: openReport(own, agentId, "blocker")?.id ?? null,
        silent: silentTurn(task, own, agentId),
        hadTurnEnd: mine.some(e => e.action === "agent.turn_ended"),
      };
    });
    const artifacts = board.artifacts.filter(a => a.taskId === task.id);
    const external = artifacts.flatMap(a => {
      const text = a.external ? faceKey(a.external) : null;
      return text ? [{ text, family: familyOf(a.external!.provider) }] : [];
    });
    const finishedAt = (task.status === "done" || task.status === "cancelled"
      ? own.filter(e => e.action === "status_changed" && e.to === task.status).map(e => e.at).sort().at(-1)
      : undefined) || task.updatedAt;
    const turnEndedAt = own.filter(e => e.action === "agent.turn_ended").map(e => e.at).sort().at(-1);
    const workpad = workpads.get(task.id);
    return {
      taskId: task.id,
      wrapped: !!currentWrapup(own, task.id),
      questions: cardQuestions(task, own).length,
      openIdeas: board.ideas.filter(i => i.taskId === task.id && i.status === "open").length,
      ...(external.length ? { external: { ...external[0], text: external.length > 1 ? `${external[0].text} +${external.length - 1}` : external[0].text } } : {}),
      workpad: workpadSignal(workpad),
      finishedAt,
      ...(turnEndedAt ? { turnEndedAt } : {}),
      hasArtifacts: artifacts.length > 0,
      hasExternal: artifacts.some(a => !!a.external),
      hasWorkpad: !!workpad,
      hasNextMoves: hasOpenNextMoves(own),
      ...prKeysOf(prRows.get(task.id), hiddenPrs, mine),
      sessions,
    };
  });
  return { version: 1, revision: board.revision, groups: [...board.groups].sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt)), projects: board.projects, tasks: board.tasks, links: board.links, attentionDismissals: board.attentionDismissals, cards, projectIdeas: projectIdeaFacts(board), umbrellas: board.umbrellas.map(u => umbrellaSummary(u, board)) };
}

const noKeys: string[] = [];

/** Each menu card's PRs (PR-MENU-SPEC §3.1); a malformed card has none instead of breaking the overview. */
function cardPrRows(board: Board): Map<string, CardPr[]> {
  const byTask = new Map<string, Board["artifacts"]>();
  for (const a of board.artifacts) {
    const list = byTask.get(a.taskId);
    if (list) list.push(a); else byTask.set(a.taskId, [a]);
  }
  const out = new Map<string, CardPr[]>();
  for (const task of board.tasks) {
    try {
      if (prMenuCard(task)) out.set(task.id, cardPrs(task, byTask.get(task.id) ?? []));
    } catch {
      // Counts none (§3.1).
    }
  }
  return out;
}

/** The card's PR identities for the chip (§3.1, D12, D20, D28): visible, hidden and visible-and-yours. */
function prKeysOf(rows: readonly CardPr[] | undefined, hidden: ReadonlySet<string>, mine?: PrMineIndex) {
  if (!rows?.length) return { prKeys: noKeys, prHiddenKeys: noKeys, prMineKeys: noKeys };
  const prKeys = rows.filter(r => !hidden.has(r.key)).map(r => r.key);
  const prHiddenKeys = rows.filter(r => hidden.has(r.key)).map(r => r.key);
  // "Yours" is what the menu's last read found (PR-MENU-SPEC D20): a known-only lower bound, none without an index.
  const prMineKeys = mine ? prKeys.filter(k => mine.has(k)) : noKeys;
  return { prKeys: prKeys.length ? prKeys : noKeys, prHiddenKeys: prHiddenKeys.length ? prHiddenKeys : noKeys, prMineKeys: prMineKeys.length ? prMineKeys : noKeys };
}

/** Open project-level ideas per project (PROJECT-IDEAS-SPEC §5); a project with none still has an entry. */
function projectIdeaFacts(board: Board) {
  const open = new Map<string, number>();
  for (const i of board.ideas) if (!i.taskId && i.status === "open") open.set(i.projectId, (open.get(i.projectId) ?? 0) + 1);
  return board.projects.map(p => ({ projectId: p.id, open: open.get(p.id) ?? 0 }));
}

type Fingerprint = Record<OverviewCollection, { ids: string[]; hashes: Map<string, string> }>;
function fingerprint(view: BoardOverview): Fingerprint {
  const result = {} as Fingerprint;
  for (const name of overviewCollections) {
    const key = overviewKeys[name] as (item: never) => string;
    const items = view[name] as never[];
    result[name] = { ids: items.map(key), hashes: new Map(items.map(item => [key(item), etagOf(item)])) };
  }
  return result;
}

/** A separate namespace/cache: never adapt the overview to BoardDeltas' Board shape. */
export class OverviewDeltas {
  private readonly seen = new Map<string, Fingerprint>();
  constructor(private readonly capacity = 32) {}
  read(view: BoardOverview, input: { etag?: string }) {
    const etag = `overview-v1:${etagOf(view)}`;
    if (etag === input.etag) return { etag };
    const base = input.etag ? this.seen.get(input.etag) : undefined;
    const now = fingerprint(view);
    this.seen.delete(etag);
    this.seen.set(etag, now);
    while (this.seen.size > this.capacity) this.seen.delete(this.seen.keys().next().value!);
    if (!base) return { etag, value: view };
    const patch: OverviewPatch = { baseEtag: input.etag!, revision: view.revision };
    for (const name of overviewCollections) {
      const before = base[name], after = now[name];
      const key = overviewKeys[name] as (item: never) => string;
      const set = (view[name] as never[]).filter(item => before.hashes.get(key(item)) !== after.hashes.get(key(item)));
      const remove = before.ids.filter(id => !after.hashes.has(id));
      const added = after.ids.filter(id => !before.hashes.has(id));
      const applied = before.ids.filter(id => after.hashes.has(id)).concat(added);
      const order = applied.join("\0") === after.ids.join("\0") ? undefined : after.ids;
      if (set.length || remove.length || order) patch[name] = { set, remove, ...(order ? { order } : {}) } as never;
    }
    return { etag, patch };
  }
}
