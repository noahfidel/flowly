import { chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import {
  dispatcherCharter,
  dispatcherWithheldTools,
  dispatcherBuiltinTools,
  dispatcherCharterVersion,
  dispatcherGuardVersion,
  dispatcherProviderReason,
  dispatcherProviderSupported,
  dispatcherServerName,
  dispatcherToolNames,
  dispatcherStartInputSchema,
  dispatcherReplaceInputSchema,
  mergeNotes,
  noteBatching,
  noteMessagePrefix,
  noteReplyRule,
  startRule,
  seenIdLimit,
  summaryMessagePrefix,
  userSendOptions,
  type DispatcherNote,
  type DispatcherState,
  type DispatcherStatus,
} from "../shared/dispatcher";
import { exportMarkdown } from "../shared/board-export";
import { dispatcherTarget } from "../shared/groups";
import type { Board, Group, GroupRemoval, Task, UmbrellaEntry } from "../shared/model";
import { effectiveDispatcherModel, type AgentModel } from "../shared/agent-defaults";
import type { OutgoingImage } from "../shared/composer";
import { createDirectoryWorkspace } from "./background-workspace";
import { contractRelayTargets, relayCharterVersion, relayEchoMs, relayLine, relayedIdLimit, rememberRelays } from "../shared/dispatcher-relay";
import { isSummarizer } from "../shared/summary";
import { pendingRequests } from "../shared/permission-question";
import { liveAgents } from "./card-chats";
import { logFailure } from "./error-report";
import { EventBus, NoteBatcher, isStop, newsDropped, type BusFact } from "./event-bus";
import type { DispatcherIdentity } from "./tool-context";
import { ToolError } from "./tool-error";
import type { BoardStore } from "./store";

/**
 * One dispatcher session per board group (DISPATCHER-SPEC §0): the shared record, workspace and start queue
 * (`Dispatcher`), and each group's note delivery (`GroupDispatcher`).
 */

export const DISPATCHER_TITLE = "Flowly dispatcher";
/** A group's dispatcher session title (§0): the workspace keeps `DISPATCHER_TITLE`. A rename shows at the next start. */
export const dispatcherSessionTitle = (group: { name: string }) => `${DISPATCHER_TITLE} · ${group.name.replace(/\s+/g, " ").trim()}`;
/**
 * The dispatcher's working folder (§2): `<Paseo home>/flowly-dispatcher/dispatcher`. It sits outside the plugin data
 * folder, in a parent of its own that holds nothing else, so a provider that auto-allows access inside the cwd does not
 * cover the board, the token-sealing key, the database, plugin settings or Paseo's own files. Not a sandbox: the
 * boundary is the sealed credential and the provider's permission prompts. The `dispatcher` name keeps the Paseo
 * project's name as before.
 */
export function dispatcherFolder(paseoHome: string) {
  return join(resolve(paseoHome), "flowly-dispatcher", "dispatcher");
}

/** Whether `path` is `parent` or inside it (lexically, on resolved paths). */
function within(path: string, parent: string) {
  const r = relative(parent, path);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

/** Why `folder` cannot be the dispatcher's folder next to the data folder `data`, or null (§2). */
export function dispatcherFolderProblem(folder: string, data: string): string | null {
  if (within(folder, data) || within(data, folder)) return "it is inside the plugin data folder, or holds it";
  if (within(data, dirname(folder))) return "its parent folder holds the plugin data folder";
  return null;
}

/**
 * Where `path` resolves to before it exists: the real path of its deepest existing ancestor plus the rest. Null when
 * an entry on the way is a link that points nowhere (it cannot be judged).
 */
async function projectedPath(path: string): Promise<string | null> {
  const rest: string[] = [];
  let at = resolve(path);
  for (;;) {
    const real = await realpath(at).catch(() => null);
    if (real) return join(real, ...rest);
    if (await lstat(at).then(() => true, () => false)) return null;
    const up = dirname(at);
    if (up === at) return null;
    rest.unshift(basename(at));
    at = up;
  }
}

/** How many earlier dispatcher session ids a group's entry keeps; older ones move to the record's global list. */
export const previousAgentIdLimit = 20;
/** How many earlier dispatcher session ids the record's global list keeps (§0: overflow and deleted groups' ids). */
export const globalPreviousAgentIdLimit = 100;
/**
 * The first wait before a status read retries a group's pending archives (§3); it doubles after each sweep that leaves
 * ids pending, up to `PENDING_ARCHIVE_RETRY_MAX_MS`, and resets once none is pending.
 */
export const PENDING_ARCHIVE_RETRY_MS = 60_000;
export const PENDING_ARCHIVE_RETRY_MAX_MS = 3_600_000;
/** How many cards' own seen marks a group's entry keeps (§9.2). */
export const seenCardLimit = 200;

const sessionId = z.string().min(1).max(300);
/** One group's dispatcher session and marks; also the v1 record's fields (the v1 workspace is the record's). */
const sessionShape = {
  agentId: z.string().min(1).nullable(),
  startedAt: z.string().nullable(),
  /** The user's "Changed since you looked" mark, in event milliseconds (§9.2); absent in older files. */
  seenRevision: z.number().int().nonnegative().optional(),
  /** Ids of the seen events at exactly `seenRevision`, so later events in that millisecond still count. */
  seenIds: z.array(z.string().min(1).max(300)).max(seenIdLimit).optional(),
  /** Cards marked seen one by one (Mark seen on a card, §9.2): the card's own mark, as `seenRevision`/`seenIds`. */
  seenCards: z.record(z.string().min(1).max(300), z.object({ revision: z.number().int().nonnegative(), ids: z.array(z.string().min(1).max(300)).max(50) })).optional(),
  /** The group's earlier dispatcher sessions, oldest first (their actions are not news either, §9.2). */
  previousAgentIds: z.array(sessionId).max(previousAgentIdLimit).optional(),
  /**
   * Its session was saved with the `flowly-dispatcher` server and these tools preapproved (§3); `true` (the first
   * saved sessions) stands for `firstSavedTools`; absent when the open hook adds the server.
   */
  savedTools: z.union([z.literal(true), z.array(z.string().min(1).max(100)).max(100)]).optional(),
  /** The guard its session was started with (§3): `dispatcherGuardVersion` and the provider part of its model; absent before. */
  guard: z.object({ version: z.number().int().nonnegative(), provider: z.string().min(1).max(100) }).optional(),
  /** The `dispatcherCharterVersion` its session was started with (§3); absent before, read as 0. */
  charter: z.number().int().nonnegative().optional(),
};
const entrySchema = z.strictObject({
  ...sessionShape,
  /**
   * The workspace its session was started in (§2); the session keeps it while the record's `workspaceId` moves on.
   * Absent in entries written before it was kept: those use the record's `workspaceId` (`entryWorkspace`).
   */
  workspaceId: z.string().min(1).optional(),
  /**
   * Earlier dispatcher sessions of this group that Paseo still listed live and did not archive when a new one started
   * (§3): retried at the next start and on a status read, removed once archived or no longer listed live.
   */
  pendingArchive: z.array(sessionId).max(previousAgentIdLimit).optional(),
});
export type DispatcherEntry = z.infer<typeof entrySchema>;
/** The single-dispatcher record (v1); still read, never written again. */
const recordV1Schema = z.strictObject({ version: z.literal(1), workspaceId: z.string().min(1).nullable(), ...sessionShape });
/** Record v2 (§0, §1): one entry per board group, each with the workspace its session lives in. */
const recordSchema = z.strictObject({
  version: z.literal(2),
  /** The workspace new sessions start in (§2), reused while Paseo returns it in the dispatcher folder. */
  workspaceId: z.string().min(1).nullable(),
  groups: z.record(z.string().min(1).max(200), entrySchema),
  /** Earlier sessions no group keeps: a group's overflow and a deleted group's ids, oldest first (§0). */
  previousAgentIds: z.array(sessionId).max(globalPreviousAgentIdLimit).optional(),
  /** The v1 session until a group exists to hold it (BOARD-GROUPS-SPEC §7 step 4). */
  unassigned: entrySchema.optional(),
  /**
   * The group the v1 session moved to, written by the migration and kept after (also once that group's session is
   * replaced): the chat's unstamped (v1) note rows belong to it (§0, §9).
   */
  legacyGroupId: z.string().min(1).max(200).optional(),
});
export type DispatcherRecord = z.infer<typeof recordSchema>;
/** The tools a record marked `savedTools: true` was saved with. */
const firstSavedTools: readonly string[] = [
  "flowly_list_projects",
  "flowly_list_cards",
  "flowly_get_card",
  "flowly_create_card",
  "flowly_update_card",
  "flowly_start_card",
  "flowly_propose_idea",
  "flowly_link_cards",
];
type ToolMarks = Pick<DispatcherEntry, "savedTools" | "guard">;
/** Whether a live dispatcher's saved tools miss one this build lists: only a new session gets it (§3). */
export function missesTools(entry: ToolMarks) {
  const saved = entry.savedTools === true ? firstSavedTools : entry.savedTools;
  return !!saved && dispatcherToolNames.some((tool) => !saved.includes(tool));
}
/**
 * Whether a dispatcher's flowly_create_card shows the user's confirm (§5.2), so its mode is checked: the session was
 * saved with a tool list that leaves the tool out, or with none (the open hook serves its tools, nothing preapproved).
 * A session saved with the tool preapproved (a list naming it, or `true`) shows no prompt, so its calls go through
 * unchecked until it is replaced.
 */
export function confirmsCards(entry: Pick<DispatcherEntry, "savedTools">) {
  const saved = entry.savedTools === true ? firstSavedTools : entry.savedTools;
  return !saved || !saved.includes("flowly_create_card");
}
/** Whether a dispatcher's session was started with this build's guard on a provider that keeps it (§3). */
export function guarded(entry: ToolMarks) {
  return entry.guard?.version === dispatcherGuardVersion && dispatcherProviderSupported(entry.guard.provider);
}
/** The charter version a dispatcher's session was started with; a record without one is version 0. */
export function charterVersion(entry: Pick<DispatcherEntry, "charter">) {
  return entry.charter ?? 0;
}
/** Whether a dispatcher's session was started with an older charter than this build's (§3). */
export function oldCharter(entry: Pick<DispatcherEntry, "charter">) {
  return charterVersion(entry) < dispatcherCharterVersion;
}

const emptyRecord = (): DispatcherRecord => ({ version: 2, workspaceId: null, groups: {} });

/**
 * A v1 record as v2: its session waits in `unassigned` until the migration picks its group (BOARD-GROUPS-SPEC §7),
 * with the workspace it lives in, so a later start in a new workspace leaves it reachable.
 */
function fromV1({ version: _, workspaceId, ...session }: z.infer<typeof recordV1Schema>): DispatcherRecord {
  const kept = !!session.agentId || !!session.previousAgentIds?.length || session.seenRevision !== undefined;
  const entry: DispatcherEntry = { ...session, ...(session.agentId && workspaceId ? { workspaceId } : {}) };
  return { version: 2, workspaceId, groups: {}, ...(kept ? { unassigned: entry } : {}) };
}

/** The workspace an entry's session lives in: its own, else (an entry written before it was kept) the record's. */
export function entryWorkspace(record: Pick<DispatcherRecord, "workspaceId">, entry: DispatcherEntry | undefined): string | null {
  return entry?.workspaceId ?? record.workspaceId;
}

/**
 * The record with `workspaceId` as the one new sessions start in. Entries with a session and no workspace of their own
 * keep the earlier one, which they lived in until now.
 */
function movedWorkspace(record: DispatcherRecord, workspaceId: string): DispatcherRecord {
  const old = record.workspaceId;
  if (old === workspaceId) return record;
  const pin = (entry: DispatcherEntry): DispatcherEntry => (old && entry.agentId && !entry.workspaceId ? { ...entry, workspaceId: old } : entry);
  return {
    ...record,
    workspaceId,
    groups: Object.fromEntries(Object.entries(record.groups).map(([id, entry]) => [id, pin(entry)])),
    ...(record.unassigned ? { unassigned: pin(record.unassigned) } : {}),
  };
}

/** Appends `ids` to the global list (dropping earlier copies), keeping the newest `globalPreviousAgentIdLimit`. */
function appendGlobal(list: readonly string[] | undefined, ids: readonly string[]) {
  return [...(list ?? []).filter((id) => !ids.includes(id)), ...ids].slice(-globalPreviousAgentIdLimit);
}

/** Every dispatcher session id the record names: global, then each group's earlier and current ones (§0). */
export function recordAgentIds(record: DispatcherRecord): string[] {
  const ids = [...(record.previousAgentIds ?? [])];
  const add = (entry: DispatcherEntry | undefined) => {
    if (!entry) return;
    ids.push(...(entry.previousAgentIds ?? []), ...(entry.pendingArchive ?? []));
    if (entry.agentId) ids.push(entry.agentId);
  };
  for (const entry of Object.values(record.groups)) add(entry);
  add(record.unassigned);
  return [...new Set(ids)];
}

/** The record with `groupId`'s entry gone; its session ids join the global list (§0: a deleted group's ids are kept). */
export function withoutGroup(record: DispatcherRecord, groupId: string): DispatcherRecord {
  const entry = record.groups[groupId];
  if (!entry) return record;
  const { [groupId]: _, ...groups } = record.groups;
  const ids = [...new Set([...(entry.previousAgentIds ?? []), ...(entry.pendingArchive ?? []), ...(entry.agentId ? [entry.agentId] : [])])];
  return { ...record, groups, ...(ids.length ? { previousAgentIds: appendGlobal(record.previousAgentIds, ids) } : {}) };
}

/** The unassigned v1 session moved to `groupId` (BOARD-GROUPS-SPEC §7 step 4); every field travels with it. */
function assigned(record: DispatcherRecord, groupId: string): DispatcherRecord {
  const { unassigned, ...rest } = record;
  if (!unassigned) return record;
  const existing = rest.groups[groupId];
  // Never happens in practice (a group gets an entry only after the migration ran); its session id is kept anyway.
  const displaced = existing?.agentId && existing.agentId !== unassigned.agentId ? [existing.agentId] : [];
  return {
    ...rest,
    ...(displaced.length ? { previousAgentIds: appendGlobal(rest.previousAgentIds, displaced) } : {}),
    groups: { ...rest.groups, [groupId]: existing ? { ...existing, ...unassigned } : unassigned },
    legacyGroupId: groupId,
  };
}

/**
 * The group whose chat shows the unstamped (v1) note rows (§0, §9): the group the v1 session moved to, else (a record
 * migrated before that was written, or none to migrate) the board's default group. Null when neither exists.
 */
export function legacyNoteGroup(record: Pick<DispatcherRecord, "legacyGroupId">, board: Pick<Board, "groups">): string | null {
  if (record.legacyGroupId) return record.legacyGroupId;
  return board.groups.find((g) => g.isDefault)?.id ?? null;
}

export type DispatcherMcpServer = { type: "http"; url: string; headers: Record<string, string> };
export type DispatcherDeps = {
  /** The `flowly-dispatcher` MCP server entry for this session (the tool service, sealed credential). */
  mcp: (identity: DispatcherIdentity) => Promise<DispatcherMcpServer>;
  /** The first message: the group's projects with their ids, open cards and ideas (§6). */
  summary: (groupId: string) => Promise<string>;
  /** The board: its groups (each dispatcher's group, the v1 migration, the group delete's checks). */
  board: () => Promise<Pick<Board, "groups" | "projects" | "tasks" | "links" | "umbrellaEntries" | "umbrellas" | "relayed">>;
  /** Saves what a sent batch relayed to the board's relay memory (UMBRELLA-SPEC §8); absent, it stays in memory only. */
  saveRelays?: (groupId: string, records: readonly RelayRecord[]) => Promise<void>;
  now?: () => number;
};

/** One relayed event in the board's relay memory (`Board.relayed`). */
export type RelayRecord = Board["relayed"][number];

/** The relay memory write (`DispatcherDeps.saveRelays`): one store transaction per sent batch that relayed (§8). */
export function saveRelaysTo(store: Pick<BoardStore, "transaction">) {
  return (groupId: string, records: readonly RelayRecord[]) =>
    store.transaction((board) => {
      board.relayed = rememberRelays(board.relayed, records.map((r) => ({ ...r, groupId })), board.groups.map((g) => g.id));
      return { value: undefined, changed: true };
    });
}

type AgentSnapshot = {
  status?: string | null;
  archivedAt?: string | null;
  pendingPermissions?: readonly unknown[] | null;
} | null | undefined;

/** After a send, Paseo may still report the dispatcher idle for a moment; no second send within this (as the composer's drain). */
export const SEND_COOLDOWN_MS = 8_000;
/** `agent.turn_ended` can arrive before Paseo's snapshot leaves "running": the first re-check after this. */
export const TURN_END_RETRY_MS = 2_000;
/** While notes stay held after a turn end, the re-checks slow down to at most one per this long (§7). */
export const RECHECK_MAX_MS = 60_000;
const recheckDelays = [TURN_END_RETRY_MS, 5_000, 15_000, 30_000, RECHECK_MAX_MS];

/**
 * The one test for a dead dispatcher (§3, ruling, Noah 2026-11-09): Paseo no longer returns it, or it is archived.
 * Every other status is the live one: `error`, and `closed` (Paseo stopped an idle process, or restarted; the next
 * message resumes it). Only a dead dispatcher is replaced.
 */
export function isDeadDispatcher(agent: AgentSnapshot): boolean {
  return !agent || !!agent.archivedAt;
}

/** The state of the stored dispatcher session as Flowly reads it (§3). */
export function dispatcherState(agent: AgentSnapshot): Exclude<DispatcherState, "none"> {
  if (isDeadDispatcher(agent)) return "ended";
  return agent?.status === "running" || agent?.status === "initializing" ? "running" : "idle";
}

const dispatcherRunning = () => new ToolError("DISPATCHER_RUNNING", "This group's dispatcher is already running. Open its chat instead of starting another.");
const groupNotFound = () => new ToolError("GROUP_NOT_FOUND", "No board group with that id.");
const dispatcherUnavailable = () =>
  new ToolError("DISPATCHER_UNAVAILABLE", "The dispatcher record could not be read, so the group was not deleted. Try again.");
const deleteFailed = (e: unknown) =>
  new ToolError("DELETE_FAILED", `Paseo did not archive the group's dispatcher, so the group was not deleted: ${e instanceof Error ? e.message : String(e)}`);
/** What `groups.delete` returns: the group, the default group its projects moved to, and those projects. */
export type GroupDeleted = { id: string; movedTo: string; projectIds: string[] };

/** The group `input` deletes, after the store's own refusals (BOARD-GROUPS-SPEC §2), checked on `board`. */
function deletable(board: Pick<Board, "groups">, input: GroupRemoval): Group {
  const group = board.groups.find((g) => g.id === input.id);
  if (!group) throw groupNotFound();
  if (group.revision !== input.revision) throw new ToolError("REVISION_CONFLICT", "This group changed. Reload it before saving.");
  if (group.isDefault) throw new ToolError("DEFAULT_REQUIRED", "The default group can't be deleted. Make another group the default first.");
  return group;
}

/**
 * A group's dispatcher's first message (§0, §6): each live member project's id, then their open cards and ideas,
 * without memory, and the umbrellas with a member in them by title and members only (UMBRELLA-SPEC §9).
 */
export function dispatcherSummary(board: Board, groupId: string): string {
  const live = board.projects.filter((p) => !p.archivedAt && p.groupId === groupId);
  const projects = live.map((p) => `- ${p.id}: ${p.title.replace(/\s+/g, " ").trim()}`);
  return [
    `${summaryMessagePrefix} Pass the projectId to every tool.`,
    "",
    "Projects of this group (projectId: title):",
    ...(projects.length ? projects : ["- none yet"]),
    "",
    exportMarkdown({ ...board, projects: live }, {}, { umbrellaBriefs: false, allProjects: board.projects }).trim(),
  ]
    .join("\n")
    .trim();
}

/**
 * Dispatchers below this charter version get `startRule` and `noteReplyRule` in every batch: the shim for those started
 * before charter versioning. Later charter bumps add no batch lines; an older dispatcher shows the Replace warning
 * instead (DISPATCHER-SPEC §7 version policy).
 */
const batchRulesBelow = 1;

/** What the proposal line reads of the store: a contract change entry's umbrella, source card, status and age. */
export type ProposalEntry = Pick<UmbrellaEntry, "umbrellaId" | "kind" | "status" | "sourceTaskId" | "createdAt">;

/**
 * The line under a card's note while it has a contract change waiting (UMBRELLA-SPEC §5 step 3): rendered from the
 * note's `proposal`, so it shows even when a later note on the same card took over the line. A held note is checked
 * against the store at delivery: the note names the umbrella and the card, so the entry is the card's newest contract
 * change there. Gone from `proposed` (the user answered it, or the card withdrew it) the line is dropped; with no
 * such entry to look at (store not read, entry deleted) the wording says "proposed", never "waiting".
 */
function proposalLine(taskId: string, p: NonNullable<DispatcherNote["proposal"]>, entries: readonly ProposalEntry[] | undefined): string | null {
  let entry: ProposalEntry | undefined;
  for (const e of entries ?? [])
    if (e.kind === "contract_change" && e.umbrellaId === p.umbrellaId && e.sourceTaskId === taskId && (!entry || e.createdAt >= entry.createdAt)) entry = e;
  if (entry && entry.status !== "proposed") return null;
  const flags = [p.conflict ? "conflicts with another pending proposal or an older contract" : "", p.mentions.length ? `roles mentioned: ${p.mentions.map((id) => `[${id}]`).join(", ")}` : ""].filter(Boolean);
  return `  Contract change ${entry ? "waiting for the user's answer" : "proposed"} (umbrella ${p.umbrellaId})${flags.length ? `: ${flags.join("; ")}` : ""}`;
}

/** One message for a batch of notes (§7); `charter` is the version of the dispatcher it goes to. */
export function noteMessage(
  notes: readonly DispatcherNote[],
  charter: number,
  /** The cards to relay each note's news to, by the news's event id (§5.8, UMBRELLA-SPEC §8); used from charter 7. */
  relays?: ReadonlyMap<string, Relay>,
  /** The store's contract change entries at delivery, for the proposal lines (see `proposalLine`); undefined when not read. */
  entries?: readonly ProposalEntry[],
): string {
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  return [
    `${noteMessagePrefix}${notes.length} ${notes.length === 1 ? "card" : "cards"}):`,
    ...notes.flatMap((n) => {
      const detail = [n.detail, n.later ? `then ${n.later}` : ""].filter(Boolean).map(oneLine).join("; ");
      const line = `- "${oneLine(n.title)}" [${n.taskId}] in project ${n.projectId}: ${n.kind}${detail ? ` — ${detail}` : ""}${n.earlier ? ` (+${n.earlier} earlier)` : ""}`;
      const proposed = n.proposal ? proposalLine(n.taskId, n.proposal, entries) : null;
      const lines = [line, ...(proposed ? [proposed] : [])];
      if (charter < relayCharterVersion || !relays) return lines;
      // One line per news item: the contract news first, then each umbrella news item, oldest first.
      const items = [...(n.contract ? [{ ...n.contract, label: "contract" as const }] : []), ...(n.umbrellaNews ?? []).map((u) => ({ ...u, label: "umbrella" as const }))];
      for (const news of items) {
        const relay = relays.get(news.eventId);
        if (relay?.targets.length) lines.push(relayLine(relay.targets, news.text, relay.leftOut, news.label, news.eventId));
      }
      return lines;
    }),
    ...(charter < batchRulesBelow ? [startRule, noteReplyRule] : []),
  ].join("\n");
}

/** One event's relay: the cards the line lists and how many eligible ones were left out past the limit. */
type Relay = { sourceTaskId: string; targets: readonly Pick<Task, "title" | "id">[]; leftOut: number };

/** What a group's note delivery needs from the shared dispatcher. */
type GroupHub = {
  /** The group's stored entry (after the v1 migration); undefined when it has none. */
  entry(groupId: string): Promise<DispatcherEntry | undefined>;
  now(): number;
  /** The board, read once per batch that has news to relay (§5.8). */
  board(): Promise<Pick<Board, "links" | "tasks" | "umbrellaEntries" | "umbrellas" | "relayed">>;
  /** Saves a sent batch's relays to the board (UMBRELLA-SPEC §8); a failure is the caller's to log. */
  saveRelays(groupId: string, records: readonly RelayRecord[]): Promise<void>;
  /** The batch the group's session received (the chat's note rows, §9.1). */
  sent(groupId: string, agentId: string, notes: readonly DispatcherNote[], at: string): void;
};

/**
 * One group's note delivery (§7): notes held for its session, the send cooldown, the turn-end chase and the start
 * window. Created lazily by `Dispatcher`, disposed on unload and on the group's delete.
 */
class GroupDispatcher {
  /** Notes waiting for the dispatcher's turn to end, one per card (merged with `mergeNotes`). */
  readonly held = new Map<string, DispatcherNote>();
  /** When Flowly last sent this dispatcher notes; null before the first send. */
  private lastSent: number | null = null;
  /** The one pending re-check (send cooldown or turn-end retry) and when it fires. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAt = 0;
  /** After a turn end, held notes are re-checked with a growing delay (`recheckDelays`) until they go out. */
  private chasing = false;
  private chaseStep = 0;
  /** The session id a start has stored but Paseo may not have created yet: notes for it are held, not dropped. */
  starting: string | null = null;
  private deliveries: Promise<unknown> = Promise.resolve();
  /**
   * News already relayed (event ids, oldest first) and who was relayed to, for the loop guards (§5.8). Seeded once from
   * the board's relay memory (`Board.relayed`, this group's), so a reload never relays an event twice (UMBRELLA-SPEC §8).
   */
  private readonly relayed = new Set<string>();
  private seeded = false;
  private recentRelays: { from: string; to: string; at: number }[] = [];
  disposed = false;
  constructor(
    readonly groupId: string,
    private readonly hub: GroupHub,
  ) {}

  /** Delivers a batch by state: idle → sent, running → held until its turn ends, down → dropped (§7). */
  deliver(notes: readonly DispatcherNote[], paseo: PaseoApi): Promise<void> {
    return this.serial(async () => {
      if (this.disposed) return;
      for (const note of notes) {
        const prev = this.held.get(note.taskId);
        this.held.delete(note.taskId);
        this.held.set(note.taskId, prev ? mergeNotes(prev, note, newsDropped) : note);
      }
      await this.flush(paseo, false);
    });
  }

  /** `agent.turn_ended` of this group's session: it sends what it held. */
  turnEnded(agentId: string, paseo: PaseoApi): Promise<void> {
    return this.serial(async () => {
      if (this.disposed || !this.held.size || agentId !== (await this.hub.entry(this.groupId))?.agentId) return;
      await this.flush(paseo, true);
    });
  }

  /** Delivers what is held, by the dispatcher's state now (a status read that sees idle, the end of a start). */
  kick(paseo: PaseoApi) {
    if (this.disposed) return;
    void this.serial(() => this.flush(paseo, false)).catch((e) => logFailure("Flowly dispatcher notes not delivered:", e));
  }

  /** Removes and returns the held notes of one project's cards (the project changed group, §0). */
  takeProject(projectId: string): DispatcherNote[] {
    const taken: DispatcherNote[] = [];
    for (const [taskId, note] of this.held)
      if (note.projectId === projectId) {
        taken.push(note);
        this.held.delete(taskId);
      }
    return taken;
  }

  /**
   * No more sends or re-checks; held notes are dropped (§7). On unload that is logged; `quiet` for a deleted group,
   * whose held notes are dropped by rule (§0).
   */
  dispose(quiet = false) {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (!quiet && !this.disposed && this.held.size)
      logFailure("Flowly dispatcher held notes dropped on unload:", new Error("plugin unloaded"), `${this.held.size} notes`);
    this.held.clear();
    this.disposed = true;
  }

  /**
   * Sends the held notes only when the dispatcher is idle with no pending permission and the send cooldown has
   * passed. A send without `activeTurnBehavior` interrupts a running turn and answers a pending permission
   * (Paseo's daemon defaults it to "interrupt" with `clearPendingPermissions`), so both hold the notes instead.
   */
  private async flush(paseo: PaseoApi, afterTurnEnd: boolean) {
    if (afterTurnEnd) {
      this.chasing = true;
      this.chaseStep = 0;
    }
    if (this.disposed || !this.held.size) return this.stopChase();
    let agentId: string | null, agent: AgentSnapshot, entry: DispatcherEntry | undefined;
    try {
      entry = await this.hub.entry(this.groupId);
      agentId = entry?.agentId ?? null;
      agent = agentId ? (await paseo.agents.ref(agentId).refresh())?.agent : null;
    } catch (e) {
      logFailure("Flowly dispatcher state unreadable; notes dropped:", e, `${this.held.size} notes`);
      this.held.clear();
      return this.stopChase();
    }
    // The reads let others run: a project's move (`takeProject`), the group's delete or unload may have emptied it.
    if (this.disposed || !this.held.size) return this.stopChase();
    // A start is under way (summary, store, create): hold; the start delivers when it ends.
    if (this.starting) return;
    const state = agentId ? dispatcherState(agent) : "none";
    // One started without this build's guard gets no notes, and is never woken: they stay held, and a fresh dispatcher's
    // board summary covers them (ruling, Noah 2026-11-09; §3).
    if ((state === "running" || state === "idle") && !guarded(entry ?? {})) return this.stopChase();
    if (state === "running" || (state === "idle" && agent?.pendingPermissions?.length)) {
      // The hook can fire before Paseo's snapshot leaves "running", and a later turn end may never come:
      // after a turn end, keep looking with a growing delay until the notes go out; without one (a batch that
      // arrived while the snapshot said running), look again slowly.
      this.recheck(paseo, this.chasing ? recheckDelays[Math.min(this.chaseStep++, recheckDelays.length - 1)] : RECHECK_MAX_MS);
      return;
    }
    if (state !== "idle" || !agentId) {
      // Only a dead dispatcher (or none) drops notes; the next one's board summary covers them.
      this.held.clear();
      return this.stopChase();
    }
    const wait = this.lastSent === null ? 0 : this.lastSent + SEND_COOLDOWN_MS - this.hub.now();
    if (wait > 0) {
      this.recheck(paseo, wait);
      return;
    }
    const notes = [...this.held.values()];
    this.held.clear();
    this.stopChase();
    let sentAt: number;
    const charter = charterVersion(entry ?? {});
    const relays = await this.relayTargets(paseo, notes, charter);
    const entries = await this.proposalEntries(notes);
    try {
      await paseo.agents.ref(agentId).send(noteMessage(notes, charter, relays, entries));
      sentAt = this.lastSent = this.hub.now();
    } catch (e) {
      logFailure("Flowly dispatcher notes not sent:", e, `${notes.length} notes`);
      return;
    }
    const records = this.recordRelays(relays, sentAt);
    try {
      this.hub.sent(this.groupId, agentId, notes, new Date(sentAt).toISOString());
    } catch (e) {
      logFailure("Flowly dispatcher chat notes not recorded:", e, `${notes.length} notes`);
    }
    // After the send: a failed save is logged and never blocks the batch (the in-memory set still holds the ids).
    if (records.length)
      await this.hub.saveRelays(this.groupId, records).catch((e) => logFailure("Flowly dispatcher relay memory not saved:", e, `${records.length} relays`));
  }

  /** The store's contract change entries, read at delivery when a note carries a proposal; undefined when not read (the line then says "proposed"). */
  private async proposalEntries(notes: readonly DispatcherNote[]): Promise<ProposalEntry[] | undefined> {
    if (!notes.some((n) => n.proposal)) return undefined;
    try {
      return (await this.hub.board()).umbrellaEntries.filter((e) => e.kind === "contract_change");
    } catch (e) {
      logFailure("Flowly dispatcher contract proposals unreadable:", e, `${notes.length} notes`);
      return undefined;
    }
  }

  /**
   * The live cards to relay each note's news to, by event id: contract news to siblings and related cards, umbrella news
   * to siblings only (§5.8, UMBRELLA-SPEC §8). Empty when none, unread, or already relayed.
   */
  private async relayTargets(paseo: PaseoApi, notes: readonly DispatcherNote[], charter: number) {
    const relays = new Map<string, Relay>();
    const news = notes.flatMap((n) => [
      ...(n.contract ? [{ taskId: n.taskId, eventId: n.contract.eventId, siblingsOnly: false }] : []),
      ...(n.umbrellaNews ?? []).map((u) => ({ taskId: n.taskId, eventId: u.eventId, siblingsOnly: true })),
    ]);
    if (!news.some((n) => !this.relayed.has(n.eventId)) || charter < relayCharterVersion) return relays;
    let fresh = news;
    try {
      const board = await this.hub.board();
      if (!this.seeded) {
        this.seeded = true;
        for (const r of board.relayed) if (r.groupId === this.groupId) this.relayed.add(r.id);
      }
      fresh = news.filter((n) => !this.relayed.has(n.eventId));
      if (!fresh.length) return relays;
      const liveWorkspaceIds = new Set<string>();
      for (const agent of await liveAgents(paseo)) if (!agent.archivedAt && !isSummarizer(agent) && agent.workspaceId) liveWorkspaceIds.add(agent.workspaceId);
      const now = this.hub.now();
      for (const n of fresh) {
        const { targets, leftOut } = contractRelayTargets({ board, sourceTaskId: n.taskId, liveWorkspaceIds, recent: this.recentRelays, now, siblingsOnly: n.siblingsOnly });
        if (targets.length) relays.set(n.eventId, { sourceTaskId: n.taskId, targets, leftOut });
      }
    } catch (e) {
      logFailure("Flowly dispatcher contract relay targets unreadable:", e, `${fresh.length} notes`);
      relays.clear();
    }
    return relays;
  }

  /**
   * Remembers what a sent batch relayed: the event ids (bounded) and who was relayed to, for the echo guard (§5.8).
   * Returns the records for the board's relay memory.
   */
  private recordRelays(relays: ReadonlyMap<string, Relay>, sentAt: number): RelayRecord[] {
    this.recentRelays = this.recentRelays.filter((r) => r.at >= sentAt - relayEchoMs);
    const at = new Date(sentAt).toISOString();
    const records: RelayRecord[] = [];
    for (const [eventId, relay] of relays) {
      this.relayed.add(eventId);
      for (const target of relay.targets) this.recentRelays.push({ from: relay.sourceTaskId, to: target.id, at: sentAt });
      records.push({ id: eventId, groupId: this.groupId, at, targets: relay.targets.map((t) => t.id) });
    }
    for (const id of this.relayed) {
      if (this.relayed.size <= relayedIdLimit) break;
      this.relayed.delete(id);
    }
    return records;
  }

  /** One pending re-check at a time: an earlier one wins, a later one is replaced by a sooner request. */
  private recheck(paseo: PaseoApi, ms: number) {
    if (this.disposed) return;
    const at = this.hub.now() + ms;
    if (this.retryTimer && this.retryAt <= at) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryAt = at;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.serial(() => this.flush(paseo, false)).catch((e) => logFailure("Flowly dispatcher notes not delivered:", e));
    }, ms);
  }

  private stopChase() {
    this.chasing = false;
    this.chaseStep = 0;
  }

  private serial(job: () => Promise<void>) {
    const run = this.deliveries.then(job, job);
    this.deliveries = run.catch(() => undefined);
    return run;
  }
}

