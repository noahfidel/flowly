import { z } from "zod";
import { deliveryModes } from "./delivery-mode";
import { relations } from "./links";
import { setupItems } from "./card-setup";
import { connectorProviderSchema, itemTypeSchema } from "./connectors";
import { memoryKinds, memoryLimits } from "./memory";
import { guardrailScopeSchema } from "./guardrails";
import { agentSearchSources, searchLimits } from "./search";
import { parseLinearProject, umbrellaContextSchema, umbrellaSummarySchema } from "./umbrella";
import {
  taskSchema,
  projectSchema,
  eventSchema,
  receiptSchema,
  statusSchema,
  legacyStatus,
  ideaLimits,
  ideaSchema,
  ideaStatuses,
  artifactLimits,
  artifactRoles,
  artifactKinds,
  prioritySchema,
  taskTypeSchema,
  tagLimits,
  tagInputList,
  switchLimits,
  nextMoveLimits,
  nextMoveTargets,
  workpadLimits,
  workpadItemId,
  acceptanceItemSchema,
  planStatuses,
  reviewStates,
  reviewSchema,
  reviewItemKinds,
  reviewItemStates,
  changeShapeSchema,
  disputeLimits,
  umbrellaLimits,
  umbrellaSchema,
  umbrellaEntrySchema,
} from "./model";

export const agentStatuses = ["design", "development", "test", "blocked", "in_review", "committed", "integrated"] as const;
export const revisionSchema = z.strictObject({
  task: z.number().int().positive(),
  project: z.number().int().positive(),
});
export const requestSchema = z.strictObject({
  id: z.string().min(1).max(4096),
  issuedAt: z.string().datetime(),
});
/**
 * A set of 0-3 suggested next messages (NEXT-MOVES-SPEC §2, §7, §8.2), the same on every entry: flowly_suggest_next_moves
 * and the optional nextMoves of flowly_update_status / flowly_report_progress. An empty list is the explicit
 * "nothing for the user this turn".
 */
const nextMoveList = z
  .array(
    z.strictObject({
      label: z
        .string()
        .trim()
        .min(1)
        .max(nextMoveLimits.label)
        .describe("Button text: a short verb phrase in the language of get_task outputLanguage, e.g. \"Verify with Luna\" or \"Commit and push\"."),
      prompt: z
        .string()
        .trim()
        .min(1)
        .max(nextMoveLimits.prompt)
        .optional()
        .describe("The message pre-filled into the user's message box when they pick it, written as the user's instruction to you and understandable on its own. Required unless moveTo is set."),
      moveTo: z
        .enum(nextMoveTargets)
        .optional()
        .describe("\"done\": picking it moves the card to Done (the user's decision; nothing is sent, no prompt). Only when all work is delivered and committed (in draft_pr or ready_pr also pushed, with the PR opened; in ship_main also pushed to main). At most one per call."),
    }),
  )
  .max(nextMoveLimits.count)
  .superRefine((moves, ctx) => {
    moves.forEach((m, i) => {
      if (!m.moveTo && !m.prompt) ctx.addIssue({ code: "custom", path: [i, "prompt"], message: "prompt is required unless moveTo is set" });
      if (m.moveTo && moves.findIndex((x) => x.moveTo === m.moveTo) !== i)
        ctx.addIssue({ code: "custom", path: [i, "moveTo"], message: "at most one move per moveTo target" });
    });
  });
/** nextMoves on flowly_update_status / flowly_report_progress (NEXT-MOVES-SPEC §8): recorded in the same write. */
const deliveryMoves = nextMoveList
  .optional()
  .describe(
    "The next steps for the user, recorded with this call: 1-3 messages they are most likely to send you next, the one you recommend first; [] when nothing needs the user this turn. Leave it out to record nothing. A moveTo=\"done\" move is only accepted together with in_review, committed or integrated.",
  );

const base = {
  expectedRevision: revisionSchema,
  request: requestSchema,
  note: z.string().trim().min(1).max(10000),
};
/** Deliverables recorded atomically with a delivery (DELIVERY-CONSTRAINTS-SPEC §1). */
export const outputArtifactSchema = z.strictObject({
  target: z.string().trim().min(1).max(artifactLimits.target).describe("A PR/MR or other http(s) link, or an existing file/directory inside this card's directories."),
  title: z.string().trim().max(artifactLimits.title).optional(),
  note: z.string().trim().max(artifactLimits.note).optional(),
});
const deliveryOutputs = z.array(outputArtifactSchema).max(20).optional().describe(
  "Deliverables from this call, recorded as output artifacts in the same transaction. Include PR/MR links, reports and evidence; pass [] when there are none. Omitting this field records nothing and returns a reminder. Only for status=in_review, status=committed, status=integrated or kind=result.",
);
export const statusInputSchema = z.strictObject({
  ...base,
  status: z
    .enum([...agentStatuses, legacyStatus])
    .describe(
      "One of allowedStatuses. in_progress is a deprecated alias kept for older sessions: it keeps the current work stage, else Development.",
    ),
  acknowledgeOpen: z
    .boolean()
    .optional()
    .describe(
      "Only after this session has received SETUP_INCOMPLETE for the current card and acceptance list: set what you can, then retry with true and a note explaining why the rest is still missing. Pre-setting true on the first attempt never bypasses it.",
    ),
  disputes: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(40).describe("The id of a finding that failed in this card's latest auto review (get_task guardrails.lastReview), or one you already disputed."),
        reason: z.string().trim().min(1).max(disputeLimits.reason).describe("Why the finding is wrong, for the user."),
      }),
    )
    .max(disputeLimits.perTask)
    .optional()
    .describe("Only with status in_review: findings of the latest auto review you think are wrong. They are not judged again; the user decides."),
  nextMoves: deliveryMoves,
  outputs: deliveryOutputs,
});
export const progressInputSchema = z.strictObject({
  ...base,
  kind: z.enum(["progress", "blocker", "result", "question"]).default("progress"),
  nextMoves: deliveryMoves,
  outputs: deliveryOutputs,
});
/** flowly_propose_idea (IDEAS-SPEC §3): a follow-up outside this card's scope. */
export const ideaInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  title: z.string().trim().min(1).max(ideaLimits.title).describe("Short task title for the follow-up card, in the language of get_task outputLanguage."),
  detail: z
    .string()
    .trim()
    .min(1)
    .max(ideaLimits.detail)
    .describe("What the follow-up task should do and how to tell it is done, in the language of get_task outputLanguage."),
  rationale: z
    .string()
    .trim()
    .min(1)
    .max(ideaLimits.rationale)
    .describe("Why it is worth doing and what in this card's work led to it, in the language of get_task outputLanguage."),
  context: z
    .string()
    .trim()
    .max(ideaLimits.context)
    .default("")
    .describe("Files, branches and findings the new task needs; its agent cannot see this conversation."),
  type: taskTypeSchema.optional(),
  priority: prioritySchema.optional(),
  tags: tagInputList.optional().describe("Suggested module/direction tags for the follow-up card; reuse projectTags."),
  scope: z
    .enum(["here", "new"])
    .default("new")
    .describe(
      "here: an extension of this card's goal that this card's session can continue with its current context; new: divergent work that deserves its own card.",
    ),
  umbrella: z
    .boolean()
    .optional()
    .describe("true: the idea is for this card's umbrella (get_task umbrella), so every member sees it in umbrella.ideas. Only on a member card (NOT_IN_UMBRELLA)."),
});
/**
 * A project-level idea (PROJECT-IDEAS-SPEC §4): the card tool's input without the card's revision, request and scope.
 * `source` is free-text provenance, set by the import and by the human RPC.
 */
