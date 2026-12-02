import { deliveryModeLocked, inDeliveryLane } from "../shared/delivery-mode";
import { laneName, laneProblem, projectLanes } from "../shared/lanes";
import { groupLaneCounts, syncGroupLanes } from "../shared/group-lanes";
import { orderScope, syncGroupOrder } from "../shared/group-order";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { JsonBoardFile, StoreInvalidError, assertBoardInvariants, writeFileDurable, type BoardPersistence } from "./board-file";
import { BoardStorage, type StorageOptions } from "./sqlite-storage";
import type { StorageStatus } from "../shared/storage";
import { ideaTitleKey } from "../shared/ideas";
import { applyGroupMoves, leaveUmbrella, repairUmbrellaGroups, umbrellaLimits, umbrellaViewOf } from "../shared/umbrella";
import { otherEnd, relationLabels, relationOf, touches } from "../shared/links";
import { changeTags, mergeTagEdit, normalizeTags, tagChangeNote } from "../shared/tags";
import {
  addDismissedSignal,
  attentionDismissalSchema,
  attentionDismissInput,
  attentionDismissLimits,
  dismissalSignals,
  signalList,
  type AttentionDismissal,
  type AttentionDismissInput,
  type AttentionRestoreInput,
} from "../shared/attention-dismiss";
import { hiddenPrLimits, hidePrInput, restorePrInput, type HidePrInput, type RestorePrInput } from "../shared/hidden-prs";
import { prLinksTo, prUrlIdentity, prUrlKey } from "../shared/pr-rows";
import type { FlowLog } from "./flow-log";
import { linearSkipTypesValue, linearTeamValue } from "../shared/linear-ticket";
import { sessionStartMax, sessionStartProblem } from "../shared/session-start";
import { baseRefProblem, baseRefValue } from "../shared/worktree-base";
import type { ProjectSnapshot } from "./project-folder";
import {
  boardSchema,
  storageSchema,
  emptyBoard,
  type Board,
  type BoardEvent,
  type Project,
  type Task,
  type TaskEdit,
  type TaskTagsEdit,
  type TaskPlacement,
  type ProjectEdit,
  followUpBases,
  type ProjectRemoval,
  type TaskDeletion,
  type IdeaEdit,
  type Group,
  type GroupEdit,
  type GroupInput,
  type GroupMove,
  type GroupMembersEdit,
  type GroupRemoval,
  type ProjectGroupEdit,
  groupLimits,
  ideaLimits,
  projectOrder,
} from "../shared/model";
import {
  assertGroupInvariants,
  defaultGroupOf,
  ensureGroups,
  migrateLegacyGroups,
  nameTaken,
  normalizeGroupName,
  orderedGroups,
  type LegacyGroup,
} from "../shared/groups";
import { collapseGroupAutoReview, projectAutoReview } from "../shared/auto-review";
import { logFailure } from "./error-report";
import { ToolError } from "./tool-error";

export { StoreInvalidError };

export const columnOrder = (a: Task, b: Task) =>
  a.position - b.position || a.createdAt.localeCompare(b.createdAt);

/** Position strictly between the neighbors at `index`, or null when equal neighbors leave no room. */
export function slotPosition(
  peers: readonly { position: number }[],
  index: number,
): number | null {
  const previous = peers[index - 1],
    next = peers[index];
  if (!previous) return next ? next.position - 1 : 0;
  if (!next) return previous.position + 1;
  const middle = (previous.position + next.position) / 2;
  return previous.position < middle && middle < next.position ? middle : null;
}

/** Stores a card's tags; an empty list removes the field (cards without tags carry none). */
export function setTags(task: Task, tags: Task["tags"]) {
  if (tags?.length) task.tags = tags;
  else delete task.tags;
}

/** `rule` of the quick task's AI title event (QUICK-TASK-SPEC §4). */
export const AI_TITLE_RULE = "ai-title";

/**
 * Whether the only change since `revision` is the quick task's AI title: exactly one revision later, and the newest
 * AI title event carries the card's current `updatedAt` (every revision bump sets it). A draft from that revision
 * may then be saved: it cannot undo anything but the AI title, and a title the user typed wins over it.
 */
export function onlyAiTitleSince(board: Board, task: Task, revision: number) {
  if (revision !== task.revision - 1) return false;
  const last = board.events.findLast((e) => e.taskId === task.id && e.rule === AI_TITLE_RULE);
  return !!last && last.at === task.updatedAt;
}

/**
 * Marks each card in a delivery lane that has no `deliveredAt` yet (DELIVERY-MODE-SPEC §2). Every write goes
 * through one commit, so a card's first move into In review, Committed or Integrated is marked in that write,
 * whoever made it; the mark is never removed, so its delivery mode stays fixed after a move back.
 */
function markDelivered(board: Board) {
  let now: string | undefined;
  for (const task of board.tasks)
    if (!task.deliveredAt && inDeliveryLane(task.status)) task.deliveredAt = now ??= new Date().toISOString();
}

/** Board group refusals carry a code that crosses the RPC as a `CODE: ` prefix (BOARD-GROUPS-SPEC §2). */
const groupsUnavailable = () =>
  new ToolError("GROUPS_UNAVAILABLE", "Board groups are not ready yet: their one-time migration has not finished. Try again after restarting Flowly.");
const groupNotFound = () => new ToolError("GROUP_NOT_FOUND", "No board group with that id.");
const groupConflict = () => new ToolError("REVISION_CONFLICT", "This group changed. Reload it before saving.");
const nameTakenError = () => new ToolError("NAME_TAKEN", "Another group already has that name.");

/** Bumps the revision of each named group that still exists (a membership change, DISPATCHER-SPEC §5.2). */
function bumpGroups(board: Board, ids: readonly (string | undefined)[], at: string) {
  for (const id of new Set(ids))
    for (const group of board.groups)
      if (group.id === id) {
        group.revision++;
        group.updatedAt = at;
      }
}

/** A group repair is logged with a fixed label; the repaired project and group ids go in the log-only context. */
function logGroupRepair(label: string, repair: { projectIds: string[]; groupIds: string[] }) {
  logFailure(
    label,
    new Error(`${repair.projectIds.length} projects without a valid group, ${repair.groupIds.length} duplicate groups`),
    [...repair.projectIds.map((id) => `project ${id}`), ...repair.groupIds.map((id) => `group ${id}`)].join(", "),
  );
}

/** Each project's effective Auto review switch (BOARD-GROUPS-SPEC §5), by id; an archived project counts as off. */
function autoReviewOn(board: Board): Map<string, boolean> {
  return new Map(board.projects.map((p) => [p.id, !p.archivedAt && projectAutoReview(board, p).enabled]));
}

/** Applies a defaults edit: a value sets a default, null removes it; an empty set removes `defaults`. */
function mergeGroupDefaults(group: Group, input: NonNullable<GroupInput["defaults"]>) {
  const defaults: Record<string, unknown> = { ...group.defaults };
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (value === null) delete defaults[key];
    else defaults[key] = value;
  }
  if (Object.keys(defaults).length) group.defaults = defaults as Group["defaults"];
  else delete group.defaults;
}

/** The store keeps this many events per card; older ones are dropped as new ones arrive. */
export const eventsPerCard = 100;

