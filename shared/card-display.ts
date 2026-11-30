/** What a board card shows (CARD-DISPLAY-SPEC). Pure; the values live in the host-scoped board-view settings. */

/** Fields the user can hide. Signals that ask the user to act are not in this list: they always show. */
export const cardFields = ["workspace", "priority", "type", "external", "tags", "sessions", "workpad", "ideas", "umbrella"] as const;
export type CardField = (typeof cardFields)[number];

/** The activity line: `auto` shows the progress summary, else the latest output. */
export const cardActivityModes = ["auto", "progress", "output", "both", "none"] as const;
export type CardActivity = (typeof cardActivityModes)[number];

export type CardDisplay = { activity: CardActivity } & Record<CardField, boolean>;

export const defaultCardDisplay: CardDisplay = {
  activity: "auto",
  workspace: true,
  priority: true,
  type: true,
  external: true,
  tags: true,
  sessions: true,
  workpad: true,
  ideas: true,
  umbrella: true,
};

/** Visibility per field from the stored values; unknown hidden ids are ignored. */
export function cardDisplay(view: { cardActivity?: string; cardHidden?: readonly string[] } | null | undefined): CardDisplay {
  // `ticket` was the field's id before CONNECTORS-SPEC §3.3.
  const hidden = new Set((view?.cardHidden || []).map((id) => (id === "ticket" ? "external" : id)));
  const activity = (cardActivityModes as readonly string[]).includes(view?.cardActivity || "") ? (view!.cardActivity as CardActivity) : "auto";
  const display = { ...defaultCardDisplay, activity };
  for (const field of cardFields) display[field] = !hidden.has(field);
  return display;
}

/** `cardHidden` after showing or hiding one field; unknown ids from newer clients are kept. */
export function withCardField(hidden: readonly string[], field: CardField, shown: boolean): string[] {
  const rest = hidden.filter((id) => id !== field && !(field === "external" && id === "ticket"));
  return shown ? rest : [...rest, field];
}

/** Where a card works (CARD-DISPLAY-SPEC §8): its own Git worktree, or locally in a folder or checkout. */
export type CardWorkspace = "worktree" | "local";

/** Paseo's `workspaceKind` (directory, local_checkout, checkout, worktree) as the card shows it; unknown without a live workspace. */
export function cardWorkspace(kind: string | undefined): CardWorkspace | null {
  if (!kind) return null;
  return kind === "worktree" ? "worktree" : "local";
}

/** Which of the progress and output lines a card shows. */
export function activityLines(mode: CardActivity, hasProgress: boolean, hasOutput: boolean): { progress: boolean; output: boolean } {
  switch (mode) {
    case "none":
      return { progress: false, output: false };
    case "progress":
      return { progress: hasProgress, output: false };
    case "output":
      return { progress: false, output: hasOutput };
    case "both":
      return { progress: hasProgress, output: hasOutput };
    default:
      return { progress: hasProgress, output: !hasProgress && hasOutput };
  }
}

/** Session state the card can show; `summary` counts only while the state is ready or last known. */
type CardSessions = {
  subagents: number;
  available: boolean;
  summaryState: "ready" | "loading" | "stale" | "unavailable";
  summary?: { running: number; starting: number } | null;
  running: number;
  sessions: number;
};

/**
 * Whether the card shows "N subagents working" (SUBAGENTS-SPEC §10): only subagents work and the card
 * shows session state at all (workspace there, state ready or last known, or the count-only fallback). The
 * accessible name follows the same rule.
 */
export function showsSubagents(c: CardSessions): boolean {
  if (!c.subagents || !c.available || c.summaryState === "loading" || c.summaryState === "unavailable") return false;
  if (c.summary) return !c.summary.running && !c.summary.starting;
  return c.sessions > 0 && !c.running;
}

/** How a footer item is coloured (CARD-DISPLAY-SPEC §2.3): only what asks the user to act has colour. */
export type CardTone = "needsYou" | "danger" | "muted";