export const projectIdeaInputSchema = ideaInputSchema.omit({ scope: true, umbrella: true, expectedRevision: true, request: true }).extend({
  source: z.string().max(ideaLimits.source).optional().describe("Where the idea came from, such as a file and line."),
});
/** flowly_propose_idea on a board credential: the stored idea. */
export const projectIdeaResultSchema = z.object({ idea: ideaSchema });
/** flowly_update_idea (IDEAS-SPEC §3.1): edit an open idea of this card, or dismiss it. */
export const ideaUpdateInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  id: z.string().min(1).describe("Idea id from get_task ideas."),
  title: z.string().trim().min(1).max(ideaLimits.title).optional(),
  detail: z.string().trim().min(1).max(ideaLimits.detail).optional(),
  rationale: z.string().trim().min(1).max(ideaLimits.rationale).optional(),
  context: z.string().trim().max(ideaLimits.context).optional(),
  type: taskTypeSchema.optional(),
  priority: prioritySchema.optional(),
  tags: tagInputList.optional().describe("Replaces the idea's suggested tags."),
  scope: z.enum(["here", "new"]).optional(),
  status: z
    .literal("dismissed")
    .optional()
    .describe("dismissed: close the idea, e.g. when the user rejected it or it no longer applies. It stays under Closed, where the user can restore it."),
});
/** The dispatcher's flowly_list_ideas (DISPATCHER-SPEC §5.1): one project's ideas, card and project ideas together. */
export const ideaListLimits = { max: 200, default: 50, query: 200 } as const;
export const listIdeasInputSchema = z.strictObject({
  status: z.enum([...ideaStatuses, "all"]).default("open").describe("open (default), accepted (became a card or continued in one), dismissed, or all."),
  tag: z.string().max(200).optional().describe("Only ideas with this suggested tag."),
  type: taskTypeSchema.optional().describe("Only ideas of this card type."),
  query: z.string().max(ideaListLimits.query).default("").describe("Only ideas whose title or detail contains this text, ignoring case; empty matches all."),
  limit: z.number().int().min(1).max(ideaListLimits.max).default(ideaListLimits.default),
});
/** An idea as the dispatcher's idea tools return it. */
export const ideaViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  rationale: z.string(),
  context: z.string(),
  type: taskTypeSchema.optional(),
  priority: prioritySchema.optional(),
  tags: z.array(z.string()),
  status: z.enum(ideaStatuses),
  /** Card ideas only: continue in the source card ("here") or a new card ("new"). */
  scope: z.enum(["here", "new"]).optional(),
  /** The card the idea was proposed on; absent for a project idea. */
  taskId: z.string().optional(),
  acceptedTaskId: z.string().optional(),
  createdAt: z.string(),
});
export const listIdeasResultSchema = z.object({ ideas: z.array(ideaViewSchema), truncated: z.boolean() });
/** The dispatcher's flowly_update_idea (DISPATCHER-SPEC §5.1): the card tool's fields without scope, plus tag add/remove. */
export const dispatcherIdeaUpdateSchema = ideaUpdateInputSchema
  .omit({ expectedRevision: true, request: true, id: true, scope: true })
  .extend({
    ideaId: z.string().min(1).max(200).describe("Idea id from flowly_list_ideas."),
    tags: tagInputList.optional().describe("Replaces the idea's suggested tags; [] clears them. Not together with addTags or removeTags."),
    addTags: tagInputList.optional().describe("Suggested tags to add."),
    removeTags: tagInputList.optional().describe("Suggested tags to remove; a missing one is ignored."),
  });
export const updateIdeaResultSchema = z.object({ idea: ideaViewSchema, changed: z.boolean() });
export type IdeaView = z.infer<typeof ideaViewSchema>;
export type DispatcherIdeaUpdate = z.infer<typeof dispatcherIdeaUpdateSchema>;
/** flowly_remove_idea (IDEAS-SPEC §3.1): delete an idea of this card that was proposed by mistake. */
export const ideaRemovalSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  id: z.string().min(1).describe("Idea id from get_task ideas."),
});
/** flowly_remember (PROJECT-MEMORY-SPEC §4.1): a candidate for the project's memory; the user confirms it. */
export const rememberInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  kind: z
    .enum(memoryKinds)
    .describe(
      "decision: a choice the user made and why, including a rejected option; pitfall: a dead end or the general lesson behind a bug (not the fix); convention: how the user wants work done here that the repository does not say; contact: people, external systems and environments.",
    ),
  title: z.string().trim().min(1).max(memoryLimits.title).describe("The rule or fact itself, in the language of get_task outputLanguage."),
  body: z.string().trim().max(memoryLimits.body).default("").describe("What and why, or the symptom and how to avoid it. Never a secret: say where it is kept instead."),
  tags: z.array(z.string().trim().min(1).max(32)).max(memoryLimits.tags).default([]).describe("1-4 area tags; reuse projectTags."),
  keywords: z
    .array(z.string().trim().min(1).max(memoryLimits.keyword))
    .max(memoryLimits.keywords)
    .default([])
    .describe("Search words for recall: synonyms, the English and the user's-language name, file or module names."),
  supersedes: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The id of an active memory this one replaces (from get_task memory or flowly_recall); with scope=umbrella, the id of a feed entry (get_task umbrella.feed)."),
  scope: z
    .enum(["project", "umbrella"])
    .optional()
    .describe(
      "project (default): a project note. umbrella: a feed entry of this card's umbrella instead, seen by its member cards only (UMBRELLA_KIND for contact; tags and keywords are dropped).",
    ),
});
const agentEntryKinds = ["decision", "finding", "convention", "pitfall", "question", "ruling"] as const;
/** flowly_add_umbrella_entry (UMBRELLA-SPEC §4.1): append to the card's umbrella feed. A ruling needs the user's quoted words (D5). */
export const umbrellaEntryInputSchema = z
  .strictObject({
    expectedRevision: revisionSchema,
    request: requestSchema,
    kind: z
      .enum(agentEntryKinds)
      .describe(
        "decision: a choice made and why; finding: something learned that siblings need; convention: how this family of cards does a thing; pitfall: a dead end to avoid; question: an open question for the user about the whole umbrella; ruling: a product rule the user gave in this chat, with quote.",
      ),
    title: z.string().trim().min(1).max(umbrellaLimits.entryTitle).describe("The decision, finding or rule itself, in the language of get_task outputLanguage."),
    body: z.string().trim().max(umbrellaLimits.entryBody).default("").describe("What and why. Never a secret."),
    quote: z
      .string()
      .trim()
      .min(1)
      .max(umbrellaLimits.quote)
      .optional()
      .describe("kind=ruling only, and required there: the user's own words from this chat, quoted exactly."),
    supersedes: z.string().min(1).max(200).optional().describe("The id of an active entry of this umbrella that this one replaces (get_task umbrella.feed). A ruling only by a new ruling; an open question only by the card that asked it."),
  })
  .refine((v) => v.kind !== "ruling" || !!v.quote, { message: "A ruling needs quote: the user's own words from this chat.", path: ["quote"] })
  .refine((v) => v.kind === "ruling" || v.quote === undefined, { message: "quote is only for kind=ruling.", path: ["quote"] });
