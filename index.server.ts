import { readCardDetail, readProjectCardIndex, readProjectIdeas } from "./server/card-detail";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { access } from "node:fs/promises";
import { BoardStore } from "./server/store";
import { neighborCard } from "./shared/group-order";
import { BoardService, dataDirectory, migrateLegacyPluginData, paseoHome } from "./server/service";
import { readPaseoVersion } from "./server/paseo-version";
import { NativeDirectoryPicker, detectNativePicker, listDirectories } from "./server/directories";
import * as rpc from "./shared/rpc";
import { agentHabitsOn, developerSettings, performanceLogOn, performanceSettings, boardViewSettings, ideasSettings, artifactSettings, artifactSettingsValues, languageSettings, languageSettingsValues, aiLanguageSettings, aiLanguageSettingsValues, deviceLanguageSettings, deviceLanguageValue, modelSettings, modelSettingsValues, onboardingSettings, ideasSettingsValues, statusSettings, statusSettingsValues, wrapupSettings, wrapupSettingsValues, nativeSessionSettings, nativeSessionSettingsValues, featureSettings, featureSettingsValues, telemetrySettings, telemetrySettingsValues, prReviewSettings, prReviewSettingsValues, deliverySettings, deliverySettingsValues, reviewLedgerSettings, reviewLedgerSettingsValues, shortcutSettings } from "./shared/settings";
import { ToolServer } from "./server/tool-server";
import { openKanbanSession } from "./server/session-open";
import { SessionReadStore, SessionReadService, daemonNativeAttention } from "./server/session-reads";
import { WrapupService } from "./server/wrapup";
import { WorkspaceSwitchService } from "./server/workspace-switch";
import { WorkspaceRestoreService } from "./server/workspace-restore";
import { SessionImageService } from "./server/session-images";
import { SessionTailService } from "./server/session-tail";
import { ProviderSubagentService } from "./server/provider-subagents";
import { ArchivedSessionsService } from "./server/archived-sessions";
import { etagOf, ifChanged } from "./server/etag";
import { SubagentActivity } from "./server/subagent-activity";
import { listAttentionAgents } from "./server/attention-count";
import { BoardDeltas } from "./server/board-delta";
import { chipBoard } from "./server/chip-board";
import { cardBoard } from "./server/card-board";
import { boardOverview, OverviewDeltas } from "./server/board-overview";
import { perfLine } from "./shared/perf";
import { detectWhenOn, projectCreator } from "./server/project-create";
import { catalogs } from "./shared/i18n-all";
import { deviceLocale, type LocaleCode } from "./shared/i18n";
import { resolveAiLanguage } from "./shared/ai-language";
import { ComposerService, ComposerStore } from "./server/composer";
import { adoptIdea } from "./server/ideas";
import { createLink, deleteLink } from "./server/links";
import {
  addUserEntry,
  archiveUmbrella,
  closeUmbrella,
  createUmbrella,
  getUmbrella,
  listUmbrellas,
  reopenUmbrella,
  setAcceptanceDone,
  setMembership,
  updateEntry,
  updateUmbrella,
} from "./server/umbrellas";
import { readUmbrellaLinear } from "./server/umbrella-linear";
import { ArtifactService } from "./server/artifacts";
import { cardGallery, cardGalleryImage } from "./server/artifact-gallery";
import { PlanModeWatcher, PlanService } from "./server/plans";
import { WorkpadService } from "./server/workpad";
import { ConnectorService, migrateTicketDirectory, refKey } from "./server/connectors/service";
import { agentModelFromValues } from "./shared/agent-defaults";
import { projectRepos } from "./server/connectors/repos";
import { linkedCardCounts } from "./shared/connectors";
import { linearCardsByKey } from "./shared/linear-board";
import { join } from "node:path";
import { SessionSettingsService } from "./server/session-settings";
import { applyTurnEnded, applyTurnStarted, recordLifecycle } from "./server/progress-rules";
import { AutoReviewService, readConversation } from "./server/auto-review";
import { llmReviewer } from "./server/review-session";
import { NextMoveRows } from "./server/next-move-rows";
import { SessionInsightService, SessionInsightStore } from "./server/session-insights";
import { SummaryService, SummaryStore } from "./server/summaries";
import { UsageService } from "./server/usage";
import { summarySettings, summarySettingsValues, summaryModelsOf } from "./shared/summary";
import { enabledStatuses, laneEnabled } from "./shared/lanes";
import { resolveDeliveryMode } from "./shared/delivery-mode";
import { groupOfProject } from "./shared/groups";
import { projectAutoReview } from "./shared/auto-review";
import { FlowLog } from "./server/flow-log";
import { ProjectFolders, snapshotPath } from "./server/project-folder";
import { GitStats } from "./server/git-stats";
import { DigestStore, InsightsService } from "./server/insights";
import { CommandLog } from "./server/command-log";
import { WorkflowInsightsService, WorkflowStore } from "./server/workflow-insights";
import { workflowInsightsSettings, workflowSettingsValues } from "./shared/workflow-insights";
import { sessionModel } from "./server/agent-model";
import { startedByUser, turnPick, userTexts } from "./shared/agent-habits";
import { turnTimeline } from "./server/turn-timeline";
import { cardOfChat, resolveCardChats } from "./server/card-chats";
import { codedError, ToolError } from "./server/tool-error";
import { restoreOwnWorkspace } from "./server/start-card";
import { legacyBoardViewPath, readLegacyBoardGroups } from "./server/legacy-board-groups";
import { exportMarkdown } from "./shared/board-export";
import type { MemoryEntry } from "./shared/memory";
import { MemoryService, setMemoryEverywhere, memoryOn } from "./server/memory";
import { GuardrailsService, guardrailsStore } from "./server/guardrails";
import { guardrailsLedger, sumLedgers } from "./shared/guardrails";
import { validZone } from "./shared/insights";
import { SearchService } from "./server/search";
import { QuickTitleService } from "./server/quick-title";
import { PrReviewCards } from "./server/pr-review-cards";
import { GhPrCache, ghPrMenuState, ghViewerLogin, listPrs, PrMineIndex } from "./server/pr-menu";
import { PrReviewArchiver, connectorPrReviews, connectorPrState, firstKnown, firstKnownReview, ghPrReviews, ghPrState } from "./server/pr-review-archive";
import { ReviewLedgers } from "./server/review-ledgers";
import { POSTHOG_KEY, TelemetryService } from "./server/telemetry";
import { FLOWLY_VERSION } from "./shared/version";
import { logFailure, reportError, reportRpcErrors, setErrorSink } from "./server/error-report";
import { moveStartedCard } from "./server/start-stage";
import { EventBus, commitHandler } from "./server/event-bus";
import { legacyNoteGroup, recordAgentIds, wireDispatcher, type DispatcherRecord } from "./server/dispatcher";
import { dispatcherServerName } from "./shared/dispatcher";
import { boardSchema, type Board } from "./shared/model";
import { ChangeLineCache, DispatcherItems, groupItems, groupProjectIds, noteItems, seenMark, whatNextMessage } from "./server/dispatcher-items";
import { DispatcherAsks } from "./server/dispatcher-asks";
import { groupWriter } from "./server/group-writes";