export type CardFooterItem =
  | { kind: "needs-you"; tone: CardTone }
  | { kind: "errors"; tone: CardTone; count: number }
  | { kind: "wrapped"; tone: CardTone }
  | { kind: "workspace-unavailable"; tone: CardTone }
  | { kind: "waiting"; tone: CardTone; count: number }
  | { kind: "archived"; tone: CardTone }
  | { kind: "legacy"; tone: CardTone }
  | { kind: "review"; tone: CardTone }
  /** `of`: the session count when no session summary is known yet ("2/3 running"). */
  | { kind: "running"; tone: CardTone; count: number; of?: number }
  | { kind: "starting"; tone: CardTone; count: number }
  | { kind: "subagents"; tone: CardTone; count: number }
  | { kind: "unread"; tone: CardTone; count: number }
  | { kind: "loading"; tone: CardTone }
  | { kind: "state-unavailable"; tone: CardTone }
  | { kind: "last-known"; tone: CardTone }
  | { kind: "snoozed"; tone: CardTone };

export type CardFooterInput = Omit<CardSessions, "summary"> & {
  /** Open agent questions on the card. */
  questions: number;
  /** Done/Cancelled and wrapped up: its workspace is archived on purpose. */
  wrapped: boolean;
  summary?: { questions: number; permissions: number; errors: number; running: number; starting: number; unread: number; total: number } | null;
  waiting: number;
  archived: boolean;
  legacy: boolean;
  /** The automatic review the card shows (`visibleReview`), if any. */
  review: { state: string } | null;
  /** The Session activity switch. */
  sessionsShown: boolean;
  /** Snoozed in either Attention list (ATTENTION-DISMISS-SPEC §3.3). */
  snoozed: boolean;
};

export type CardFooter = {
  /** Always shown, in order: Needs you, errors, Wrapped up / Workspace unavailable, Waiting on, Archived, Legacy. */
  attention: CardFooterItem[];
  /** At most one: review result, running, unread, Loading… (CARD-DISPLAY-SPEC §2.1). */
  activity: CardFooterItem | null;
  /** After the activity item, muted: Last known, then Snoozed (§2.1). */
  after: CardFooterItem[];
  /** For the hover row: how many sessions (0 shows nothing). */
  sessions: number;
};

/** The card's footer and the session facts of its hover row (CARD-DISPLAY-SPEC §2.1, §2.2). */
export function cardFooter(c: CardFooterInput): CardFooter {
  const known = c.summaryState === "ready" || c.summaryState === "stale";
  const live = c.available && known && c.summary ? c.summary : null;
  const needsYou = c.questions > 0 || !!(live && (live.questions || live.permissions));
  const attention: CardFooterItem[] = [];
  if (needsYou) attention.push({ kind: "needs-you", tone: "needsYou" });
  if (live?.errors) attention.push({ kind: "errors", tone: "danger", count: live.errors });
  if (!c.available) attention.push(c.wrapped ? { kind: "wrapped", tone: "muted" } : { kind: "workspace-unavailable", tone: "muted" });
  if (c.waiting) attention.push({ kind: "waiting", tone: "muted", count: c.waiting });
  if (c.archived) attention.push({ kind: "archived", tone: "muted" });
  if (c.legacy) attention.push({ kind: "legacy", tone: "muted" });

  const sessions = c.available && c.sessionsShown;
  const activity = ((): CardFooterItem | null => {
    // A running review has its own strip under the card.
    if (c.review && c.review.state !== "running")
      return { kind: "review", tone: c.review.state === "failed" || c.review.state === "rework" ? "danger" : "muted" };
    if (!sessions) return null;
    if (c.summaryState === "loading") return { kind: "loading", tone: "muted" };
    if (c.summaryState === "unavailable") return { kind: "state-unavailable", tone: "muted" };
    const subagents = showsSubagents({ ...c, summary: live });
    if (live) {
      if (live.starting && !live.running) return { kind: "starting", tone: "muted", count: live.starting };
      if (live.running || live.starting) return { kind: "running", tone: "muted", count: live.running + live.starting };
      if (subagents) return { kind: "subagents", tone: "muted", count: c.subagents };
      // A session with an open question is already Needs you.
      const unread = Math.max(0, live.unread - c.questions - live.questions);
      if (unread && !needsYou) return { kind: "unread", tone: "muted", count: unread };
      return null;
    }
    if (c.sessions && c.running) return { kind: "running", tone: "muted", count: c.running, of: c.sessions };
    if (subagents) return { kind: "subagents", tone: "muted", count: c.subagents };
    return null;
  })();

  const after: CardFooterItem[] = [];
  if (sessions && live && c.summaryState === "stale") after.push({ kind: "last-known", tone: "muted" });
  if (c.snoozed) after.push({ kind: "snoozed", tone: "muted" });
  return { attention, activity, after, sessions: sessions && known ? (live ? live.total : c.sessions) : 0 };
}