/** flowly_propose_contract_change (UMBRELLA-SPEC §4.1, §5): a proposal only; the user accepts or rejects it. */
export const proposeContractChangeInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  after: z
    .string()
    .max(umbrellaLimits.contract)
    .describe("The whole new contract text as you propose it (markdown), not a diff: start from get_task umbrella.contract.text."),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(umbrellaLimits.entryBody)
    .describe("Why the change is needed and what it changes for the sibling cards, in the language of get_task outputLanguage. Never a secret."),
  baseRevision: z
    .number()
    .int()
    .nonnegative()
    .describe("get_task umbrella.contract.revision: the contract revision your text starts from."),
});
/** flowly_withdraw_umbrella_entry (UMBRELLA-SPEC §4.1): one of this card's own entries. */
export const withdrawEntryInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  id: z.string().min(1).max(200).describe("The id of an entry this card wrote (get_task umbrella.feed, sourceTaskId = this card)."),
});
/** flowly_update_umbrella_acceptance (UMBRELLA-SPEC §4.1, §11): the integration card ticks existing items; it never adds or edits one. */
export const updateUmbrellaAcceptanceInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  acceptance: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(200).describe("An item id from get_task umbrella.acceptance."),
        done: z.boolean().describe("true when the end-to-end check met the item, false to take a tick back."),
      }),
    )
    .min(1)
    .max(umbrellaLimits.acceptance)
    .refine((items) => new Set(items.map((i) => i.id)).size === items.length, { message: "Name each item id once." }),
  note: z
    .string()
    .trim()
    .min(1)
    .max(umbrellaLimits.entryBody)
    .describe("The evidence: what you ran against what the siblings delivered and what you saw, in the language of get_task outputLanguage. Never a secret."),
});
/** flowly_recall (PROJECT-MEMORY-SPEC §6.4, GUARDRAILS-SPEC §5.3): read-only search of the project's notes and guidelines. */
export const recallInputSchema = z.strictObject({
  query: z.string().max(200).default("").describe("Words about the area you are starting on; empty lists the latest entries."),
  kind: z.enum(memoryKinds).optional(),
  limit: z.number().int().min(1).max(memoryLimits.recallMax).default(memoryLimits.recallDefault),
});
const memoryItemSchema = z.object({
  id: z.string(),
  kind: z.enum(memoryKinds),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  pinned: z.boolean(),
  sourceTaskId: z.string().optional(),
  confirmedAt: z.string().optional(),
});
/** `guidelines`: the project's active guidelines matching the query (GUARDRAILS-SPEC §5.3), what deliveries are checked against. */
export const recallResultSchema = z.object({
  entries: z.array(memoryItemSchema),
  total: z.number(),
  guidelines: z.array(z.object({ id: z.string(), text: z.string(), scope: guardrailScopeSchema, quote: z.string().optional(), caught: z.number() })).optional(),
});
/** flowly_search (SEARCH-SPEC §6): read-only search of this project's other cards. */
export const agentSearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(searchLimits.query).describe('Words to look for; every word must appear in the card. "Quoted phrases" and #tag filters work.'),
  sources: z.array(z.enum(agentSearchSources)).max(agentSearchSources.length).optional().describe("Limit to some sources; all when omitted."),
  limit: z.number().int().min(1).max(searchLimits.agentMax).default(searchLimits.agentDefault),
});
export const agentSearchResultSchema = z.object({
  cards: z.array(
    z.object({
      taskId: z.string(),
      title: z.string(),
      status: z.string(),
      type: z.string().optional(),
      tags: z.array(z.string()),
      archived: z.boolean(),
      updatedAt: z.string(),
      summary: z.string().optional(),
      hits: z.array(z.object({ source: z.string(), snippet: z.string() })),
    }),
  ),
  truncated: z.boolean(),
});
/** flowly_get_card_activity (DISPATCHER-SPEC §5.10): what a card did, read-only. */
export const cardActivityLimits = { notesDefault: 20, notesMax: 50, list: 50, noteText: 2000, artifactText: 300, totalText: 24000 } as const;
export const cardActivityParts = ["notes", "stages", "workpad", "artifacts"] as const;
export const cardActivityInputSchema = z.strictObject({
  taskId: z.string().min(1).max(200).describe("Card id from flowly_list_cards."),
  include: z.array(z.enum(cardActivityParts)).max(cardActivityParts.length).optional().describe("Only these parts; all when omitted."),
  limit: z.number().int().min(1).max(cardActivityLimits.notesMax).default(cardActivityLimits.notesDefault).describe("How many of the newest notes."),
});
export const cardActivityResultSchema = z.object({
  card: z.object({ taskId: z.string(), title: z.string(), status: z.string() }),
  notes: z
    .array(
      z.object({
        at: z.string(),
        kind: z.enum(["progress", "result", "question", "blocker", "delivery"]),
        actor: z.enum(["human", "agent"]),
        to: z.string().optional(),
        text: z.string(),
        textTruncated: z.boolean(),
        open: z.boolean().optional(),
      }),
    )
    .optional(),
  notesTruncated: z.boolean().optional(),
  stages: z.array(z.object({ at: z.string(), from: z.string().optional(), to: z.string().optional(), actor: z.enum(["human", "agent", "system"]), rule: z.string().optional() })).optional(),
  stagesTruncated: z.boolean().optional(),
  workpad: z.object({ acceptance: z.array(z.object({ text: z.string(), done: z.boolean(), by: z.string() })) }).nullable().optional(),
  artifacts: z
    .array(
      z.object({
        id: z.string(),
        role: z.string(),
        kind: z.string(),
        target: z.string(),
        title: z.string(),
        note: z.string(),
        textTruncated: z.boolean(),
        createdBy: z.string(),
        external: z.object({ provider: z.string(), key: z.string(), itemType: z.string() }).optional(),
      }),
    )
    .optional(),
  artifactsTruncated: z.boolean().optional(),
  historyTrimmed: z.boolean(),
});
/** flowly_search_cards (DISPATCHER-SPEC §5.10): flowly_search over the dispatcher's group. */
export const dispatcherSearchInputSchema = agentSearchInputSchema.extend({
  projectId: z.string().min(1).max(200).optional().describe("Only this project (from flowly_list_projects); omitted, every live project of your group."),
});
export const dispatcherSearchResultSchema = z.object({
  cards: z.array(agentSearchResultSchema.shape.cards.element.extend({ projectId: z.string() })),
  truncated: z.boolean(),
});
/** flowly_set_tags (CARD-TAGS-SPEC §4.1): tag this card with modules and directions. */
export const tagsInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  add: z
    .array(z.string().max(200))
    .max(tagLimits.perCall)
    .default([])
    .describe('Tags to add, e.g. "drawer", "session-composer", "performance", "a11y". Lowercase letters, numbers, "-", "." and "/"; at most 32 characters.'),
  remove: z
    .array(z.string().max(200))
    .max(tagLimits.perCall)
    .default([])
    .describe("Tags to remove. Only tags an agent added can be removed."),
});
/** flowly_handover (WORKSPACE-SWITCH-SPEC §2.1): this card's own changes in the main checkout. */
export const handoverInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  files: z
    .array(z.string().trim().min(1).max(switchLimits.handoverPath))
    .min(1)
    .max(switchLimits.handoverFiles)
    .describe("Repo-relative paths this card changed in the main checkout: added, modified and deleted files, including ones changed by scripts or generated."),
  notes: z
    .string()
    .max(switchLimits.handoverNotes)
    .default("")
    .describe("Markdown: which hunks in files shared with other cards are this card's, what is unfinished, anything the next session must know."),
});
/** flowly_integrate (WORKSPACE-SWITCH-SPEC §6): bring the card's branch into the main checkout. */
export const integrateInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  ref: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("What to integrate; default this card's worktree branch (e.g. origin/main after its merge request was merged and fetched)."),
});
export const integrateResultSchema = z.object({
  integrated: z.literal(true),
  ref: z.string(),
  from: z.string(),
  to: z.string(),
  commits: z.number().int(),
  files: z.array(z.string()),
  uncommitted: z.number().int(),
});
/** flowly_set_type (CARD-TYPE-SPEC §2): classify a card that has no type yet. */
export const typeInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  type: taskTypeSchema.describe(
    "feature: new behavior; bugfix: wrong behavior fixed; research: investigation or analysis without a shipped change; refactor: restructuring without behavior change; docs: documentation only; chore: build, tooling, dependencies, maintenance.",
  ),
});
/** flowly_suggest_next_moves (NEXT-MOVES-SPEC §2): the session's candidate next messages for the user. */
export const nextMovesInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  moves: nextMoveList.describe("0-3 next steps, the one you recommend first. Pass [] when nothing needs the user this turn."),
});
const itemId = workpadItemId
  .optional()
  .describe("Keep the id from get_task when you update an item; omit it for a new one.");