export class Dispatcher {
  private cached: DispatcherRecord | null = null;
  private loading: Promise<DispatcherRecord> | null = null;
  /** The file on disk is still v1: the next migration writes it as v2, even with no group to hold its session yet. */
  private legacyFile = false;
  private writes: Promise<unknown> = Promise.resolve();
  /** The one queue for starts and replaces of every group (§0), so the shared workspace is made once. */
  private starts: Promise<unknown> = Promise.resolve();
  private readonly perGroup = new Map<string, GroupDispatcher>();
  /** Groups whose start or replace is running now (on the start queue), by how many (§5.5: the peer queue keeps their messages). */
  private readonly running = new Map<string, number>();
  /** One note batcher per group (§0, §7), made on a group's first stop once `batchWith` wired them. */
  private readonly batchers = new Map<string, NoteBatcher>();
  private batching: ((groupId: string) => NoteBatcher) | null = null;
  /**
   * Groups whose delivery `forgetGroup` dropped: a stop of theirs pushed late recreates no batcher or delivery. A group
   * read on the board again (a restore brought it back) leaves the set (`boardGroup`).
   */
  private readonly forgotten = new Set<string>();
  /** Per group after its last sweep: the earliest status-read look and the failure interval (0 when nothing failed; §3). */
  private readonly archiveRetries = new Map<string, { at: number; interval: number }>();
  /** Groups with a status-read retry queued now, so polls do not pile up retries. */
  private readonly retrying = new Set<string>();
  /** Per group: its recorded earlier sessions the last sweep saw live with requests open (§3, §9.4). */
  private readonly earlierWaiting = new Map<string, { agentId: string; count: number }[]>();
  /** The last error message logged per `<group> <session>` archive, so a repeated failure is logged once. */
  private readonly archiveErrors = new Map<string, string>();
  private disposed = false;
  /** The host's Dispatcher model setting (plan Q6); null falls back to `dispatcherDefaultModel`. Set by the plugin entry. */
  modelSetting: () => Promise<AgentModel | null> = async () => null;
  /** The notes of a batch a group's dispatcher received, and when (the chat's note rows, §9.1). Set by the plugin entry. */
  onSent: ((notes: readonly DispatcherNote[], at: string, to: { groupId: string; agentId: string }) => void) | null = null;
  /** The user's message reached a group's dispatcher (`dispatcher.send`, `dispatcher.what-next`): resets its peer chains (§5.5). */
  onUserMessage: ((groupId: string) => void) | null = null;
  /** A group was deleted: its queued peer messages are dropped (§5.5). */
  onGroupDeleted: ((groupId: string) => void) | null = null;
  constructor(
    readonly directory: string,
    private readonly deps: DispatcherDeps,
    /** The working folder (§2), from `dispatcherFolder`; never inside or next to `directory`. */
    readonly workspacePath: string,
  ) {}
  get path() {
    return join(this.directory, "dispatcher.json");
  }
  /** Where the dispatcher worked before it moved out of the data folder (§2); recognized, never reused, moved or deleted. */
  get legacyWorkspacePath() {
    return join(this.directory, "dispatcher");
  }

