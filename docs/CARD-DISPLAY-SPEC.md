# Card display: calmer layout and user-chosen fields

Status: implemented 2026-10-19. Card: Adjust the task card layout. Layout revised 2026-11-30 (§2 ruling). Card: Declutter the board card.

## 1. Problem

A board card grew one row or pill per feature: ticket key line, title, progress line, latest-output line, and a wrapping row of priority pill, type pill, tag chips, Needs you, waiting, workpad checks, workspace state, approvals, errors, running, unread, ideas, archived and legacy. In a 260 px column a busy card ran to 7–8 lines, and the things that need the user were mixed in with descriptive metadata.

## 2. Layout

Ruling 2026-11-30 (Noah): options 1A + 2A. Title first, the card's descriptive facts move to a row that shows on hover, and only what asks the user to act is coloured. Supersedes the earlier meta row above the title.

Top to bottom. Every tier is omitted when empty; tiers are `space[2]` apart.

| Tier | Content | Style |
| --- | --- | --- |
| Project | the project name, only on the All projects board (ALL-PROJECTS-SPEC §3) | one small muted line with a folder icon, truncated |
| Title | task title, up to 3 lines | unchanged |
| Activity | one line of what the agent did, with its relative time (`activityLines`) | muted; AI mark when it is the progress summary |
| Hover row | workspace kind (§8), type, umbrella chip, tags (`#a #b +n`), workpad checks, ideas count, session count | desktop only; one muted line, truncated |
| Footer | left: attention items, at most one activity item, then *Last known* and *Snoozed*; right: the ticket key | one row, `space[3]` between items |

### 2.1 Footer

Attention items, always shown in this order, whatever the switches say:

1. **Needs you**: an open question on the card, or a question or permission in one of its sessions, merged into one signal. Needs-you colour (`stateColors(colors).needsYou`).
2. **N errors**: sessions in error. Danger colour.
3. **Wrapped up** or **Workspace unavailable**: the workspace is not in Paseo's live list. Muted.
4. **Waiting on N**: unresolved blocking cards (CARD-LINKS-SPEC §5.1). Muted.
5. **Archived**, **Legacy**: muted text, no pills.

Then at most one activity item, muted, the first that applies:

1. The automatic review result (not while it runs: the review strip shows that). Danger colour for Review failed and Sent back; every other result is muted.
2. Running: `N running`, `N starting`, `N/M running` (count only, no session summary yet) or `N subagents working` (SUBAGENTS-SPEC §10), with a still muted dot. The running edge marquee stays the card's running cue.
3. `N unread`, not counting sessions with an open question; not shown while Needs you shows.
4. `Loading…` or `Session state unavailable`.

Items 2–4 follow the *Session activity* switch; item 1 always shows.

After the activity item, muted: **Last known** (`Clock`; the session state is the last one read, follows *Session activity*) and **Snoozed** (`BellOff`; ATTENTION-DISMISS-SPEC §3.3, always). They stay on the face because the card sidebar has no other place for them.

Right, aligned to the end: the ticket, issue or PR key with its service's logo (CONNECTORS-SPEC §8.3), when *Ticket or issue* is shown.

### 2.2 Hover row

- Shown only with a pointer (not on touch devices) while the card is hovered or selected (not on keyboard or click focus, which would keep it open after a click).
- Never while any card on the board is being dragged, the dragged card included, so lanes do not change height under a drag.
- Each item follows its switch (§3): workspace kind, type, umbrella chip (title cut to 20 characters, ` · role` when set; UMBRELLA-SPEC §7), tags (first two, then `+n`), workpad checks (`Acceptance n/m`), ideas (`Lightbulb` + count), session count.
- So that cards in a lane do not jump, the row takes the place of the (last) activity line while it shows. A card with no activity line opens the row with `Collapse` instead.
- Phones and touch screens have no hover row: these facts are in the card sidebar (header, Tags, Umbrella, Workpad, Ideas, Sessions).

### 2.3 Colour and priority

