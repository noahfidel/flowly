import { z } from "zod";
import { groupSchema, projectSchema, taskSchema, linkSchema } from "./model";
import { attentionDismissalSchema } from "./attention-dismiss";
import { connectorFamilies } from "./connectors";
import { umbrellaSummarySchema } from "./umbrella";

/** Event facts, not a shortened event history (NATIVE-OVERVIEW-SPEC). */
export const sessionFactsSchema = z.strictObject({
  agentId: z.string(),
  latestTurn: z.strictObject({ action: z.enum(["agent.turn_started", "agent.turn_ended"]), at: z.string() }).optional(),
  questionEventId: z.string().nullable(),
  /** The session's open blocker report (ATTENTION-DISMISS-SPEC §7a). */
  blockerEventId: z.string().nullable(),
  silent: z.boolean(),
  hadTurnEnd: z.boolean(),
});
export type SessionFacts = z.infer<typeof sessionFactsSchema>;
export const cardFactsSchema = z.strictObject({
  taskId: z.string(),
  wrapped: z.boolean(),
  questions: z.number().int().nonnegative(),
  openIdeas: z.number().int().nonnegative(),
  external: z.strictObject({ text: z.string(), family: z.enum(connectorFamilies) }).optional(),
  workpad: z.strictObject({ kind: z.literal("acceptance"), done: z.number(), total: z.number() }).nullable(),
  finishedAt: z.string(),
  turnEndedAt: z.string().optional(),
  hasArtifacts: z.boolean(),
  hasExternal: z.boolean(),
  hasWorkpad: z.boolean(),
  hasNextMoves: z.boolean(),
  /**
   * Identities (`repo#n`, PR-MENU-SPEC D28) of the visible PRs the card adds to the board's pull requests menu (§3.1);
   * empty for archived, Done and Cancelled cards. The chip counts their union over the shown cards, so a PR on several cards counts once.
   */
  prKeys: z.array(z.string()).default([]),
  /** Identities of the card's PRs the user hid from the menu (D11, D12, D28); not in `prKeys`. */
  prHiddenKeys: z.array(z.string()).default([]),
  /** Of `prKeys`, the ones the menu's last read found to be the user's (D20); known-only, empty after a daemon restart. */
  prMineKeys: z.array(z.string()).default([]),
  sessions: z.array(sessionFactsSchema),
});
export type CardFacts = z.infer<typeof cardFactsSchema>;
/** Open ideas that belong to a project, not to a card (PROJECT-IDEAS-SPEC §5); one entry per project. */
export const projectIdeaFactsSchema = z.strictObject({ projectId: z.string(), open: z.number().int().nonnegative() });
export type ProjectIdeaFacts = z.infer<typeof projectIdeaFactsSchema>;
export const boardOverviewSchema = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  groups: z.array(groupSchema),
  projects: z.array(projectSchema),
  tasks: z.array(taskSchema),
  links: z.array(linkSchema),
  attentionDismissals: z.array(attentionDismissalSchema),
  cards: z.array(cardFactsSchema),
  projectIdeas: z.array(projectIdeaFactsSchema),
  /** Every umbrella of the board, archived ones included (the client hides them); summaries only (UMBRELLA-SPEC §4.4). */
  umbrellas: z.array(umbrellaSummarySchema),
});
export type BoardOverview = z.infer<typeof boardOverviewSchema>;
const collection = <T extends z.ZodType>(item: T) => z.strictObject({ set: z.array(item), remove: z.array(z.string()), order: z.array(z.string()).optional() }).optional();
export const overviewPatchSchema = z.strictObject({
  baseEtag: z.string(),
  revision: z.number().int().nonnegative(),
  groups: collection(groupSchema),
  projects: collection(projectSchema),
  tasks: collection(taskSchema),
  links: collection(linkSchema),
  attentionDismissals: collection(attentionDismissalSchema),
  cards: collection(cardFactsSchema),
  projectIdeas: collection(projectIdeaFactsSchema),
  umbrellas: collection(umbrellaSummarySchema),
});
export type OverviewPatch = z.infer<typeof overviewPatchSchema>;
export const overviewResponseSchema = z.strictObject({ etag: z.string(), value: boardOverviewSchema.optional(), patch: overviewPatchSchema.optional() });

/** Every collection has an explicit scope and identity; there is no Board fallback. */
export const overviewKeys = {
  groups: (x: { id: string }) => x.id,
  projects: (x: { id: string }) => x.id,
  tasks: (x: { id: string }) => x.id,
  links: (x: { id: string }) => x.id,
  attentionDismissals: (x: { taskId: string }) => x.taskId,
  cards: (x: { taskId: string }) => x.taskId,
  projectIdeas: (x: { projectId: string }) => x.projectId,
  umbrellas: (x: { id: string }) => x.id,
} as const;
export type OverviewCollection = keyof typeof overviewKeys;
export const overviewCollections = Object.keys(overviewKeys) as OverviewCollection[];