  /**
   * The stored record as v2; a v1 file reads with its session `unassigned` (not written until `migrate`). A corrupt file
   * is kept as `.invalid-<ms>` and read as empty (§1). Never reads the board, so a board write may call it.
   */
  async record(): Promise<DispatcherRecord> {
    if (this.cached) return this.cached;
    this.loading ??= this.load().then(
      (record) => {
        this.cached ??= record;
        return this.cached;
      },
      (e) => {
        // Not cached: the next call reads the file again.
        this.loading = null;
        throw e;
      },
    );
    return this.loading;
  }

  /**
   * The v1 → v2 migration (BOARD-GROUPS-SPEC §7 step 4): the unassigned session moves to the group with the most open
   * cards (ties: the first group), every field with it; with no group yet it stays unassigned, and a v1 file is still
   * written as v2. Idempotent. The plugin entry runs it after the board's group migration and after a storage
   * restore; every lifecycle call runs it too (`resolvedRecord`), so a crash between the two writes is repaired.
   */
  async migrate(board?: Pick<Board, "groups" | "projects" | "tasks">): Promise<void> {
    const record = await this.record();
    if (!record.unassigned && !this.legacyFile) return;
    const target = record.unassigned ? dispatcherTarget(board ?? (await this.deps.board())) : null;
    if (!target && !this.legacyFile) return;
    await this.save((r) => (target && r.unassigned ? assigned(r, target) : r));
    this.legacyFile = false;
  }