export default function contribute(host: PluginServerContext) {
  const server = reportRpcErrors(host);
  server.registerSettings(boardViewSettings);
  const languagePrefs = server.registerSettings(languageSettings);
  const aiLanguagePrefs = server.registerSettings(aiLanguageSettings);
  const devicePrefs = server.registerSettings(deviceLanguageSettings);
  const modelPrefs = server.registerSettings(modelSettings);
  server.registerSettings(onboardingSettings);
  // The double tap of Ctrl (SHORTCUTS-SPEC §5); only clients read it.
  server.registerSettings(shortcutSettings);
  const summaryPrefs = server.registerSettings(summarySettings);
  const wrapupPrefs = server.registerSettings(wrapupSettings);
  const statusPrefs = server.registerSettings(statusSettings);
  const ideasPrefs = server.registerSettings(ideasSettings);
  const artifactPrefs = server.registerSettings(artifactSettings);
  const nativePrefs = server.registerSettings(nativeSessionSettings);
  const workflowPrefs = server.registerSettings(workflowInsightsSettings);
  const perfPrefs = server.registerSettings(performanceSettings);
  const telemetryPrefs = server.registerSettings(telemetrySettings);
  const developerPrefs = server.registerSettings(developerSettings);
  const prReviewPrefs = server.registerSettings(prReviewSettings);
  const deliveryPrefs = server.registerSettings(deliverySettings);
  const ledgerPrefs = server.registerSettings(reviewLedgerSettings);
  // Project memory and Insights as a whole (ONBOARDING-SETUP-SPEC §6); unreadable settings keep the defaults (on).
  const featurePrefs = server.registerSettings(featureSettings);
  const featureValues = async () => {
    const state = await featurePrefs.read().catch(() => null);
    return featureSettingsValues(state?.status === "ready" ? state.values : {});
  };
  const stopFeaturePrefs = featurePrefs.subscribe((state) => {
    if (state.status === "ready") setMemoryEverywhere(featureSettingsValues(state.values).memory);
  });
  void featureValues().then((v) => setMemoryEverywhere(v.memory));
  // The global switch for rules A1/A1r; unreadable settings keep the default (on).
  const autoStatusOn = async () => {
    const state = await statusPrefs.read().catch(() => null);
    return statusSettingsValues(state?.status === "ready" ? state.values : {}).autoStatus;
  };
  if (!process.env.FLOWLY_DATA_DIR && !process.env.ULTRA_KANBAN_DATA_DIR) migrateLegacyPluginData();
  const store = new BoardStore(dataDirectory(), { backend: "sqlite" });
  // Board groups move from the host's board-view setting into the board (BOARD-GROUPS-SPEC §7): queued first, before
  // every other read and write, so no repair fills in groups before the stored ones are migrated.
  // The Auto review collapse (§7 step 9) keeps pre-guardrails rules on their projects only while guardrails.json does
  // not exist yet, i.e. while the guardrails migration queued below still has to read them.
  const groupsMigrated = store.migrateGroups(() => readLegacyBoardGroups(legacyBoardViewPath(paseoHome())), {
    reviewRulesPending: () => access(guardrailsStore(store.directory).path).then(() => false, () => true),
  });
  // Project guardrails (GUARDRAILS-SPEC): the one-time move from memory.json and the review rules is queued ahead of every read.
  let memoryRunning: () => readonly string[] = () => [];
  const guardrails = new GuardrailsService(store, undefined, undefined, () => memoryRunning());
  void guardrails.store.migrate(async () => (await store.read()).projects).catch((e) => logFailure("Flowly guardrails migration failed:", e));
  // The Next moves card in Paseo's own timeline (NATIVE-SESSION-SPEC §6.1).
  const nextRows = new NextMoveRows(store);
  // The language of everything AI writes (AI-LANGUAGE-SPEC §3); unreadable settings fall back along the chain.
  const aiLanguage = async () => {
    const [ai, interfaceLanguage, device] = await Promise.all([aiLanguagePrefs.read().catch(() => null), languagePrefs.read().catch(() => null), devicePrefs.read().catch(() => null)]);
    return resolveAiLanguage({
      ai: aiLanguageSettingsValues(ai?.status === "ready" ? ai.values : {}).aiLanguage,
      interface: languageSettingsValues(interfaceLanguage?.status === "ready" ? interfaceLanguage.values : {}).language,
      reported: deviceLanguageValue(device?.status === "ready" ? device.values : {}),
      host: deviceLocale(),
    });
  };
  const summaries = new SummaryService(
    store,
    new SummaryStore(store.directory),
    async () => {
      const state = await summaryPrefs.read().catch(() => null);
      return summarySettingsValues(state?.status === "ready" ? state.values : {});
    },
    aiLanguage,
  );
  // Progress, next steps and ideas for sessions Flowly does not manage (NATIVE-SESSION-SPEC §12); off by default.
  const nativeValues = async () => {
    const state = await nativePrefs.read().catch(() => null);
    return nativeSessionSettingsValues(state?.status === "ready" ? state.values : {});
  };
  const sessionInsights = new SessionInsightService(new SessionInsightStore(store.directory), nextRows, async () => {
    const [native, summary] = await Promise.all([nativeValues(), summaries.settings()]);
    return {
      enabled: native.outside,
      parts: { progress: native.outsideProgress, nextMoves: native.outsideNextMoves, ideas: native.outsideIdeas },
      model: summaryModelsOf(summary),
    };
  }, aiLanguage, undefined, undefined, undefined, async (paseoProjectId) => {
    // The live Flowly project on that Paseo project, for the idea's new worktree (START-CARD-SPEC §4.1).
    const board = await store.read();
    return board.projects.find((p) => !p.archivedAt && p.paseoProjectId === paseoProjectId)?.baseRef ?? "";
  });
  // Untrimmed event log + project insights (PROJECT-INSIGHTS-SPEC).
  const flow = new FlowLog(store.directory);
  store.flow = flow;
  // With Insights off, no daily digest is written (ONBOARDING-SETUP-SPEC §6).
  const insightsSummarySettings = async () => {
    const [summary, features] = await Promise.all([summaries.settings(), featureValues()]);
    return { ...summary, digestEnabled: summary.digestEnabled && features.insights };
  };
  const insights = new InsightsService(store, flow, new GitStats(), summaries.store, new DigestStore(store.directory), insightsSummarySettings, aiLanguage);
  void insights.reconcile().catch((e) => logFailure("Kanban flow log backfill failed:", e));
  server.handle(rpc.projectInsights, async ({ etag, ...input }, { paseo }) => ifChanged(await insights.project(input, paseo), etag));
  server.handle(rpc.projectDigest, (input, { paseo }) => insights.digest(input, paseo));
  server.handle(rpc.projectDay, (input, { paseo }) => insights.day(input, paseo));
  server.handle(rpc.projectTokens, async ({ etag, ...input }, { paseo }) => ifChanged(await insights.tokens(input, paseo), etag));
  server.handle(rpc.refreshDigest, (input, { paseo }) => insights.refresh(input, paseo));
  // An unfiltered group board's Insights: the group's live members as one (BOARD-GROUPS-SPEC §0, ruling 2026-11-10).
  server.handle(rpc.groupInsights, async ({ etag, ...input }, { paseo }) => ifChanged(await insights.group(input, paseo), etag));
  server.handle(rpc.groupDay, (input, { paseo }) => insights.groupDay(input, paseo));
  server.handle(rpc.groupTokens, async ({ etag, ...input }, { paseo }) => ifChanged(await insights.groupTokens(input, paseo), etag));
  server.handle(rpc.readSummaries, () => summaries.overview());
  server.handle(rpc.readSummariesChanged, async (input) => ifChanged(await summaries.overview(), input.etag));
  const usage = new UsageService(store);
  insights.usage = usage;
  // Agent habits only for Flowly developers (INSIGHTS-REDESIGN-SPEC §6).
  insights.agentHabits = async () => {
    const state = await developerPrefs.read().catch(() => null);
    return state?.status === "ready" && agentHabitsOn(state.values);
  };
  server.handle(rpc.taskUsage, (input, { paseo }) => usage.task(input.taskId, paseo));
  server.handle(rpc.summaryHistory, (input) => summaries.store.history(input.taskId));
  // Workflow insights (WORKFLOW-INSIGHTS-SPEC): command log, scheduled analysis, suggestions.
  const workflowValues = async () => {
    const [state, features] = await Promise.all([workflowPrefs.read().catch(() => null), featureValues()]);
    const values = workflowSettingsValues(state?.status === "ready" ? state.values : {});
    // With Insights off, Workflow insights neither collects nor runs (ONBOARDING-SETUP-SPEC §6).
    return { ...values, enabled: values.enabled && features.insights };
  };
  const commands = new CommandLog(store.directory);
  const workflow = new WorkflowInsightsService(store, commands, new WorkflowStore(store.directory), flow, workflowValues, summaries.settings, aiLanguage);
  workflow.start();
  // Turning the switch on reads the last week of sessions once (§3.3).
  let workflowWasOn: boolean | null = null;
  const stopWorkflowPrefs = workflowPrefs.subscribe((state) => {
    const on = workflowSettingsValues(state.status === "ready" ? state.values : {}).enabled;
    if (workflowWasOn === false && on) workflow.requestBackfillAll();
    workflowWasOn = on;
  });
  void workflowValues().then((v) => {
    if (workflowWasOn === null) workflowWasOn = v.enabled;
  });
  server.handle(rpc.workflowInsights, async ({ projectId, etag }, { paseo }) => {
    workflow.attach(paseo);
    return ifChanged(await workflow.view(projectId), etag);
  });
  server.handle(rpc.runWorkflowInsights, (input, { paseo }) => workflow.run(input.projectId, paseo, true));
  server.handle(rpc.setWorkflowFinding, (input) => workflow.setStatus(input));
  server.handle(rpc.installSkill, (input) => workflow.installSkill(input));
  server.handle(rpc.workflowInsightsOverview, () => workflow.overview());
  server.handle(rpc.purgeWorkflowCommands, async () => ({ deletedProjects: await workflow.purge() }));
  const service = new BoardService(store);
  service.insightFindings = { check: (p, id) => workflow.check(p, id), accept: (p, id, taskId) => workflow.accept(p, id, taskId) };
  // Read-only external inputs (CONNECTORS-SPEC): credentials and requests stay in the daemon.
  try {
    migrateTicketDirectory(store.directory);
  } catch (e) {
    logFailure("Flowly connector data not moved:", e);
  }
  const connectors = new ConnectorService(join(store.directory, "connectors"));
  connectors.projectRepos = async (projectId, connection) => {
    const project = (await store.read()).projects.find((p) => p.id === projectId);
    return project ? projectRepos(project.primaryPath, connection.baseUrl) : [];
  };
  service.connectors = connectors;
  // Each project's board copy in `<root>/.flowly/` (PROJECT-FOLDER-SPEC).
  const folders = new ProjectFolders(() => store.read(), async () => (await summaries.store.read()).entries);
  // The event bus (EVENT-BUS-SPEC): board commits and agent asks, for the dispatcher's notes (DISPATCHER-SPEC).
  const bus = new EventBus();
  store.onCommit = commitHandler(bus, () => folders.schedule());
  // Existing projects get their folder copy on the first start after the upgrade (and failed ones on every start).
  void folders.migrate(store.directory).catch((e) =>
    logFailure("Flowly project folder migration failed:", e),
  );
  server.handle(rpc.restoreProjectCheck, (input) => service.restoreCheck(input.path));
  server.handle(rpc.restoreProject, async (input, { paseo }) => {
    const { snapshot, ...restored } = await service.restoreProject(input, paseo);
    flow.remember(restored.project.id, snapshot.tasks.map((t) => t.id));
    commands.remember(restored.project.id, snapshot.tasks.map((t) => t.id));
    await summaries.store.restoreEntries(snapshot.summaries).catch((e) =>
      logFailure("Kanban summaries not restored:", e),
    );
    void insights.reconcile().catch(() => undefined);
    // A restored project whose effective Auto review is on gets its check commands detected (GUARDRAILS-SPEC §4.5).
    await detectWhenOn(store, restored.project.id, detectCommands);
    folders.forget(restored.project.id);
    folders.schedule();
    return restored;
  });
  server.handle(rpc.projectFolderState, async (input) => {
    const project = (await store.read()).projects.find((p) => p.id === input.id);
    if (!project) throw new Error("Project not found.");
    const state = folders.state(project.id);
    return { path: snapshotPath(project.primaryPath), savedAt: state?.savedAt ?? "", error: state?.error ?? "" };
  });
  const sessionReads = new SessionReadStore(store.directory);
  const readService = new SessionReadService(store, sessionReads, daemonNativeAttention());
  // Sessions read in Flowly before read state synced (or whose sync failed) are
  // cleared in Paseo too; retried once if the daemon is not reachable yet.
  const syncReads = (retry: boolean) =>
    readService.syncNative().catch((e) => {
      logFailure("Flowly read-state sync failed:", e);
      if (retry) setTimeout(() => void syncReads(false), 30_000).unref?.();
    });
  void syncReads(true);
  server.handle(rpc.readSessionReceipts, () => sessionReads.read());
  // The dispatcher chat's items and asks (DISPATCHER-SPEC §9, §9.4). The sidebar badge counts the chat's open
  // asks: one source, sharing the agent list for a short time with the chat's poll.
  const chatItems = new DispatcherItems(store.directory);
  const asks = new DispatcherAsks({ store, reads: sessionReads, items: chatItems });
  server.handle(rpc.readAttentionCount, (_, { paseo }) => asks.count(paseo));
  server.handle(rpc.markSessionRead, (input, { paseo }) =>
    readService.mark(input, paseo),
  );
  server.handle(rpc.markSessionUnread, (input, { paseo }) => readService.markUnread(input, paseo));
  const composer = new ComposerService(new ComposerStore(store.directory), store);
  server.handle(rpc.readComposer, (_, { paseo }) => {
    void composer.drainAll(paseo).catch(() => undefined);
    return composer.read();
  });
  server.handle(rpc.saveDraft, (input) => composer.saveDraft(input));
  server.handle(rpc.queueMessage, (input, { paseo }) => composer.push(input, paseo));
  server.handle(rpc.unqueueMessage, (input) => composer.remove(input));
  server.handle(rpc.sendQueuedNow, (input, { paseo }) => composer.sendNow(input, paseo));
  const images = new SessionImageService(store);
  server.handle(rpc.sessionImage, (input, { paseo }) => images.read(input, paseo));
  const tails = new SessionTailService(store);
  const archived = new ArchivedSessionsService(store);
  server.handle(rpc.archivedSessions, (input, { paseo }) => archived.list(input.taskId, paseo));
  server.handle(rpc.archivedSessionRefs, (_, { paseo }) => archived.refs(paseo));
  server.handle(rpc.sessionTail, (input, { paseo }) => tails.tail(input, paseo));
  server.handle(rpc.sessionToolCall, (input, { paseo }) => tails.toolCall(input, paseo));
  const providerSubagents = new ProviderSubagentService(store);
  server.handle(rpc.providerSubagents, (input, { paseo }) => providerSubagents.list(input, paseo));
  server.handle(rpc.providerSubagentTail, (input, { paseo }) => providerSubagents.tail(input, paseo));
  // A card counts as running while its sessions' subagents run (SUBAGENTS-SPEC §10): read on idle, over the same
  // short-lived connection. The latest Paseo handle answers the card-session checks.
  let activityPaseo: PaseoApi | null = null;
  const liveCardWorkspaces = async () => new Set((await store.read()).tasks.filter((t) => !t.archivedAt).map((t) => t.workspaceId));
  const subagentActivity = new SubagentActivity({
    lister: providerSubagents,
    cardSession: async (agentId) => {
      if (!activityPaseo) return "gone";
      const agent = (await activityPaseo.agents.ref(agentId).refresh())?.agent;
      if (!agent || agent.archivedAt || !agent.workspaceId || !(await liveCardWorkspaces()).has(agent.workspaceId)) return "gone";
      // Closed or errored: nothing of it is working any more.
      return agent.status === "idle" ? "idle" : agent.status === "running" || agent.status === "initializing" ? "busy" : "gone";
    },
    idleCardSessions: async () => {
      if (!activityPaseo) return [];
      const [agents, workspaces] = await Promise.all([listAttentionAgents(activityPaseo), liveCardWorkspaces()]);
      // Idle only: a running session shows itself, and a closed or errored one has no subagents left working.
      return agents.filter((a) => !!a.workspaceId && workspaces.has(a.workspaceId) && a.status === "idle").map((a) => a.id);
    },
  });
  let activityTag: { revision: number; etag: string } | null = null;
  server.handle(rpc.subagentActivity, (input, { paseo }) => {
    activityPaseo = paseo;
    void subagentActivity.sweep();
    const view = subagentActivity.read();
    if (activityTag?.revision !== view.revision) activityTag = { revision: view.revision, etag: etagOf(view) };
    return activityTag.etag === input.etag ? { etag: activityTag.etag } : { etag: activityTag.etag, value: view };
  });
  const wrapups = new WrapupService(store, undefined, (taskId) => summaries.settled(taskId));
  const restores = new WorkspaceRestoreService(store);
  const sessionSettings = new SessionSettingsService(store);
  server.handle(rpc.configureSession, (input, { paseo }) => sessionSettings.apply(input, paseo));
  server.handle(rpc.wrapupCheck, (input, { paseo }) =>
    wrapups.check(input.id, paseo),
  );
  server.handle(rpc.wrapup, (input, { paseo }) => wrapups.run(input, paseo));
  // Switching a card between the main checkout and a worktree (WORKSPACE-SWITCH-SPEC).
  const switches = new WorkspaceSwitchService(store, store.directory, { latestSummary: (taskId) => summaries.store.latest(taskId) });
  server.handle(rpc.switchCheck, async (input, { paseo }) => {
    const { snapshot: _snapshot, kept: _kept, ...check } = await switches.check(input, paseo);
    return check;
  });
  server.handle(rpc.switchWorkspace, (input, { paseo }) => switches.run(input, paseo));
  server.handle(rpc.askHandover, (input, { paseo }) => switches.askHandover(input, paseo));
  server.handle(rpc.releaseCheck, (input, { paseo }) => switches.releaseCheck(input.id, paseo));
  server.handle(rpc.releaseChanges, (input, { paseo }) => switches.release(input, paseo));
  server.handle(rpc.releaseUndo, (input) => switches.releaseUndo(input));
  const tools = new ToolServer(store);
  tools.agents.connectors = connectors;
  // Board tools check and show a card's Linear issue (LINEAR-LINK-SPEC).
  tools.cards.connectors = connectors;
  // flowly_start_card (START-CARD-SPEC): Linear branch names, and the global default model the New task form uses; unreadable settings give none.
  tools.starter.connectors = connectors;
  tools.starter.modelDefault = async () => {
    const state = await modelPrefs.read().catch(() => null);
    return agentModelFromValues(modelSettingsValues(state?.status === "ready" ? state.values : {}));
  };
  tools.starter.deliveryDefault = () => tools.agents.deliveryDefault();
  // Project memory (PROJECT-MEMORY-SPEC): confirmed knowledge shared across a project's cards.
  const memory = new MemoryService(store, summaries.store, summaries.settings, aiLanguage, (taskId) => summaries.settled(taskId));
  memoryRunning = () => memory.runningTasks();
  // Learning from rework turns rides on the card summary (GUARDRAILS-SPEC §4.2).
  summaries.guardrails = { section: (taskId) => guardrails.section(taskId), learn: (input) => guardrails.learn(input) };
  // Skill material: card summaries and project memory (INSIGHTS-REDESIGN-SPEC §3.2).
  workflow.skillSources = {
    summaries: async () => (await summaries.store.read()).entries,
    memory: async () => memory.memoryState(),
    memoryOn: (project) => memoryOn(project),
  };
  tools.agents.memory = memory;
  tools.agents.switches = switches;
  server.handle(rpc.exportBoardMarkdown, async ({ projectId }) => {
    const board = await store.read();
    const live = board.projects.filter((p) => !p.archivedAt && (!projectId || p.id === projectId));
    if (projectId && !live.length) throw new ToolError("NOT_FOUND", "Project not found.");
    const notes = (await memory.memoryState()).entries;
    const entries: Record<string, MemoryEntry[]> = {};
    for (const p of live) entries[p.id] = notes.filter((e) => e.projectId === p.id);
    // The full board (`store.read()`, not `view()`): umbrella sections carry the brief (UMBRELLA-SPEC §9).
    return { markdown: exportMarkdown({ ...board, projects: live }, entries, { allProjects: board.projects }) };
  });
  tools.agents.guardrails = guardrails;
  server.handle(rpc.readGuardrails, async ({ projectId, etag }) => ifChanged(await guardrails.view(projectId), etag));
  server.handle(rpc.guardrailCounts, async ({ etag }) => ifChanged(await guardrails.counts(), etag));
  server.handle(rpc.createGuardrail, (input) => guardrails.create(input));
  server.handle(rpc.updateGuardrail, (input) => guardrails.update(input));
  server.handle(rpc.deleteGuardrail, (input) => guardrails.remove(input));
  server.handle(rpc.detectGuardrails, (input) => guardrails.detect(input.projectId));
  server.handle(rpc.guardrailsInsights, async ({ projectId, tz }) => {
    const [state, entries] = await Promise.all([guardrails.store.read(), flow.read(projectId)]);
    return guardrailsLedger({ flow: entries, entries: state.entries, projectId, now: Date.now(), tz: validZone(tz) });
  });
  server.handle(rpc.groupGuardrailsInsights, async ({ groupId, tz }) => {
    const [ids, state] = await Promise.all([insights.groupProjectIds(groupId), guardrails.store.read()]);
    const now = Date.now();
    const ledgers = await Promise.all(ids.map(async (projectId) => guardrailsLedger({ flow: await flow.read(projectId), entries: state.entries, projectId, now, tz: validZone(tz) })));
    return sumLedgers(ledgers);
  });
  server.handle(rpc.retroGuardrails, (input, { paseo }) => memory.manual(input.taskId, paseo));
  // Unreadable settings keep the default (on).
  tools.agents.ideasOn = async () => {
    const state = await ideasPrefs.read().catch(() => null);
    return ideasSettingsValues(state?.status === "ready" ? state.values : {}).ideas;
  };
  tools.agents.aiLanguage = aiLanguage;
  // The default delivery mode for cards that have none of their own (DELIVERY-MODE-SPEC §2); unreadable settings keep "branch".
  tools.agents.deliveryDefault = async () => {
    const state = await deliveryPrefs.read().catch(() => null);
    return deliverySettingsValues(state?.status === "ready" ? state.values : {}).defaultMode;
  };
  // Folders outside a card's directories that agents and people may attach files from; unreadable settings keep none.
  const extraArtifactFolders = async () => {
    const state = await artifactPrefs.read().catch(() => null);
    return artifactSettingsValues(state?.status === "ready" ? state.values : {}).extraFolders;
  };
  tools.agents.extraArtifactFolders = extraArtifactFolders;
  tools.cards.extraArtifactFolders = extraArtifactFolders;
  tools.agents.artifactsOn = async () => {
    const state = await ideasPrefs.read().catch(() => null);
    return ideasSettingsValues(state?.status === "ready" ? state.values : {}).artifacts;
  };
  // The dispatcher's flowly_add_artifact follows the same Agent artifacts setting (DISPATCHER-SPEC §5.7).
  tools.cards.artifactsOn = () => tools.agents.artifactsOn();
  // Agents create and edit cards through the New card path, sharing its queue (AGENT-CARDS-SPEC).
  tools.cards.board = service;
  // The dispatcher (DISPATCHER-SPEC): its workspace is never bound to a card, so no card archive path reaches it.
  service.reservedWorkspace = (id) => tools.dispatcher.owns(id);
  // Its folder (and so its own Paseo project) is never offered or accepted as a Flowly project.
  service.reservedRoot = (path) => tools.dispatcher.ownsRoot(path);
  // The Dispatcher model setting (plan Q6); unreadable settings use the server default.
  tools.dispatcher.modelSetting = async () => {
    const state = await modelPrefs.read();
    return modelSettingsValues(state?.status === "ready" ? state.values : {}).dispatcherModel;
  };
  void tools.dispatcher.record().catch((e) => logFailure("Flowly dispatcher record not read:", e));
  // The v1 dispatcher session moves to its group once the board has groups (BOARD-GROUPS-SPEC §7 step 4).
  void Promise.resolve(groupsMigrated)
    .catch(() => undefined)
    .then(() => tools.dispatcher.migrate())
    .catch((e) => logFailure("Flowly dispatcher record not migrated:", e));
  // Stops reach the dispatcher as batched notes, held while it runs, dropped while it is down (§7).
  const unwireDispatcher = wireDispatcher(bus, tools.dispatcher, () => {
    try {
      return tools.cards.api();
    } catch {
      return undefined;
    }
  });
  server.addHook("agent.turn.after", async (event, { paseo }) => {
    void tools.dispatcher.turnEnded(event.agent.id, paseo).catch((e) => logFailure("Flowly dispatcher notes not delivered:", e));
  });
  server.handle(rpc.dispatcherStatus, ({ groupId }, { paseo }) => {
    tools.attach(paseo);
    return tools.dispatcher.status(paseo, groupId).catch((e: unknown) => {
      throw codedError(e);
    });
  });
  server.handle(rpc.dispatcherStart, (input, { paseo }) => {
    tools.attach(paseo);
    return tools.dispatcher.start(paseo, input).catch((e: unknown) => {
      throw codedError(e);
    });
  });
  // The chat panel (DISPATCHER-SPEC §9): note rows are what the dispatcher received; the change line is scanned
  // again only when the board, the mark or the dispatcher session changed.
  // Each note row is stamped with the group and session that received it (DISPATCHER-SPEC §0, §9).
  tools.dispatcher.onSent = (notes, at, to) => {
    void chatItems.put(noteItems(notes, at, to)).catch((e) => logFailure("Flowly dispatcher chat notes not recorded:", e, `${notes.length} notes`));
  };
  // The group's session in the workspace it lives in, which may be older than the one new sessions start in (§2).
  tails.dispatcher = (groupId) => tools.dispatcher.groupSession(groupId);
  const changes = new ChangeLineCache();
  // Opening a card's unread session also clears the card from its group's change line, so "N updated" drops it.
  readService.onRead = async (taskId, projectId) => {
    const groupId = (await store.read()).projects.find((p) => p.id === projectId)?.groupId;
    if (groupId) await tools.dispatcher.cardRead(groupId, taskId);
  };
  // The group's mark and its live projects' cards; the actions of every dispatcher session are left out (§0, §9.2).
  const currentChange = async (groupId: string, read?: { board: Board; record: DispatcherRecord }) => {
    const { board, record } = read ?? { board: await store.read(), record: await tools.dispatcher.resolvedRecord() };
    const entry = record.groups[groupId];
    // A group with no entry has no mark, so no change line.
    return changes.get(groupId, board, seenMark(entry ?? {}), recordAgentIds(record), groupProjectIds(board, groupId));
  };
  // Asks (DISPATCHER-SPEC §9.4): one source with the bell; answered on the daemon after a fresh check. Notes are the
  // group's own (§0); asks and answers have no group.
  server.handle(rpc.dispatcherItemsChanged, async ({ etag, groupId }, { paseo }) => {
    const [board, record] = await Promise.all([store.read(), tools.dispatcher.resolvedRecord()]);
    const [items, change] = await Promise.all([
      chatItems.list().then((stored) => asks.chatItems(groupItems(stored, groupId, legacyNoteGroup(record, board)), paseo)),
      currentChange(groupId, { board, record }),
    ]);
    return ifChanged(change ? [...items, change] : items, etag);
  });
  server.handle(rpc.dispatcherReplace, (input, { paseo }) => {
    tools.attach(paseo);
    return tools.dispatcher.replace(paseo, input).catch((e: unknown) => {
      throw codedError(e);
    });
  });
  server.handle(rpc.asksAnswer, (input, { paseo }) => asks.answer(input, paseo));
  server.handle(rpc.asksDismiss, (input, { paseo }) => asks.dismiss(input, paseo));
  server.handle(rpc.asksResolved, async ({ etag }, { paseo }) => ifChanged(await asks.resolvedSignals(paseo), etag));
  // Dispatcher messages queued while a card's session waits on the user (DISPATCHER-SPEC §5.3): shown on the ask,
  // delivered when it ends, dropped when the card ends or the session goes; the user's Cancel question delivers at once.
  const queue = tools.dispatcherQueue;
  queue.start();
  server.handle(rpc.asksQueued, async ({ etag }) => ifChanged(await queue.views(), etag));
  server.handle(rpc.asksCancelQuestion, (input, { paseo }) => queue.cancelQuestion(input, paseo));
  const unwireQueue = bus.subscribe((facts) => queue.boardFacts(facts));
  const checkQueue = (agentId: string, paseo: PaseoApi, hint?: { resolvedRequestId?: string; turnStarted?: boolean }) =>
    void queue.check(agentId, paseo, hint).catch((e) => logFailure("Flowly dispatcher queue not checked:", e, agentId));
  server.addHook("agent.turn.before", async (event, { paseo }) => checkQueue(event.agent.id, paseo, { turnStarted: true }));
  server.addHook("agent.turn.after", async (event, { paseo }) => checkQueue(event.agent.id, paseo));
  server.addHook("agent.permission.after", async (event, { paseo }) => checkQueue(event.agent.id, paseo, { resolvedRequestId: event.requestId }));
  server.addHook("agent.archive.after", async (event, { paseo }) => checkQueue(event.agent.id, paseo));
  // Messages for another group's dispatcher held while it waits on its user (DISPATCHER-SPEC §5.5): checked when that
  // dispatcher's turn ends or a permission of it is resolved, and by the sweep; dropped when its group or dispatcher is gone.
  const peerQueue = tools.dispatcherPeerQueue;
  peerQueue.start();
  const checkPeers = (agentId: string, paseo: PaseoApi, hint?: { resolvedRequestId?: string }) =>
    void peerQueue.agentChanged(agentId, paseo, hint).catch((e) => logFailure("Flowly dispatcher peer queue not checked:", e, agentId));
  server.addHook("agent.turn.after", async (event, { paseo }) => checkPeers(event.agent.id, paseo));
  server.addHook("agent.permission.after", async (event, { paseo }) => checkPeers(event.agent.id, paseo, { resolvedRequestId: event.requestId }));
  server.handle(rpc.startAgain, async (input, { paseo }) => {
    tools.attach(paseo);
    const task = (await store.read()).tasks.find((t) => t.id === input.taskId);
    if (!task) throw new Error("Task not found.");
    return tools.starter
      .start({ agentId: "user", projectId: task.projectId, human: true }, { taskId: task.id, idempotencyKey: input.idempotencyKey }, paseo)
      .catch((e: unknown) => {
        throw codedError(e);
      });
  });
  server.handle(rpc.restoreWorkspace, async (input, { paseo }) => {
    await restoreOwnWorkspace(store, tools.starter.deps.recovery, paseo, input.taskId, true).catch((e: unknown) => {
      throw codedError(e);
    });
    return { ok: true as const };
  });
  server.handle(rpc.dispatcherTail, (input, { paseo }) => tails.dispatcherTail(input, paseo));
  sessionSettings.dispatcher = (groupId) => tools.dispatcher.groupSession(groupId);
  server.handle(rpc.dispatcherConfigure, (input, { paseo }) => sessionSettings.dispatcherApply(input, paseo));
  server.handle(rpc.dispatcherMarkSeen, async ({ groupId, revision, ids, taskId }) => ({
    seenRevision: await tools.dispatcher.markSeen(groupId, revision, ids, taskId).catch((e: unknown) => {
      throw codedError(e);
    }),
  }));
  server.handle(rpc.dispatcherWhatNext, async ({ groupId }, { paseo }) => {
    tools.attach(paseo);
    const change = await currentChange(groupId);
    const seen = change?.kind === "change" ? { revision: change.revision, ids: change.ids } : undefined;
    await tools.dispatcher.whatNext(paseo, groupId, whatNextMessage(change), seen).catch((e: unknown) => {
      throw codedError(e);
    });
    return { sent: true as const };
  });
  // The chat's composer sends through the daemon, which refuses an unguarded dispatcher (DISPATCHER-SPEC §3).
  server.handle(rpc.dispatcherSend, (input, { paseo }) => {
    tools.attach(paseo);
    return tools.dispatcher.send(paseo, input).catch((e: unknown) => {
      throw codedError(e);
    });
  });
  tools.cards.on = async () => {
    const state = await ideasPrefs.read().catch(() => null);
    return ideasSettingsValues(state?.status === "ready" ? state.values : {}).agentCards;
  };
  // A card for each new PR review agent, in its own workspace (PR-REVIEW-CARDS-SPEC); unreadable settings keep the default (on).
  const prReviews = new PrReviewCards(service);
  prReviews.enabled = async () => {
    const state = await prReviewPrefs.read().catch(() => null);
    return prReviewSettingsValues(state?.status === "ready" ? state.values : {}).prReviewCards;
  };
  // Review cards still in In review are archived once their PR is merged or closed (PR-REVIEW-CARDS-SPEC §10), and
  // ordinary cards move to Done once their work lands (LANDED-DONE-SPEC), in the same check; each switch gates its kind.
  let hookPaseo: PaseoApi | null = null;
  const reviewArchiver = new PrReviewArchiver(store, firstKnown(connectorPrState(connectors), ghPrState()));
  reviewArchiver.reviews = firstKnownReview(connectorPrReviews(connectors), ghPrReviews());
  const prReviewValues = async () => {
    const state = await prReviewPrefs.read().catch(() => null);
    return prReviewSettingsValues(state?.status === "ready" ? state.values : {});
  };
  reviewArchiver.enabled = async () => (await prReviewValues()).archiveOnClose;
  reviewArchiver.doneOnLand = async () => (await prReviewValues()).doneOnLand;
  reviewArchiver.paseo = () => {
    if (hookPaseo) return hookPaseo;
    try {
      return tools.cards.api();
    } catch {
      return null;
    }
  };
  reviewArchiver.start();
  // Review ledgers attached to their cards (REVIEW-LEDGERS-SPEC); unreadable settings keep the defaults.
  const ledgers = new ReviewLedgers(store);
  ledgers.settings = async () => {
    const state = await ledgerPrefs.read().catch(() => null);
    return reviewLedgerSettingsValues(state?.status === "ready" ? state.values : {});
  };
  ledgers.extraFolders = extraArtifactFolders;
  ledgers.paseo = reviewArchiver.paseo;
  ledgers.start();
  tools.agents.syncLedger = (taskId, paseo) => ledgers.syncCardSoon(taskId, paseo);
  const watchPrReview = (agentId: string, paseo: PaseoApi) => {
    hookPaseo = paseo;
    void prReviews.observe(agentId, paseo).catch((e) => logFailure("Flowly PR review card not made:", e, agentId));
  };
  server.addHook("agent.create.after", async (event, { paseo }) => watchPrReview(event.agent.id, paseo));
  // An agent created while the plugin was reloading has no created event here; its first turn catches it.
  server.addHook("agent.turn.before", async (event, { paseo }) => watchPrReview(event.agent.id, paseo));
  // Search (SEARCH-SPEC): a scan of the board, the latest summaries and project memory.
  const search = new SearchService({
    board: () => store.read(),
    summaries: { path: summaries.store.path, read: async () => (await summaries.store.read()).entries },
    memory: { path: memory.store.path, read: async () => (await memory.memoryState()).entries },
    memoryOn: (project) => memoryOn(project),
    ideasOn: () => tools.agents.ideasOn(),
    artifactsOn: () => tools.agents.artifactsOn(),
  });
  tools.agents.search = search;
  tools.dispatcherTools.search = search;
  tools.dispatcherTools.connectors = connectors;
  server.handle(rpc.searchQuery, (input) => search.query(input));
  void tools
    .start()
    .catch((e) =>
      logFailure("Kanban tools unavailable:", e),
    );
  server.handle(rpc.readBoard, (_, { paseo }) => {
    tools.attach(paseo);
    return store.view();
  });
  const boardDeltas = new BoardDeltas(32, (reason, info) => {
    // Developer timing log (PERFORMANCE-SPEC): say why a read sent the whole board.
    void perfPrefs.read().then((state) => {
      if (state?.status === "ready" && performanceLogOn(state.values)) console.log(`[perf] board.read.full reason=${reason} events=${info.events} remembered=${info.remembered}${info.heldEvents === undefined ? "" : ` held=${info.heldEvents} heldLastAt=${info.heldLastAt}`}`);
    }).catch(() => undefined);
  });
  server.handle(rpc.i18nCatalog, ({ locale }) => (catalogs[locale as LocaleCode] ?? {}) as Record<string, string | Record<string, string>>);
  server.handle(rpc.perfReport, async (input) => {
    const state = await perfPrefs.read().catch(() => null);
    if (state?.status !== "ready" || !performanceLogOn(state.values)) return { logged: false };
    console.log(perfLine(input));
    return { logged: true };
  });
  server.handle(rpc.readBoardChanged, async (input, { paseo }) => {
    tools.attach(paseo);
    return boardDeltas.read(await store.view(), input);
  });
  const chipDeltas = new BoardDeltas();
  const overviewDeltas = new OverviewDeltas();
  // The PRs the pull requests menu's last read found to be the user's; feeds the chip's "yours" count (PR-MENU-SPEC D20).
  const prMineIndex = new PrMineIndex();
  server.handle(rpc.readOverviewChanged, async (input, { paseo }) => {
    tools.attach(paseo);
    // From the full board: umbrella summaries count feed entries, which `view()` leaves out (UMBRELLA-SPEC §4.4).
    return overviewDeltas.read(boardOverview(boardSchema.parse(await store.read()), prMineIndex), input);
  });
  server.handle(rpc.readStorageStatus, () => store.storageStatus());
  server.handle(rpc.backupStorage, async () => ({ name: await store.backupStorage() }));
  server.handle(rpc.restoreStorage, async (input) => {
    const restored = await store.restoreStorage(input.name);
    // A restored board may have groups the unassigned v1 dispatcher session can move to now (BOARD-GROUPS-SPEC §7).
    void tools.dispatcher.migrate().catch((e) => logFailure("Flowly dispatcher record not migrated:", e));
    return restored;
  });
  server.handle(rpc.exportStorage, () => store.exportStorage());
  server.handle(rpc.useSqliteStorage, async () => {
    await store.useSqliteStorage();
    return {};
  });
  server.handle(rpc.readCardDetailChanged, async (input, { paseo }) => { tools.attach(paseo); return readCardDetail(await store.view(), input); });
  server.handle(rpc.readProjectCardIndexChanged, async (input, { paseo }) => { tools.attach(paseo); return readProjectCardIndex(await store.view(), input); });
  server.handle(rpc.readProjectIdeasChanged, async (input, { paseo }) => { tools.attach(paseo); return readProjectIdeas(await store.view(), input); });
  server.handle(rpc.readCardBoard, async (input, { paseo }) => {
    tools.attach(paseo);
    return cardBoard(await store.view(), input);
  });
  server.handle(rpc.readChipBoardChanged, async (input, { paseo }) => {
    tools.attach(paseo);
    return chipDeltas.read(chipBoard(await store.view()), input);
  });
  server.handle(rpc.managedSessions, () => tools.managedSessions());
  server.handle(rpc.nativeChips, async () => {
    const [wrap, native] = await Promise.all([wrapupPrefs.read().catch(() => null), nativePrefs.read().catch(() => null)]);
    const values = nativeSessionSettingsValues(native?.status === "ready" ? native.values : {});
    return {
      managed: await tools.managedSessions(),
      ideas: await tools.agents.ideasOn(),
      autoWrapup: wrapupSettingsValues(wrap?.status === "ready" ? wrap.values : {}).autoWrapup,
      nextMoveTap: values.nextMoveTap,
      progressCollapsed: values.progressCollapsed,
      outside: { enabled: values.outside, progress: values.outsideProgress, nextMoves: values.outsideNextMoves, ideas: values.outsideIdeas },
    };
  });
  server.handle(rpc.sessionInsights, async (input) => ifChanged(await sessionInsights.view(), input.etag));
  server.handle(rpc.runSessionIdea, (input, { paseo }) => sessionInsights.runIdea(input, paseo));
  server.handle(rpc.dismissSessionIdea, async (input) => {
    await sessionInsights.dismissIdea(input);
    return { ok: true as const };
  });
  server.handle(rpc.refreshSummary, async (input, { paseo }) => {
    const chats = await resolveCardChats(paseo, input.taskId, (await store.read()).tasks, await tools.managedSessions());
    return summaries.refresh(input.taskId, chats ?? [], paseo);
  });
  server.handle(rpc.cardChats, async (input, { paseo }) => {
    const chats = await resolveCardChats(paseo, input.taskId, (await store.read()).tasks, await tools.managedSessions());
    return { count: chats?.length ?? 0 };
  });
  // Quick task (QUICK-TASK-SPEC §4): returns at once; the title run and its merge happen in the background.
  const quickTitles = new QuickTitleService(store, summaries.settings, aiLanguage);
  server.handle(rpc.quickTaskTitle, (input, { paseo }) => quickTitles.start(input, paseo));
  server.handle(rpc.toolsHealth, async (_, { paseo }) => {
    tools.attach(paseo);
    await tools.start().catch(() => undefined);
    return tools.health();
  });
  // The board starts the session itself after this call (drawer, New task, quick task): the card leaves Backlog/Todo
  // here (DISPATCHER-SPEC §4.1), the one server step every such start passes through.
  // The drawer's Start first moves an owned, never-used directory card to a new worktree (START-CARD-SPEC §4.4, D1); a
  // failed move is the call's error, never a start in the directory.
  server.handle(rpc.prepareSession, async (input, { paseo }) => {
    // The Start's errors keep their code (`CODE: message`), so the form knows when to make a new attempt.
    const prepared = await tools.prepareNewSession(input.id, input.operationId, paseo, !!input.moveToWorktree).catch((e: unknown) => {
      throw input.moveToWorktree ? codedError(e) : e;
    });
    await moveStartedCard(store, input.id).catch((e) => logFailure("Flowly card not moved out of Backlog:", e, input.id));
    return prepared;
  });
  server.handle(rpc.prepareExisting, (input, { paseo }) =>
    tools.prepareExisting(input.id, input.agentId, paseo),
  );
  server.handle(rpc.accessState, (input, { paseo }) =>
    tools.accessState(input.id, input.agentId, paseo),
  );
  server.handle(rpc.listResources, (_, { paseo }) => service.resources(paseo));
  server.handle(rpc.readResourcesChanged, async (input, { paseo }) => ifChanged(await service.resources(paseo), input.etag));
  // A new project's check commands join its guardrails as observing (GUARDRAILS-SPEC §4.5); never blocks the creation.
  const detectCommands = (projectId: string) =>
    void guardrails.detect(projectId).catch((e) => logFailure("Flowly guardrail commands not detected:", e, projectId));
  const createProject = projectCreator(service, detectCommands);
  // Auto review turned on for a project by any write (its override, its group's value, a move to another group): its
  // check commands join as observing (GUARDRAILS-SPEC §4.5; BOARD-GROUPS-SPEC §5).
  store.onAutoReviewOn = (projectIds) => projectIds.forEach(detectCommands);
  server.handle(rpc.createProject, (input, { paseo }) =>
    createProject(input, paseo).catch((e: unknown) => {
      throw codedError(e);
    }),
  );
  // Board groups (BOARD-GROUPS-SPEC §2); refusals keep their code across the RPC.
  const coded = <T>(run: () => Promise<T>) =>
    run().catch((e: unknown) => {
      throw codedError(e);
    });
  server.handle(rpc.createGroup, (input) => coded(() => store.createGroup(input)));
  server.handle(rpc.updateGroup, (input) => coded(() => store.updateGroup(input)));
  server.handle(rpc.moveGroup, (input) => coded(() => store.moveGroup(input)));
  // The delete archives the group's dispatcher session first, on the dispatcher's start queue (DISPATCHER-SPEC §0).
  server.handle(rpc.deleteGroup, (input, { paseo }) =>
    coded(async () => {
      tools.attach(paseo);
      const deleted = await tools.dispatcher.deleteGroup(paseo, input, store);
      changes.forget(deleted.id);
      return deleted;
    }),
  );
  server.handle(rpc.setProjectGroup, (input) =>
    coded(async () => {
      const project = await store.setProjectGroup(input);
      // The project's pending dispatcher notes follow it to its new group (DISPATCHER-SPEC §0, §7).
      await tools.dispatcher
        .projectMoved(project.id, project.groupId ?? input.groupId)
        .catch((e) => logFailure("Flowly dispatcher notes not moved with their project:", e, project.id));
      return project;
    }),
  );
  // The dispatcher's flowly_create_project takes exactly the RPC's path (DISPATCHER-SPEC §5.2).
  tools.dispatcherTools.createProjectWith = createProject;
  // flowly_manage_groups shares the groups.* RPCs' writes (DISPATCHER-SPEC §5.2): the delete refuses a live session.
  tools.dispatcherTools.groupsWith = groupWriter(store, tools.dispatcher, (id) => changes.forget(id));
  server.handle(rpc.createTask, (input, { paseo }) =>
    service.createTask(input, paseo),
  );
  server.handle(rpc.taskContext, async (input, { paseo }) =>
    service.context(input.id, paseo, undefined, { artifactsOn: await tools.agents.artifactsOn(), deliveryDefault: await tools.agents.deliveryDefault() }),
  );
  // With auto wrap-up on, moving a card into Done/Cancelled archives its own
  // workspace in the background when the preflight is clean; the status write
  // never waits for it. With it off, the client asks instead.
  const finished = (status: string | undefined) => status === "done" || status === "cancelled";
  // Moving a card back out of Done/Cancelled restores the workspace its
  // wrap-up archived (WORKSPACE-RESTORE-SPEC), also in the background.
  const afterStatus = (previous: string | undefined, task: { id: string; status: string }, paseo: PaseoApi) => {
    if (finished(previous) && !finished(task.status)) {
      void restores.restoreAfterReopen(task.id).catch((e) =>
        logFailure("Kanban workspace restore failed:", e),
      );
      return;
    }
    // Entering Done: the finished-card review for project memory (PROJECT-MEMORY-SPEC §4.2), in the background.
    if (task.status === "done" && previous !== "done") memory.afterDone(task.id, paseo);
    // Entering Done or Cancelled: the card's remaining disputes count as misfires (GUARDRAILS-SPEC §6.6); its items stay open (§3.3).
    if (finished(task.status) && !finished(previous))
      void guardrails.finishTask(task.id).catch((e) => logFailure("Flowly guardrails not updated on finish:", e, task.id));
    if (!finished(task.status) || finished(previous)) return;
    void (async () => {
      const prefs = await wrapupPrefs.read().catch(() => null);
      if (!wrapupSettingsValues(prefs?.status === "ready" ? prefs.values : {}).autoWrapup) return;
      await wrapups.autoArchive(task.id, paseo);
    })().catch((e) =>
      logFailure("Kanban auto wrap-up failed:", e),
    );
  };
  // A landed card's move to Done is followed like a person's (LANDED-DONE-SPEC §4).
  reviewArchiver.afterDone = (taskId, previous, paseo) => afterStatus(previous, { id: taskId, status: "done" }, paseo);
  const statusOf = async (id: string) => (await store.read()).tasks.find((t) => t.id === id)?.status;
  server.handle(rpc.updateTask, async (input, { paseo }) => {
    const previous = input.status ? await statusOf(input.id) : undefined;
    const task = await store.editTask(input);
    if (input.status) afterStatus(previous, task, paseo);
    return task;
  });
  server.handle(rpc.updateTaskTags, (input) => store.editTags(input));
  server.handle(rpc.placeTask, async (input, { paseo }) => {
    const previous = await statusOf(input.id);
    const task = await store.placeTask(input);
    afterStatus(previous, task, paseo);
    return task;
  });
  server.handle(rpc.moveProject, (input) => store.moveProject(input));
  server.handle(rpc.updateProject, async (input, { paseo }) => {
    const before = (await store.read()).projects.find((p) => p.id === input.id);
    const project = await store.updateProject(input);
    // Included again: read its last week once, like turning the switch on (§3.3).
    if (before?.workflowInsights === false && project.workflowInsights !== false && (await workflowValues()).enabled)
      void workflow.backfill(project.id, paseo).catch(() => undefined);
    // Archived: its cards' queued dispatcher messages are dropped, each in its card's activity (DISPATCHER-SPEC §5.3).
    if (!before?.archivedAt && project.archivedAt)
      void queue.projectChanged(project.id).catch((e) => logFailure("Flowly dispatcher queue not updated:", e, project.id));
    return project;
  });
  server.handle(rpc.removeProject, async (input, { paseo }) => {
    const taskIds = new Set((await store.read()).tasks.filter((t) => t.projectId === input.id).map((t) => t.id));
    const removed = await service.removeProject(input, paseo);
    await summaries.store.removeTasks(input.id, taskIds).catch((e) =>
      logFailure("Kanban summaries not removed:", e),
    );
    await memory.removeProject(input.id, taskIds).catch((e) =>
      logFailure("Flowly project memory not removed:", e),
    );
    await tools.pruneContexts().catch((e) =>
      logFailure("Kanban session bindings not cleaned:", e),
    );
    await Promise.all([flow.removeProject(input.id), insights.digests.removeProject(input.id), workflow.removeProject(input.id)]).catch((e) =>
      logFailure("Kanban insights data not removed:", e),
    );
    return removed;
  });
  server.handle(rpc.deleteCheck, (input, { paseo }) => wrapups.check(input.id, paseo, "delete"));
  // Archiving comes first: a failed or refused archive leaves the card in place.
  server.handle(rpc.updateIdea, (input) => store.updateIdea(input));
  server.handle(rpc.createProjectIdea, (input) => tools.projectIdeas.propose(input.projectId, input.idea, { actor: "human" }));
  server.handle(rpc.importIdeasPreview, (input) => tools.projectIdeas.preview(input.projectId, input.markdown));
  server.handle(rpc.importIdeas, (input) => tools.projectIdeas.import(input.projectId, input.rows, input.operationId));
  server.handle(rpc.dismissAttention, (input) => store.dismissAttention(input));
  server.handle(rpc.restoreAttention, (input) => store.restoreAttention(input));
  server.handle(rpc.adoptIdea, (input, { paseo }) => adoptIdea(store, (message, api) => composer.push(message, api), input, paseo));
  server.handle(rpc.createLink, (input) => createLink(store, input));
  server.handle(rpc.deleteLink, (input) => deleteLink(store, input));
  // Umbrellas (UMBRELLA-SPEC §4.4): the user's edits; refusals keep their code across the RPC.
  const human = { kind: "human" } as const;
  server.handle(rpc.listUmbrellas, async (input) => listUmbrellas(await store.read(), input.groupId));
  server.handle(rpc.getUmbrella, (input) => coded(async () => getUmbrella(await store.read(), input.id)));
  server.handle(rpc.umbrellaLinearProject, (input) => coded(async () => readUmbrellaLinear(await store.read(), input.id, (ref) => connectors.linearProject(ref))));
  server.handle(rpc.createUmbrella, (input) => coded(() => createUmbrella(store, input, human)));
  server.handle(rpc.updateUmbrella, (input) => coded(() => updateUmbrella(store, input, human)));
  server.handle(rpc.tickUmbrellaAcceptance, (input) => coded(() => setAcceptanceDone(store, input, human)));
  server.handle(rpc.setUmbrellaMember, (input) => coded(() => setMembership(store, input, human)));
  server.handle(rpc.createUmbrellaEntry, (input) => coded(() => addUserEntry(store, input, human)));
  server.handle(rpc.updateUmbrellaEntry, (input) => coded(() => updateEntry(store, input, human)));
  server.handle(rpc.closeUmbrella, (input) => coded(() => closeUmbrella(store, input, human)));
  server.handle(rpc.reopenUmbrella, (input) => coded(() => reopenUmbrella(store, input, human)));
  server.handle(rpc.archiveUmbrella, (input) => coded(() => archiveUmbrella(store, input, human)));
  const artifacts = new ArtifactService(store, connectors, extraArtifactFolders);
  // A card's plan (CARD-PLAN-SPEC): the human RPCs, and plan-mode approvals of card sessions (§4).
  const plans = new PlanService(store, artifacts);
  let planPaseo: PaseoApi | null = null;
  const planWatcher = new PlanModeWatcher(async (entry) => {
    if (planPaseo) await plans.fromPlanMode(entry, planPaseo);
  });
  const workpads = new WorkpadService(store);
  // Automatic review of agent deliveries (AUTO-REVIEW-SPEC); rework goes out through the composer queue.
  const reviews = new AutoReviewService(store, {
    workspace: async (task, api) => {
      const workspace = await api.workspaces.ref(task.workspaceId).refresh();
      return workspace?.workspaceDirectory ? { directory: workspace.workspaceDirectory, worktree: workspace.workspaceKind === "worktree" } : null;
    },
    sessionBusy: async (agentId, api) => {
      const status = (await api.agents.ref(agentId).refresh())?.agent?.status;
      return status === "running" || status === "initializing";
    },
    sessionLive: async (agentId, task, api) => {
      const agent = (await api.agents.ref(agentId).refresh())?.agent;
      return !!agent && !agent.archivedAt && agent.workspaceId === task.workspaceId;
    },
    send: (message, api) => composer.push(message, api),
    deliveryMode: async (task) => {
      const board = await store.read();
      const project = board.projects.find((p) => p.id === task.projectId);
      return resolveDeliveryMode({ card: task.deliveryMode, project: project?.deliveryMode, group: groupOfProject(board, project)?.defaults?.deliveryMode, host: await tools.agents.deliveryDefault() }).mode;
    },
    conversation: readConversation,
    guardrails,
    // A temporary session judges the built-in check, guidelines and card items, hard-deleted after like the summarizer.
    llm: llmReviewer({
      reviewModel: async () => (await summaries.settings()).reviewModel ?? "",
      summaryModels: async () => summaryModelsOf(await summaries.settings()),
    }),
  });
  tools.agents.onDelivered = (delivery, api) => void reviews.delivered(delivery, api);
  void reviews.recover().catch((e) => logFailure("Flowly auto review recovery failed:", e));
  server.handle(rpc.rerunReview, (input, { paseo }) => reviews.rerun(input.taskId, paseo));
  server.handle(rpc.listConnections, async () => {
    const [connections, board] = await Promise.all([connectors.list(), store.read()]);
    return { connections, linkedCards: linkedCardCounts(connections, board.artifacts) };
  });
  server.handle(rpc.saveConnection, (input) => connectors.save(input));
  server.handle(rpc.testConnection, (input) => connectors.test(input));
  server.handle(rpc.deleteConnection, (input) => connectors.remove(input.id));
  server.handle(rpc.searchExternal, (input) => connectors.search(input));
  server.handle(rpc.cardExternals, async (input) => {
    const list = (await store.read()).artifacts.filter((a) => a.taskId === input.taskId && a.external);
    const located = await connectors.locate(list);
    const refs = [...located.values()].filter((r): r is NonNullable<typeof r> => !!r);
    const found = refs.length ? await connectors.badges(refs, input.refresh) : new Map();
    return {
      items: list.flatMap((a) => {
        const ref = located.get(a.id);
        const hit = ref && found.get(refKey(ref));
        return hit ? [{ artifactId: a.id, summary: hit.summary, stale: hit.stale }] : [];
      }),
      removed: list.filter((a) => !located.get(a.id)).map((a) => a.id),
    };
  });
  // PR-MENU-SPEC §3.2: read only when the menu opens; states from the connector badge cache, else `gh` for github.com PRs no connection reads.
  const ghPrCache = new GhPrCache();
  const ghViewer = ghViewerLogin();
  server.handle(rpc.listPrs, async (input) => listPrs(await store.read(), input.projectIds, { list: () => connectors.list(), viewers: () => connectors.viewerLogins(), locate: (list) => connectors.locate(list), cached: (refs) => connectors.cachedBadges(refs), badges: (refs) => connectors.badges(refs), gh: ghPrMenuState(), ghCache: ghPrCache, ghViewer: ghViewer, mineIndex: prMineIndex }));
  server.handle(rpc.hidePr, (input) => store.hidePr(input));
  server.handle(rpc.restorePr, (input) => store.restorePr(input));
  server.handle(rpc.readExternal, async (input) => {
    const artifact = (await store.read()).artifacts.find((a) => a.id === input.artifactId);
    if (!artifact?.external) throw new Error("This external input no longer exists.");
    const ref = (await connectors.locate([artifact])).get(artifact.id);
    if (!ref) throw new Error("This connection was removed. Add it again in Settings → Connections to read the item here; Open in the browser still works.");
    const { summary, markdown, truncated, stale, fetchedAt } = await connectors.detail(ref, input.refresh);
    return { summary, markdown, truncated, stale, fetchedAt };
  });
  server.handle(rpc.readExternalItem, async (input) => {
    const { summary, markdown, truncated, stale, fetchedAt } = await connectors.detail({ connectionId: input.connectionId, key: input.key, itemType: input.itemType }, input.refresh);
    return { summary, markdown, truncated, stale, fetchedAt };
  });
  // LINEAR-BOARD-SPEC §3: the scope's issues, each with the card that already references it.
  server.handle(rpc.linearBoard, async (input) => {
    const since = input.recentDays ? new Date(Date.now() - input.recentDays * 86_400_000).toISOString() : undefined;
    const [found, data] = await Promise.all([connectors.linearBoard({ connectionId: input.connectionId, teamId: input.teamId, since }), store.read()]);
    const cards = linearCardsByKey(data.tasks, data.artifacts);
    return { truncated: found.truncated, states: found.states, issues: found.issues.map((issue) => ({ ...issue, card: cards.get(issue.key.toUpperCase()) ?? null })) };
  });
  server.handle(rpc.linearTeams, (input) => connectors.linearTeams(input));
  server.handle(rpc.createArtifact, (input, { paseo }) => artifacts.create(input, paseo));
  server.handle(rpc.updateArtifact, (input) => artifacts.update(input));
  server.handle(rpc.deleteArtifact, (input) => artifacts.delete(input));
  server.handle(rpc.setPlan, (input, { paseo }) => plans.set(input, paseo));
  server.handle(rpc.approvePlan, (input) => plans.approve(input));
  server.handle(rpc.clearPlan, (input) => plans.clear(input));
  server.handle(rpc.artifactStatus, async (input, { paseo }) => {
    // Opening a card's artifacts brings its review ledger up to date first (REVIEW-LEDGERS-SPEC §4).
    await ledgers.syncCardSoon(input.taskId, paseo);
    return artifacts.status(input, paseo);
  });
  server.handle(rpc.reviewLedgerCheck, () => ledgers.check());
  server.handle(rpc.previewArtifact, (input, { paseo }) => artifacts.preview(input, paseo));
  server.handle(rpc.artifactGallery, (input, { paseo }) => cardGallery(artifacts, input, paseo));
  server.handle(rpc.artifactGalleryImage, (input, { paseo }) => cardGalleryImage(artifacts, input, paseo));
  server.handle(rpc.checkWorkpad, (input) => workpads.check(input));
  server.handle(rpc.deleteTask, async (input, { paseo }) => {
    const archived = input.archive
      ? await wrapups.run({ ...input, keepCard: true, purpose: "delete" }, paseo)
      : null;
    const projectId = (await store.read()).tasks.find((t) => t.id === input.id)?.projectId;
    const deleted = await store.deleteTask(input);
    if (projectId)
      await flow.removeTask(projectId, deleted.id).catch((e) =>
        logFailure("Kanban flow log not cleaned:", e),
      );
    if (projectId)
      await workflow.removeTask(projectId, deleted.id).catch((e) =>
        logFailure("Workflow insights data not cleaned:", e),
      );
    await summaries.store.removeTasks(`task-${deleted.id}`, new Set([deleted.id])).catch((e) =>
      logFailure("Kanban summaries not removed:", e),
    );
    await memory.removeTask(deleted.id).catch((e) =>
      logFailure("Flowly project memory not cleaned:", e),
    );
    await tools.pruneContexts().catch((e) =>
      logFailure("Kanban session bindings not cleaned:", e),
    );
    return archived ? { ...deleted, archived: { sessions: archived.archivedSessions, workspace: archived.archivedWorkspace } } : deleted;
  });
  server.handle(rpc.removeProjectCheck, (input, { paseo }) => service.removeCheck(input.id, paseo));
  server.handle(rpc.createLinkedProject, async (input, { paseo }) => {
    const project = await service.createLinked(input, paseo);
    // Only when its group has Auto review on (the project inherits it, BOARD-GROUPS-SPEC §5).
    await detectWhenOn(store, project.id, detectCommands, project);
    return project;
  });
  server.handle(rpc.setProjectLinks, (input) => service.setLinks(input));
  const picker = new NativeDirectoryPicker(detectNativePicker());
  server.handle(rpc.listDirectories, async (input) => listDirectories(input.path, await picker.available()));
  server.handle(rpc.pickNativeDirectory, (input) => picker.pick(input.multiple));
  // Menu up/down shares the drag placement path: one ordering rule, and only
  // the moved card's revision changes.
  server.handle(rpc.moveTask, async (input) => {
    const board = await store.read();
    const task = board.tasks.find((t) => t.id === input.id);
    if (!task) throw new Error("Task not found.");
    // The neighbour in the order the board shows: the card's project, or the unfiltered group board's one order
    // (BOARD-GROUPS-SPEC §2); per project until groups are ready.
    const other = neighborCard(board, task, input.direction, input.scope === "group" && store.groupsAvailable ? "group" : "project");
    if (!other) {
      if (task.revision !== input.revision)
        throw new Error("Revision conflict: reload before moving.");
      return task;
    }
    return store.placeTask({
      id: task.id,
      revision: input.revision,
      status: task.status,
      beforeId: input.direction === "up" ? other.id : null,
      afterId: input.direction === "up" ? null : other.id,
    });
  });
  // Lifecycle facts are recorded, and status rules run, only for
  // Kanban-managed sessions (AUTO-STATUS-SPEC).
  const managedTask = async (agent: { id: string; workspaceId: string | null }) => {
    const identity = await tools.secrets.managedIdentity(agent.id);
    if (!identity || identity.workspaceId !== agent.workspaceId) return null;
    return identity;
  };
  /**
   * Auto summary for a card's chat Flowly did not start (TASK-SUMMARY-SPEC §2.1): same setting and queue as a
   * managed turn. Labels are not on the hook event, so the session is read only when a live card is on its workspace.
   */
  const summarizeWorkspaceChat = async (
    agent: { id: string; workspaceId: string | null },
    turn: Promise<readonly { type: string }[]>,
    endedAt: string,
    paseo: PaseoApi,
  ) => {
    if (!agent.workspaceId || !(await summaries.settings()).summaryEnabled) return;
    const board = await store.read();
    if (!board.tasks.some((t) => !t.archivedAt && t.workspaceId === agent.workspaceId)) return;
    const found = await paseo.agents.ref(agent.id).refresh();
    if (!found?.agent) return;
    const taskId = cardOfChat(found.agent, board.tasks, await tools.managedSessions());
    if (taskId) await summaries.enqueue(taskId, agent.id, await turn, paseo, endedAt);
  };
  server.addHook("agent.turn.before", async (event, { paseo }) => {
    tools.attach(paseo);
    const identity = await managedTask(event.agent);
    if (!identity) {
      // A session Flowly does not manage: its Next moves card goes and its suggestion ends (NATIVE-SESSION-SPEC §12.2).
      void sessionInsights.turnStarted(event.agent.id, paseo);
      return;
    }
    // The previous turn's Next moves card goes (in place) as this turn starts; never blocks the hook.
    tools.agents.turnStarted(identity);
    void nextRows.turnStarted(identity.agentId, paseo);
    const auto = await autoStatusOn();
    await store.mutate((board) => {
      recordLifecycle(store, board, identity, "agent.turn_started");
      if (auto) applyTurnStarted(store, board, identity, event.agent.title);
    });
  });
  server.addHook("agent.turn.after", async (event, { paseo }) => {
    // Before any await: a turn of this session that starts later skips its summary row (NATIVE-SESSION-SPEC §5.1).
    const endedAt = new Date().toISOString();
    tools.attach(paseo);
    const identity = await managedTask(event.agent);
    if (!identity) {
      // A session Flowly does not manage (NATIVE-SESSION-SPEC §12): insights after a completed turn, when switched on.
      if (event.outcome.kind === "completed") {
        const turn = turnTimeline(paseo, event.agent.id);
        void turn
          .then((timeline) => sessionInsights.enqueue(event.agent, timeline, paseo, endedAt))
          .catch((e) => logFailure("Flowly session insight failed:", e));
        // Still one of a card's chats when it runs in that card's workspace (TASK-SUMMARY-SPEC §2.1).
        void summarizeWorkspaceChat(event.agent, turn, endedAt, paseo).catch((e) =>
          logFailure("Flowly workspace chat summary failed:", e, event.agent.id),
        );
      }
      return;
    }
    // This turn's suggested next steps as a card under the reply in Paseo's timeline. First thing, before the
    // settings read, the model lookup (up to 2 s) and the board write: the suggestion is already in the board's
    // events and none of those steps changes it, so the card waits for nothing. Never blocks the hook.
    if (event.outcome.kind === "completed") void nextRows.turnEnded(identity, paseo);
    // The hook's timeline is always empty; read alongside the settings and model lookups below.
    const turn = turnTimeline(paseo, event.agent.id);
    const auto = await autoStatusOn();
    // Agent habits (WORKFLOW-INSIGHTS-SPEC §12.4): the model this turn ran on, and whether the user's message took one of the suggestions that were open.
    const model = await sessionModel(paseo, event.agent);
    const timeline = await turn;
    const texts = userTexts(timeline);
    // A rework turn: opened by the user's own words while the card was In review (GUARDRAILS-SPEC §4.1).
    let rework: string | null = null;
    await store.mutate((board) => {
      recordLifecycle(store, board, identity, "agent.turn_ended", event.outcome, { model, pick: turnPick(board.events, identity.agentId, texts), byUser: startedByUser(timeline) });
      if (auto) applyTurnEnded(store, board, identity, event.outcome);
      rework = memory.reworkQuote(identity, timeline, board);
    });
    // A delivery made in this turn is reviewed now that the turn is over (AUTO-REVIEW-SPEC §3.1); never blocks the hook.
    void reviews.turnEnded(identity.agentId, paseo);
    // The user's own words of this turn, kept for the finished-card review (PROJECT-MEMORY-SPEC §4.0); never blocks the hook.
    void store
      .read()
      .then((board) => memory.recordTurn(identity, timeline, board))
      .catch((e) => logFailure("Flowly memory clue not recorded:", e));
    // The session's plan for the workpad (WORKPAD-SPEC §2.2); never blocks the hook.
    void workpads.recordTurn(identity, timeline).catch((e) =>
      logFailure("Kanban workpad plan not recorded:", e),
    );
    // Progress summary (TASK-SUMMARY-SPEC): runs after the hook returns, never blocks it.
    if (event.outcome.kind === "completed" && (await summaries.settings()).summaryEnabled)
      void summaries.enqueue(identity.taskId, identity.agentId, timeline, paseo, endedAt, rework);
  });
  // Queued follow-ups go out when any session's turn ends (Paseo "queue").
  server.addHook("agent.turn.after", async (event, { paseo }) => {
    if (event.outcome.kind !== "failed") await composer.drain(event.agent.id, paseo).catch(() => undefined);
  });
  // Subagent activity (SUBAGENTS-SPEC §10): a turn start makes the session's own state show; a card session's
  // turn end reads its subagents. Never blocks the hook.
  server.addHook("agent.turn.before", async (event) => {
    subagentActivity.turnStarted(event.agent.id);
  });
  server.addHook("agent.turn.after", async (event, { paseo }) => {
    activityPaseo = paseo;
    const workspaceId = event.agent.workspaceId;
    if (!workspaceId) return;
    void liveCardWorkspaces()
      .then((workspaces) => {
        if (workspaces.has(workspaceId)) subagentActivity.turnEnded(event.agent.id);
      })
      .catch((e) => logFailure("Flowly subagent activity not checked:", e, event.agent.id));
  });
  // Shell calls of any card-workspace session (WORKFLOW-INSIGHTS-SPEC §3.1); after the hook, never blocking it.
  server.addHook("agent.turn.after", async (event, { paseo }) => {
    void turnTimeline(paseo, event.agent.id)
      .then((timeline) => workflow.recordTurn(event.agent, timeline, paseo))
      .catch((e) => logFailure("Workflow insights commands not recorded:", e));
  });
  server.addHook("agent.permission.before", async (event, { paseo }) => {
    tools.attach(paseo);
    const lookup = managedTask(event.agent);
    // A plan-mode request is kept at once, before the lookup ends, so a fast approval still finds it; only a card
    // session's counts (CARD-PLAN-SPEC §4). Never throws.
    planPaseo = paseo;
    planWatcher.before(lookup, event.request);
    const identity = await lookup;
    // EVENT-BUS-SPEC §1: every session's request, with its card when Flowly manages the session.
    bus.publish([{ kind: "permission", agentId: event.agent.id, taskId: identity?.taskId ?? null, request: event.request }]);
    if (!identity) return;
    await store.mutate((board) =>
      // INSIGHTS-REDESIGN-SPEC §7.2: only the tool's name, never its input.
      recordLifecycle(store, board, identity, "agent.permission_requested", undefined, { tool: event.request.name || event.request.kind }),
    );
  });
  server.addHook("agent.permission.after", async (event, { paseo }) => {
    bus.publish([{ kind: "permission_resolved", agentId: event.agent.id, requestId: event.requestId }]);
    // An approved plan becomes the card's plan; after the hook, never blocking it (CARD-PLAN-SPEC §4).
    planPaseo = paseo;
    void planWatcher.after(event.agent.id, event.requestId, event.resolution);
  });
  // Anonymous daily heartbeat (TELEMETRY-SPEC); off by the setting, DO_NOT_TRACK or FLOWLY_TELEMETRY=0, and always off while POSTHOG_KEY is empty.
  const ready = <T,>(state: { status: string; values?: unknown } | null, parse: (values: unknown) => T) => parse(state?.status === "ready" ? state.values : {});
  const telemetry = new TelemetryService({
    directory: store.directory,
    env: process.env,
    apiKey: POSTHOG_KEY,
    paseoVersion: () => readPaseoVersion(paseoHome()),
    enabled: async () => ready(await telemetryPrefs.read().catch(() => null), telemetrySettingsValues).enabled,
    snapshot: async () => {
      const [language, device, ai, ideasState, nativeState, wrapState, features, workflowState, summary, autoStatus, board] = await Promise.all([
        languagePrefs.read().catch(() => null),
        devicePrefs.read().catch(() => null),
        aiLanguagePrefs.read().catch(() => null),
        ideasPrefs.read().catch(() => null),
        nativePrefs.read().catch(() => null),
        wrapupPrefs.read().catch(() => null),
        featureValues(),
        workflowValues(),
        summaries.settings(),
        autoStatusOn(),
        store.view(),
      ]);
      const ideasValues = ready(ideasState, ideasSettingsValues);
      const wrap = ready(wrapState, wrapupSettingsValues);
      const projects = board.projects.filter((p) => !p.archivedAt);
      const live = new Set(projects.map((p) => p.id));
      return {
        flowlyVersion: FLOWLY_VERSION,
        language: ready(language, languageSettingsValues).language,
        deviceLocale: ready(device, deviceLanguageValue),
        aiLanguage: ready(ai, aiLanguageSettingsValues).aiLanguage,
        features: {
          memory: features.memory,
          insights: features.insights,
          ideas: ideasValues.ideas,
          artifacts: ideasValues.artifacts,
          outsideSessions: ready(nativeState, nativeSessionSettingsValues).outside,
          autoStatus,
          autoWrapup: wrap.autoWrapup,
          archiveOnDelete: wrap.archiveOnDelete,
          workflowInsights: workflowState.enabled,
          summary: summary.summaryEnabled,
          autoReview: projects.some((p) => projectAutoReview(board, p).enabled),
        },
        projects: projects.length,
        guardrails: await guardrails.store
          .read()
          .then((g) => g.entries.filter((e) => e.kind === "guideline" && e.state === "active" && live.has(e.projectId)).length)
          .catch(() => 0),
        cardsOpen: board.tasks.filter((t) => live.has(t.projectId) && !t.archivedAt && t.status !== "done" && t.status !== "cancelled").length,
        umbrellasOpen: board.umbrellas.filter((u) => u.status === "open" && !u.archivedAt).length,
      };
    },
    activity: async () => {
      const board = await store.view();
      const [events, state, umbrellaEntriesAt] = await Promise.all([
        Promise.all(board.projects.map((p) => flow.read(p.id).catch(() => []))).then((lists) => lists.flat()),
        memory.memoryState().catch(() => null),
        // The view strips umbrella entries, and the user's own entries record no event: read the full board.
        store
          .read()
          .then((full) => (full.umbrellaEntries ?? []).map((e) => e.createdAt))
          .catch((e: unknown) => {
            logFailure("Flowly umbrella activity not read:", e);
            return [];
          }),
      ]);
      return { events, memoryConfirmedAt: (state?.entries ?? []).flatMap((e) => (e.confirmedAt ? [e.confirmedAt] : [])), umbrellaEntriesAt };
    },
  });
  telemetry.start();
  setErrorSink((source, error, handled) => void telemetry.reportError(source, error, handled));
  const onUncaught = (error: Error) => reportError("uncaught", error, false);
  process.on("uncaughtExceptionMonitor", onUncaught);
  server.handle(rpc.telemetryStatus, () => ({ forcedOff: telemetry.forcedOff(), builtOff: telemetry.builtOff() }));
  console.log("Flowly store ready:", store.directory);
  server.addHook("agent.open.before", async ({ request }, { paseo }) =>
    openKanbanSession(request, tools, store.directory, paseo),
  );
  return () => {
    void store.close().catch((e) => logFailure("Flowly storage: close failed:", e));
    workflow.stop();
    reviewArchiver.stop();
    ledgers.stop();
    telemetry.stop();
    setErrorSink(null);
    process.off("uncaughtExceptionMonitor", onUncaught);
    stopWorkflowPrefs();
    stopFeaturePrefs();
    folders.stop();
    unwireDispatcher();
    unwireQueue();
    queue.stop();
    peerQueue.stop();
    tools.stop();
    subagentActivity.stop();
    void providerSubagents.stop();
  };
}