/** The fields flowly_update_workpad takes (GUARDRAILS-SPEC §7.1); anything else is WORKPAD_INVALID. */
export const workpadInputKeys = ["expectedRevision", "request", "workpadRevision", "acceptance"] as const;
/**
 * flowly_update_workpad (WORKPAD-SPEC §3, GUARDRAILS-SPEC §7.1): replace the card's acceptance list. Loose at the
 * transport, so a session started with the older skill that still sends validation or confusions gets WORKPAD_INVALID
 * from the daemon instead of a schema error.
 */
export const workpadInputSchema = z.looseObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  workpadRevision: z
    .number()
    .int()
    .nonnegative()
    .describe("workpad.revision from get_task; 0 when the card has no workpad yet."),
  acceptance: z
    .array(
      z.strictObject({
        id: itemId,
        text: z.string().trim().min(1).max(workpadLimits.text),
        done: z.boolean(),
      }),
    )
    .max(workpadLimits.acceptance)
    .describe("3-5 acceptance criteria: what must be true for the card to be done, ticked as you meet them."),
});
/** flowly_add_artifact (CARD-ARTIFACTS-SPEC §4.1): register an input or a deliverable of this card. */
export const artifactInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  role: z.enum(artifactRoles).describe("input: material this card worked from; output: something it delivered."),
  target: z
    .string()
    .trim()
    .min(1)
    .max(artifactLimits.target)
    .describe("An http(s) link, or a file/directory path (absolute, or relative to the workspace directory) inside this card's directories."),
  title: z.string().trim().max(artifactLimits.title).optional().describe("Short title; defaults to the file name or link."),
  note: z.string().trim().max(artifactLimits.note).optional().describe("One line on what it is for."),
});
/** flowly_read_external (CONNECTORS-SPEC §9; alias flowly_read_ticket): read an external input of this card. */
export const readExternalInputSchema = z.strictObject({
  artifactId: z.string().min(1).describe("Id of an external input in get_task artifacts (one with an external field)."),
  refresh: z.boolean().default(false).describe("Bypass the 60-second cache."),
});
export const externalReadSchema = z.object({
  artifactId: z.string(),
  key: z.string(),
  url: z.string(),
  status: z.string(),
  /** The item as Markdown: metadata, description or page content, latest comments; for PR/MR also branches and changed file names. */
  markdown: z.string(),
  truncated: z.boolean(),
  /** The service could not be reached; this is the cached copy from fetchedAt. */
  stale: z.boolean(),
  fetchedAt: z.string(),
});
export type ReadExternalInput = z.input<typeof readExternalInputSchema>;
const externalContextSchema = z.object({
  provider: connectorProviderSchema,
  itemType: itemTypeSchema,
  key: z.string(),
  summary: z.string(),
  /** "" for Confluence pages. */
  status: z.string(),
  type: z.string(),
  priority: z.string(),
  assignee: z.string(),
  /** Repository path, Confluence space or Jira project. */
  container: z.string(),
  updated: z.string(),
  /** The service could not be reached; values are from the last successful read. */
  stale: z.boolean(),
  /** removed: the user removed this service's connection in Flowly; the item can't be read until they add it again. */
  connection: z.enum(["ok", "removed"]),
});
export type ExternalContext = z.infer<typeof externalContextSchema>;
/** flowly_remove_artifact: only artifacts an agent added. */
export const artifactRemovalSchema = z.strictObject({
  expectedRevision: revisionSchema,
  request: requestSchema,
  id: z.string().min(1).describe("Artifact id from get_task."),
});
export const identitySchema = z.strictObject({
  agentId: z.string().min(1),
  taskId: z.string().min(1),
  workspaceId: z.string().min(1),
});
export type ToolIdentity = z.infer<typeof identitySchema>;
/** A session outside cards with the project's card tools (AGENT-CARDS-SPEC §2.2). */
export const boardIdentitySchema = z.strictObject({
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
});
export type BoardIdentity = z.infer<typeof boardIdentitySchema>;
/** The lanes flowly_create_card and flowly_update_card may use (AGENT-CARDS-SPEC §3.3-3.4). */
export const agentCardStatuses = ["backlog", "todo"] as const;
/** `perHour`: a card agent's creations and starts; `dispatcherPerHour`: the dispatcher's own, counted apart (DISPATCHER-SPEC §5). */
export const agentCardLimits = { listMax: 200, listDefault: 50, preview: 300, perHour: 20, dispatcherPerHour: 40 } as const;
const cardTagList = z
  .array(z.string().max(200))
  .max(tagLimits.perCall)
  .describe('Lowercase letters, numbers, "-", "." and "/"; at most 32 characters each.');