  /** The record after the v1 migration where it can run now; a migration that fails is logged and the record read as it is. */
  async resolvedRecord(): Promise<DispatcherRecord> {
    const record = await this.record();
    if (!record.unassigned && !this.legacyFile) return record;
    await this.migrate().catch((e) => logFailure("Flowly dispatcher record not migrated:", e));
    return this.record();
  }

  /** The group whose stored session is `agentId` (§4), with its entry and the workspace that session lives in; null for every other session. */
  async sessionOf(agentId: string): Promise<{ groupId: string; entry: DispatcherEntry; workspaceId: string | null } | null> {
    const record = await this.resolvedRecord();
    for (const [groupId, entry] of Object.entries(record.groups))
      if (entry.agentId === agentId) return { groupId, entry, workspaceId: entryWorkspace(record, entry) };
    return null;
  }

  /** A group's stored session and the workspace it lives in (`dispatcher.tail`, §9.3); null while there is none. */
  async groupSession(groupId: string): Promise<{ agentId: string; workspaceId: string } | null> {
    const record = await this.resolvedRecord();
    const entry = record.groups[groupId];
    const workspaceId = entryWorkspace(record, entry);
    return entry?.agentId && workspaceId ? { agentId: entry.agentId, workspaceId } : null;
  }

  /** Whether `path` is the dispatcher's folder, which never becomes a Flowly project (§2). */
  async ownsRoot(path: string) {
    const [own, legacy, other] = await Promise.all([this.workspacePath, this.legacyWorkspacePath, path].map((p) => realpath(p).catch(() => null)));
    return !!other && (other === own || other === legacy);
  }
  /** Every dispatcher session id ever recorded, once the record is loaded (for the note batcher, which cannot wait; §0). */
  allAgentIds(): string[] {
    return this.cached ? recordAgentIds(this.cached) : [];
  }
  /** The recorded session ids that are no group's current session (§0). */
  pastIds(): string[] {
    const current = new Set(Object.values(this.cached?.groups ?? {}).flatMap((e) => (e.agentId ? [e.agentId] : [])));
    return this.allAgentIds().filter((id) => !current.has(id));
  }
  /**
   * Whether `workspaceId` is a dispatcher workspace (the one new sessions start in, or one a recorded session lives
   * in); such a workspace is never bound to a card (§2).
   */
  async owns(workspaceId: string) {
    const record = await this.record();
    const entries = [...Object.values(record.groups), ...(record.unassigned ? [record.unassigned] : [])];
    return !!workspaceId && (record.workspaceId === workspaceId || entries.some((e) => e.workspaceId === workspaceId));
  }

