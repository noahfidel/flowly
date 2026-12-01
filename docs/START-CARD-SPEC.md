# Start a card's session from a tool (START-CARD-SPEC)

`flowly_start_card` lets an agent start a card's session, in the card's own worktree, without the user pressing Start. Contract only; progress is in `docs/PROGRESS.md`.

Status: user decisions 2026-11-08 (single-pane plan Q2(b), Q3, Q6, Q8). It amends AGENT-CARDS-SPEC D1 and D3 (agents may create and start cards without being asked: "No workspace without a card") and adds one automatic archive (§4.3), both recorded as dated exceptions in `AGENTS.md`.

## 1. Callers and access

The same callers as the card tools (AGENT-CARDS-SPEC §2): card sessions on their `flowly` MCP server and sessions outside cards on `flowly-board`. The call is scoped by the caller's project (`CardCaller.projectId`); the dispatcher (DISPATCHER-SPEC, later) passes a caller whose project it picks per call. MCP only; no CLI command.

The **Agents create and edit cards** setting gates it (`AGENT_CARDS_DISABLED` when off).

## 2. Input and output

Input (`startCardInputSchema`):

| Field | Rule |
|---|---|
| `taskId` | the card to start |
| `prompt` | optional, up to 20000 characters: the session's first message. Absent or blank: the project's Start prompt rendered for the card when the project has one ([START-PROMPT-TEMPLATE-SPEC](START-PROMPT-TEMPLATE-SPEC.md) §4), else the card's title and description (its work instructions) |
| `idempotencyKey` | 1–200 characters, chosen by the agent; the same key retries the same start |

Output (`startCardResultSchema`): `{ taskId, workspaceId, agentId, replayed, warnings? }`. `workspaceId` is the card's workspace after the call; `agentId` the session's id; `warnings` lists what could not be cleaned up (§4.3).

`operationId` = `start-card:<sha256([taskId, caller agentId, idempotencyKey])>`.

## 3. Checks (in order; nothing is created when one fails)