export const listCardsInputSchema = z.strictObject({
  query: z.string().max(200).default("").describe("Words that must all appear in the title, description or tags; empty lists every card."),
  status: z.array(statusSchema).max(10).optional().describe("Only cards in these lanes (status ids from lanes)."),
  includeArchived: z.boolean().default(false),
  limit: z.number().int().min(1).max(agentCardLimits.listMax).default(agentCardLimits.listDefault),
});
export const getCardInputSchema = z.strictObject({
  taskId: z.string().min(1).describe("Card id from flowly_list_cards."),
});
/** A card's plan as agents read it (CARD-PLAN-SPEC §5.3). `absolutePath` only for files. */
export const cardPlanSchema = z.object({
  artifactId: z.string(),
  target: z.string(),
  absolutePath: z.string().optional(),
  title: z.string(),
  approved: z.boolean(),
  approvedAt: z.string().nullable(),
  approvedBy: z.object({ kind: z.enum(["human", "agent"]), agentId: z.string().optional() }).optional(),
  source: z.enum(["plan-mode", "tool", "manual"]),
  missing: z.boolean(),
});
export type CardPlan = z.infer<typeof cardPlanSchema>;
/** approved: only the user's approval in the agent's chat counts (CARD-PLAN-SPEC §5.2). */
const planApprovedField = z
  .boolean()
  .describe("true only when the user approved this plan in your chat (for example by accepting it in plan mode); otherwise false, a draft.");
const planTargetField = z
  .string()
  .trim()
  .min(1)
  .max(artifactLimits.target)
  .describe("The plan file (absolute path, or relative to the card's workspace) inside the card's directories or the extra artifact folders, or an http(s) link.");
const planTitleField = z.string().trim().max(artifactLimits.title).optional().describe("Default: the file name or link.");
const linearIssueText =
  "The card's Linear issue: a key like ZEN-9132 or a linear.app issue URL. It is read through Flowly's Linear connection and refused (LINEAR_INVALID) when that can't see it; it is never saved as text.";