  async status(paseo: PaseoApi, groupId: string): Promise<DispatcherStatus> {
    await this.boardGroup(groupId);
    const entry = (await this.resolvedRecord()).groups[groupId];
    const agentId = entry?.agentId;
    if (!entry || !agentId) return { state: "none", agentId: null };
    const found = await paseo.agents.ref(agentId).refresh();
    const state = dispatcherState(found?.agent);
    // Saved tools are fixed at create: say so when this build lists more, never restart it (§3).
    const live = state === "running" || state === "idle";
    const newTools = live && missesTools(entry);
    // Its tools are fixed at create too: one started without this build's guard keeps every route (§3).
    const unguarded = live && !guarded(entry);
    // Its charter is fixed at create too: say so when this build's is newer (§3).
    const outdated = live && oldCharter(entry);
    // A read is the chance to retry the archive of earlier sessions a start left live (§3), at most once a minute.
    // So is any recorded earlier session: Paseo revives one that is sent a prompt, and it may then wait on the user (§3, §9.4).
    if (!this.disposed && (entry.pendingArchive?.length || this.earlierIds(await this.record(), groupId).size))
      void this.retryPendingArchives(paseo, groupId).catch((e) => logFailure("Flowly dispatcher pending archives not retried:", e, groupId));
    // A read that sees it idle is a chance to deliver what is held (§7).
    const group = this.perGroup.get(groupId);
    if (state === "idle" && group?.held.size && !this.disposed) group.kick(paseo);
    const waiting = this.earlierWaiting.get(groupId);
    return { state, agentId, ...(waiting?.length ? { earlierWaiting: waiting } : {}), ...(newTools ? { newTools: true as const } : {}), ...(outdated ? { oldCharter: true as const } : {}), ...(unguarded ? { unguarded: true as const } : {}) };
  }

  /** Starts a group's dispatcher session; one at a time for all groups, refused unless its stored one is dead (§0, §3). */
  start(paseo: PaseoApi, raw: { groupId: string; provider?: string; modeId?: string }): Promise<{ agentId: string }> {
    const input = dispatcherStartInputSchema.parse(raw);
    return this.queued(async () => {
      const group = await this.boardGroup(input.groupId);
      const model = await this.model(group, input);
      // Only a provider that can withhold the routes to a card's asks (ruling, Noah 2026-11-09; §3).
      if (!dispatcherProviderSupported(model.provider)) throw new ToolError("DISPATCHER_PROVIDER_UNSUPPORTED", dispatcherProviderReason);
      return this.run(paseo, group, model);
    });
  }

  /**
   * Replace dispatcher (§3, ruling Noah 2026-11-09): the user's confirmed click on a group's unguarded dispatcher, or
   * on one that misses this build's tools or started with an older charter. Archives exactly that session (the group's stored one, by the id the user
   * saw), then starts a new guarded one as Start does. Refused for a dispatcher current on guard, tools and charter, or when the
   * group's stored one is not the id given. With `deleteGroup` and the sweep after every start (`sweepGroup`, which
   * archives only the group's earlier recorded sessions Paseo still lists live), the only ways Flowly archives a dispatcher.
   */
  replace(paseo: PaseoApi, raw: { groupId: string; agentId: string }): Promise<{ agentId: string }> {
    const { groupId, agentId } = dispatcherReplaceInputSchema.parse(raw);
    return this.queued(async () => {
      const group = await this.boardGroup(groupId);
      const entry = (await this.resolvedRecord()).groups[groupId];
      if (!entry?.agentId || entry.agentId !== agentId) throw new ToolError("DISPATCHER_CHANGED", "The dispatcher changed meanwhile; nothing was replaced.");
      // A guarded one is replaced only when it misses this build's tools or has an older charter (Ruling, Noah 2026-11-09, 2026-11-14).
      if (guarded(entry) && !missesTools(entry) && !oldCharter(entry)) throw new ToolError("DISPATCHER_GUARDED", "This dispatcher has the current guard, tools and charter; Flowly does not replace it.");
      const model = await this.model(group, {});
      if (!dispatcherProviderSupported(model.provider)) throw new ToolError("DISPATCHER_PROVIDER_UNSUPPORTED", dispatcherProviderReason);
      // Archived inside the start, after every step that can fail but the session create (§3).
      return this.run(paseo, group, model, agentId);
    });
  }

  private queued<T>(job: () => Promise<T>): Promise<T> {
    const run = this.starts.then(job);
    this.starts = run.catch(() => undefined);
    return run;
  }

  /** The board group `groupId`, else GROUP_NOT_FOUND (§0, §8). */
  private async boardGroup(groupId: string): Promise<Group> {
    const group = (await this.deps.board()).groups.find((g) => g.id === groupId);
    if (!group) throw groupNotFound();
    this.forgotten.delete(groupId);
    return group;
  }

  /** The passed `provider/model`, else the group's Dispatcher model, else the host setting, else the server default (§0, §3). */
  private async model(group: Group, input: { provider?: string; modeId?: string }): Promise<{ provider: string; modeId?: string; thinking?: string }> {
    if (input.provider) return { provider: input.provider, ...(input.modeId ? { modeId: input.modeId } : {}) };
    // The host setting is read only when the group has no model of its own.
    const host = group.defaults?.dispatcherModel
      ? null
      : await this.modelSetting().catch((e) => {
          logFailure("Flowly dispatcher model setting unreadable; using the default:", e);
          return null;
        });
    const model = effectiveDispatcherModel(group, host);
    const modeId = input.modeId ?? model.mode;
    return { provider: `${model.provider}/${model.model}`, ...(modeId ? { modeId } : {}), ...(model.thinking ? { thinking: model.thinking } : {}) };
  }

  /**
   * Starts a group's dispatcher; `replacing` is the unguarded session Replace archives (§3). The folder, workspace, MCP
   * server and board summary come first; then the old session is archived (a failed archive starts nothing), and only
   * then is the new session stored and created. A crash or failed save after the archive leaves the record naming the
   * archived session: ended, never a live session Flowly no longer tracks. A group deleted meanwhile gets nothing
   * stored, and a session made for it is archived. Once the new session is created, the group's earlier recorded
   * sessions Paseo still lists live are archived (`sweepGroup`); that never fails the start.
   */
  private async run(paseo: PaseoApi, group: Group, input: { provider: string; modeId?: string; thinking?: string }, replacing?: string) {
    this.running.set(group.id, (this.running.get(group.id) ?? 0) + 1);
    try {
      return await this.runStart(paseo, group, input, replacing);
    } finally {
      const left = (this.running.get(group.id) ?? 1) - 1;
      if (left > 0) this.running.set(group.id, left);
      else this.running.delete(group.id);
    }
  }

  /**
   * Whether `groupId`'s dispatcher is being started or replaced now: its record or session may name an archived or
   * not-yet-created session for a moment, so the peer queue keeps that group's messages (§5.5).
   */
  starting(groupId: string): boolean {
    return this.running.has(groupId);
  }

  private async runStart(paseo: PaseoApi, group: Group, input: { provider: string; modeId?: string; thinking?: string }, replacing?: string) {
    const groupId = group.id;
    const stored = await this.resolvedRecord();
    const current = stored.groups[groupId]?.agentId;
    // Only this group's session counts: another group's dead one never makes room here (§0).
    if (current && current !== replacing && !isDeadDispatcher((await paseo.agents.ref(current).refresh())?.agent)) throw dispatcherRunning();
    const workspaceId = await this.workspace(paseo, stored);
    const before = await this.record();
    const previous = before.groups[groupId];
    const agentId = randomUUID();
    const notes = this.groupState(groupId);
    // Held from before the board summary is taken: a note that arrives while it is written, or before the new id
    // is stored, waits for the new session instead of reaching (and being dropped for) the dead one (§7).
    notes.starting = agentId;
    // What is held now is on the board the summary reads; later notes are kept (one may repeat the summary).
    const covered = [...notes.held];
    try {
      const [mcp, summary] = await Promise.all([this.deps.mcp({ agentId, workspaceId, groupId }), this.deps.summary(groupId)]);
      if (replacing) await this.archiveReplaced(paseo, replacing);
      else if (previous?.agentId) await this.stillDead(paseo, previous.agentId);
      // A group deleted meanwhile gets no entry back (§0).
      if (!(await this.onBoard(groupId))) throw groupNotFound();
      const now = this.deps.now?.() ?? Date.now();
      // Stored first: the session's first tool calls already pass the caller check (§4).
      // Saved with its tools (§3); a record without the mark is a dispatcher from before, served by the open hook.
      await this.save((r) =>
        withSession(r, groupId, {
          agentId,
          workspaceId,
          startedAt: new Date(now).toISOString(),
          savedTools: [...dispatcherToolNames],
          guard: { version: dispatcherGuardVersion, provider: input.provider.split("/")[0] },
          charter: dispatcherCharterVersion,
        }),
      );
      for (const [taskId, held] of covered) if (notes.held.get(taskId) === held) notes.held.delete(taskId);
      await this.create(paseo, { workspaceId, group, agentId, mcp, summary, input, previous, previousGlobal: before.previousAgentIds, replaced: !!replacing });
      await this.lateStart(paseo, groupId, agentId);
      // One live dispatcher per group (§3): a lookup that missed an earlier session (read as dead) must not leave it live.
      // Never fails the start: the new session is stored and created (§3).
      await this.sweepGroup(paseo, groupId).catch((e) => logFailure("Flowly dispatcher sweep failed:", e, groupId));
    } finally {
      notes.starting = null;
      // Notes held meanwhile go out by the dispatcher's state now (the new one, or the one a refused start kept).
      if (!this.disposed) notes.kick(paseo);
    }
    return { agentId };
  }

  /** Whether the board still has `groupId`. */
  private async onBoard(groupId: string) {
    return (await this.deps.board()).groups.some((g) => g.id === groupId);
  }