export class BoardStore {
  private tail: Promise<unknown> = Promise.resolve();
  /**
   * Runs after a committed write with the live projects whose effective Auto review it turned on (an override, a
   * group value or a move; BOARD-GROUPS-SPEC §5): the plugin entry detects their check commands (GUARDRAILS-SPEC
   * §4.5). New projects are not included; the create path detects them itself.
   */
  onAutoReviewOn: ((projectIds: string[]) => void) | null = null;
  /** Events created by the running transaction; appended to the flow log once it commits. */
  private pending: BoardEvent[] = [];
  /** Untrimmed event log for insights (PROJECT-INSIGHTS-SPEC §2). */
  flow: FlowLog | null = null;
  /**
   * Runs after each committed write with the events it created (project folder snapshots, PROJECT-FOLDER-SPEC;
   * the event bus, EVENT-BUS-SPEC). The restore and export paths have no events and no board.
   */
  onCommit: ((events: BoardEvent[], board: Board | null) => void) | null = null;
  private readonly json: JsonBoardFile;
  /** SQLite storage with its fallback to board.json (SQLITE-STORAGE-SPEC); null keeps board.json only. */
  readonly storage: BoardStorage | null;
  constructor(
    readonly directory: string,
    options: { backend?: "json" | "sqlite"; storage?: StorageOptions } = {},
  ) {
    this.json = new JsonBoardFile(directory);
    this.storage = options.backend === "sqlite" ? new BoardStorage(directory, this.json, options.storage) : null;
    if (this.storage) this.tail = this.storage.start();
  }
  get path() {
    return this.json.path;
  }
  private persistence(): Promise<BoardPersistence> {
    return this.storage ? this.storage.persistence() : Promise.resolve(this.json);
  }
  /**
   * Board groups (BOARD-GROUPS-SPEC §1, §7): off until the one-time migration has run in this process. While off, no
   * write fills in groups (that would make the migration skip the host's stored groups) and the group writes refuse.
   */
  private groupsReady = false;
  /** Where the migration reads the host's v1 groups; kept to migrate again after a storage restore. */
  private legacyGroups: (() => Promise<LegacyGroup[]>) | null = null;
  private groupOptions: { reviewRulesPending?: () => Promise<boolean> } = {};
  /** The id the next lazily created default group gets, so a repaired read and the write after it agree. */
  private nextGroupId = randomUUID();
  private readonly takeGroupId = () => {
    const id = this.nextGroupId;
    this.nextGroupId = randomUUID();
    return id;
  };
  /** The last read-time repair logged, so one dangling id is logged once rather than on every read. */
  private loggedRepair = "";
  get groupsAvailable() {
    return this.groupsReady;
  }
  async read() {
    if (this.storage) return this.repaired(await this.queue(async () => (await this.persistence()).load()));
    await this.tail;
    return this.repaired(await this.json.load());
  }
  /** The read-time repair of §1 on the caller's copy (nothing is written); only after the migration. */
  private repaired(board: Board) {
    if (!this.groupsReady) return board;
    const now = new Date().toISOString();
    const repair = ensureGroups(board, now, () => this.nextGroupId);
    // An umbrella whose group is gone moves to the default group (UMBRELLA-SPEC §9), on the copy too.
    const fallback = defaultGroupOf(board);
    if (fallback) repairUmbrellaGroups(board, fallback.id);
    // One manual order per group column (BOARD-GROUPS-SPEC §1, §7 step 8) on the copy too, so a read shows it at once.
    syncGroupOrder(board);
    // Group lanes (BOARD-GROUPS-SPEC §1, §7 step 7) on the copy too, so a read never shows a member out of step.
    syncGroupLanes(board, now, { bumpRevision: false });
    const key = [...repair.projectIds, ...repair.groupIds].join(",");
    if (key && key !== this.loggedRepair) logGroupRepair("Flowly board groups repaired on read:", repair);
    this.loggedRepair = key;
    return board;
  }
  /** Waits before each retry of a migration that failed for a passing reason (busy storage); the last one repeats. */
  groupRetryDelays: readonly number[] = [1000, 2000, 5000, 15000, 30000];
  private groupRetry: { timer: ReturnType<typeof setTimeout> | null; attempt: number; closed: boolean } = { timer: null, attempt: 0, closed: false };
  /**
   * The one-time board groups migration (BOARD-GROUPS-SPEC §7 steps 1–2), then the repair of §1, in one write queued
   * before any other: the daemon calls it right after building the store. A board that already has groups only gets
   * the repair; a second run writes nothing. A failure writes nothing and is logged; groups stay off. A retryable
   * storage failure (STORAGE_BUSY while the database starts or another process still holds it) is tried again with
   * backoff during this run; any other failure waits for the next start. Resolves to whether groups are ready.
   */
  migrateGroups(load: () => Promise<LegacyGroup[]>, options: { reviewRulesPending?: () => Promise<boolean> } = {}): Promise<boolean> {
    this.legacyGroups = load;
    this.groupOptions = options;
    return this.queue(async () => {
      try {
        const repair = await this.commit(async (board) => {
          const now = new Date().toISOString();
          const migrated = !board.groups.length && board.projects.length ? migrateLegacyGroups(board, await load(), now, randomUUID) : false;
          const repair = ensureGroups(board, now, this.takeGroupId);
          // One manual order per group column (§7 step 8): each project's cards join its group's columns once, in
          // chooser order, which is the order the group board's Manual sort showed before. No revision changes.
          const order = syncGroupOrder(board);
          // Group lanes (§7 step 7): computed once for groups that have none, then mirrored to their members.
          // The migration bumps no group or project revision (§7), even for a live card in a lane the group has off.
          const lanes = syncGroupLanes(board, now, { bumpRevision: false });
          // Auto review moves to the groups (§7 step 9), once: each group takes its members' most common value. A board
          // without projects has nothing to collapse; its first write sets the marker instead (`commit`). Rules stored
          // from before guardrails stay on their projects only while the guardrails migration still has to read them.
          const collapsed = !board.autoReviewGroups && board.projects.length > 0;
          if (collapsed) {
            const keepLegacy = (await options.reviewRulesPending?.().catch(() => true)) ?? false;
            collapseGroupAutoReview(board, { keepLegacy });
            board.autoReviewGroups = true;
          }
          return { value: migrated ? { ...repair, projectIds: [] } : repair, changed: migrated || repair.changed || order.changed || lanes.changed || collapsed };
        }, true);
        // Set inside the queued job, so the next queued read or write already sees it.
        this.groupsReady = true;
        this.groupRetry.attempt = 0;
        if (repair.projectIds.length || repair.groupIds.length) logGroupRepair("Flowly board groups repaired:", repair);
        return true;
      } catch (e) {
        this.groupsReady = false;
        logFailure("Flowly board groups migration failed:", e);
        if (e instanceof StoreInvalidError && e.retryable) this.retryGroups(load);
        return false;
      }
    });
  }
  private retryGroups(load: () => Promise<LegacyGroup[]>) {
    const retry = this.groupRetry;
    if (retry.closed || retry.timer) return;
    const delays = this.groupRetryDelays;
    const delay = delays[Math.min(retry.attempt, delays.length - 1)];
    retry.attempt++;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      if (!retry.closed) void this.migrateGroups(load, this.groupOptions);
    }, delay);
    retry.timer.unref?.();
  }
  /**
   * The board for clients: umbrellas without brief and contract text, no feed entries (UMBRELLA-SPEC §4.4) and no relay
   * memory (§8).
   */
  async view() {
    const board = boardSchema.parse(await this.read());
    return { ...board, umbrellas: board.umbrellas.map(umbrellaViewOf), umbrellaEntries: [], relayed: [] };
  }
  mutate<T>(operation: (board: Board) => Promise<T> | T): Promise<T> {
    return this.transaction(async (board) => ({
      value: await operation(board),
      changed: true,
    }));
  }
  transaction<T>(
    operation: (
      board: Board,
    ) =>
      | Promise<{ value: T; changed: boolean }>
      | { value: T; changed: boolean },
  ): Promise<T> {
    return this.queue(() => this.commit(operation));
  }
  /**
   * One write, run inside the queue. Once groups are ready (or for the migration itself), every commit ends with the
   * repair and the group invariants (BOARD-GROUPS-SPEC §1): new, restored and unarchived projects join the default
   * group, and exactly one group is the default.
   */
  private async commit<T>(
    operation: (board: Board) => Promise<{ value: T; changed: boolean }> | { value: T; changed: boolean },
    migrating = false,
  ): Promise<T> {
    this.pending = [];
    const persistence = await this.persistence();
    const board = await persistence.load();
    // The operation works on the group order (placements anchor across a group's projects); stored data always has
    // it after the start migration, so this only matters for data written past the store.
    if (this.groupsReady) syncGroupOrder(board);
    const reviewBefore = migrating ? null : autoReviewOn(board);
    const result = await operation(board);
    const events = this.pending;
    this.pending = [];
    if (!result.changed) return result.value;
    markDelivered(board);
    if (this.groupsReady || migrating) {
      const now = new Date().toISOString();
      const repair = ensureGroups(board, now, this.takeGroupId);
      // An umbrella whose group is gone (Delete group left it with no members) moves to the default group (UMBRELLA-SPEC §9).
      const fallback = defaultGroupOf(board);
      if (fallback) repairUmbrellaGroups(board, fallback.id);
      // Moved, new and restored projects join their group's manual order at the end of each column (§1).
      syncGroupOrder(board);
      // Lanes are group-level (BOARD-GROUPS-SPEC §1): moved, new and restored projects take their group's lanes, the
      // group first turning on any status their live cards sit in.
      const lanes = syncGroupLanes(board, now);
      // A lane turned back on for a live card is the behaviour, not a failure (an automation wrote a card into a lane
      // the group had turned off); log which one and why so it can be traced.
      if (!migrating)
        for (const { groupId, statuses } of lanes.reenabled)
          console.log(`Flowly board groups: lane ${statuses.join(", ")} re-enabled for group ${groupId} because a live card of one of its projects sits in it.`);
      // New projects joining the default group are the normal path; only a broken group list is worth a log.
      if (!migrating && repair.groupIds.length) logGroupRepair("Flowly board groups repaired on write:", { projectIds: [], groupIds: repair.groupIds });
      // The start found no projects, so it had nothing to collapse (§7 step 9): every project from now on is stored
      // the new way, and the collapse must never run on them.
      if (!migrating) board.autoReviewGroups = true;
      assertGroupInvariants(board);
    }
    board.revision++;
    assertBoardInvariants(board);
    await persistence.save(storageSchema.parse(board));
    this.onCommit?.(events, board);
    if (reviewBefore && this.onAutoReviewOn) {
      const after = autoReviewOn(board);
      const turnedOn = [...after].filter(([id, on]) => on && reviewBefore.get(id) === false).map(([id]) => id);
      if (turnedOn.length) this.onAutoReviewOn(turnedOn);
    }
    if (this.flow && events.length)
      void this.flow.append(events, board).catch((e) =>
        logFailure("Kanban flow log append failed:", e),
      );
    await this.storage?.afterCommit();
    return result.value;
  }
  /** Runs after every queued read and write, before the next one starts. */
  private queue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  /** Settings > Storage (SQLITE-STORAGE-SPEC §9); the board may be unreadable meanwhile. */
  async storageStatus(): Promise<StorageStatus> {
    if (!this.storage) return { backend: "json", directory: this.directory, backups: [] };
    await this.tail;
    return this.storage.status();
  }
  backupStorage() {
    return this.queue(() => this.requireStorage().backup());
  }
  restoreStorage(name: string) {
    const restored = this.queue(async () => {
      const result = await this.requireStorage().restore(name);
      this.onCommit?.([], null);
      return result;
    });
    // A backup from before groups has none: migrate it as at start (BOARD-GROUPS-SPEC §7), queued right behind the restore.
    if (this.legacyGroups) void this.migrateGroups(this.legacyGroups, this.groupOptions);
    return restored;
  }
  exportStorage() {
    return this.queue(async () => {
      const result = await this.requireStorage().exportJson();
      this.onCommit?.([], null);
      return result;
    });
  }
  useSqliteStorage() {
    return this.queue(() => this.requireStorage().useSqlite());
  }
  /** Plugin shutdown: finishes queued writes and closes the database. */
  close() {
    this.groupRetry.closed = true;
    if (this.groupRetry.timer) clearTimeout(this.groupRetry.timer);
    this.groupRetry.timer = null;
    return this.queue(async () => this.storage?.close());
  }
  private requireStorage() {
    if (!this.storage) throw new Error("This store keeps board.json only.");
    return this.storage;
  }
  async editTask(input: TaskEdit): Promise<Task> {
    return this.mutate((board) => {
      const task = board.tasks.find((t) => t.id === input.id);
      if (!task) throw new Error("Task not found.");
      if (task.revision !== input.revision && !onlyAiTitleSince(board, task, input.revision))
        throw new Error(
          "Revision conflict: this card changed. Reload before saving your draft.",
        );
      const previous = task.status;
      if (input.status !== undefined && input.status !== task.status) {
        const laneError = laneProblem(board.projects.find((p) => p.id === task.projectId), input.status);
        if (laneError) throw new Error(laneError);
      }
      if ((input.tags === undefined) !== (input.tagsBase === undefined))
        throw new Error("Tags and the tags the form started from must be sent together.");
      const deliveryChange = input.deliveryMode !== undefined && input.deliveryMode !== task.deliveryMode;
      if (deliveryChange && deliveryModeLocked(task))
        throw new Error("The delivery mode can't be changed once the card has been in review, committed or integrated.");
      const tagChange =
        input.tags !== undefined
          ? mergeTagEdit(task.tags || [], normalizeTags(input.tagsBase!), normalizeTags(input.tags), new Date().toISOString())
          : undefined;
      if (tagChange) setTags(task, tagChange.tags);
      if (input.title !== undefined) task.title = input.title;
      if (input.description !== undefined) task.description = input.description;
      if (input.priority !== undefined) task.priority = input.priority;
      if (input.type === null) delete task.type;
      else if (input.type !== undefined) task.type = input.type;
      if (input.status !== undefined) task.status = input.status;
      if (deliveryChange) task.deliveryMode = input.deliveryMode;
      if (input.linearTicket === null) delete task.linearTicket;
      else if (input.linearTicket !== undefined) task.linearTicket = input.linearTicket;
      if (input.archived !== undefined)
        task.archivedAt = input.archived ? new Date().toISOString() : null;
      task.revision++;
      task.updatedAt = new Date().toISOString();
      this.event(board, {
        taskId: task.id,
        actor: input.actor,
        agentId: input.agentId,
        action:
          previous !== task.status
            ? "status_changed"
            : input.archived !== undefined
              ? "archive_changed"
              : "edited",
        from: previous !== task.status ? previous : undefined,
        to: previous !== task.status ? task.status : undefined,
        note: input.note,
      });
      if (tagChange && (tagChange.added.length || tagChange.removed.length))
        this.event(board, { taskId: task.id, actor: "human", action: "tags_changed", note: tagChangeNote(tagChange) });
      return task;
    });
  }
  /**
   * Single tag adds/removes from the drawer (CARD-TAGS-SPEC §3). Only the board revision
   * changes, so open forms and agents' signed requests stay valid.
   */
  editTags(input: TaskTagsEdit): Promise<Task> {
    return this.transaction((board) => {
      const task = board.tasks.find((t) => t.id === input.taskId);
      if (!task) throw new Error("Task not found.");
      const project = board.projects.find((p) => p.id === task.projectId);
      if (task.archivedAt || !project || project.archivedAt) throw new Error("Archived cards can't be changed.");
      const change = changeTags(
        task.tags || [],
        { add: normalizeTags(input.add || []), remove: normalizeTags(input.remove || []) },
        { actor: "human", at: new Date().toISOString() },
      );
      if (!change.added.length && !change.removed.length) return { value: task, changed: false };
      setTags(task, change.tags);
      this.event(board, { taskId: task.id, actor: "human", action: "tags_changed", note: tagChangeNote(change) });
      return { value: task, changed: true };
    });
  }
  placeTask(input: TaskPlacement): Promise<Task> {
    return this.transaction((board) => {
      const task = board.tasks.find((t) => t.id === input.id);
      if (!task) throw new Error("Task not found.");
      if (task.revision !== input.revision)
        throw new Error(
          "Revision conflict: this card changed. Reload before moving.",
        );
      const project = board.projects.find((p) => p.id === task.projectId);
      if (task.archivedAt || !project || project.archivedAt)
        throw new Error("Archived cards cannot be moved.");
      if (input.status !== task.status) {
        const laneError = laneProblem(project, input.status);
        if (laneError) throw new Error(laneError);
      }
      // The column is the group's (BOARD-GROUPS-SPEC §1 manual order): an anchor may be a card of another project of
      // the card's group. Before groups are ready it is the project's alone.
      const scope = this.groupsReady ? orderScope(board, task.projectId) : new Set([task.projectId]);
      const column = board.tasks
        .filter((t) => scope.has(t.projectId) && t.status === input.status)
        .sort(columnOrder);
      const peers = column.filter((t) => t !== task);
      const anchorId = input.beforeId ?? input.afterId;
      let index = peers.length;
      if (anchorId) {
        const anchor = peers.findIndex((t) => t.id === anchorId);
        if (anchor < 0)
          throw new Error("Drop position changed. Reload and try again.");
        index = input.beforeId ? anchor : anchor + 1;
      }
      if (task.status === input.status && column.indexOf(task) === index)
        return { value: task, changed: false };
      let position = slotPosition(peers, index);
      if (position === null) {
        peers.forEach((t, i) => {
          t.position = i;
        });
        position = slotPosition(peers, index)!;
      }
      const previous = task.status;
      task.status = input.status;
      task.position = position;
      task.revision++;
      task.updatedAt = new Date().toISOString();
      if (previous !== task.status)
        this.event(board, {
          taskId: task.id,
          actor: "human",
          action: "status_changed",
          from: previous,
          to: task.status,
        });
      return { value: task, changed: true };
    });
  }
  /**
   * Reorders projects for the chooser. Order is presentation, not project
   * data: no revision bump, so agent writes holding a project revision are
   * unaffected. All projects are renumbered 0..n in the resulting order.
   */
  /** Project settings. Lanes belong to the project's group once groups are ready (BOARD-GROUPS-SPEC §2). */
  updateProject(input: ProjectEdit) {
    return this.mutate((board) => {
      const p = board.projects.find((p) => p.id === input.id);
      if (!p) throw new Error("Project not found.");
      if (p.revision !== input.revision)
        throw new Error("Revision conflict: reload the project before saving.");
      if (input.lanes) {
        // Once groups are ready, lanes belong to the group (BOARD-GROUPS-SPEC §2). While the migration has not run
        // (it failed on a board that has no groups yet), the old per-project path stays so Edit project keeps its
        // lane editor; the migration folds these lanes into the group's.
        if (this.groupsReady) throw new ToolError("LANES_IN_GROUP", "Lanes belong to the project's group. Edit them in Group settings.");
        // Stored groups that are not ready yet (a retry or a failed re-migration): the next migration would overwrite
        // a per-project edit from the group's lanes, so it is refused rather than lost.
        if (board.groups.length) throw groupsUnavailable();
        const blocked = input.lanes
          .filter((l) => !l.enabled)
          .map((l) => ({
            lane: l,
            count: board.tasks.filter((t) => t.projectId === p.id && !t.archivedAt && t.status === l.status).length,
          }))
          .filter((x) => x.count);
        if (blocked.length)
          throw new Error(
            `Move the cards out of ${blocked
              .map((x) => `${laneName(p, x.lane.status)} (${x.count})`)
              .join(", ")} before turning ${blocked.length === 1 ? "it" : "them"} off.`,
          );
        p.lanes = input.lanes.map((l) => ({ status: l.status, enabled: l.enabled, ...(l.name?.trim() ? { name: l.name.trim() } : {}) }));
      }
      if (input.title !== undefined) p.title = input.title;
      if (input.description !== undefined) p.description = input.description;
      if (input.autoStatus !== undefined) p.autoStatus = input.autoStatus;
      if (input.workpad !== undefined) p.workpad = input.workpad;
      if (input.workflowInsights !== undefined) p.workflowInsights = input.workflowInsights;
      if (input.memory !== undefined) p.memory = input.memory;
      if (input.linearTicket !== undefined) p.linearTicket = input.linearTicket;
      if (input.linearSkipTypes !== undefined) p.linearSkipTypes = linearSkipTypesValue(input.linearSkipTypes);
      if (input.linearTeam !== undefined) {
        const team = linearTeamValue(input.linearTeam);
        if (team) p.linearTeam = team;
        else delete p.linearTeam;
      }
      // The project's override (BOARD-GROUPS-SPEC §2): null removes it, so the group's value applies again.
      if (input.autoReview !== undefined) {
        if (input.autoReview) p.autoReview = input.autoReview;
        else delete p.autoReview;
      }
      if (input.agentModel !== undefined) {
        if (input.agentModel) p.agentModel = input.agentModel;
        else delete p.agentModel;
      }
      if (input.deliveryMode !== undefined) {
        if (input.deliveryMode) p.deliveryMode = input.deliveryMode;
        else delete p.deliveryMode;
      }
      if (input.sessionStartText !== undefined) {
        // Refused, never truncated: a cut template can leave an {{#if}} open (START-PROMPT-TEMPLATE-SPEC §5).
        const text = input.sessionStartText.trim();
        if (text.length > sessionStartMax) throw new Error(`Start prompt: at most ${sessionStartMax} characters.`);
        const problem = sessionStartProblem(text);
        if (problem) throw new Error(`Start prompt: ${problem}`);
        if (text) p.sessionStartText = text;
        else delete p.sessionStartText;
      }
      if (input.baseRef !== undefined) {
        const problem = baseRefProblem(input.baseRef);
        if (problem) throw new Error(problem);
        const ref = baseRefValue(input.baseRef);
        if (ref) p.baseRef = ref;
        else delete p.baseRef;
      }
      if (input.followUpBase !== undefined) {
        if (!followUpBases.includes(input.followUpBase)) throw new Error("Follow-ups branch from parent, base or ask.");
        if (input.followUpBase === "parent") delete p.followUpBase;
        else p.followUpBase = input.followUpBase;
      }
      if (input.archived !== undefined)
        p.archivedAt = input.archived ? new Date().toISOString() : null;
      p.revision++;
      p.updatedAt = new Date().toISOString();
      return p;
    });
  }
  /**
   * Drops a project and its cards (with their events and agent receipts) from
   * the board. Paseo resources are untouched. The removed records are first
   * written to `removed/<project>-<time>.json` so a mistaken removal can be recovered.
   */
  removeProject(input: ProjectRemoval) {
    return this.mutate(async (board) => {
      const project = board.projects.find((p) => p.id === input.id);
      if (!project) throw new Error("Project not found.");
      if (project.revision !== input.revision)
        throw new Error("Revision conflict: reload the project before removing it.");
      const taskIds = new Set(board.tasks.filter((t) => t.projectId === project.id).map((t) => t.id));
      const gone = board.tasks.filter((t) => taskIds.has(t.id));
      // The umbrellas its cards were in, by id and title; the cards are saved without their membership (UMBRELLA-SPEC §9).
      const umbrellaIds = new Set(gone.flatMap((t) => (t.umbrella ? [t.umbrella.id] : [])));
      const removed = {
        removedAt: new Date().toISOString(),
        project,
        tasks: gone.map(({ umbrella: _umbrella, ...t }) => t),
        umbrellas: board.umbrellas.filter((u) => umbrellaIds.has(u.id)).map((u) => ({ id: u.id, title: u.title })),
        events: board.events.filter((e) => taskIds.has(e.taskId)),
        agentReceipts: board.agentReceipts.filter((r) => taskIds.has(r.taskId)),
        ideas: board.ideas.filter((i) => i.projectId === project.id || (i.taskId && taskIds.has(i.taskId))),
        links: board.links.filter((l) => l.projectId === project.id || taskIds.has(l.from) || taskIds.has(l.to)),
        artifacts: board.artifacts.filter((a) => taskIds.has(a.taskId)),
        workpads: board.workpads.filter((w) => taskIds.has(w.taskId)),
        plans: board.plans.filter((p) => taskIds.has(p.taskId)),
      };
      const folder = join(this.directory, "removed");
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const backup = join(folder, `${project.id}-${removed.removedAt.replace(/[:.]/g, "-")}.json`);
      await writeFileDurable(backup, JSON.stringify(removed, null, 2), "wx");
      // An umbrella keeps no integration card that is gone; it stays even with no members left (the user may archive it).
      for (const task of gone) leaveUmbrella(board, task, removed.removedAt);
      board.projects = board.projects.filter((p) => p.id !== project.id);
      board.tasks = board.tasks.filter((t) => !taskIds.has(t.id));
      board.events = board.events.filter((e) => !taskIds.has(e.taskId));
      board.agentReceipts = board.agentReceipts.filter((r) => !taskIds.has(r.taskId));
      board.ideas = board.ideas.filter((i) => !removed.ideas.includes(i));
      board.links = board.links.filter((l) => !removed.links.includes(l));
      board.artifacts = board.artifacts.filter((a) => !taskIds.has(a.taskId));
      board.workpads = board.workpads.filter((w) => !taskIds.has(w.taskId));
      board.plans = board.plans.filter((p) => !taskIds.has(p.taskId));
      board.attentionDismissals = board.attentionDismissals.filter((d) => !taskIds.has(d.taskId));
      board.hiddenPrs = board.hiddenPrs.filter((h) => !taskIds.has(h.taskId));
      return { id: project.id, removedTasks: taskIds.size, backup };
    });
  }
  /**
   * Puts a project saved in its folder back on the board (PROJECT-FOLDER-SPEC §3).
   * Same IDs; cards whose workspace is bound elsewhere keep their record
   * without it. Every restored record gets a new revision so stale tool writes re-read.
   */
  restoreProject(snapshot: ProjectSnapshot, at: { primaryPath: string; paseoProjectId: string }) {
    return this.mutate((board) => {
      // A folder copy carries no group (BOARD-GROUPS-SPEC §7 step 6): the restored project joins the default group.
      const { groupId: _groupId, orderGroupId: _orderGroupId, ...source } = snapshot.project;
      if (board.projects.some((p) => p.id === source.id)) throw new Error("This project is already on the board.");
      if (board.projects.some((p) => p.paseoProjectId === at.paseoProjectId))
        throw new Error("Paseo project is already linked; open or restore its board project.");
      const taskIds = new Set(snapshot.tasks.map((t) => t.id));
      if (board.tasks.some((t) => taskIds.has(t.id))) throw new Error("Some of these cards are already on the board.");
      const bound = new Set(board.tasks.map((t) => t.workspaceId)),
        operations = new Set(board.tasks.map((t) => t.operationId));
      const now = new Date().toISOString();
      const project: Project = {
        ...source,
        primaryPath: at.primaryPath,
        paseoProjectId: at.paseoProjectId,
        repos: source.repos.map((r) => (r === source.primaryPath ? at.primaryPath : r)),
        position: board.projects.length,
        revision: source.revision + 1,
        updatedAt: now,
      };
      if (!project.repos.includes(at.primaryPath)) project.repos.unshift(at.primaryPath);
      // A copy written before Auto review moved to groups stored no value for Off; it keeps Off as its own override
      // instead of inheriting the group (ruling, Noah 2026-11-18). This version's copies restore exactly as saved.
      if (!snapshot.autoReviewInherits && !project.autoReview) project.autoReview = { enabled: false, maxRounds: 2 };
      const move = (path: string) => (path === source.primaryPath ? at.primaryPath : path);
      let unbound = 0;
      const tasks = snapshot.tasks.map((t) => {
        const task: Task = {
          ...t,
          sourcePath: move(t.sourcePath),
          repoPaths: t.repoPaths.map(move),
          revision: t.revision + 1,
          updatedAt: now,
          operationId: operations.has(t.operationId) ? `restored-${t.id}` : t.operationId,
        };
        if (bound.has(t.workspaceId)) {
          // A placeholder that resolves to no workspace: the drawer shows it unavailable.
          task.workspaceId = `unbound-${t.id}`;
          delete task.ownsWorkspace;
          unbound++;
        }
        return task;
      });
      board.projects.push(project);
      board.tasks.push(...tasks);
      board.events.push(...snapshot.events.filter((e) => taskIds.has(e.taskId)));
      board.ideas.push(...snapshot.ideas.filter((i) => (i.taskId ? taskIds.has(i.taskId) : i.projectId === source.id)));
      const linkIds = new Set(board.links.map((l) => l.id));
      board.links.push(...snapshot.links.filter((l) => taskIds.has(l.from) && taskIds.has(l.to) && !linkIds.has(l.id)));
      const artifactIds = new Set(board.artifacts.map((a) => a.id));
      board.artifacts.push(...snapshot.artifacts.filter((a) => taskIds.has(a.taskId) && !artifactIds.has(a.id)).map((a) => ({ ...a, projectId: project.id })));
      board.workpads.push(...(snapshot.workpads || []).filter((w) => taskIds.has(w.taskId)).map((w) => ({ ...w, projectId: project.id })));
      board.plans.push(...(snapshot.plans || []).filter((p) => taskIds.has(p.taskId)));
      for (const t of tasks)
        this.event(board, { taskId: t.id, actor: "human", action: "restored", note: "Restored from project folder" });
      // The restored project joins the default group (above). Memberships that no longer fit are dropped (UMBRELLA-SPEC
      // §9): a card keeps its umbrella only when that umbrella is still on the board, in that group, open (not closed
      // or archived) and not full. Cards are taken in the folder copy's order, so the first ones keep their place.
      const groupId = defaultGroupOf(board)?.id;
      const umbrellaOf = (id: string) => board.umbrellas.find((u) => u.id === id);
      /** Why a membership in `id` doesn't fit, or null when it does (the member limit is checked per card below). */
      const misfit = (id: string) => {
        const umbrella = umbrellaOf(id);
        if (!umbrella) return "Left umbrella (it is no longer on the board)";
        if (!groupId || umbrella.groupId !== groupId) return `Left umbrella ${umbrella.title} (it is in another board group)`;
        if (umbrella.archivedAt) return `Left umbrella ${umbrella.title} (it is archived)`;
        if (umbrella.status !== "open") return `Left umbrella ${umbrella.title} (it is closed)`;
        return null;
      };
      const members = new Map<string, number>();
      for (const t of board.tasks)
        if (t.umbrella && !taskIds.has(t.id)) members.set(t.umbrella.id, (members.get(t.umbrella.id) ?? 0) + 1);
      for (const t of tasks) {
        if (!t.umbrella) continue;
        const id = t.umbrella.id;
        const count = members.get(id) ?? 0;
        const note = misfit(id) ?? (count >= umbrellaLimits.members ? `Left umbrella ${umbrellaOf(id)!.title} (it is full)` : null);
        if (!note) {
          members.set(id, count + 1);
          continue;
        }
        delete t.umbrella;
        this.event(board, { taskId: t.id, actor: "system", action: "umbrella_left", note });
      }
      for (const idea of board.ideas)
        if (idea.umbrellaId && (idea.taskId ? taskIds.has(idea.taskId) : idea.projectId === source.id) && misfit(idea.umbrellaId))
          delete idea.umbrellaId;
      return { project, cards: tasks.length, unbound };
    });
  }
  /**
   * Permanently drops one card with its events and agent receipts.
   * Paseo resources are untouched. The removed records are first written to
   * `removed/task-<id>-<time>.json`.
   */
  deleteTask(input: Pick<TaskDeletion, "id" | "revision">) {
    return this.mutate(async (board) => {
      const task = board.tasks.find((t) => t.id === input.id);
      if (!task) throw new Error("Task not found.");
      if (task.revision !== input.revision)
        throw new Error("Revision conflict: reload the card before deleting it.");
      const removed = {
        removedAt: new Date().toISOString(),
        tasks: [task],
        events: board.events.filter((e) => e.taskId === task.id),
        agentReceipts: board.agentReceipts.filter((r) => r.taskId === task.id),
        ideas: board.ideas.filter((i) => i.taskId === task.id),
        links: board.links.filter((l) => touches(l, task.id)),
        artifacts: board.artifacts.filter((a) => a.taskId === task.id),
        workpads: board.workpads.filter((w) => w.taskId === task.id),
        plans: board.plans.filter((p) => p.taskId === task.id),
      };
      const folder = join(this.directory, "removed");
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const backup = join(folder, `task-${task.id}-${removed.removedAt.replace(/[:.]/g, "-")}.json`);
      await writeFileDurable(backup, JSON.stringify(removed, null, 2), "wx");
      // Delete clears the membership and an integration card role naming it; feed entries keep `sourceTaskId` (UMBRELLA-SPEC §9).
      leaveUmbrella(board, task, removed.removedAt);
      board.tasks = board.tasks.filter((t) => t !== task);
      board.events = board.events.filter((e) => e.taskId !== task.id);
      board.agentReceipts = board.agentReceipts.filter((r) => r.taskId !== task.id);
      board.ideas = board.ideas.filter((i) => i.taskId !== task.id);
      // The other card keeps a trace of the link it lost (CARD-LINKS-SPEC §6).
      for (const link of removed.links) {
        const other = otherEnd(link, task.id);
        if (board.tasks.some((t) => t.id === other))
          this.event(board, {
            taskId: other,
            actor: "human",
            action: "unlinked",
            note: `${relationLabels[relationOf(link, other)]}: ${task.title}`,
          });
      }
      board.links = board.links.filter((l) => !touches(l, task.id));
      board.artifacts = board.artifacts.filter((a) => a.taskId !== task.id);
      board.workpads = board.workpads.filter((w) => w.taskId !== task.id);
      board.plans = board.plans.filter((p) => p.taskId !== task.id);
      board.attentionDismissals = board.attentionDismissals.filter((d) => d.taskId !== task.id);
      board.hiddenPrs = board.hiddenPrs.filter((h) => h.taskId !== task.id);
      return { id: task.id, backup };
    });
  }
  /**
   * Snoozes one list of a card until a key of that list not in `signals` appears (ATTENTION-DISMISS-SPEC, RPC):
   * replaces only that list's set; the other list is kept. A display preference: no revision, no Activity.
   */
  dismissAttention(raw: AttentionDismissInput) {
    return this.transaction((board) => {
      const input = attentionDismissInput.parse(raw);
      const task = board.tasks.find((t) => t.id === input.taskId);
      const project = task && board.projects.find((p) => p.id === task.projectId);
      if (!task) throw new Error("Task not found.");
      if (task.archivedAt || !project || project.archivedAt) throw new Error("The card or its project is archived.");
      const signals = dismissalSignals(input.signals);
      const current = board.attentionDismissals.find((d) => d.taskId === task.id);
      const stored = current?.[input.list]?.signals;
      if (current && stored && stored.length === signals.length && signals.every((s) => stored.includes(s)))
        return { value: current, changed: false };
      const others = board.attentionDismissals.filter((d) => d.taskId !== task.id);
      if (!current && others.length >= attentionDismissLimits.records)
        throw new Error(`Attention already has ${attentionDismissLimits.records} snoozed cards.`);
      const record: AttentionDismissal = { ...(current ?? { taskId: task.id }), [input.list]: { signals, snoozedAt: new Date().toISOString() } };
      board.attentionDismissals = [...others, record];
      return { value: record, changed: true };
    });
  }
  /**
   * Snoozes one signal (one ask) of a card: adds it to its list's set, keeping every key already there; `current` is
   * the card's signals now (filtered here to that list), so only stale keys make room in a full set
   * (ATTENTION-DISMISS-SPEC, RPC, `asks.dismiss`).
   */
  dismissAttentionSignal(input: { taskId: string; signal: string; current: readonly string[] }) {
    return this.transaction((board) => {
      const task = board.tasks.find((t) => t.id === input.taskId);
      const project = task && board.projects.find((p) => p.id === task.projectId);
      if (!task) throw new Error("Task not found.");
      if (task.archivedAt || !project || project.archivedAt) throw new Error("The card or its project is archived.");
      const list = signalList(input.signal);
      const current = board.attentionDismissals.find((d) => d.taskId === task.id);
      if (current?.[list]?.signals.includes(input.signal)) return { value: current, changed: false };
      const others = board.attentionDismissals.filter((d) => d.taskId !== task.id);
      if (!current && others.length >= attentionDismissLimits.records)
        throw new Error(`Attention already has ${attentionDismissLimits.records} snoozed cards.`);
      const live = input.current.filter((key) => signalList(key) === list);
      const signals = addDismissedSignal(current?.[list]?.signals ?? [], input.signal, live);
      const record = attentionDismissalSchema.parse({
        ...(current ?? { taskId: task.id }),
        [list]: { signals, snoozedAt: new Date().toISOString() },
      });
      board.attentionDismissals = [...others, record];
      return { value: record, changed: true };
    });
  }
  /** Unsnoozes a card: deletes its record, both lists; idempotent. */
  restoreAttention(input: AttentionRestoreInput) {
    return this.transaction((board) => {
      if (!board.tasks.some((t) => t.id === input.taskId)) throw new Error("Task not found.");
      const before = board.attentionDismissals.length;
      board.attentionDismissals = board.attentionDismissals.filter((d) => d.taskId !== input.taskId);
      return { value: { taskId: input.taskId }, changed: board.attentionDismissals.length !== before };
    });
  }
  /**
   * Hides a PR of a card from the board's pull requests menu (PR-MENU-SPEC D11, D28): one entry per card and trimmed URL,
   * for this card and every other live card that references the same PR, so deleting one card keeps it hidden. The PR
   * stays linked. A display preference: no revision, no Activity. Repeats change nothing; a full list drops its oldest entries.
   */
  hidePr(raw: HidePrInput) {
    return this.transaction((board) => {
      const input = hidePrInput.parse(raw);
      const task = board.tasks.find((t) => t.id === input.taskId);
      const project = task && board.projects.find((p) => p.id === task.projectId);
      if (!task) throw new Error("Task not found.");
      if (task.archivedAt || !project || project.archivedAt) throw new Error("The card or its project is archived.");
      const others = prLinksTo(board, task.id, input.url).links.filter((l) => l.taskId !== task.id);
      const wanted = [{ taskId: task.id, url: input.url }, ...others];
      const stored = (w: { taskId: string; url: string }) => board.hiddenPrs.find((h) => h.taskId === w.taskId && h.url === w.url);
      const hiddenAt = new Date().toISOString();
      const added = wanted.filter((w, i) => !stored(w) && wanted.findIndex((x) => x.taskId === w.taskId && x.url === w.url) === i).map((w) => ({ ...w, hiddenAt }));
      const current = stored(wanted[0]);
      if (!added.length) return { value: current!, changed: false };
      board.hiddenPrs = [...board.hiddenPrs, ...added].slice(-hiddenPrLimits.records);
      return { value: current ?? added[0], changed: true };
    });
  }
  /** Shows a hidden PR in the menu again (PR-MENU-SPEC D14, D28): drops every entry that names the same PR, on any card; idempotent. */
  restorePr(raw: RestorePrInput) {
    return this.transaction((board) => {
      const input = restorePrInput.parse(raw);
      if (!board.tasks.some((t) => t.id === input.taskId)) throw new Error("Task not found.");
      // Archived cards' links count too, so their entries go and unarchiving does not hide the PR again.
      const { key, links } = prLinksTo(board, input.taskId, input.url, { archived: true });
      const keys = new Set([key, prUrlKey(input.url), ...links.map((l) => prUrlKey(l.url))]);
      const before = board.hiddenPrs.length;
      board.hiddenPrs = board.hiddenPrs.filter((h) => !keys.has(prUrlIdentity(h.url)) && !keys.has(prUrlKey(h.url)));
      return { value: { taskId: input.taskId, url: input.url }, changed: board.hiddenPrs.length !== before };
    });
  }
  /** Dismisses or restores an idea; accepted ideas are final (IDEAS-SPEC §7, IDEAS-INBOX-SPEC §2.2, PROJECT-IDEAS-SPEC §3). */
  updateIdea(input: IdeaEdit) {
    return this.transaction((board) => {
      const idea = board.ideas.find((i) => i.id === input.id);
      if (!idea) throw new Error("Idea not found.");
      if (idea.status === "accepted") throw new Error("This idea already became a card.");
      if (idea.status === input.status) return { value: idea, changed: false };
      const task = idea.taskId ? board.tasks.find((t) => t.id === idea.taskId) : undefined,
        project = board.projects.find((p) => p.id === idea.projectId);
      // The card's own status and archive do not matter: ideas outlive it (IDEAS-INBOX-SPEC §2.2). A project idea has no card.
      if ((idea.taskId && !task) || !project || project.archivedAt) throw new Error("The project is archived.");
      if (input.status === "open") {
        // A card's ideas share its open limit; project ideas only share the open titles (no cap).
        const open = board.ideas.filter((i) => i.projectId === idea.projectId && i.taskId === idea.taskId && i.status === "open");
        if (open.some((i) => ideaTitleKey(i.title) === ideaTitleKey(idea.title)))
          throw new Error(task ? "This card already has an open idea with that title." : "This project already has an open idea with that title.");
        if (task && open.length >= ideaLimits.openPerTask)
          throw new Error(`This card already has ${ideaLimits.openPerTask} open ideas.`);
      }
      idea.status = input.status;
      idea.updatedAt = new Date().toISOString();
      if (task)
        this.event(board, {
          taskId: task.id,
          actor: "human",
          action: input.status === "dismissed" ? "idea_dismissed" : "idea_restored",
          note: idea.title,
        });
      return { value: idea, changed: true };
    });
  }
  moveProject(input: { id: string; direction?: "up" | "down" | "top"; to?: number }) {
    return this.transaction((board) => {
      const ordered = [...board.projects].sort(projectOrder);
      const index = ordered.findIndex((p) => p.id === input.id);
      if (index < 0) throw new Error("Project not found.");
      const target =
        input.to !== undefined
          ? Math.min(ordered.length - 1, input.to)
          : input.direction === "top" ? 0 : input.direction === "up" ? Math.max(0, index - 1) : Math.min(ordered.length - 1, index + 1);
      const changed = target !== index || ordered.some((p, i) => p.position !== i);
      if (!changed) return { value: ordered.map((p) => p.id), changed: false };
      const [moved] = ordered.splice(index, 1);
      ordered.splice(target, 0, moved);
      ordered.forEach((p, i) => (p.position = i));
      return { value: ordered.map((p) => p.id), changed: true };
    });
  }
  /** A board group write (BOARD-GROUPS-SPEC §2): refused until the migration ran, checked when it runs in the queue. */
  private groupWrite<T>(operation: (board: Board) => Promise<{ value: T; changed: boolean }> | { value: T; changed: boolean }) {
    return this.transaction((board) => {
      if (!this.groupsReady) throw groupsUnavailable();
      return operation(board);
    });
  }
  /** `groups.create`: appended, no members; the first group of a board is its default. */
  createGroup(input: GroupInput) {
    return this.groupWrite((board) => {
      const name = normalizeGroupName(input.name);
      if (board.groups.length >= groupLimits.groups)
        throw new ToolError("GROUPS_FULL", `A board has at most ${groupLimits.groups} groups.`);
      if (nameTaken(board.groups, name)) throw nameTakenError();
      const now = new Date().toISOString();
      const group: Group = {
        id: randomUUID(),
        name,
        position: board.groups.reduce((max, g) => Math.max(max, g.position), -1) + 1,
        ...(board.groups.length ? {} : { isDefault: true as const }),
        lanes: projectLanes(null),
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      if (input.defaults) mergeGroupDefaults(group, input.defaults);
      board.groups.push(group);
      return { value: group, changed: true };
    });
  }
  /**
   * `groups.update`: name, defaults (null clears one) and the default flag. `isDefault: true` moves the flag here;
   * the default group cannot give it up directly (`DEFAULT_REQUIRED`), only by another group taking it.
   */
  updateGroup(input: GroupEdit) {
    return this.groupWrite((board) => {
      const group = board.groups.find((g) => g.id === input.id);
      if (!group) throw groupNotFound();
      if (group.revision !== input.revision) throw groupConflict();
      if (input.isDefault === false && group.isDefault)
        throw new ToolError("DEFAULT_REQUIRED", "One group must stay the default. Make another group the default instead.");
      const snapshot = () => JSON.stringify({ name: group.name, defaults: group.defaults ?? {}, isDefault: !!group.isDefault, lanes: projectLanes(group).map((l) => [l.status, l.enabled, l.name ?? ""]) });
      const before = snapshot();
      if (input.lanes) {
        // Never lose a card: a lane holding live cards of any live member stays on (BOARD-GROUPS-SPEC §2).
        const counts = groupLaneCounts(board, group.id);
        const blocked = input.lanes.filter((l) => !l.enabled && counts[l.status]);
        if (blocked.length)
          throw new ToolError(
            "LANE_NOT_EMPTY",
            `Move the cards out of ${blocked
              .map((l) => `${laneName(group, l.status)} (${counts[l.status]})`)
              .join(", ")} before turning ${blocked.length === 1 ? "it" : "them"} off.`,
          );
        group.lanes = input.lanes.map((l) => ({ status: l.status, enabled: l.enabled, ...(l.name?.trim() ? { name: l.name.trim() } : {}) }));
      }
      if (input.name !== undefined) {
        const name = normalizeGroupName(input.name);
        if (nameTaken(board.groups, name, group.id)) throw nameTakenError();
        group.name = name;
      }
      if (input.defaults) mergeGroupDefaults(group, input.defaults);
      if (input.isDefault && !group.isDefault) {
        for (const g of board.groups) delete g.isDefault;
        group.isDefault = true;
      }
      // An edit that changes nothing (the same name, `isDefault: false` on another group) writes nothing.
      if (snapshot() === before)
        return { value: group, changed: false };
      group.revision++;
      group.updatedAt = new Date().toISOString();
      return { value: group, changed: true };
    });
  }
  /** `groups.move`: tab order is presentation, so no revision changes; every group is renumbered 0..n (as `moveProject`). */
  moveGroup(input: GroupMove) {
    return this.groupWrite((board) => {
      const ordered = orderedGroups(board.groups);
      const index = ordered.findIndex((g) => g.id === input.id);
      if (index < 0) throw groupNotFound();
      const target =
        input.to !== undefined
          ? Math.min(ordered.length - 1, input.to)
          : input.direction === "top" ? 0 : input.direction === "up" ? Math.max(0, index - 1) : Math.min(ordered.length - 1, index + 1);
      const changed = target !== index || ordered.some((g, i) => g.position !== i);
      if (!changed) return { value: ordered.map((g) => g.id), changed: false };
      const [moved] = ordered.splice(index, 1);
      ordered.splice(target, 0, moved);
      ordered.forEach((g, i) => (g.position = i));
      return { value: ordered.map((g) => g.id), changed: true };
    });
  }
  /**
   * `groups.delete`: refused for the default group (`DEFAULT_REQUIRED`); otherwise its projects, archived ones
   * included, move to the default group and it is removed. The plugin entry calls it through `Dispatcher.deleteGroup`,
   * which archives the group's dispatcher session first (DISPATCHER-SPEC §0).
   */
  deleteGroup(input: GroupRemoval) {
    return this.groupWrite((board) => {
      const group = board.groups.find((g) => g.id === input.id);
      if (!group) throw groupNotFound();
      if (group.revision !== input.revision) throw groupConflict();
      if (group.isDefault) throw new ToolError("DEFAULT_REQUIRED", "The default group can't be deleted. Make another group the default first.");
      const target = defaultGroupOf(board)!;
      const now = new Date().toISOString();
      const moved: string[] = [];
      for (const project of board.projects)
        if (project.groupId === group.id) {
          project.groupId = target.id;
          project.revision++;
          project.updatedAt = now;
          moved.push(project.id);
        }
      board.groups = board.groups.filter((g) => g !== group);
      if (moved.length) bumpGroups(board, [target.id], now);
      // Its umbrellas follow their projects; one left with no members goes to the default group by the commit's repair.
      this.umbrellaGroupMoves(board, moved, now);
      return { value: { id: group.id, movedTo: target.id, projectIds: moved }, changed: true };
    });
  }
  /** `projects.set-group`: moves one project (archived ones too) to another group; the project's revision is checked and bumped. */
  setProjectGroup(input: ProjectGroupEdit) {
    return this.groupWrite((board) => {
      const project = board.projects.find((p) => p.id === input.projectId);
      if (!project) throw new ToolError("NOT_FOUND", "Project not found.");
      if (project.revision !== input.revision) throw new ToolError("REVISION_CONFLICT", "This project changed. Reload it before moving it.");
      if (!board.groups.some((g) => g.id === input.groupId)) throw groupNotFound();
      if (project.groupId === input.groupId) return { value: project, changed: false };
      const from = project.groupId;
      project.groupId = input.groupId;
      project.revision++;
      project.updatedAt = new Date().toISOString();
      // A membership change bumps every group it touches, so a stale group edit or set_members is refused (DISPATCHER-SPEC §5.2).
      bumpGroups(board, [from, input.groupId], project.updatedAt);
      this.umbrellaGroupMoves(board, [project.id], project.updatedAt);
      return { value: project, changed: true };
    });
  }
  /**
   * `set_members` (flowly_manage_groups, DISPATCHER-SPEC §5.2): replaces the group's member list in one write. Listed
   * projects move in from their groups; a current member left out goes to the default group. On the default group it
   * may only add (`DEFAULT_REQUIRED`). A listed archived project that is not already a member is refused
   * (`PROJECT_ARCHIVED`). The group's revision is checked and bumped when a member moves.
   */
  setGroupMembers(input: GroupMembersEdit) {
    return this.groupWrite((board) => {
      const group = board.groups.find((g) => g.id === input.groupId);
      if (!group) throw groupNotFound();
      if (group.revision !== input.revision) throw groupConflict();
      const listed = [...new Set(input.projectIds)];
      const wanted = new Set(listed);
      for (const id of listed) {
        const project = board.projects.find((p) => p.id === id);
        if (!project) throw new ToolError("NOT_FOUND", "Project not found.");
        if (project.archivedAt && project.groupId !== group.id)
          throw new ToolError("PROJECT_ARCHIVED", "An archived project can't join a group. Restore it first.");
      }
      const leftOut = board.projects.filter((p) => p.groupId === group.id && !wanted.has(p.id));
      if (group.isDefault && leftOut.length)
        throw new ToolError("DEFAULT_REQUIRED", "The default group only adds members: a project can't leave it. Move the project to another group instead.");
      const target = defaultGroupOf(board)!;
      const now = new Date().toISOString();
      const moved: { projectId: string; groupId: string }[] = [];
      const touched = new Set<string>([group.id]);
      const move = (project: Board["projects"][number], groupId: string) => {
        if (project.groupId) touched.add(project.groupId);
        touched.add(groupId);
        project.groupId = groupId;
        project.revision++;
        project.updatedAt = now;
        moved.push({ projectId: project.id, groupId });
      };
      for (const id of listed) {
        const project = board.projects.find((p) => p.id === id)!;
        if (project.groupId !== group.id) move(project, group.id);
      }
      for (const project of leftOut) move(project, target.id);
      if (moved.length) bumpGroups(board, [...touched], now);
      this.umbrellaGroupMoves(board, moved.map((m) => m.projectId), now);
      return { value: { group, moved }, changed: moved.length > 0 };
    });
  }
  /**
   * The umbrella rule for projects that changed group (UMBRELLA-SPEC §9), inside the write that moved them: umbrellas
   * follow when all their members land in one group, otherwise the members that left drop out with an `umbrella_left`
   * event. Never refused, not even past the open-umbrella limit (§2.4).
   */
  private umbrellaGroupMoves(board: Board, projectIds: readonly string[], now: string) {
    if (!projectIds.length) return;
    applyGroupMoves(board, projectIds, now, (taskId, note) => this.event(board, { taskId, actor: "system", action: "umbrella_left", note }));
  }
  event(board: Board, input: Omit<BoardEvent, "id" | "at">) {
    const event = {
      ...input,
      id: randomUUID(),
      at: new Date().toISOString(),
    };
    board.events.push(event);
    this.pending.push(event);
    const relevant = board.events.filter((e) => e.taskId === input.taskId);
    if (relevant.length > eventsPerCard) {
      const remove = new Set(relevant.slice(0, -eventsPerCard).map((e) => e.id));
      board.events = board.events.filter((e) => !remove.has(e.id));
    }
    return event;
  }
}