/** A card's Linear issue as the card tools show it (LINEAR-LINK-SPEC §4); state is the last known status, "" when unknown. */
export const cardLinearSchema = z.object({ key: z.string(), url: z.string(), title: z.string(), state: z.string() });
export type CardLinear = z.infer<typeof cardLinearSchema>;
/** A tool's choice of where a new worktree branches from (START-CARD-SPEC §11.5): "parent" or a branch. */
const baseRefField = z.string().trim().min(1).max(200).optional();
/** Where a new worktree branched from and why (START-CARD-SPEC §11.5); present whenever the call made a worktree. */
export const worktreeBaseSchema = z.object({
  ref: z.string(),
  from: z.enum(["explicit", "parent", "project", "checkout"]),
  parentTaskId: z.string().optional(),
  ahead: z.number().int().optional(),
});
export type WorktreeBase = z.infer<typeof worktreeBaseSchema>;
export const createCardInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20000).default("").describe("The task as the card's agent will read it: goal, context, files, acceptance."),
  status: z.enum(agentCardStatuses).optional().describe("Lane for the new card; default Backlog, or Todo when the project has no Backlog lane."),
  priority: prioritySchema.default("normal"),
  type: taskTypeSchema.optional(),
  tags: cardTagList.optional(),
  workspace: z
    .enum(["directory", "worktree"])
    .default("directory")
    .describe("directory: a workspace in the project folder (default). worktree: a new worktree branched off the project's base (its base branch setting, else the main checkout's current branch), or off your card's branch when this card follows it up and that branch is ahead of the base (START-CARD-SPEC §7, §11)."),
  baseRef: baseRefField.describe(
    'Only with workspace "worktree", and only when the user chose where to branch from: "parent" (the branch of the card this one follows up) or a branch name such as main or origin/dev. Omit it to let the project\'s follow-up setting decide. BASE_INVALID: not a valid name, or used without workspace "worktree".',
  ),
  linearTicket: z
    .boolean()
    .nullable()
    .optional()
    .describe("false: this card's session gets no Linear ticket step even when the project asks for one; true: the step even for a card type the project skips (research by default); omitted: follow the project and the card's type. A card with a Linear issue linked never gets the step."),
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("A unique key you choose for this card, e.g. a slug of its title. Retrying with the same key returns the card already created instead of a second one."),
  plan: z
    .strictObject({ target: planTargetField, title: planTitleField, approved: planApprovedField })
    .optional()
    .describe("If you planned this card (plan mode writes the plan to a file), pass that file here so the card keeps it as its plan."),
  linear: z.string().trim().min(1).max(artifactLimits.target).optional().describe(linearIssueText),
  umbrella: z
    .enum(["inherit", "none"])
    .default("inherit")
    .describe(
      "inherit (default): a follow-up of a member card, or a card from an umbrella idea, joins that umbrella; when the umbrella can't take it (closed, full, another board group) the card is made without it and notice says why. none: the card joins no umbrella.",
    ),
});
/** The board tools for umbrellas (UMBRELLA-SPEC §4.2): the group is always the caller's project's group. */
export const listUmbrellasInputSchema = z.strictObject({});
export const getUmbrellaInputSchema = z.strictObject({
  umbrellaId: z.string().min(1).max(200).describe("An umbrella id from flowly_list_umbrellas or your card's get_task umbrella."),
});
export const createUmbrellaInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(umbrellaLimits.title),
  brief: z.string().max(umbrellaLimits.brief).optional().describe("The initial brief only; no agent tool edits an existing brief."),
  linearProject: z
    .strictObject({ url: z.string().trim().min(1).max(2000), key: z.string().trim().max(100).optional(), name: z.string().trim().max(200).optional() })
    .refine((v) => parseLinearProject(v.url) !== null, { message: "Pass a Linear project URL (https://linear.app/<workspace>/project/<name>) or a project key (P-<TEAM>-<number>).", path: ["url"] })
    .optional()
    .describe("A Linear project the umbrella follows (read-only; Flowly never writes to Linear)."),
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("A unique key you choose for this umbrella. Retrying with the same key returns the umbrella already created instead of a second one."),
});
export const setUmbrellaInputSchema = z.strictObject({
  taskId: z.string().min(1).max(200).describe("A card of this Flowly project."),
  umbrellaId: z.string().min(1).max(200).nullable().describe("The umbrella to join or move to; null takes the card out of its umbrella."),
  role: z
    .string()
    .trim()
    .max(umbrellaLimits.role)
    .nullable()
    .optional()
    .describe("What this card owns in the umbrella, for example api or ui. For a card already in this umbrella, omitted keeps its role and null clears it."),
  order: z
    .number()
    .finite()
    .nullable()
    .optional()
    .describe("Where the card sorts among the members (lower first). For a card already in this umbrella, omitted keeps its order and null clears it."),
});
const umbrellaMemberResultSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  projectTitle: z.string(),
  title: z.string(),
  status: statusSchema,
  laneName: z.string(),
  role: z.string().optional(),
  order: z.number().optional(),
  archived: z.boolean(),
});
export const listUmbrellasResultSchema = z.object({ umbrellas: z.array(umbrellaSummarySchema) });
export const getUmbrellaResultSchema = z.object({
  umbrella: umbrellaSchema.omit({ operationId: true }),
  entries: z.array(umbrellaEntrySchema),
  members: z.array(umbrellaMemberResultSchema),
});
export const createUmbrellaResultSchema = z.object({ umbrella: umbrellaSchema.omit({ operationId: true }), replayed: z.boolean() });
export const setUmbrellaResultSchema = z.object({
  taskId: z.string(),
  umbrella: z.object({ id: z.string(), title: z.string(), role: z.string().optional(), order: z.number().optional() }).nullable(),
  changed: z.boolean(),
});
/** flowly_set_linear and flowly_clear_linear (LINEAR-LINK-SPEC §3). */
export const setLinearInputSchema = z.strictObject({
  taskId: z.string().min(1).describe("Card id from flowly_list_cards or flowly_create_card."),
  issue: z.string().trim().min(1).max(artifactLimits.target).describe(linearIssueText),
});
export const clearLinearInputSchema = z.strictObject({
  taskId: z.string().min(1).describe("Card id from flowly_list_cards."),
});
/** flowly_set_plan and flowly_clear_plan (CARD-PLAN-SPEC §5.2). */
export const setPlanInputSchema = z.strictObject({
  taskId: z.string().min(1).describe("Card id from flowly_list_cards or flowly_create_card."),
  target: planTargetField,
  title: planTitleField,
  approved: planApprovedField,
});
export const clearPlanInputSchema = z.strictObject({
  taskId: z.string().min(1).describe("Card id from flowly_list_cards."),
});
export type SetPlanToolInput = z.input<typeof setPlanInputSchema>;
/** flowly_start_card (START-CARD-SPEC §2). */
export const startCardInputSchema = z.strictObject({
  taskId: z.string().min(1).describe("Card id from flowly_list_cards or flowly_create_card."),
  prompt: z
    .string()
    .max(20000)
    .optional()
    .describe("The session's first message. Absent or blank sends the project's Start prompt rendered for the card when the project has one, else the card's title and description plus its approved plan."),
  mode: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe("Permission mode id for the session (MODE_UNAVAILABLE lists the provider's ids). Default: the project's New task mode; a card with an approved plan does not start in plan mode."),
  baseRef: baseRefField.describe(
    'Where the card\'s new worktree branches from, only when the user chose it: "parent" (the branch of the card it follows up) or a branch name such as main. Omit it: the project\'s follow-up setting decides. Ignored, with a warning, when the card already has its worktree. BASE_CHOICE_NEEDED: ask the user and start again with baseRef; BASE_INVALID: not a valid name.',
  ),
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("A unique key you choose for this start. Retrying with the same key returns the session already started instead of a second one."),
});
export const startCardResultSchema = z.object({
  taskId: z.string(),
  workspaceId: z.string(),
  agentId: z.string(),
  replayed: z.boolean(),
  warnings: z.array(z.string()).optional(),
  base: worktreeBaseSchema.optional(),
});
export type StartCardInput = z.input<typeof startCardInputSchema>;
export type StartCardResult = z.infer<typeof startCardResultSchema>;
export const updateCardInputSchema = z.strictObject({
  taskId: z.string().min(1).describe("Card id from flowly_list_cards or flowly_get_card."),
  revision: z.number().int().positive().describe("The card's revision from flowly_list_cards or flowly_get_card."),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(20000).optional().describe("Replaces the whole description."),
  priority: prioritySchema.optional(),
  type: taskTypeSchema.optional(),
  addTags: cardTagList.optional(),
  removeTags: cardTagList.optional().describe("Only tags an agent added can be removed."),
  status: z.enum(agentCardStatuses).optional().describe("Move between Backlog and Todo; only for a card that is in one of them."),
  linearTicket: z
    .boolean()
    .nullable()
    .optional()
    .describe("false: this card's session gets no Linear ticket step even when the project asks for one; true: the step even for a card type the project skips (research by default); null: follow the project and the card's type again; omitted: no change. A card with a Linear issue linked never gets the step."),
});
const cardSummarySchema = z.object({
  taskId: z.string(),
  title: z.string(),
  status: statusSchema,
  laneName: z.string(),
  priority: prioritySchema,
  type: taskTypeSchema.optional(),
  tags: z.array(z.string()),
  revision: z.number().int(),
  updatedAt: z.string(),
  archived: z.boolean(),
  /** A PR review card's pull request, `owner/repo#n` in lower case (PR-REVIEW-CARDS-SPEC §8). */
  prRef: z.string().optional(),
  /** The card's Linear issue (LINEAR-LINK-SPEC §4); left out when it has none. */
  linear: cardLinearSchema.optional(),
  description: z.string(),
  descriptionTruncated: z.boolean().optional(),
});
export const cardViewSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  description: z.string(),
  status: statusSchema,
  laneName: z.string(),
  priority: prioritySchema,
  type: taskTypeSchema.optional(),
  tags: z.array(z.object({ tag: z.string(), by: z.enum(["human", "agent"]) })),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archived: z.boolean(),
  workspaceId: z.string(),
  links: z.array(z.object({ relation: z.enum(relations), taskId: z.string(), title: z.string(), status: statusSchema })),
  /** The card's plan (CARD-PLAN-SPEC §5.3), or null. */
  plan: z.object({ title: z.string(), approved: z.boolean() }).nullable(),
  /** The card's Linear issue (LINEAR-LINK-SPEC §4), or null. */
  linear: cardLinearSchema.nullable(),
  /** Shown only when the card stores a value: false never, true even for a skipped type (LINEAR-TICKET-SPEC §5). */
  linearTicket: z.boolean().optional(),
});
export const listCardsResultSchema = z.object({
  project: z.object({ id: z.string(), title: z.string() }),
  lanes: z.array(z.object({ status: statusSchema, name: z.string() })),
  cards: z.array(cardSummarySchema),
  truncated: z.boolean(),
});
export const getCardResultSchema = z.object({ card: cardViewSchema, editable: z.boolean(), reason: z.string(), start: z.object({ ok: z.boolean(), reason: z.string() }) });
export const createCardResultSchema = z.object({
  card: cardViewSchema,
  replayed: z.boolean(),
  base: worktreeBaseSchema.optional(),
  warnings: z.array(z.string()).optional(),
  /** Why the card did not join the umbrella it would have inherited (UMBRELLA-SPEC §4.1); the card was made. */
  notice: z.string().optional(),
});
export const setPlanResultSchema = z.object({ plan: cardPlanSchema });
export const clearPlanResultSchema = z.object({ cleared: z.boolean() });
export const setLinearResultSchema = z.object({ linear: cardLinearSchema });
/** flowly_list_linear_issues and flowly_get_linear_issue (DISPATCHER-SPEC §5.12): read-only views of the Flowly Linear connection. */
export const linearListLimits = { default: 25, max: 50 } as const;
export const listLinearIssuesInputSchema = z.strictObject({
  assignee: z.enum(["me", "any"]).default("me").describe('"me" (default): issues assigned to the Linear account Flowly is connected with. "any": every assignee; then team or query is required.'),
  team: z.string().trim().min(1).max(20).optional().describe("Only this Linear team, by its key (for example ZEN)."),
  state: z.string().trim().min(1).max(60).optional().describe('Only issues in the workflow state with this name (for example "In Review"), any case.'),
  query: z.string().trim().min(1).max(200).optional().describe("Words that must all appear in the title."),
  includeFinished: z.boolean().default(false).describe("Also completed, canceled and duplicate issues (default: open ones only)."),
  limit: z.number().int().min(1).max(linearListLimits.max).default(linearListLimits.default).describe(`How many issues, newest update first (default ${linearListLimits.default}, at most ${linearListLimits.max}).`),
  connectionId: z.string().trim().min(1).max(200).optional().describe("A Linear connection of Flowly; omitted, the first one that works."),
});
export const getLinearIssueInputSchema = z.strictObject({
  issue: z.string().trim().min(1).max(artifactLimits.target).describe("A Linear issue key like ZEN-9132 or a linear.app issue URL."),
});
const linearIssueCardSchema = z.object({ projectId: z.string(), taskId: z.string(), title: z.string() });
export const listLinearIssuesResultSchema = z.object({
  issues: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      url: z.string(),
      state: z.string(),
      stateType: z.string(),
      priority: z.string(),
      assignee: z.string(),
      team: z.string(),
      updated: z.string(),
      card: linearIssueCardSchema.nullable(),
    }),
  ),
  truncated: z.boolean(),
  connection: z.object({ id: z.string(), name: z.string() }),
});
export const getLinearIssueResultSchema = z.object({
  key: z.string(),
  url: z.string(),
  title: z.string(),
  state: z.string(),
  assignee: z.string(),
  priority: z.string(),
  team: z.string(),
  markdown: z.string(),
  truncated: z.boolean(),
  stale: z.boolean(),
  card: linearIssueCardSchema.nullable(),
});
export const clearLinearResultSchema = z.object({ cleared: z.boolean(), notice: z.string().optional() });
export const updateCardResultSchema = z.object({ card: cardViewSchema, changed: z.array(z.string()) });
export type CardView = z.infer<typeof cardViewSchema>;
export type ListCardsInput = z.input<typeof listCardsInputSchema>;
export type CreateCardInput = z.input<typeof createCardInputSchema>;
export type UpdateCardInput = z.input<typeof updateCardInputSchema>;
export const toolContextSchema = z.object({
  identity: identitySchema,
  /** Latest action checklist, including for sessions created with an older skill. Optional for older servers. */
  turnChecklist: z.array(z.string()).max(8).optional(),
  /** What the card still needs before work starts (CARD-SETUP-SPEC §3.1); fix `missing` first. */
  setup: z
    .object({
      typeMissing: z.boolean(),
      tagsMissing: z.boolean(),
      workpadMissing: z.boolean(),
      stage: statusSchema,
      missing: z.array(z.enum(setupItems)),
    })
    .optional(),
  task: taskSchema,
  /** How this card is delivered (DELIVERY-MODE-SPEC): its own mode, else the host default. Optional for older servers. */
  deliveryMode: z.enum(deliveryModes).optional(),
  project: projectSchema,
  revision: revisionSchema,
  request: requestSchema,
  toolVersion: z.literal(1),
  writable: z.boolean(),
  reason: z.string(),
  allowedStatuses: z.array(z.enum(agentStatuses)),
  /** The project's lanes (its workflow), in order, with display names. */
  lanes: z.array(z.object({ status: statusSchema, name: z.string() })),
  scope: z.object({
    mode: z.enum(["all", "selected"]),
    repoPaths: z.array(z.string()),
    directories: z.array(z.object({ repo: z.string(), directory: z.string() })),
  }),
  workspace: z.object({
    id: z.string(),
    directory: z.string(),
    nativeOwner: z.string(),
    status: z.string(),
    repoPaths: z.array(z.string()),
  }),
  sessions: z.object({
    entries: z.array(
      z.object({ id: z.string(), title: z.string(), status: z.string() }),
    ),
    partial: z.boolean(),
    unavailableReason: z.string(),
  }),
  activity: z.array(eventSchema),
  /** Ideas proposed on this card (IDEAS-SPEC §3), to avoid proposing duplicates. */
  ideas: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      status: z.enum(ideaStatuses),
      scope: z.enum(["here", "new"]).optional(),
      acceptedTaskId: z.string().optional(),
      acceptedAgentId: z.string().optional(),
    }),
  ),
  /** Project memory (the guardrails' notes, PROJECT-MEMORY-SPEC §6.3), chosen for this card. */
  memory: z
    .object({
      enabled: z.boolean(),
      total: z.number(),
      entries: z.array(memoryItemSchema),
    })
    .optional(),
  /**
   * What a delivery of this card is checked against (GUARDRAILS-SPEC §5.2): the project's commands (active and
   * observing), the active guidelines in scope for the card's current shape and the card's own open items.
   * Guidelines and items are empty while Guardrails is off.
   */
  guardrails: z
    .object({
      enabled: z.boolean(),
      maxRounds: z.number(),
      commands: z.array(z.object({ id: z.string(), name: z.string(), argv: z.array(z.string()), state: z.enum(["active", "observing"]) })),
      guidelines: z.array(z.object({ id: z.string(), text: z.string(), scope: guardrailScopeSchema })),
      items: z.array(z.object({ id: z.string(), text: z.string(), count: z.number() })),
      lastReview: reviewSchema.optional(),
    })
    .optional(),
  /** Scripts in the project root's paseo.json (WORKFLOW-INSIGHTS-SPEC §5.4); absent when it has none. */
  projectScripts: z.array(z.object({ name: z.string(), type: z.enum(["script", "service"]) })).optional(),
  /** The project's most used tags (CARD-TAGS-SPEC §2.3); reuse one when it fits. */
  projectTags: z.array(z.object({ tag: z.string(), count: z.number() })).optional(),
  /** The language for next-move labels and prompts and for ideas (AI-LANGUAGE-SPEC §5). */
  outputLanguage: z.object({ code: z.string(), name: z.string() }).optional(),
  /**
   * The card's plan (CARD-PLAN-SPEC §5.3), left out of `artifacts`; null when it has none. approved=true: execute
   * it, don't plan again. Named apart from `plan`, the sessions' todo lists. Optional for older servers.
   */
  cardPlan: cardPlanSchema.nullable().optional(),
  /** The card's inputs and deliverables (CARD-ARTIFACTS-SPEC §4.2). `absolutePath` only for files. */
  artifacts: z.array(
    z.object({
      id: z.string(),
      role: z.enum(artifactRoles),
      kind: z.enum(artifactKinds),
      target: z.string(),
      absolutePath: z.string().optional(),
      title: z.string(),
      note: z.string(),
      createdBy: z.enum(["human", "agent"]),
      /** "review-ledger": the card's review ledger, attached and kept current by Flowly; its note is the newest round's status (REVIEW-LEDGERS-SPEC §3). */
      origin: z.enum(["review-ledger"]).optional(),
      missing: z.boolean(),
      /** Added or edited since this session last called flowly_get_task (never for its own additions), or its external item's content changed. */
      unread: z.boolean(),
      /** An external input (CONNECTORS-SPEC §9): read its content with flowly_read_external. Status is for reference only. */
      external: externalContextSchema.optional(),
      /** Deprecated copy of `external` for Jira tickets, for sessions started with the older skill (CONNECTORS-SPEC §3.3). */
      ticket: externalContextSchema.optional(),
    }),
  ),
  /** false: the user turned the workpad off for this project (WORKPAD-SPEC §9); flowly_update_workpad returns WORKPAD_DISABLED. */
  workpadEnabled: z.boolean().optional(),
  /** The card's latest automatic review (GUARDRAILS-SPEC §6.4); absent when it never had one. */
  review: z
    .object({
      state: z.enum(reviewStates),
      round: z.number(),
      maxRounds: z.number(),
      reason: z.string().optional(),
      items: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(reviewItemKinds),
          name: z.string(),
          /** false: an observing command, shown but not part of the verdict. */
          gating: z.boolean(),
          state: z.enum(reviewItemStates),
          command: z.string().optional(),
          exitCode: z.number().nullable().optional(),
          timedOut: z.boolean().optional(),
          tail: z.string().optional(),
          detail: z.string().optional(),
          file: z.string().optional(),
          line: z.number().optional(),
          quote: z.string().optional(),
          reason: z.string().optional(),
          disputeReason: z.string().optional(),
        }),
      ),
      shape: changeShapeSchema.optional(),
      startedAt: z.string(),
      finishedAt: z.string().optional(),
    })
    .optional(),
  /** The card's acceptance list (WORKPAD-SPEC §4.1, GUARDRAILS-SPEC §7.1). */
  workpad: z
    .object({
      revision: z.number(),
      acceptance: z.array(acceptanceItemSchema),
    })
    .nullable()
    .optional(),
  /** Each session's plan from its own todo list, this session first. */
  plan: z
    .array(
      z.object({
        agentId: z.string(),
        own: z.boolean(),
        items: z.array(z.object({ text: z.string(), status: z.enum(planStatuses) })),
        at: z.string(),
      }),
    )
    .optional(),
  /** Linked cards, read-only (CARD-LINKS-SPEC §4). `resolved` only for blocked_by. */
  links: z.array(
    z.object({
      relation: z.enum(relations),
      taskId: z.string(),
      title: z.string(),
      status: statusSchema,
      laneName: z.string(),
      archived: z.boolean(),
      resolved: z.boolean().optional(),
    }),
  ),
  /**
   * The card's umbrella (UMBRELLA-SPEC §3): brief, contract, feed, siblings and open ideas, with unread marks for this
   * session; null when the card is in none. Optional for older servers; this server always sends it.
   */
  umbrella: umbrellaContextSchema.nullable().optional(),
});
export const toolResultSchema = z.object({
  receipt: receiptSchema.omit({
    key: true,
    payloadHash: true,
    expiresAt: true,
  }),
  replayed: z.boolean(),
  /**
   * Calls the agent left out of this delivery, ask or result (NEXT-MOVES-SPEC §9), and missing card setup on any write
   * (CARD-SETUP-SPEC §3.3): plain text, the write already succeeded. Absent when there is nothing to remind.
   */
  reminders: z.array(z.string()).optional(),
  /** The proposed, updated or removed idea, for the idea tools. */
  ideaId: z.string().optional(),
  /** The proposed memory candidate, for flowly_remember. */
  memoryId: z.string().optional(),
  /** For flowly_add_artifact: the write succeeded but not as asked (an entry the user added keeps its role). */
  notice: z.string().optional(),
  /** The added, updated or removed artifact, for the artifact tools. */
  artifactId: z.string().optional(),
  current: toolContextSchema.nullable(),
  contextError: z.string().optional(),
});
export const healthSchema = z.object({
  listening: z.boolean(),
  sdkReady: z.boolean(),
  ready: z.boolean(),
  reason: z.string(),
  version: z.literal(1),
});
export const preparationSchema = z.object({
  agentId: z.string(),
  contextFile: z.string(),
  cliPath: z.string(),
  skillPath: z.string(),
  instructions: z.string(),
});
/**
 * A new session's preparation (`tools.prepare-session`): also the card's workspace it was prepared for, where the
 * session is created; the drawer's Start may have just moved the card there (START-CARD-SPEC §4.4), with the move's
 * warnings.
 */