  /**
   * A start that finished after its group was deleted (§0): its entry is removed (the ids join the global list) and
   * the session just made is archived, as for a refused create. `deleteGroup` shares the start queue, so this covers
   * only a delete that bypassed it (a bare `store.deleteGroup`, or a board restore).
   */
  private async lateStart(paseo: PaseoApi, groupId: string, agentId: string) {
    if (await this.onBoard(groupId)) return;
    await this.save((r) => (r.groups[groupId]?.agentId === agentId ? withoutGroup(r, groupId) : r));
    await paseo.agents
      .ref(agentId)
      .archive()
      .catch((e) => logFailure("Flowly dispatcher of a deleted group not archived:", e, agentId));
    throw new ToolError("GROUP_NOT_FOUND", "The group was deleted while its dispatcher started; the new session was archived.");
  }

  /**
   * The stored dispatcher is being replaced: read it again just before; a session that came back meanwhile (restored
   * from the archive) refuses the start. A dead one is already archived or gone, so Flowly archives nothing.
   */
  private async stillDead(paseo: PaseoApi, agentId: string) {
    if (!isDeadDispatcher((await paseo.agents.ref(agentId).refresh())?.agent)) throw dispatcherRunning();
  }

  /**
   * Retries the archive of a group's pending earlier sessions (§3), on the start queue, once the group's retry interval
   * since its last sweep has passed (`archiveRetries`; none recorded, as after a plugin load, retries now); nothing
   * when none is pending. A sweep that fails outright counts as one that left ids pending.
   */
  retryPendingArchives(paseo: PaseoApi, groupId: string): Promise<void> {
    if (this.disposed || this.retrying.has(groupId)) return Promise.resolve();
    const due = this.archiveRetries.get(groupId);
    if (due && this.now() < due.at) return Promise.resolve();
    this.retrying.add(groupId);
    return this.queued(async () => {
      try {
        if (this.disposed) return;
        const record = await this.record();
        if (!record.groups[groupId]?.pendingArchive?.length && !this.earlierIds(record, groupId).size) return;
        await this.sweepGroup(paseo, groupId).catch((e: unknown) => {
          this.swept(groupId, true);
          throw e;
        });
      } finally {
        this.retrying.delete(groupId);
      }
    });
  }

  /** The group's recorded earlier sessions: its earlier and pending ids and the global ones, never any group's current session. */
  private earlierIds(record: DispatcherRecord, groupId: string): Set<string> {
    const entry = record.groups[groupId];
    if (!entry) return new Set();
    const current = new Set([...Object.values(record.groups), ...(record.unassigned ? [record.unassigned] : [])].flatMap((e) => (e.agentId ? [e.agentId] : [])));
    return new Set([...(entry.previousAgentIds ?? []), ...(entry.pendingArchive ?? []), ...(record.previousAgentIds ?? [])].filter((id) => !current.has(id)));
  }

  /**
   * After a sweep: ids whose archive failed double the group's retry interval (capped); otherwise the next look is one
   * minute away (`PENDING_ARCHIVE_RETRY_MS`), which also bounds how often a status read lists the agents.
   */
  private swept(groupId: string, pending: boolean) {
    if (!pending) {
      this.archiveRetries.set(groupId, { at: this.now() + PENDING_ARCHIVE_RETRY_MS, interval: 0 });
      return;
    }
    const last = this.archiveRetries.get(groupId);
    const interval = last?.interval ? Math.min(last.interval * 2, PENDING_ARCHIVE_RETRY_MAX_MS) : PENDING_ARCHIVE_RETRY_MS;
    this.archiveRetries.set(groupId, { at: this.now() + interval, interval });
  }

  /**
   * One live dispatcher per group (§3): archives every idle or closed session with no request open (never one running or
   * waiting on the user: it stays pending) that Paseo lists live (background workspaces included) that
   * is one of this group's earlier recorded dispatcher sessions (its earlier or pending ids, or the record's global
   * ones), carries the dispatcher labels of this group, and is no group's current session. Never an unrecorded
   * session, a card's, another group's or a workspace. Archives that fail are logged and kept in the entry's
   * `pendingArchive`; a listing that fails keeps the group's earlier ids there. Runs on the start queue; never throws
   * for Paseo's failures.
   */
  private async sweepGroup(paseo: PaseoApi, groupId: string) {
    const record = await this.record();
    const entry = record.groups[groupId];
    if (!entry) return;
    const recorded = this.earlierIds(record, groupId);
    if (!recorded.size) {
      this.earlierWaiting.delete(groupId);
      this.swept(groupId, false);
      return this.savePending(groupId, []);
    }
    let live: Awaited<ReturnType<typeof liveAgents>>;
    try {
      live = await liveAgents(paseo);
    } catch (e) {
      logFailure("Flowly dispatcher earlier sessions not listed:", e, groupId);
      // The pending ids stay first; the group's earlier ids (newest first kept) only fill the room left under the cap.
      const kept = [...new Set(entry.pendingArchive ?? [])];
      const room = Math.max(0, previousAgentIdLimit - kept.length);
      const added = (entry.previousAgentIds ?? []).filter((id) => !kept.includes(id) && id !== entry.agentId);
      this.swept(groupId, true);
      return this.savePending(groupId, [...kept, ...(room ? added.slice(-room) : [])]);
    }
    const failed: string[] = [];
    const waiting: { agentId: string; count: number }[] = [];
    const held: string[] = [];
    for (const agent of live) {
      if (!recorded.has(agent.id) || agent.archivedAt) continue;
      const ref = paseo.agents.ref(agent.id);
      // The listing carries labels; should one come without them, read the agent itself.
      const labels = agent.labels ?? (await ref.refresh().catch(() => null))?.agent?.labels;
      if (labels?.["flowly-dispatcher"] !== "1" || labels["flowly-dispatcher-group"] !== groupId) continue;
      // Never while it runs or a request is open: the user may be answering it (§3, §9.4).
      const count = pendingRequests(agent).length;
      if (agent.status === "running" || agent.status === "initializing" || count > 0) {
        held.push(agent.id);
        if (count > 0) waiting.push({ agentId: agent.id, count });
        continue;
      }
      const key = `${groupId} ${agent.id}`;
      try {
        await ref.archive();
        this.archiveErrors.delete(key);
      } catch (e) {
        // Logged the first time, and again only when the error changes; the id stays pending either way.
        const message = e instanceof Error ? e.message : String(e);
        if (this.archiveErrors.get(key) !== message) logFailure("Flowly dispatcher earlier session not archived:", e, `${agent.id} group ${groupId}`);
        this.archiveErrors.set(key, message);
        failed.push(agent.id);
      }
    }
    for (const key of this.archiveErrors.keys()) if (key.startsWith(`${groupId} `) && !failed.includes(key.slice(groupId.length + 1))) this.archiveErrors.delete(key);
    if (waiting.length) this.earlierWaiting.set(groupId, waiting);
    else this.earlierWaiting.delete(groupId);
    this.swept(groupId, failed.length > 0);
    await this.savePending(groupId, [...failed, ...held]);
  }

  /** Writes the group's `pendingArchive` as `ids` (never its current session; none removes the field), unless unchanged. */
  private async savePending(groupId: string, ids: readonly string[]) {
    const pending = (entry: DispatcherEntry) => [...new Set(ids)].filter((id) => id !== entry.agentId).slice(0, previousAgentIdLimit);
    const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
    const entry = (await this.record()).groups[groupId];
    if (!entry || same(entry.pendingArchive ?? [], pending(entry))) return;
    await this.save((r) => {
      const at = r.groups[groupId];
      if (!at) return r;
      const { pendingArchive: _, ...rest } = at;
      const next = pending(at);
      return { ...r, groups: { ...r.groups, [groupId]: next.length ? { ...rest, pendingArchive: next } : rest } };
    });
  }