Starts run one at a time per project root (the project's `primaryPath`), in the order they were called; a start in another root does not wait for them.

1. Setting on (`AGENT_CARDS_DISABLED`).
2. The caller's project exists (`NOT_FOUND`) and is live (`PROJECT_ARCHIVED`).
3. The card exists in that project and is not archived (`NOT_FOUND`); it is not Done or Cancelled (`CARD_FINISHED`).
4. **Replay:** a session this `operationId` prepared earlier that still exists in the card's workspace is returned with `replayed: true`. Nothing else happens and nothing is counted.
5. The card's workspace exists and is not being archived (`RESOURCE_UNAVAILABLE`).
6. It has no live (non-archived) session (`CARD_HAS_SESSION`: send that session instructions instead). For the user's **Start again** from the dispatcher chat (DISPATCHER-SPEC §9.4; a human caller, which also skips check 1 and the limit in check 8), the same rule holds: a `closed` session counts as the card's and refuses (ruling, Noah 2026-11-09: a closed session is one Paseo stopped while idle, and a message resumes it; it replaces the 2026-11-08 exception). Only an archived session does not count.
7. Where the session runs (§4): may refuse with `NEEDS_WORKTREE`. The worktree request itself (§4.1: a tracking branch, the kept request, the root's Git check) is made only after checks 8 and 9 pass, so a start refused by the limit or the model makes no branch and keeps no request.
8. At most 20 creations per session per hour, shared with `flowly_create_card` (`CARD_LIMIT`); the dispatcher has its own 40 per hour instead, counted apart (DISPATCHER-SPEC §5). The slot is taken before any further work, so concurrent creates and starts cannot pass the limit together, and given back when the start or create fails.
9. A starting model (§5) exists (`MODEL_UNAVAILABLE`).

### 3.1 Archived own workspace at start (ruling, Noah 2026-11-23)

The card's workspace can be archived outside Flowly (for example a third-party plugin's "Archive workspace" button), so `workspaces.refresh` returns nothing for it. `flowly_start_card` and the user's Start again from the dispatcher chat (both through `Starter.run`) then:

- `archivingAt` set: `RESOURCE_UNAVAILABLE` ("being archived"), as before.
- Workspace gone, and the card owns it, was never switched (`ownsWorkspace === true`, no `previousWorkspaces`, no `switch`; `archivedWorkspaceStart` in `shared/archived-start.ts`): ask Paseo through the workspace-restore seam (`WorkspaceRecovery`, `docs/WORKSPACE-RESTORE-SPEC.md`). `recoverable` and the workspace never had a session (checked with `archivedSessions` before restoring, Flowly's own summarizer sessions not counted; it also refuses a finished card or archived project, does nothing when the workspace is already present, and runs one restore per card at a time; one function, `restoreOwnWorkspace`, serves the start and the drawer): restore it under the same workspace id, record a `workspace_restored` event ("Archived outside Flowly; restored for the card's start."), read it again and continue (a later refusal such as a missing model can still follow the restore) (a directory card then moves to its worktree, §4.2). Not recoverable, it already had sessions, or Paseo cannot be reached: `WORKSPACE_ARCHIVED` with the specific reason. Still gone after the restore: `RESOURCE_UNAVAILABLE`.
- Workspace gone, and the card does not own it or was switched: `WORKSPACE_ARCHIVED`; nothing is restored. The message says to use Switch to worktree (user) or to ask the user to switch the card (agent).
- `flowly_get_card` (also the dispatcher's) returns `start: { ok, reason }` next to `editable`: `ok: true` with the restore note for a restorable card, `ok: false` with the reason for a finished or archived card, a workspace being archived, or a non-restorable archived workspace.
- UI: `tasks.context` returns `restorable`; the drawer keeps Start session enabled for such a card and shows "Start restores the archived workspace.". Pressing Start calls `tasks.restore-workspace` (same rule, same event), then opens the new-session form as usual, whose session preparation then moves a directory card to its worktree (§4.4); a refusal shows the server's reason.

## 4. Where the session runs

| The card's workspace | Result |
|---|---|
| a worktree | starts there |
| a directory workspace of a linked-root project (`project.links`; no worktree option) | starts there |
| a directory workspace Flowly created for this card (New task or `flowly_create_card`) that never had a session | a new worktree (§4.1), the card moves to it (§4.2), the empty directory workspace is archived (§4.3), the session starts in the worktree |
| any other directory workspace (it had sessions, or the card does not own it) | `NEEDS_WORKTREE`: ask the user to switch the card to a worktree (WORKSPACE-SWITCH-SPEC); for the user's own Start again the message is written to the user (use Switch to worktree on the card). The drawer's Start session (§4.4) starts there instead, without an error |

The table also decides the drawer's and board's Start session (§4.4): the same move, from the same code.

"Flowly created it for this card" is `Task.ownsWorkspace === true` on a card that never switched workspaces (no `previousWorkspaces`, no `switch`). Cards created before `ownsWorkspace` existed have no marker and are treated as not owned. "Never had a session" counts archived sessions too (Flowly's own short-lived sessions excluded).

A project root that is not a Git repository on a named branch also refuses with `NEEDS_WORKTREE`.

### 4.1 The worktree

`paseo.workspaces.create` with `idempotencyKey: flowly-start:<operationId>` and `source: { kind: "worktree", cwd: <project root>, projectId: <native project>, … }`; Paseo runs the project's setup.

- **Branch name:** the card's Linear branch (§6) when there is one, otherwise `generatedBranchName(card title, operationId)` (`kanban/<slug>-<6 hex>`).
- **New branch:** `action: "branch-off"`, `refName` = the base below (`projectWorktreeBase`), `branchName` = the name. The card stores that `refName` as its `baseRef`, where its own change starts (GUARDRAILS-SPEC §6.2).
- **Linear branch already exists locally:** `action: "checkout"`, `refName` = that branch, when no worktree of the repository has it checked out (the main checkout or another card's workspace). Otherwise the generated name with `branch-off`.
- **Linear branch exists only on the remote** (`refs/remotes/origin/<name>`, as last fetched; Flowly does not fetch): Flowly creates a local branch tracking it (`git branch --track <name> origin/<name>`) and checks it out as above. If that fails, the generated name with `branch-off`.
- **Also for `BoardService.createTask`** (New task, Quick task, `flowly_create_card` with `workspace: "worktree"`): the three rules above decide a new worktree card's branch the same way (the shared `linearBranchSource`); a checkout stores no `baseRef` and records no "branched from" parent. A typed branch name equal to the Linear one follows the same rules. Any other typed name that already exists locally (`refs/heads/<name>`) is refused before a workspace is made: `Branch <name> already exists. Leave the field empty or pick another name.` (ruling, Noah 2026-11-30). The decision (branch, checkout, base) is kept in memory per `operationId` until the card is written, so a retry of the same operation after Paseo made the worktree but the card write failed sends the same request and does not see its own branch as taken (not crash-safe: a daemon restart in between decides again).

**Base branch.** A project may set a base branch for new worktrees (`Project.baseRef`, project settings *Base branch for new worktrees*, for example `origin/dev`; not offered for a linked-root project). The base of every new branch Flowly makes off the project is, first match wins:

1. a base ref the request names itself (New task's base ref field; `HEAD` counts as none);
2. the project's base branch;
3. the main checkout's current named branch (`resolveWorktreeBaseRef`), as before the setting existed.

- **Remote-tracking base** (`<remote>/<branch>` or `refs/remotes/<remote>/<branch>`; the remote is matched against `git remote`, so remote names may contain slashes): Flowly first runs `git fetch <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>` in the project root (no prompt, 15 s limit; no refspec is added to the remote's config). A failed fetch is logged (`logFailure`) and the last fetched ref is used. Then the ref must exist: one never fetched, whose fetch failed, or a wrong name refuses the start (`NEEDS_WORKTREE` here, an error for New task and the idea's new workspace) before anything is created. `refName` is the qualified ref (`refs/remotes/origin/dev`).
- **Other base from the project setting** (a local branch, tag): it must resolve to a commit, else the same refusal; it is passed as written. A short name (`dev`) that is not a local branch but exists on `origin` (after the same fetch) counts as `origin/dev` and is returned qualified; one found nowhere is refused. A base ref the request names itself that is not remote-tracking is passed as written and resolved by Paseo, as before.
- **No upstream:** a branch made from a remote-tracking base never tracks it, so a push never goes to the base branch. Paseo creates it with `--no-track`; after the create Flowly also checks the new worktree's branch for an upstream (`@{u}`) and removes it (`git branch --unset-upstream`) only when it is the base ref itself (`refs/remotes/origin/dev`); any other upstream, such as the branch's own pushed remote, is left alone. This check never fails the start; a failed removal or a failed check of the new workspace is logged.
- **Where it applies:** `flowly_start_card` (this section), New task and `flowly_create_card` with a new worktree (`BoardService.createTask`), and an outside session's idea started as a new workspace (NATIVE-SESSION-SPEC §12.5: the Flowly project on the same Paseo project, when there is one; its base branch, else the session folder's current branch). Not **Switch to worktree** (WORKSPACE-SWITCH-SPEC): it copies the main checkout's uncommitted changes, taken relative to the main checkout's HEAD, and Release from main later removes exactly that diff, so its worktree always branches off the main checkout's own branch (ruling, Noah 2026-11-16: using the base branch there would refuse switches, or give a worktree that does not build, when the edits depend on local-only commits). The checkout of an existing Linear branch (below) is unchanged.
- The setting is stored trimmed, at most 200 characters, and must be a valid ref name (`git check-ref-format --allow-onelevel` rules, no whitespace, no leading `-`); `projects.update` refuses anything else, and an empty value removes it. Project records without it read as before.

The whole `workspaces.create` request (title, key, source) is written to the plugin's tool data per `operationId` before it is sent, and a retry with the same key sends exactly that request, also after a plugin reload or a card rename (Paseo rejects a reused key with a different request). An unreadable kept request (bad JSON or not a request) refuses with `START_FAILED` (use a new key); it is logged and left on disk, never replaced by a new request.

### 4.2 Moving the card

When the create fails, the error is logged and `START_FAILED` asks for a retry with the same key (Paseo may have made the worktree; the retry gets the same one). After the create, the worktree workspace is read: when it is gone or archived (the same key gave back a worktree an earlier refusal archived), the card is not moved and `START_FAILED` asks for a new key; when it cannot be read, `START_FAILED` asks for a retry with the same key. Then the old directory workspace's sessions are read again: when a session started there meanwhile (one the user started in Paseo itself, or the drawer's ordinary session), the card is not moved, the just-created worktree (no work in it) is archived, the event is logged, and the call refuses with `CARD_HAS_SESSION`. When they cannot be read, `START_FAILED` and the card stays.

Otherwise, in one board write, only if the card still points at the old workspace and is still live and unfinished: the old workspace is appended to `previousWorkspaces` (read-only history, as a switch does), `workspaceId` becomes the worktree, `ownsWorkspace: true`, `revision` +1, event `workspace_switched` (`actor: "agent"` with `agentId`, or `actor: "human"` for the user's Start again and the drawer's Start session; note `directory → worktree <branch>`). `switch` is not set (there is nothing to release). The worktree is new, so no other card is bound to it; the write refuses if one is.

When the write refuses (the card changed, or another card is bound to the worktree), the card is not moved, the refusal is logged and the call ends with `START_FAILED`. The just-created worktree is archived, as for a session that started meanwhile, unless a card refers to it (current or earlier workspace) or it has a session; its sessions that cannot be read also keep it. The message says whether it was archived or kept and why. When the write itself fails, the error names the worktree, which stays available, and the failure is logged.

The session re-check and the board write are separate steps: a session that the user starts in the old directory workspace after the re-check and before the write is not seen, and the card moves to the worktree anyway. That session keeps running in the old workspace, which is then kept (§4.3: it has a session) with a warning, and the card's new session starts in the worktree. Likewise, between the write's refusal and the archive, a card that binds the worktree is not seen. Both windows are a few milliseconds of daemon work.

### 4.3 Archiving the empty directory workspace

After the move, the old directory workspace is archived with `paseo.workspaces.archive` (a directory workspace: Paseo deletes no files) only when no other card, live or archived, refers to it as its current or an earlier workspace, and it still has no session at all. Another card's reference or a session that appeared meanwhile keeps it, with a warning; sessions that cannot be read or a failed archive are a warning and are logged. Besides this workspace, `flowly_start_card` archives only the unused worktree of §4.2.

### 4.4 The user's Start session (D1)

Ruling D1 (Noah, 2026-12-01): the drawer's Start session (also reached from the board card's menu) moves an owned, never-used directory card to a new worktree exactly as `flowly_start_card` does, so a card created with a directory workspace (the `flowly_create_card` default) does not start on the main checkout.

- The New session form calls `tools.prepare-session` with `moveToWorktree: true` before it creates the Kanban session. The daemon (`CardStarter.prepareStart`) runs in the project root's start queue (§3) and applies the §4 table to the card as it is: an owned, never-switched directory workspace that never had a session moves through §4.1–4.3 (caller: the user; the worktree request is kept under `start-session:<sha256([taskId, client operationId])>`, so retrying the same Create sends the same request); every other card stays where it is, with no error (a used or not-owned directory card starts in its directory, as before; a linked-root card, a worktree card, a finished or archived card are left to the preparation's own checks). There is no hourly limit, agent switch or model check: the user chose the model in the form.
- Then the session is prepared as before (`ToolServer.prepareSession`), for the card's workspace after the move. The result adds `workspaceId` (where the client creates the session) and `warnings` (the move's §4.3 and §11.3 warnings, added to the success notice). Prepare's other callers (New task, Quick task) do not pass `moveToWorktree`: the user chose the card's workspace in that form.
- The card's workspace is read first: a read that throws is `START_FAILED` (logged), and a workspace that is gone or being archived is `RESOURCE_UNAVAILABLE`, as for `flowly_start_card`; a transport error is never taken for "no workspace".
- A failed move (Paseo did not create the worktree, the root cannot make one, the card changed meanwhile, the card's sessions cannot be read) is the call's error, shown in the New session form; nothing is prepared and no session is created. A start never falls back to the directory workspace after a move was due.
- Errors keep their code over this call (`CODE: message`; the form shows only the message). For a human caller (this Start and the dispatcher chat's Start again) the move's messages are written for the user and end "Try again." instead of naming the idempotencyKey. When the same attempt can never succeed (Paseo gives back an archived worktree for the key, the kept request is unreadable, or the card changed and the just-made worktree was archived or kept), the code is `NEW_ATTEMPT_NEEDED` instead of `START_FAILED`: the form then drops its attempt so the next Create uses a new operation id, and Start again uses a new key. Agent callers keep `START_FAILED` and the idempotencyKey advice.
- A project root that is not a Git repository (or is on a detached HEAD) cannot make a worktree: the board Start refuses the same way as `flowly_start_card`, with `NEEDS_WORKTREE` (for the user: "Flowly cannot make a worktree for this project: …"); nothing is prepared and no session or workspace is created. Ruling (Noah, 2026-12-01): a root that cannot make a worktree refuses the Start instead of starting in the folder (option B).
- Known narrow race (the same class as §4.2's): a `flowly_start_card` queued in the same root right after a drawer move finds the card in its new worktree with no session yet (the client creates it after prepare returns) and can start a second session there.
- The ordinary session (*Create ordinary session*, no Kanban configuration) does not call prepare and starts in the card's current workspace.

## 5. The session

Created like the drawer's Start session (`launchKanbanSession`), from the daemon:

- prepared through `ToolServer.prepareSession(taskId, operationId)` (card context, MCP credential, context file, CLI and skill paths);
- `workspaces.ref(<card workspace>).agents.create({ agentId, idempotencyKey: ultra-kanban-session:<agentId>, config: { provider: "<provider>/<model>", systemPrompt, mcpServers: { flowly }, modeId, thinkingOptionId? }, env: { FLOWLY_CONTEXT_FILE, FLOWLY_CLI, FLOWLY_SKILL }, title: <card title>, labels: { "flowly-task": <taskId>, "flowly-started-by": <caller agentId> }, prompt })`. A transport failure is checked against the prepared id, so a created session is never created twice.
- **Model (Q6):** the New task form's defaults (MODEL-DEFAULTS-SPEC §2): the project's default model, else its group's, else the global one (Settings → Models) (`startingAgent(effectiveAgentModel(…))`). No earlier session is ever used, summarizer or not (2026-11-10). Permission mode: the chosen one, else the provider's suggestion (`suggestedMode`). Reasoning: the chosen one, else the model's own default (no `thinkingOptionId`). Speed is not set. None of them: `MODEL_UNAVAILABLE`, whose message asks the user to set a default in Settings → Models; it is checked before any worktree or session is created. Dispatcher-started sessions go through this same path.

- **Stage:** once the session exists, a card still in Backlog or Todo moves to the project's active-work lane (Development, else the first enabled work lane); other statuses stay (DISPATCHER-SPEC §4.1).

## 6. Linear branch name

`linearBranchFor(task, board, connectors)`: the first input artifact of the card whose `external.provider` is `linear` and item type is issue, fetched fresh through its configured connection; its `branchName` (Linear's GraphQL field, added to the connector's summary fields and to `ExternalSummary` as optional `branchName`). `null`, and the generated name is used, when: there is no such input, no connector service, the fetch fails (logged with `logFailure`), the value is empty, or `git check-ref-format --branch` rejects it. A bare Linear URL without a configured connection gives no branch.

The Linear branch also applies when a worktree card is created (ruling, Noah 2026-11-30): New task and Quick task use the first Linear issue among the card's `externals`; `flowly_create_card` with `linear` and `workspace: "worktree"` uses the branch of that issue (read from the connector at creation). An empty New branch field means "no branch given": the Linear name when an issue is attached, else the generated name; a typed name is used as given (existing-branch rules in §4.1). The New task form prefills the field with the attached issue's branch, updating it on attach and remove only while the user has not typed their own value (MULTITASK-SPEC addendum).

## 7. `flowly_create_card` gains `workspace`

`workspace: "directory" | "worktree"` (default `directory`). `worktree` creates the card in a new worktree branched off the project's base (§4.1: its base branch, else the main checkout's current branch) with the generated name (`BoardService.createTask`, `mode: "worktree"`), or, when `linear` is also given, the Linear issue's branch (§6). A linked-root project refuses it with `WORKTREE_UNAVAILABLE` before any workspace exists.

## 8. Errors

New codes: `NOT_FOUND`, `PROJECT_ARCHIVED`, `CARD_FINISHED`, `CARD_HAS_SESSION`, `NEEDS_WORKTREE`, `WORKSPACE_ARCHIVED` (§3.1), `NEW_ATTEMPT_NEEDED` (human callers only, §4.4), `MODEL_UNAVAILABLE`, `WORKTREE_UNAVAILABLE`, `START_FAILED` (Paseo refused the worktree or the session; the message says why and names a worktree that was already created). Reused: `AGENT_CARDS_DISABLED`, `CARD_LIMIT`, `RESOURCE_UNAVAILABLE`, `SESSION_MISMATCH`.

## 9. Acceptance

- `server/start-card.test.ts` with a fake Paseo: a worktree card starts a labelled session (`flowly-task`, `flowly-started-by`, `mcpServers.flowly`, model defaults, default prompt); a retried key returns the same session (`replayed: true`, one create); an owned, session-less directory card gets a worktree, moves to it and its directory workspace is archived; an unowned or used directory card is `NEEDS_WORKTREE`; a linked-root card starts in its directory workspace; Done is `CARD_FINISHED`; a live session is `CARD_HAS_SESSION`; start and create share the hourly limit, also when called concurrently, and a failed start gives its slot back; the Linear branch is used, an existing free one is checked out, one only on the remote becomes a tracking branch and is checked out, a taken one, a failed fetch or an invalid name falls back to the generated name; a lost create response converges on retry after a reload and a rename; a session that appears during the create keeps the card and archives the unused worktree; a card changed during the create is not moved and the unused worktree is archived, and a retry with the same key that gets it back is refused (a new key works); a worktree another card got during the create is refused and kept; a start refused by the limit or the model makes no branch and keeps no request; an unreadable kept request refuses and stays on disk; a start waiting in one project root does not hold up another root's start, while one in the same root waits; a directory workspace another card refers to, or one Paseo will not archive, is kept with a warning; two concurrent starts of one card make one worktree and one session.
- `server/start-card.test.ts` (§4.4): the drawer's Start on an owned, never-used directory card prepares the session for a new worktree, archives the directory workspace, records `workspace_switched` as the user's and creates no session itself, and a retry gets the same worktree and prepared id; a linked-root, used (live or archived session), switched, not-owned or worktree card keeps its workspace with no error; a failed worktree create or a root that cannot make a worktree is an error, prepares nothing and leaves the card in its directory; a workspace read that throws is `START_FAILED` and a gone or archiving one `RESOURCE_UNAVAILABLE`, nothing prepared; its move errors say "Try again" without idempotencyKey, a card changed meanwhile and the same attempt's retry are `NEW_ATTEMPT_NEEDED`, a new attempt moves it, and `flowly_start_card` keeps its wording. `server/tool-server.test.ts`: `prepareSession` returns the card's workspace; `prepareNewSession` routes to the move only with `moveToWorktree`. `client/start-again.test.ts`: `startFailure` strips the code and flags only `NEW_ATTEMPT_NEEDED`.
- `server/agent-cards.test.ts`: `workspace: "worktree"` branches off the main checkout's branch, or the project's base branch setting; a linked-root project refuses it. `server/workspace-switch.test.ts`: Switch to worktree ignores the project's base branch.
- `server/base-ref.test.ts` with a real repository and a bare remote: a remote base branch is fetched and returned qualified at the remote's new tip; an empty setting keeps the current branch; a request's own ref wins; a local base branch is checked and a wrong one refused; a failed or timed-out fetch is logged and the last fetched ref used, and a never-fetched one then refused; a short name found only on `origin` is taken as `origin/<name>`; a remote whose name has a slash is matched; a branch made with tracking (`branch.autoSetupMerge=always`) loses its upstream, while one without, or with a different upstream, is left alone. `server/start-card.test.ts`: the project's `origin/dev` is fetched and sent as `refName: refs/remotes/origin/dev` and stored on the card; cleared, the current branch again; a missing one refuses before anything is made. `server/service.test.ts`: New task's worktree uses the setting and a card's own ref wins; `projects.update` stores it trimmed, clears it, refuses invalid names and stale revisions. `server/session-insights.test.ts`: an idea's new workspace uses the matching project's base branch.
- `server/service.test.ts` (`createTask`, worktree): an empty branch with a Linear issue takes the Linear name; a free local Linear branch is checked out (no `baseRef`), one only on origin is tracked and checked out, one checked out elsewhere gives the generated name; a typed name equal to the Linear name follows the same rules; another typed name that exists locally is refused before anything is made; a retry after a failed card write reuses its branch. `server/agent-cards.test.ts`: `linear` + `workspace: "worktree"` branches as the Linear name. `client/branch-default.test.ts`: the New branch default comes from a seeded Linear issue (none for a non-Linear item or an issue without `branchName`); attaching fills an untouched field, removing clears it, a typed value is never overwritten.
- `server/connectors/linear.test.ts`: the issue summary carries `branchName`.
- `server/tool-server.test.ts`: card and board tool lists include `flowly_start_card`.
- `npm run typecheck` and `npm test` exit 0.

## 10. Mode and the card's plan (2026-11-10)

`startCardInputSchema` gains optional `mode` (a permission mode id, checked against `providers.listModes` when Paseo lists them: `MODE_UNAVAILABLE`). Without it, §5's defaults are resolved first and then adjusted by `suggestPlanAwareMode`: a card with an approved plan does not start in `plan`. The default prompt gains a line naming the approved plan. See [CARD-PLAN-SPEC](CARD-PLAN-SPEC.md) §6.

## 11. Where a follow-up branches from (2026-11-16)

A follow-up card whose parent's commits are not in the project's base yet would start without code it depends on. A per-project setting decides where its new worktree branches from, so the dispatcher no longer asks each time.

Rulings (Noah, 2026-11-16): (1) the setting offers *Parent's branch when it is ahead of the base*, *Always the project base* and *Ask me each time*; the default is the parent's branch. (2) It is per project, next to *Base branch for new worktrees*, with no global setting. (3) Existing projects get the same default as new ones (no migration; an absent value reads as the default). (4) A follow-up branched from its parent's branch gets a *blocks* link parent → follow-up automatically.

### 11.1 The setting

`Project.followUpBase?: "parent" | "base" | "ask"`; absent reads as `"parent"`. `projects.update` takes `followUpBase` (`"parent"` is stored as absent, the others as written; a stale revision is refused as for every project edit). Project settings show it as *Follow-ups branch from* under *Base branch for new worktrees*, with the three choices *Parent's branch when ahead*, *Project base*, *Ask each time*; not offered for a linked-root project (no worktrees).

### 11.2 Parents and "ahead"

- **Parents** of a card: the other ends of its `follow_up_of` links (a `derived` link from the card), plus, for `flowly_create_card`, the card it is created as a follow-up of. A parent that is Done, Cancelled or archived (`isResolved`) does not count: its work has landed or been dropped, and a squash-merged parent is caught here once it is Done.
- **A parent's branch:** the branch checked out in the parent card's current workspace, when that workspace is a worktree of the same repository (`git -C <dir> symbolic-ref --short HEAD`). A parent in a directory workspace, on a detached HEAD, or whose workspace cannot be read has no branch; an unreadable one adds a warning.
- **Ahead:** the base is resolved first exactly as in §4.1 (a remote base is fetched). The parent is ahead when `git rev-list --count <base>..refs/heads/<branch>` in the project root is above 0 (the count is the N shown on the card). Uncommitted changes in the parent's worktree are never carried over.

### 11.3 The decision

Applies only where Flowly makes a new branch (`branch-off`): `flowly_start_card` moving a card to a worktree (§4) and `flowly_create_card` with `workspace: "worktree"` (§7). The checkout of an existing Linear branch (§4.1) is unchanged and wins. Not New task, Switch to worktree or an idea's new workspace. First match wins:

1. **Explicit `baseRef`** in the call (§11.5): `"parent"` uses the one parent's branch (refused with `BASE_CHOICE_NEEDED` when the card has no open parent with a branch, or more than one); any other value is the request's own base (§4.1 rule 1). An explicit base that names a parent's branch counts as branched from that parent (§11.4). A parent chosen either way that has no commits the base lacks gives the project base, as rule 2, with a warning saying so; one whose branch cannot be compared is refused with `BASE_CHOICE_NEEDED` and is never stored as the card's base.
2. **No parent ahead:** the project base (§4.1), as before.
3. **Setting `parent`:** one parent ahead → its branch (`refName: refs/heads/<branch>`). Several parents ahead → `BASE_CHOICE_NEEDED` naming them; the caller passes `baseRef`. For the user's own Start again several parents ahead act as `base`, with a warning for each, as `ask` does in rule 5.
4. **Setting `base`:** the project base; the result warns `Parent "<title>" has N commits not in <base>; the card branched from <base>.`
5. **Setting `ask`:** `BASE_CHOICE_NEEDED` (`Parent "<title>" (<branch>) has N commits not in <base>. Ask the user where to branch from and pass baseRef ("parent" or a branch).`) before anything is made. For the user's own Start again (a human caller) `ask` acts as `base` with the warning: the user is the one who would be asked.

The decision is kept with the worktree request (§4.1), so a retry with the same key makes the same branch.

### 11.4 What is recorded

When the branch is made from a parent's branch:

- `Task.baseRef` stays the **project base** (as resolved in §4.1), not the parent's branch: it is where the card lands, and the landed check (LANDED-DONE-SPEC §3.3) and the review diff (GUARDRAILS-SPEC §6.2) read it.
- `Task.branchedFrom = { taskId, branch, commit, ahead }`: the parent card, its branch, the commit the card's worktree branched from (its HEAD read once the worktree exists, so a parent that moved since the decision is not misrecorded; the measured tip when it cannot be read, logged), and N counted from that commit. Absent otherwise.
- A `blocks` link parent → follow-up (`createdBy: "system"`), unless one already exists or it would close a cycle (then nothing is added and the failure is logged).
- The card's details show `Branched from <branch> (<parent title>), N commits not in <base>` while `branchedFrom` is set.
- The card's first session (whether its worktree was made by this start, an earlier try of it, or `flowly_create_card`) gets one more line in its first message (also after a caller's own prompt): `This card branched from <branch> (card "<parent title>"), which has N commits not in <base>. Before shipping, rebase onto <base> once the parent has landed: git rebase --onto <base> <commit>.`

**The card's own change** (GUARDRAILS-SPEC §6.2 `changeBase`): with `branchedFrom.commit` an ancestor of HEAD, the change base is `merge-base(<baseRef>, HEAD)` when `branchedFrom.commit` is an ancestor of that merge base (the parent landed by a merge or fast-forward, or the card was rebased), else `branchedFrom.commit`. So a review counts only the card's own commits, also after the parent was squash-merged or its branch deleted (the commit stays reachable from the card's HEAD).

**Landing:** unchanged. The landed check compares the card's own branch tip with `origin/<base>` from `Task.baseRef`; a follow-up lands only once its own commits (and so its parent's) are in the base. After a squash merge of the parent the follow-up lands through its PR or after the rebase above.

### 11.5 Tool contract

- `startCardInputSchema` and `createCardInputSchema` gain optional `baseRef` (1–200 characters, trimmed): `"parent"` or a branch (`git check-ref-format` rules as the project setting; `BASE_INVALID` otherwise). On `flowly_start_card` it is ignored with a warning when the card already has its worktree; on `flowly_create_card` it needs `workspace: "worktree"` (`BASE_INVALID` otherwise).
- `startCardResultSchema` and the create result gain `base?: { ref, from: "explicit" | "parent" | "project" | "checkout", parentTaskId?, ahead? }` whenever a worktree was made: the ref branched off (or the branch checked out), and why.
- New code `BASE_CHOICE_NEEDED`; nothing is created when it is returned.

### 11.6 Acceptance

- `server/start-card.test.ts`: a parent ahead gives `refName: refs/heads/<branch>`, `Task.baseRef` the project base, `branchedFrom`, a system blocks link and the rebase line (also after an own prompt); a parent not ahead or Done gives the project base and records nothing; `ask` refuses with `BASE_CHOICE_NEEDED` and makes nothing, the user's Start again acts as `base`; `base` warns; an explicit branch wins, `parent` needs exactly one parent, an invalid or unknown name is `BASE_INVALID`; two parents ahead need a choice; a retry with the same key makes the same branch; `projects.update` stores `ask`/`base`, `parent` as absent, refuses other values.
- `server/agent-cards.test.ts`: `flowly_create_card` with `workspace: "worktree"` from a card whose branch is ahead branches from it, with the same records.
- `server/base-ref.test.ts` with a real repository: a parent's branch and its ahead count; `changeBase` with `branchedFrom` before and after the parent lands, and after a squash merge.
