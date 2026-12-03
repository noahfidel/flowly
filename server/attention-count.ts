import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { BoardStore } from "./store";
import type { SessionReadReceipt } from "../shared/session-attention";
import { asksFrom, dispatcherWaits, openAsks } from "../shared/attention";
import { waitsOnYou } from "../shared/attention-dismiss";
import { isSummarizer } from "../shared/summary";

/** Every live session except Flowly's own summarizer runs, across all SDK pages. */
export async function listAttentionAgents(paseo: PaseoApi): Promise<PaseoAgent[]> {
  const agents: PaseoAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 200, cursor } });
    for (const { agent } of page.entries) if (!isSummarizer(agent)) agents.push(agent);
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return agents;
}

export type AgentLister = { list(paseo: PaseoApi): Promise<PaseoAgent[]> };

/**
 * The agent list, shared for a short time (PERFORMANCE-SPEC): the sidebar badge and the open dispatcher chat
 * poll every few seconds, so one listing serves both. One listing at a time; a failed one is not kept.
 * A listing belongs to the Paseo handle it was read with: the plugin process has one handle for every client,
 * replaced when it reconnects to the daemon, and a new handle lists again.
 */
export class AttentionAgents implements AgentLister {
  private readonly ttlMs: number;
  private readonly inflightMs: number;
  private readonly now: () => number;
  /** `at` is -1 while the listing runs; `started` is when it began, so a listing that never settles is not reused. */
  private cached: { paseo: PaseoApi; at: number; started: number; agents: Promise<PaseoAgent[]> } | null = null;
  constructor(options: { ttlMs?: number; inflightMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 2_000;
    this.inflightMs = options.inflightMs ?? 15_000;
    this.now = options.now ?? Date.now;
  }
  list(paseo: PaseoApi): Promise<PaseoAgent[]> {
    const now = this.now();
    const c = this.cached;
    if (c?.paseo === paseo && (c.at === -1 ? now - c.started < this.inflightMs : now - c.at < this.ttlMs)) return c.agents;
    const entry = { paseo, at: -1, started: now, agents: listAttentionAgents(paseo) };
    this.cached = entry;
    entry.agents.then(
      () => {
        if (this.cached === entry) entry.at = this.now();
      },
      () => {
        if (this.cached === entry) this.cached = null;
      },
    );
    return entry.agents;
  }
  /** After an answer or a dismissal, the next read lists again. */
  invalidate() {
    this.cached = null;
  }
}

/**
 * Logs the count's composition (the asks and dispatcher waits behind the number) once per change, so a number that
 * looks stale can be traced to its source in the plugin log (DISPATCHER-SPEC §9.4).
 */
export class CountLog {
  private last: string | null = null;
  constructor(private readonly write: (line: string) => void = (line) => console.log(line)) {}
  note(count: number, composition: unknown) {
    const json = JSON.stringify(composition);
    if (json === this.last) return;
    this.last = json;
    this.write(`Flowly attention count ${count}: ${json}`);
  }
}

/**
 * Keep all board/history/agent decoding on the daemon for the native sidebar. The count is "N need you" (plan Q1):
 * the open asks `asksFrom` lists that wait on you, less those the chat recorded as answered, ended or dismissed
 * (`resolved`). Unread turns are not counted (DISPATCHER-SPEC §9.4; Ruling, Noah 2026-11-09). Each pending request of
 * every group's dispatcher counts too (§9.4; Ruling, Noah 2026-11-16).
 */
export async function readAttentionCount(
  store: Pick<BoardStore, "read">,
  reads: { read(): Promise<{ receipts: readonly SessionReadReceipt[] }> },
  paseo: PaseoApi,
  options: { agents?: AgentLister; resolved?: ReadonlySet<string>; countLog?: CountLog } = {},
) {
  const [board, agents, receipts] = await Promise.all([store.read(), options.agents ? options.agents.list(paseo) : listAttentionAgents(paseo), reads.read().catch(() => null)]);
  const counted = openAsks(asksFrom(board, agents, receipts?.receipts || [], board.attentionDismissals, !receipts), options.resolved).filter((a) => waitsOnYou(a.kind));
  const cards = counted.length;
  // Every group's dispatcher's own pending requests, from the same list (DISPATCHER-SPEC §9.4; Ruling, Noah 2026-11-16).
  let dispatchers = 0;
  for (const n of dispatcherWaits(agents, board.groups ?? []).values()) dispatchers += n;
  if (options.countLog) {
    const waits = (board.groups ?? []).flatMap((g) => {
      const ids = agents.filter((a) => dispatcherWaits([a], [g]).has(g.id)).map((a) => a.id).sort();
      return ids.length ? [{ groupId: g.id, agentIds: ids }] : [];
    });
    const asks = counted.map((a) => ({ signal: a.signal, taskId: a.taskId, agentId: a.agentId, kind: a.kind })).sort((a, b) => a.signal.localeCompare(b.signal));
    options.countLog.note(cards + dispatchers, { asks, dispatcherWaits: waits.sort((a, b) => a.groupId.localeCompare(b.groupId)) });
  }
  return { count: cards + dispatchers };
}