- Colour on a card only for: Needs you, errors, a failed or sent-back review, the priority stripe, and the selection and flash accents. Everything else is muted.
- Priority is the left stripe only (Urgent, High), following the *Priority* switch. No priority text on the card; Low and Normal show nothing (the sidebar shows priority).
- The accessibility label of the card always lists every fact, whatever is hidden. It names the card's lane right after the title (UI-UX-SPEC §2, automation names).

## 3. Options (Settings → Cards)

Host-scoped (`board-view` settings), so every board on this device uses them.

| Option | Values | Default |
| --- | --- | --- |
| Activity line (`cardActivity`) | `auto`: progress summary, else latest output · `progress` · `output` · `both` · `none` | `auto` |
| Workspace, Priority, Type, Ticket, Tags, Session activity, Workpad checks, Ideas, Umbrella | shown / hidden (`cardHidden`: list of hidden field ids) | all shown |

- Ticket controls the footer's key and Priority the stripe. Workspace, Type, Tags, Workpad checks, Ideas and Umbrella control the hover row (§2.2). Session activity controls the footer's running, unread, Loading… and *Last known* items and the hover row's session count.
- Always shown, not configurable: Needs you (questions and approvals), errors, waiting on cards, Workspace unavailable, Wrapped up, Archived, Legacy, the review result. They tell the user to act or explain why the card behaves differently.
- `both` restores the earlier two-line behaviour (progress line, then output line).
- The page shows a live preview card built from sample data with the current options, its hover row always open as an extra line under the activity line (on phones too; it never replaces the activity line there, so the Activity line choice stays visible), and a *Reset to defaults* row. The Details group says that its fields other than the ticket and priority edge show when pointing at a card.
- The board's Sort menu ends with *Card display…*, which opens Settings on the Cards page.
- The same page has a **Card sidebar** group for the open card's section order and which sections start open (DRAWER-SPEC, Section order).

## 4. Data contract

- `cardActivity: "auto" | "progress" | "output" | "both" | "none"`, default `auto`.
- `cardHidden: string[]` (≤ 20, each ≤ 40 chars), default `[]`. Unknown ids are kept and ignored, so a newer client's value never invalidates the whole board-view document on an older one.
- Pure helpers in `shared/card-display.ts`: `cardDisplay(view)` → per-field visibility; `activityLines(mode, hasProgress, hasOutput)` → which lines show; `cardFooter(input)` → the footer's attention items, its one activity item (each with a tone: needs-you, danger or muted), then *Last known* and *Snoozed*, and the session count for the hover row (§2.1, §2.2).

## 5. Onboarding

New one-time tip `card-display`, shown when the current project has 6 or more active cards: “Cards too busy? Choose what they show in Settings → Cards, or from the Sort menu → Card display.” Welcome tour copy is unchanged: this is a view preference, not a new concept.

## 6. Acceptance

1. Default card: title first (the project line above it only on All projects), at most one activity line, one footer row; nothing else above the title, no priority text.
2. Needs you appears once for a question, an approval or both; errors are a separate danger item; unread is not shown while Needs you shows.
3. The footer shows at most one activity item, ranked review result, running, unread, Loading…; only Needs you, errors and a failed or sent-back review are coloured.
4. On a desktop board, hovering or selecting a card shows the hover row in place of the activity line (no height change), or opens it below the title when there is no activity line. Touch devices never show it, and no card shows it while a card is being dragged.
5. Each switch hides its field on the board and in the preview immediately; settings persist across reload.
6. Activity modes behave as in §3; `auto` shows output only when there is no progress summary.
7. Always-shown items stay when every switch is off (`shared/card-display.test.ts`).
8. Invalid stored values fall back to defaults; older stored documents get the defaults.
9. All new strings in every catalog, unused ones removed; `npm test` passes.

## 7. Open workspace button

Status: implemented 2026-10-29. Card: button to open associated workspace.

Each board card can take the user straight to its workspace in Paseo (the native workspace view with its tabs, terminals and sessions).