  /** Replace's archive of exactly that session (unless already dead), before the record changes; a failure starts nothing. */
  private async archiveReplaced(paseo: PaseoApi, agentId: string) {
    const ref = paseo.agents.ref(agentId);
    try {
      if (!isDeadDispatcher((await ref.refresh())?.agent)) await ref.archive();
    } catch (e) {
      logFailure("Flowly dispatcher not archived for replace:", e, agentId);
      throw new ToolError("REPLACE_FAILED", `Paseo did not archive the dispatcher session: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Puts the group's earlier entry back (its session, marks and history) after a start that made no session. */
  private restore(groupId: string, workspaceId: string, previous: DispatcherEntry | undefined, previousGlobal: string[] | undefined) {
    return this.save((r) => {
      const { previousAgentIds: _, savedTools: __, guard: ___, charter: _________, agentId: ____, startedAt: _____, workspaceId: ________, pendingArchive: pendingNow, ...marks } = r.groups[groupId] ?? {};
      const pending = [...new Set([...(previous?.pendingArchive ?? []), ...(pendingNow ?? [])])].slice(-previousAgentIdLimit);
      const back: DispatcherEntry = {
        ...marks,
        agentId: previous?.agentId ?? null,
        startedAt: previous?.startedAt ?? null,
        ...(previous?.workspaceId ? { workspaceId: previous.workspaceId } : {}),
        ...(previous?.savedTools ? { savedTools: previous.savedTools } : {}),
        ...(previous?.guard ? { guard: previous.guard } : {}),
        ...(previous?.charter !== undefined ? { charter: previous.charter } : {}),
        ...(previous?.previousAgentIds ? { previousAgentIds: previous.previousAgentIds } : {}),
        ...(pending.length ? { pendingArchive: pending } : {}),
      };
      const { [groupId]: ______, ...others } = r.groups;
      const empty = !back.agentId && !back.startedAt && Object.keys(back).length === 2;
      const { previousAgentIds: _______, ...rest } = r;
      return {
        ...rest,
        workspaceId,
        groups: empty ? others : { ...others, [groupId]: back },
        ...(previousGlobal ? { previousAgentIds: previousGlobal } : {}),
      };
    });
  }

  private async create(
    paseo: PaseoApi,
    { workspaceId, group, agentId, mcp, summary, input, previous, previousGlobal, replaced }: {
      workspaceId: string;
      group: Group;
      agentId: string;
      mcp: DispatcherMcpServer;
      summary: string;
      input: { provider: string; modeId?: string; thinking?: string };
      previous: DispatcherEntry | undefined;
      previousGlobal: string[] | undefined;
      /** Replace archived the earlier session already: it stays archived, and the user starts a new one (§3). */
      replaced: boolean;
    },
  ) {
    try {
      await paseo.workspaces.ref(workspaceId).agents.create({
        agentId,
        idempotencyKey: `flowly-dispatcher:${agentId}`,
        config: {
          provider: input.provider,
          ...(input.modeId ? { modeId: input.modeId } : {}),
          ...(input.thinking ? { thinkingOptionId: input.thinking } : {}),
          systemPrompt: dispatcherCharter(group),
          // No route to a card's ask (§3): Paseo's agent tools are withheld, and the built-in tools are an allowlist.
          // `--strict-mcp-config` (a null value is a bare flag) loads only the MCP servers Paseo passes (its own and its
          // plugins'), none from Claude Code's user, project, plugin or cloud configuration.
          // The SDK's `options` is the session's `providerOptions`, validated by Claude's provider schema.
          options: { disallowedTools: [...dispatcherWithheldTools], extraArgs: { tools: dispatcherBuiltinTools.join(","), "strict-mcp-config": null } },
          // Saved with the session and its card tools preapproved, so they never prompt (they are gated by the
          // "Agents create and edit cards" switch); Paseo checks each grant's server is in this same request (§3).
          // `dispatcherConfirmedToolNames` (flowly_create_project) are left out: the user confirms each call.
          mcpServers: { [dispatcherServerName]: mcp },
          toolPolicy: { preapproved: dispatcherToolNames.map((tool) => ({ kind: "mcp" as const, server: dispatcherServerName, tool })) },
        },
        title: dispatcherSessionTitle(group),
        labels: { "flowly-dispatcher": "1", "flowly-dispatcher-group": group.id },
        prompt: summary,
      });
    } catch (e) {
      const made = await paseo.agents
        .ref(agentId)
        .refresh()
        .then((found) => !!found?.agent)
        .catch(() => false);
      if (!made) {
        await this.restore(group.id, workspaceId, previous, previousGlobal);
        logFailure("Flowly dispatcher not started:", e, `workspace ${workspaceId}`);
        const reason = e instanceof Error ? e.message : String(e);
        throw new ToolError(
          "START_FAILED",
          replaced
            ? `Paseo did not start the new dispatcher: ${reason}. The old dispatcher was archived; start a new one.`
            : `Paseo did not start the dispatcher: ${reason}`,
        );
      }
    }
  }

  /**
   * The workspace new sessions start in while Paseo still returns it; else a new background directory workspace (§2).
   * Never archived. Other groups' live sessions keep the workspace they live in (their entry's `workspaceId`).
   */
  private async workspace(paseo: PaseoApi, record: DispatcherRecord) {
    await this.prepareFolder();
    if (record.workspaceId) {
      const found = await paseo.workspaces.ref(record.workspaceId).refresh();
      // Reused only while it is in the dispatcher folder: one in the old in-data folder (or anywhere else) is left as it is.
      if (found && !found.archivingAt && (await this.inFolder(found.workspaceDirectory))) return record.workspaceId;
    }
    const id = await createDirectoryWorkspace(paseo, {
      title: DISPATCHER_TITLE,
      idempotencyKey: `flowly-dispatcher-workspace:${randomUUID()}`,
      path: this.workspacePath,
      background: true,
    });
    await this.save((r) => movedWorkspace(r, id));
    return id;
  }

  /**
   * Checks the folder before any use (reuse included) and makes it (§2): as given, then where its existing part really
   * leads (so a link creates nothing in the data folder), then again on real paths once it exists. The folder and its
   * parent end up mode 0700, also when they existed before.
   */
  private async prepareFolder() {
    const problem = dispatcherFolderProblem(this.workspacePath, this.directory);
    if (problem) throw this.folderRefused(problem);
    const data = await realpath(this.directory).catch(() => resolve(this.directory));
    const projected = await projectedPath(this.workspacePath);
    if (!projected) throw this.folderRefused("a link on its path points nowhere");
    const ahead = dispatcherFolderProblem(projected, data);
    if (ahead) throw this.folderRefused(ahead);
    await mkdir(this.workspacePath, { recursive: true, mode: 0o700 });
    const linked = dispatcherFolderProblem(await realpath(this.workspacePath), data);
    if (linked) throw this.folderRefused(linked);
    await chmod(dirname(this.workspacePath), 0o700);
    await chmod(this.workspacePath, 0o700);
  }
  private async inFolder(directory: string | undefined) {
    if (!directory) return false;
    const [own, other] = await Promise.all([realpath(this.workspacePath).catch(() => null), realpath(directory).catch(() => null)]);
    return !!own && own === other;
  }
  private folderRefused(problem: string) {
    logFailure("Flowly dispatcher folder refused:", new Error(problem), this.workspacePath);
    return new ToolError("START_FAILED", `The dispatcher folder can't be used: ${problem}.`);
  }

  /** A group's note delivery, made on first use. */
  private groupState(groupId: string): GroupDispatcher {
    let group = this.perGroup.get(groupId);
    if (!group) {
      group = new GroupDispatcher(groupId, {
        entry: async (id) => (await this.resolvedRecord()).groups[id],
        now: () => this.now(),
        board: () => this.deps.board(),
        saveRelays: async (id, records) => this.deps.saveRelays?.(id, records),
        sent: (id, agentId, notes, at) => this.onSent?.(notes, at, { groupId: id, agentId }),
      });
      if (this.disposed) group.disposed = true;
      this.perGroup.set(groupId, group);
    }
    return group;
  }

  /** Delivers a batch to a group's dispatcher by its state: idle → sent, running → held until its turn ends, down → dropped (§7). */
  deliver(groupId: string, notes: readonly DispatcherNote[], paseo: PaseoApi): Promise<void> {
    if (this.disposed || this.forgotten.has(groupId)) return Promise.resolve();
    return this.groupState(groupId).deliver(notes, paseo);
  }

  /** Wires one note batcher per group (§0, §7); `make` builds a group's batcher on its first stop. Set by `wireDispatcher`. */
  batchWith(make: (groupId: string) => NoteBatcher) {
    this.batching = make;
  }

  /** A group's batcher, made on first use; none before `batchWith`, after unload, or for a deleted group. */
  private batcher(groupId: string): NoteBatcher | null {
    if (this.disposed || !this.batching || this.forgotten.has(groupId)) return null;
    let batcher = this.batchers.get(groupId);
    if (!batcher) {
      batcher = this.batching(groupId);
      this.batchers.set(groupId, batcher);
    }
    return batcher;
  }

  /**
   * Stops from the bus (§0, §7): each goes to the batcher of its project's group as the commit had it, so one group's
   * notes, cooldown and start window never touch another's. A stop of a project with no group (a board before its
   * group migration) has no dispatcher to hear it and is dropped, as is one of a deleted group (committed before the
   * delete, pushed after it): `batcher` makes none for it.
   */
  pushStops(facts: readonly BusFact[]) {
    const byGroup = new Map<string, BusFact[]>();
    for (const fact of facts) {
      if (fact.kind !== "board" || !fact.groupId) continue;
      const list = byGroup.get(fact.groupId);
      if (list) list.push(fact);
      else byGroup.set(fact.groupId, [fact]);
    }
    for (const [groupId, list] of byGroup) this.batcher(groupId)?.push(list);
  }

  /**
   * A project changed group (§0: `projects.set-group`, a group delete moving it to the default): both layers of its
   * cards' pending notes, every other group's held notes and batcher buffer, move to `toGroupId`'s batcher (held ones
   * first, so the newer buffered note wins the merge). They are dropped when that group has no dispatcher session
   * recorded and none starting; an ended one drops them at delivery, as it drops every note (§7).
   */
  async projectMoved(projectId: string, toGroupId: string): Promise<void> {
    if (this.disposed) return;
    let live: boolean;
    try {
      live = !!(await this.resolvedRecord()).groups[toGroupId]?.agentId || !!this.perGroup.get(toGroupId)?.starting;
    } catch {
      // An unreadable record has no session to hear them either.
      live = false;
    }
    if (this.disposed) return;
    const held: DispatcherNote[] = [];
    const buffered: DispatcherNote[] = [];
    for (const [groupId, group] of this.perGroup) if (groupId !== toGroupId) held.push(...group.takeProject(projectId));
    for (const [groupId, batcher] of this.batchers) if (groupId !== toGroupId) buffered.push(...batcher.takeProject(projectId));
    if (live) this.batcher(toGroupId)?.pushNotes([...held, ...buffered]);
  }

  /** `agent.turn_ended` of any session: a group's own dispatcher sends what it held. */
  async turnEnded(agentId: string, paseo: PaseoApi): Promise<void> {
    if (this.disposed || ![...this.perGroup.values()].some((g) => g.held.size)) return;
    const own = await this.sessionOf(agentId);
    if (own) await this.groupState(own.groupId).turnEnded(agentId, paseo);
  }

  /** Drops a deleted group's note delivery and batcher; its held and buffered notes are dropped (§0), later stops too. */
  forgetGroup(groupId: string) {
    this.forgotten.add(groupId);
    this.perGroup.get(groupId)?.dispose(true);
    this.perGroup.delete(groupId);
    this.batchers.get(groupId)?.dispose();
    this.batchers.delete(groupId);
  }

  /**
   * `groups.delete` with its dispatcher (§0, BOARD-GROUPS-SPEC §2), on the start/replace queue so no start of that
   * group runs meanwhile. In order: the store's own refusals checked first (so a doomed delete archives nothing);
   * refused while the group's session is running (`DISPATCHER_RUNNING`); a live session archived (a failed archive
   * refuses with `DELETE_FAILED`, nothing changed); the record written (entry removed, its ids kept in the global
   * list); then the board (projects to the default group, the group removed, the revision checked again); then the
   * group's delivery dropped and its projects' pending notes moved. A dead session is not archived, and the workspace
   * never is. When the board write fails after the record write, the group stays with no entry and reads `none`.
   * The store's refusals are checked again on a fresh board read right before the archive, so a group edited meanwhile
   * archives nothing; a board write refused after the archive says the session was already archived.
   */
  deleteGroup(
    paseo: PaseoApi,
    input: GroupRemoval,
    store: { deleteGroup(input: GroupRemoval): Promise<GroupDeleted> },
    options: { refuseLive?: boolean } = {},
  ): Promise<GroupDeleted> {
    return this.queued(async () => {
      const board = await this.deps.board();
      const group = deletable(board, input);
      const record = await this.resolvedRecord().catch((e: unknown) => {
        logFailure("Flowly dispatcher record not read for a group delete:", e);
        throw dispatcherUnavailable();
      });
      // The v1 session could not move yet (its migration failed): the group it would move to keeps it (§7 step 4).
      if (record.unassigned?.agentId && dispatcherTarget(board) === group.id) throw dispatcherUnavailable();
      const agentId = record.groups[group.id]?.agentId;
      // The dispatcher's tool never archives a live session: it refuses instead, inside this queue (DISPATCHER-SPEC §0).
      if (agentId && options.refuseLive) {
        const agent = await paseo.agents.ref(agentId).refresh().then((r) => r?.agent).catch((e: unknown) => {
          logFailure("Flowly dispatcher not read for a group delete:", e, agentId);
          throw new ToolError("DELETE_FAILED", "Flowly could not read this group's dispatcher, so the group was not deleted. Try again.", true);
        });
        if (!isDeadDispatcher(agent)) throw new ToolError("GROUP_BUSY", "This group has a live dispatcher. Ask the user to delete the group in Flowly, which archives it.");
      }
      // The tool path (refuseLive) never archives: it found the session dead above, and a second read could see it live.
      const archived = agentId && !options.refuseLive ? await this.archiveForDelete(paseo, agentId, async () => void deletable(await this.deps.board(), input)) : false;
      await this.save((r) => withoutGroup(r, group.id));
      let deleted: GroupDeleted;
      try {
        deleted = await store.deleteGroup(input);
      } catch (e) {
        if (!archived) throw e;
        const message = `${e instanceof Error ? e.message : String(e)} The group's dispatcher session was already archived.`;
        throw e instanceof ToolError ? new ToolError(e.code, message, e.retryable) : new Error(message);
      }
      // By decision (2026-11-10): the deleted group's held and buffered notes are dropped, not moved with its
      // projects: its delivery is forgotten before `projectMoved` runs, so there is nothing of it left to move.
      this.forgetGroup(group.id);
      this.onGroupDeleted?.(group.id);
      for (const projectId of deleted.projectIds) await this.projectMoved(projectId, deleted.movedTo);
      return deleted;
    });
  }

  /**
   * A group delete's archive of its session (§0): refused while it runs, skipped when it is dead; a failure refuses the
   * delete. `verify` re-checks the delete on a fresh board read; nothing but the archive runs between it and the archive.
   * Whether it archived the session.
   */
  private async archiveForDelete(paseo: PaseoApi, agentId: string, verify: () => Promise<void>): Promise<boolean> {
    const ref = paseo.agents.ref(agentId);
    let agent: AgentSnapshot;
    try {
      agent = (await ref.refresh())?.agent;
    } catch (e) {
      logFailure("Flowly dispatcher not archived for a group delete:", e, agentId);
      throw deleteFailed(e);
    }
    const state = dispatcherState(agent);
    if (state === "ended") return false;
    if (state === "running") throw new ToolError("DISPATCHER_RUNNING", "This group's dispatcher is working. Wait for its turn to end, then delete the group.");
    await verify();
    try {
      await ref.archive();
      return true;
    } catch (e) {
      logFailure("Flowly dispatcher not archived for a group delete:", e, agentId);
      throw deleteFailed(e);
    }
  }

  /** Plugin unload: no more sends or re-checks; held notes are dropped and logged, buffered ones dropped (§7). */
  dispose() {
    for (const group of this.perGroup.values()) group.dispose();
    for (const batcher of this.batchers.values()) batcher.dispose();
    this.batchers.clear();
    this.disposed = true;
  }

  /**
   * Mark seen (§9.2), for one group: the mark only moves forward and never past the daemon's clock. At the same
   * millisecond the event ids add up; a clamped mark keeps no ids (they belong to a later millisecond).
   */
  async markSeen(groupId: string, revision: number, ids: readonly string[] = [], taskId?: string): Promise<number> {
    await this.boardGroup(groupId);
    // After the v1 migration, so a mark written now is not displaced by the migrated session's entry.
    await this.resolvedRecord();
    const now = this.now();
    const target = Math.min(revision, now);
    const marked = target === revision ? ids : [];
    let seen = 0;
    await this.save((r) => {
      const entry: DispatcherEntry = r.groups[groupId] ?? { agentId: null, startedAt: null };
      if (taskId) {
        // One card (§9.2): its own mark moves forward only; the group's mark stays.
        const cards = { ...(entry.seenCards ?? {}) };
        const old = cards[taskId];
        seen = Math.max(old?.revision ?? 0, target);
        if (!old || target > old.revision) cards[taskId] = { revision: target, ids: [...marked].slice(-50) };
        else if (target === old.revision) cards[taskId] = { revision: target, ids: [...new Set([...old.ids, ...marked])].slice(-50) };
        // Oldest cards go first once the list is long; a card dropped here shows again only for a change after the group's mark.
        const keys = Object.keys(cards);
        for (const key of keys.slice(0, Math.max(0, keys.length - seenCardLimit))) delete cards[key];
        return { ...r, groups: { ...r.groups, [groupId]: { ...entry, seenCards: cards } } };
      }
      if (entry.seenRevision !== undefined && target < entry.seenRevision) {
        seen = entry.seenRevision;
        return r;
      }
      const kept = target === entry.seenRevision ? (entry.seenIds ?? []) : [];
      seen = target;
      return { ...r, groups: { ...r.groups, [groupId]: { ...entry, seenRevision: target, seenIds: [...new Set([...kept, ...marked])].slice(-seenIdLimit) } } };
    });
    return seen;
  }

  /**
   * The user read one of a card's sessions: the card is seen in its group's change line, as its own Mark seen would
   * mark it, up to now. A group with no entry has no change line and gets none.
   */
  async cardRead(groupId: string, taskId: string): Promise<void> {
    await this.resolvedRecord();
    if (!(await this.record()).groups[groupId]) return;
    await this.markSeen(groupId, this.now(), [], taskId);
  }

  /** "What should I do?" (§9.2): only to a group's dispatcher that is up and guarded; always steered, as by the composer (`userSendOptions`). */
  async whatNext(paseo: PaseoApi, groupId: string, text: string, seen?: { revision: number; ids: readonly string[] }): Promise<void> {
    const agentId = await this.reachable(paseo, groupId);
    await paseo.agents.ref(agentId).send(text, userSendOptions);
    this.onUserMessage?.(groupId);
    // The cards it asked about are seen, as Mark seen would mark them; only once the question was sent (ruling, §9.2).
    if (seen) await this.markSeen(groupId, seen.revision, seen.ids);
  }

  /** The user's message from the dispatcher chat (§9.3): only to a group's dispatcher that is up and guarded; always steered. */
  async send(paseo: PaseoApi, input: { groupId: string; text: string; images?: OutgoingImage[]; messageId: string }): Promise<{ sent: true }> {
    const agentId = await this.reachable(paseo, input.groupId);
    await paseo.agents.ref(agentId).send(input.text, { ...userSendOptions, ...(input.images?.length ? { images: input.images } : {}), messageId: input.messageId });
    this.onUserMessage?.(input.groupId);
    return { sent: true };
  }

  /**
   * The session the user's messages may reach: up (running, idle or closed) and guarded. An unguarded one takes no
   * messages from the user until Replace (ruling, Noah 2026-11-09; §3); nothing is sent.
   */
  private async reachable(paseo: PaseoApi, groupId: string): Promise<string> {
    const { state, agentId, unguarded } = await this.status(paseo, groupId);
    if (!agentId || (state !== "running" && state !== "idle"))
      throw new ToolError("DISPATCHER_DOWN", "The dispatcher is not running. Start it first.");
    if (unguarded) throw new ToolError("DISPATCHER_UNGUARDED", "Replace the dispatcher to keep chatting; nothing was sent.");
    return agentId;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private async load(): Promise<DispatcherRecord> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyRecord();
      throw e;
    }
    try {
      const raw: unknown = JSON.parse(text);
      const current = recordSchema.safeParse(raw);
      if (current.success) return current.data;
      const v1 = fromV1(recordV1Schema.parse(raw));
      this.legacyFile = true;
      return v1;
    } catch (e) {
      const kept = `${this.path}.invalid-${this.deps.now?.() ?? Date.now()}`;
      await rename(this.path, kept).catch((error) => logFailure("Flowly dispatcher record not preserved:", error));
      logFailure("Flowly dispatcher record is invalid; starting empty:", e, kept);
      return emptyRecord();
    }
  }

  /** Writes `change` of the latest record, so concurrent writes (start, Mark seen) never drop each other's fields. Always v2. */
  private save(change: (record: DispatcherRecord) => DispatcherRecord) {
    const job = this.writes.then(async () => {
      const value = recordSchema.parse(change(await this.record()));
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
        await rename(temporary, this.path);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      this.cached = value;
      this.legacyFile = false;
    });
    this.writes = job.catch(() => undefined);
    return job;
  }
}

/**
 * The record with `groupId`'s new session stored (§3): its tool marks replaced, the replaced session's id added to the
 * group's earlier ones (at most `previousAgentIdLimit`; older ones move to the global list), the seen mark and the
 * pending archives kept.
 */
function withSession(
  record: DispatcherRecord,
  groupId: string,
  session: Required<Pick<DispatcherEntry, "agentId" | "workspaceId" | "startedAt" | "savedTools" | "guard" | "charter">>,
): DispatcherRecord {
  const prev = record.groups[groupId];
  const { savedTools: _, guard: __, charter: _____, previousAgentIds: ___, workspaceId: ____, ...marks } = prev ?? { agentId: null, startedAt: null };
  const all = prev?.agentId ? [...(prev.previousAgentIds ?? []).filter((id) => id !== prev.agentId), prev.agentId] : (prev?.previousAgentIds ?? []);
  const overflow = all.slice(0, Math.max(0, all.length - previousAgentIdLimit));
  const earlier = all.slice(-previousAgentIdLimit);
  return {
    ...record,
    ...(overflow.length ? { previousAgentIds: appendGlobal(record.previousAgentIds, overflow) } : {}),
    groups: { ...record.groups, [groupId]: { ...marks, ...session, ...(earlier.length ? { previousAgentIds: earlier } : {}) } },
  };
}

/**
 * Bus → batchers → dispatchers (§0, §7): only stops are batched, each in the batcher of its project's group as the
 * commit had it; every batcher drops the facts of any dispatcher session ever recorded, and each batch goes to its
 * group's dispatcher with the Paseo API the plugin last saw. Returns the unload cleanup.
 */
export function wireDispatcher(bus: EventBus, dispatcher: Dispatcher, paseo: () => PaseoApi | undefined) {
  dispatcher.batchWith(
    (groupId) =>
      new NoteBatcher({ ...noteBatching, exclude: () => dispatcher.allAgentIds() }, (notes) => {
        const api = paseo();
        if (!api) {
          logFailure("Flowly dispatcher notes dropped: no Paseo connection yet:", new Error("no Paseo connection"), `${notes.length} notes`);
          return;
        }
        void dispatcher.deliver(groupId, notes, api).catch((e) => logFailure("Flowly dispatcher notes not delivered:", e));
      }),
  );
  const off = bus.subscribe((facts) => {
    const stops = facts.filter(isStop);
    if (stops.length) dispatcher.pushStops(stops);
  });
  return () => {
    off();
    dispatcher.dispose();
  };
}
