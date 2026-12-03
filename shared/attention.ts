import type { Project, Task, BoardEvent } from "./model";
import { wrappedUpTaskIds } from "./wrapup-state";
import { openReport, silentTurn } from "./progress";
import { parseQuestions, pendingRequests, showsTextInput, type PendingRequest } from "./permission-question";
import {
  isKeySnoozed,
  listSnoozed,
  sessionSignalParts,
  signalList,
  waitsOnYou,
  type AskKind,
  type AskState,
  type AttentionDismissal,
  type SignalPart,
  type SnoozeList,
} from "./attention-dismiss";
import { reviewSignal, reviewing } from "./auto-review";

export { askStates, type AskKind, type AskState, type SnoozeList } from "./attention-dismiss";
import {
  sessionAttentionFromTurn,
  type AttentionAgent,
  type SessionReadReceipt,
} from "./session-attention";

type Agent = AttentionAgent & { updatedAt?: string; createdAt?: string };

export type AttentionItem = {
  task: Task;
  project: Project;
  permissions: number;
  errors: number;
  unread: number;
  /** Open agent questions awaiting your reply (AUTO-STATUS M1). */
  questions: number;
  /** Sessions waiting on an agent question (AskUserQuestion), answerable in the session. */
  asks: number;
  /** Unread sessions whose last turn ended without any Kanban report (M2). */
  silent: number;
  /** A finished automatic review waiting for a person (AUTO-REVIEW-SPEC §7). */
  review: "failed" | "unavailable" | null;
  /** Set when exactly one session needs attention, so it can be opened directly. */
  sessionId: string | null;
  updatedAt: string;
  /** Sessions whose latest Flowly report is an open blocker (plan Q5). */
  blockers: number;
  /** What the card is waiting on now, one key per concrete thing (ATTENTION-DISMISS-SPEC, Signal keys). */
  signals: string[];
  /** The same signals with their session and kind; each is one ask (DISPATCHER-SPEC §9.4). */
  parts: AttentionPart[];
  /**
   * Per list, snoozed and nothing new since in that list (ATTENTION-DISMISS-SPEC, Rule): Needs you over the card's
   * need-you keys (the review key included), Updates over its unread turns. Each is false when the card has none.
   */
  snoozed: { needs: boolean; updated: boolean };
};

/**
 * One signal of a card: its session, and whether it is in its list's snoozed set (`dismissed`). A closed session's
 * signals stay live: `closed` is a stopped process that a message reloads, not an ended session (DISPATCHER-SPEC §9.4).
 */
export type AttentionPart = SignalPart & { agentId: string; dismissed: boolean };

/** Session facts the attention rule needs; the board read and the overview give the same ones. */
type SessionFactsLike = {
  latestTurn?: { action: string; at: string };
  questionEventId?: string | null;
  blockerEventId?: string | null;
  silent?: boolean;
};

type FullBoard = { projects: Project[]; tasks: Task[]; events: BoardEvent[]; attentionDismissals?: readonly AttentionDismissal[] };

/** The attention facts of one session, from the full event history. */
function eventFacts(board: Pick<FullBoard, "events">) {
  return (task: Task, agentId: string): SessionFactsLike => {
    const own = board.events.filter((e) => e.taskId === task.id);
    const latestTurn = own.filter((e) => e.agentId === agentId && (e.action === "agent.turn_started" || e.action === "agent.turn_ended")).at(-1);
    return {
      latestTurn,
      questionEventId: openReport(own, agentId, "question")?.id ?? null,
      blockerEventId: openReport(own, agentId, "blocker")?.id ?? null,
      silent: silentTurn(task, own, agentId),
    };
  };
}

/** Cards across all active projects whose sessions need a human. Running alone does not count. */
export function attentionItems(board: FullBoard, agents: readonly Agent[], receipts: readonly SessionReadReceipt[], readUnavailable: boolean): AttentionItem[] {
  return attentionItemsWithFacts(board, agents, receipts, readUnavailable, eventFacts(board));
}