export const sessionPreparationSchema = preparationSchema.extend({
  workspaceId: z.string(),
  warnings: z.array(z.string()).optional(),
});
export type SessionPreparation = z.infer<typeof sessionPreparationSchema>;
export type ToolContext = z.infer<typeof toolContextSchema>;
export type ToolResult = z.infer<typeof toolResultSchema>;
export type ToolPreparation = z.infer<typeof preparationSchema>;
export type StatusInput = z.infer<typeof statusInputSchema>;
export type ProgressInput = z.infer<typeof progressInputSchema>;
export type IdeaInput = z.infer<typeof ideaInputSchema>;
export type ProjectIdeaInput = z.infer<typeof projectIdeaInputSchema>;
export type IdeaUpdateInput = z.infer<typeof ideaUpdateInputSchema>;
export type IdeaRemovalInput = z.infer<typeof ideaRemovalSchema>;
export type RememberInput = z.infer<typeof rememberInputSchema>;
export type UmbrellaEntryInput = z.infer<typeof umbrellaEntryInputSchema>;
export type WithdrawEntryInput = z.infer<typeof withdrawEntryInputSchema>;
export type ProposeContractChangeInput = z.infer<typeof proposeContractChangeInputSchema>;
export type UpdateUmbrellaAcceptanceInput = z.infer<typeof updateUmbrellaAcceptanceInputSchema>;
export type RecallInput = z.input<typeof recallInputSchema>;
export type AgentSearchInput = z.input<typeof agentSearchInputSchema>;
export type TagsToolInput = z.infer<typeof tagsInputSchema>;
export type HandoverInput = z.infer<typeof handoverInputSchema>;
export type IntegrateInput = z.infer<typeof integrateInputSchema>;
export type TypeToolInput = z.infer<typeof typeInputSchema>;
export type NextMovesInput = z.infer<typeof nextMovesInputSchema>;
export type ArtifactToolInput = z.infer<typeof artifactInputSchema>;
export type ArtifactRemovalInput = z.infer<typeof artifactRemovalSchema>;
export type WorkpadInput = z.infer<typeof workpadInputSchema>;