- **Where**: an `ArrowUpRight` icon button (the plugin's "Open in Paseo" icon) in the card's top-right action column, directly under the `…` actions button. Same size as `…` (26 pt desktop, 40 pt touch) and the same visibility: always on touch and on non-draggable cards, on hover or while the card is selected on the draggable desktop board.
- **Layout**: the column sits in the right padding the card already reserves for `…`, so titles keep their width. A card that shows the button is at least `2 × button + 8` tall (60 pt desktop, 88 pt touch), so the column never hangs below a short card.
- **Action**: `navigation.openWorkspace({ workspaceId: task.workspaceId, serverId: host.id })` (`openNativeWorkspace` in `client/session-state.ts`). Pressing it does not open the card sidebar and does not start a drag.
- **When it shows**: only when the host offers `navigation.openWorkspace` (older hosts and surfaces without navigation get nothing) and the card's workspace is in Paseo's live workspace list, the same test as the *Workspace unavailable* signal. Missing, archived and wrapped-up workspaces get no button.
- **Menus**: the card's context menu (right-click / long-press) and the `…` action sheet list **Open workspace** right after *Open details*, under the same conditions.
- Not on the Settings → Cards preview or the tour's demo cards (they pass no handler). Not configurable: it is an action, not a field. The card sidebar has its own button in its header, left of Edit ([DRAWER-SPEC](DRAWER-SPEC.md#open-workspace)).
- No onboarding tip or tour copy: the button is on the card itself. No telemetry field.

Acceptance:

1. A card with an available workspace shows the button under `…`; pressing it opens that workspace on the card's host.
2. No button (and no menu entry) without `navigation.openWorkspace` or when the workspace is unavailable.
3. Short cards grow to fit the column; titles do not get narrower.
4. Both strings (`Open workspace`, `Open workspace for {title}`) are in every catalog; `npm test` passes.

## 8. Workspace kind

Status: implemented 2026-10-29. Card: badge for worktree vs local.

A card's hover row (§2.2) says where it works, so worktree cards and cards that share the project folder can be told apart on the board.

- **What**: `GitBranch` + *Worktree* when Paseo's `workspaceKind` is `worktree`; `Folder` + *Local* for every other kind (`local_checkout`, `checkout`, `directory`). Same quiet muted text with icon as the other hover-row items (§2.2), no pill. First in the hover row, so it sits at the same place on every card. Since 2026-11-30 (ruling, §2) it is no longer on the card face; phones see it in the card sidebar.
- **Background workspaces** (hidden ones, such as PR-review workspaces) are in that list too, flagged `background`: a card bound to one is available and can be opened. The existing-workspace picker in New session leaves them out.
- **Source**: Paseo's live workspace list. `resources.list` (and `resources.read-changed`) carries each workspace's `kind` (optional, Paseo's raw value); the board maps it per card with `cardWorkspace(kind)` in `shared/card-display.ts`. No new request or poll; a card linked to an existing workspace shows that workspace's real kind. Nothing is stored on the task.
- **No kind, no badge**: a workspace that is not in the live list (missing, archived, wrapped up) shows nothing here; *Workspace unavailable* / *Wrapped up* still explain it.
- **Option**: field id `workspace` (*Workspace*, first in Settings → Cards → Details), shown by default. The preview card shows *Worktree*.
- **Accessibility**: the card's label always includes `Workspace: Worktree` / `Workspace: Local` when the kind is known, whatever is hidden.
- **Card sidebar**: the same badge, first in the header row with status, priority and type ([DRAWER-SPEC, Workspace kind](DRAWER-SPEC.md#workspace-kind); user request 2026-10-29). The *Workspace* switch here does not hide it there.
- Not shown on the tour's demo cards or in the Attention list. No onboarding tip or tour copy: the badge explains itself. No telemetry field.

Acceptance:

1. A worktree card shows *Worktree* with a branch icon; a card in the project folder or another local checkout shows *Local* with a folder icon. It is the first item of the hover row.
2. A card whose workspace is not in Paseo's live list shows neither.
3. Hiding *Workspace* in Settings → Cards removes it from the hover row and the preview; the accessibility label keeps it.
4. `cardWorkspace` maps only `worktree` to Worktree, every other kind to Local and a missing kind to nothing (`shared/card-display.test.ts`).
5. New strings in every catalog; `npm run typecheck` and `npm test` pass.