/** Share the state-combination engine; overview facts are never fabricated events. */
export function attentionItemsWithFacts(
  board: {
    projects: Project[];
    tasks: Task[];
    attentionDismissals?: readonly AttentionDismissal[];
    /** Full board: wrap-ups are read from the events. */
    events?: readonly BoardEvent[];
    /** Overview: each card's `wrapped` fact (the same `currentWrapup` answer). */
    cards?: readonly { taskId: string; wrapped: boolean }[];
  },
  agents: readonly Agent[],
  receipts: readonly SessionReadReceipt[],
  readUnavailable: boolean,
  factsOf: (task: Task, agentId: string) => SessionFactsLike | undefined,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  // A wrapped-up card leaves "N updated": only its unread turns drop, every need-you signal stays.
  const wrappedUp = board.events ? wrappedUpTaskIds(board.events) : new Set((board.cards ?? []).filter((c) => c.wrapped).map((c) => c.taskId));
  for (const task of board.tasks) {
    if (task.archivedAt) continue;
    const project = board.projects.find((p) => p.id === task.projectId);
    if (!project || project.archivedAt) continue;
    const record = board.attentionDismissals?.find((d) => d.taskId === task.id);
    // A running review holds the card's unread sessions back until it finishes (AUTO-REVIEW-SPEC §3.2).
    const held = reviewing(task);
    const review = reviewSignal(task);
    const flagged = agents
      .filter((a) => a.workspaceId === task.workspaceId && !a.archivedAt)
      .map((agent) => ({
        agent,
        facts: factsOf(task, agent.id),
      }))
      .map(({ agent, facts }) => {
        const state = sessionAttentionFromTurn(agent, task.id, receipts, facts?.latestTurn);
        const unread = !readUnavailable && !held && !wrappedUp.has(task.id) && state.unread && !state.permission && !state.error;
        const requests = state.permission ? pendingRequests(agent) : [];
        const parts = sessionSignalParts({
          agent,
          questionEventId: facts?.questionEventId || null,
          blockerEventId: facts?.blockerEventId || null,
          requestIds: requests.map((r) => r.id),
          questionRequestIds: requests.filter((r) => r.kind === "question").map((r) => r.id),
          permission: state.permission,
          error: state.errorWaits,
          unread,
          token: state.token,
          manualUnread: state.manualUnread,
        });
        return {
          agent,
          parts,
          permission: state.permission && !state.question,
          error: state.errorWaits,
          question: state.question || facts?.questionEventId != null,
          blocker: !!facts?.blockerEventId,
          asks: state.question,
          unread,
          silent: unread && !!facts?.silent,
        };
      })
      .filter((s) => s.permission || s.error || s.question || s.blocker || s.unread);
    if (!flagged.length && !review) continue;
    const parts: AttentionPart[] = flagged.flatMap((s) =>
      s.parts.map((p) => ({
        ...p,
        agentId: s.agent.id,
        dismissed: isKeySnoozed(p.key, record),
      })),
    );
    // A finished review waiting for a person is a signal of the card, not of one session: it counts for Snooze in
    // Needs you but is not one of the sessions' asks (AUTO-REVIEW-SPEC §7).
    const signals = [...parts.map((p) => p.key), ...(review ? [review.key] : [])];
    items.push({
      task,
      project,
      permissions: flagged.filter((s) => s.permission).length,
      errors: flagged.filter((s) => s.error).length,
      unread: flagged.filter((s) => s.unread && !s.question && !s.blocker).length,
      questions: flagged.filter((s) => s.question).length,
      asks: flagged.filter((s) => s.asks).length,
      blockers: flagged.filter((s) => s.blocker).length,
      silent: flagged.filter((s) => s.silent && !s.question && !s.blocker).length,
      review: review?.state ?? null,
      sessionId: flagged.length === 1 ? flagged[0].agent.id : null,
      updatedAt: flagged
        .map((s) => s.agent.updatedAt || "")
        .sort()
        .at(-1) || (review ? task.review?.finishedAt || "" : ""),
      signals,
      parts,
      snoozed: { needs: listSnoozed(signals, record, "needs"), updated: listSnoozed(signals, record, "updated") },
    });
  }
  return items.sort(
    (a, b) =>
      Number(!!(b.permissions || b.errors || b.questions || b.blockers || b.review === "failed")) -
        Number(!!(a.permissions || a.errors || a.questions || a.blockers || a.review === "failed")) ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
}

/**
 * The bell's count, "N need you" (plan Q1): open asks that wait on you, each signal not in its list's snoozed set.
 * Unread turns are not counted (Ruling, Noah 2026-11-09; they are in "N updated").
 */
export function openAskCount(items: readonly AttentionItem[], resolved: ReadonlySet<string> = noSignals): number {
  return items.reduce((n, item) => n + item.parts.filter((p) => waitsOnYou(p.kind) && !p.dismissed && !resolved.has(p.key)).length, 0);
}

const noSignals: ReadonlySet<string> = new Set();

/** The label that ties a dispatcher session to its board group (set when the dispatcher is created, DISPATCHER-SPEC §3). */
export const DISPATCHER_GROUP_LABEL = "flowly-dispatcher-group";

/**
 * The dispatcher's own asks (DISPATCHER-SPEC §9.4; Ruling, Noah 2026-11-16): each group's number of pending requests
 * (permissions and AskUserQuestion requests alike) in its live dispatcher sessions, one need-you item per request as a
 * card session's `p:` ask is. Only non-archived sessions labelled with a group on the board count; a closed one counts
 * nothing, whatever pending requests its snapshot still lists (Paseo normally clears them; this guards a snapshot that does not). Groups with none are left out.
 */
export function dispatcherWaits(
  agents: readonly { archivedAt?: string | null; status?: string | null; labels?: Readonly<Record<string, string>> | null; pendingPermissions?: readonly unknown[] | null }[],
  groups: readonly { id: string }[],
): Map<string, number> {
  const known = new Set(groups.map((g) => g.id));
  const waits = new Map<string, number>();
  for (const agent of agents) {
    const groupId = agent.labels?.[DISPATCHER_GROUP_LABEL];
    if (agent.archivedAt || agent.status === "closed" || !groupId || !known.has(groupId)) continue;
    const n = pendingRequests(agent).length;
    if (n) waits.set(groupId, (waits.get(groupId) ?? 0) + n);
  }
  return waits;
}

/**
 * Whether the card has an open signal in `list` (ATTENTION-DISMISS-SPEC, Card menu): a part of that list not snoozed
 * and not resolved in the chat, or, for Needs you, a review waiting for a person whose list is not snoozed (the review
 * is a card signal, not a part, so it is open exactly while the Needs you list is not snoozed).
 */
export function openInList(item: AttentionItem, list: SnoozeList, resolved: ReadonlySet<string> = noSignals): boolean {
  if (item.parts.some((p) => signalList(p.key) === list && !p.dismissed && !resolved.has(p.key))) return true;
  return list === "needs" && !!item.review && !item.snoozed.needs;
}

/** The card's current keys of one list, what Snooze in that list stores. */
export function listSignals(item: AttentionItem, list: SnoozeList): string[] {
  return item.signals.filter((key) => signalList(key) === list);
}

/** What the card menu offers (ATTENTION-DISMISS-SPEC, Card menu): each list's Snooze while it has an open signal, Unsnooze while any list is snoozed. */
export function snoozeMenu(item: AttentionItem | undefined): { needs: boolean; updated: boolean; snoozed: boolean } {
  if (!item) return { needs: false, updated: false, snoozed: false };
  return { needs: openInList(item, "needs"), updated: openInList(item, "updated"), snoozed: item.snoozed.needs || item.snoozed.updated };
}

/**
 * The open asks: not dismissed, and not answered, ended or dismissed in the chat (`resolved`, the signals the
 * chat recorded so). The bell, the sidebar badge and the chat's open rows all come from this (§9.4).
 */
export function openAsks(asks: readonly Ask[], resolved: ReadonlySet<string> = noSignals): Ask[] {
  return asks.filter((a) => a.state === "open" && !resolved.has(a.signal));
}

/** One question of an AskUserQuestion form, as the chat shows it; its options are in `Ask.options` by id. */
export type AskQuestion = { header: string; text: string; multiSelect: boolean; allowText: boolean; optionIds: string[] };
/** One signal as an ask in the dispatcher chat (DISPATCHER-SPEC §9.4). */
export type Ask = {
  signal: string;
  taskId: string;
  projectId: string;
  agentId: string | null;
  kind: AskKind;
  /** The card's title. */
  title: string;
  /** The question or blocker text, the request's title, or empty. */
  detail: string;
  at: string;
  options: { id: string; label: string }[];
  questions?: AskQuestion[];
  requestId?: string;
  eventId?: string;
  state: AskState;
  answer?: string;
  delivered?: boolean;
};

/** An AskUserQuestion request's option ids: `q<question>o<option>`. */
export const questionOptionId = (question: number, option: number) => `q${question}o${option}`;
/** A permission request's action ids: `a<index>`, or `allow` / `deny` when it has no actions. */
export const actionOptionId = (index: number) => `a${index}`;

function requestOptions(request: PendingRequest | undefined, kind: AskKind): Pick<Ask, "options" | "questions" | "detail"> {
  if (!request) return { options: [], detail: "" };
  if (kind === "ask_user") {
    const questions = parseQuestions(request);
    if (!questions) return { options: [], detail: request.title || "" };
    const several = questions.length > 1;
    const options: Ask["options"] = [];
    const shaped: AskQuestion[] = questions.map((q, i) => {
      const ids = q.options.map((o, j) => {
        const id = questionOptionId(i, j);
        options.push({ id, label: several ? `${q.header}: ${o.label}` : o.label });
        return id;
      });
      return { header: q.header, text: q.question, multiSelect: q.multiSelect, allowText: showsTextInput(q), optionIds: ids };
    });
    return { options, questions: shaped, detail: questions.map((q) => q.question).join("\n") };
  }
  const options = request.actions?.length
    ? request.actions.map((a, i) => ({ id: actionOptionId(i), label: a.label }))
    : [
        { id: "allow", label: "Allow" },
        { id: "deny", label: "Deny" },
      ];
  return { options, detail: request.title || request.name || "" };
}

/**
 * The one source of asks for the bell and the dispatcher chat (plan Q1, DISPATCHER-SPEC §9.4): every signal
 * of every card in Attention, `open`, or `dismissed` when its key is in its list's snoozed set.
 */
export function asksFrom(
  board: FullBoard,
  agents: readonly Agent[],
  receipts: readonly SessionReadReceipt[],
  dismissals: readonly AttentionDismissal[] | undefined = board.attentionDismissals,
  readUnavailable = false,
): Ask[] {
  const items = attentionItems({ ...board, attentionDismissals: dismissals }, agents, receipts, readUnavailable);
  const events = new Map(board.events.map((e) => [e.id, e]));
  const byId = new Map(agents.map((a) => [a.id, a]));
  return items.flatMap((item) =>
    item.parts.map((part): Ask => {
      const agent = byId.get(part.agentId);
      const event = part.eventId ? events.get(part.eventId) : undefined;
      const request = part.requestId ? pendingRequests(agent).find((r) => r.id === part.requestId) : undefined;
      const shaped = part.kind === "ask_user" || part.kind === "permission" ? requestOptions(request, part.kind) : { options: [], detail: event?.note ?? "" };
      return {
        signal: part.key,
        taskId: item.task.id,
        projectId: item.project.id,
        agentId: part.agentId,
        kind: part.kind,
        title: item.task.title,
        at: event?.at || agent?.attentionTimestamp || agent?.updatedAt || agent?.createdAt || "",
        ...shaped,
        ...(part.requestId ? { requestId: part.requestId } : {}),
        ...(part.eventId ? { eventId: part.eventId } : {}),
        state: part.dismissed ? "dismissed" : "open",
      };
    }),
  );
}

type AttentionBoard = Parameters<typeof attentionItems>[0];

type AttentionSources = {
  board: AttentionBoard | null | undefined;
  agents: readonly Agent[] | null | undefined;
  receipts: readonly SessionReadReceipt[];
  readUnavailable: boolean;
};

/** Every card needing a human, snoozed ones included; null while unavailable. */
export function allAttentionFromSources(sources: AttentionSources): AttentionItem[] | null {
  if (!sources.board || !sources.agents) return null;
  return attentionItems(sources.board, sources.agents, sources.receipts, sources.readUnavailable);
}

/** Whether a card still has something open in either list, i.e. it is not snoozed in every list it has a signal in. */
export const attentionOpen = (item: AttentionItem): boolean =>
  !item.signals.length || openInList(item, "needs") || openInList(item, "updated");

/**
 * Cards needing a human with something open in either list (ATTENTION-DISMISS-SPEC, Counts): a card snoozed in one
 * list stays while the other list has an open signal. Returns null while the board or agent list is unavailable
 * (loading or failed). Read receipts that are pending or failed only drop finished-but-unread sessions.
 */
export function attentionFromSources(sources: AttentionSources): AttentionItem[] | null {
  return allAttentionFromSources(sources)?.filter(attentionOpen) ?? null;
}

/** Badge text for a count; null hides the badge. */
export function attentionBadgeText(count: number | null | undefined): string | null {
  if (!count || count < 0) return null;
  return count > 99 ? "99+" : String(count);
}

/** Board screen params that open the Needs attention modal; the token makes each press distinct. */
export function attentionScreenParams(token: string) {
  return { view: "attention", open: token };
}

/** The open token when params ask for the Needs attention modal, else null. */
export function attentionOpenToken(params: Record<string, string> | undefined): string | null {
  return params?.view === "attention" && params.open ? params.open : null;
}
