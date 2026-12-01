import { afterEach, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { AgentCards } from "./agent-cards";
import { agentFixture } from "./agent-fixture";
import { CardStarter, restoreOwnWorkspace } from "./start-card";
import type { RecoveryState, WorkspaceRecovery } from "./workspace-restore";
import { ExternalError } from "./connectors/http";
import { codedError, toolFailure } from "./tool-error";
import { agentCardLimits } from "../shared/tools";
import { digest } from "./tool-context";
import { projectEdit, type Task } from "../shared/model";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString();

type Agent = { id: string; workspaceId: string; title: string; status: string; archivedAt: string | null; createdAt: string; provider: string; model: string | null; labels?: Record<string, string> };
type Workspace = { id: string; projectId: string; workspaceDirectory: string; workspaceKind: string; archivingAt: string | null };
type Source = { kind: string; cwd?: string; path?: string; projectId?: string; action?: string; refName?: string; branchName?: string };
type Created = { agentId: string; idempotencyKey?: string; config: Record<string, unknown> & { mcpServers?: Record<string, unknown> }; env?: Record<string, string>; title?: string; labels?: Record<string, string>; prompt?: string };

/** A Git repository as the project root, a fake Paseo that records workspace and session creation, and the starter on top. */
async function setup() {
  const x = await agentFixture();
  roots.push(x.root);
  git(x.a, "init", "-q", "-b", "main");
  git(x.a, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const at = new Date().toISOString();
  const agents = new Map<string, Agent>();
  const workspaces = new Map<string, Workspace>();
  const createdWorkspaces: { title: string; idempotencyKey: string; source: Source }[] = [];
  const createdSessions: (Created & { workspaceId: string })[] = [];
  const archived: string[] = [];
  /** onCreate runs after Paseo made a workspace; lostCreates drops that many create responses. */
  /** materialize: makes the worktree on disk, as Paseo would (only tests that need a real one set it). */
  const hooks: { onCreate?: () => unknown; materialize?: (source: Source, directory: string) => void; lostCreates: number; archiveFails: boolean } = { lostCreates: 0, archiveFails: false };
  const space = (id: string, kind = "directory", directory = x.a) =>
    workspaces.set(id, { id, projectId: "native", workspaceDirectory: directory, workspaceKind: kind, archivingAt: null });
  const paseo = {
    agents: {
      ref: (id: string) => ({ refresh: async () => (agents.has(id) ? { agent: agents.get(id)! } : null) }),
      list: async (request: { filter?: { includeArchived?: boolean } }) => ({
        entries: [...agents.values()].filter((a) => request.filter?.includeArchived || !a.archivedAt).map((agent) => ({ agent })),
        pageInfo: { nextCursor: null },
      }),
    },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => workspaces.get(id) ?? null,
        agents: {
          create: async (options: Created) => {
            createdSessions.push({ ...options, workspaceId: id });
            agents.set(options.agentId, {
              id: options.agentId,
              workspaceId: id,
              title: options.title || "",
              status: "running",
              archivedAt: null,
              createdAt: new Date().toISOString(),
              provider: String(options.config.provider).split("/")[0],
              model: String(options.config.provider).split("/")[1] ?? null,
              labels: options.labels,
            });
            return { id: options.agentId };
          },
        },
      }),
      create: async (request: (typeof createdWorkspaces)[number]) => {
        const previous = createdWorkspaces.findIndex((w) => w.idempotencyKey === request.idempotencyKey);
        if (previous >= 0) {
          // Paseo refuses a reused key with a different request.
          const { title, source } = createdWorkspaces[previous];
          if (JSON.stringify({ title, source }) !== JSON.stringify({ title: request.title, source: request.source })) throw new Error("workspace_request_key_conflict");
          return { id: `created-${previous + 1}` };
        }
        createdWorkspaces.push(request);
        const id = `created-${createdWorkspaces.length}`;
        space(id, request.source.kind, request.source.kind === "worktree" ? join(x.root, id) : x.a);
        if (request.source.kind === "worktree") hooks.materialize?.(request.source, join(x.root, id));
        await hooks.onCreate?.();
        if (hooks.lostCreates > 0) {
          hooks.lostCreates--;
          throw new Error("socket closed");
        }
        return { id };
      },
      archive: async (id: string) => {
        if (hooks.archiveFails) throw new Error("archive refused");
        archived.push(id);
        workspaces.get(id)!.archivingAt = at;
        return { archivedAt: at };
      },
    },
  } as unknown as PaseoApi;
  /** A fake Paseo recovery: what inspect answers, and which workspaces were connected to and restored. */
  const recover: { state: RecoveryState | null; connectFails: boolean; restoreFails: boolean; archivedSessions: { id: string; archivedAt: string; labels: Record<string, string> }[]; connects: number; closes: number; restores: string[] } = {
    state: null,
    connectFails: false,
    restoreFails: false,
    archivedSessions: [],
    connects: 0,
    closes: 0,
    restores: [],
  };
  const recovery: WorkspaceRecovery = {
    async connect() {
      recover.connects++;
      if (recover.connectFails) throw new Error("no daemon");
      return {
        inspect: async (id) => recover.state ?? { kind: "recoverable", workspaceId: id, workspaceName: id, action: "unarchive", branch: null },
        restore: async (id) => {
          if (recover.restoreFails) throw new Error("restore refused");
          recover.restores.push(id);
          space(id);
        },
        archivedSessions: async () => recover.archivedSessions,
        reviveSession: async () => undefined,
        close: async () => {
          recover.closes++;
        },
      };
    },
  };
  const cards = new AgentCards(x.store);
  cards.attach(paseo);
  let on = true;
  cards.on = async () => on;
  /** A starter as the plugin builds it; a second one is the same plugin after a reload (no in-memory state). */
  const starterFor = () => {
    const made = new CardStarter(x.store, cards, {
      // ToolServer.prepareSession without the tool service: the same prepared id per operation and workspace.
      prepare: async (taskId, operationId) => {
        const task = (await x.store.read()).tasks.find((t) => t.id === taskId)!;
        const { agentId } = await x.secrets.prepared(taskId, task.workspaceId, operationId);
        return { agentId, workspaceId: task.workspaceId, instructions: `INSTRUCTIONS ${taskId}`, contextFile: "/ctx.json", cliPath: "/flowly.mjs", skillPath: "/SKILL.md" };
      },
      preparedFor: (operationId) => x.secrets.preparedFor(operationId),
      keptWorktree: (operationId) => x.secrets.keptStart(operationId),
      keepWorktree: (operationId, request) => x.secrets.keepStart(operationId, request),
      recovery,
    });
    made.modelDefault = async () => ({ provider: "claude", model: "claude-sonnet-5-5" });
    return made;
  };
  const starter = starterFor();
  const caller = { agentId: "outside", projectId: "p" };
  const card = async (id: string, fields: Partial<Task> = {}, kind = "directory") => {
    space(fields.workspaceId ?? `ws-${id}`, kind);
    await x.store.mutate((board) => {
      board.tasks.push({
        id,
        projectId: "p",
        workspaceId: `ws-${id}`,
        sourcePath: x.a,
        repoPaths: [x.a],
        title: `Card ${id}`,
        description: `Do ${id}.`,
        status: "todo",
        priority: "normal",
        position: board.tasks.length,
        revision: 1,
        operationId: `op-${id}`,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        ...fields,
      });
    });
  };
  const session = (id: string, workspaceId: string, archivedAt: string | null = null) =>
    agents.set(id, { id, workspaceId, title: id, status: "idle", archivedAt, createdAt: at, provider: "claude", model: "claude-opus-5-5" });
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error("expected a refusal");
      },
      (e) => toolFailure(e).code,
    );
  const linear = (taskId: string) =>
    x.store.mutate((board) => {
      board.artifacts.push({
        id: `art-${taskId}`,
        taskId,
        projectId: "p",
        role: "input",
        kind: "url",
        target: "https://linear.app/acme/issue/ZEN-123/fix-x",
        title: "ZEN-123 Fix x",
        note: "",
        createdBy: "human",
        createdAt: at,
        updatedAt: at,
        external: { connectionId: "lin", provider: "linear", key: "ZEN-123", remoteId: "uuid", itemType: "issue" },
      });
    });
  return {
    ...x,
    paseo,
    cards,
    starter,
    starterFor,
    hooks,
    recover,
    recovery,
    caller,
    card,
    session,
    failure,
    linear,
    agents,
    workspaces,
    createdWorkspaces,
    createdSessions,
    archived,
    turn: (value: boolean) => {
      on = value;
    },
  };
}

test("start_card starts a labelled session in the card's worktree", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true }, "worktree");
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(started).toMatchObject({ taskId: "c", workspaceId: "ws-c", replayed: false });
  expect(x.createdWorkspaces).toEqual([]);
  expect(x.createdSessions).toHaveLength(1);
  const created = x.createdSessions[0];
  expect(created).toMatchObject({
    workspaceId: "ws-c",
    agentId: started.agentId,
    idempotencyKey: `ultra-kanban-session:${started.agentId}`,
    title: "Card c",
    labels: { "flowly-task": "c", "flowly-started-by": "outside" },
    // No prompt given: the card's title and description.
    prompt: "Card c\n\nDo c.",
    env: { FLOWLY_CONTEXT_FILE: "/ctx.json", FLOWLY_CLI: "/flowly.mjs", FLOWLY_SKILL: "/SKILL.md" },
  });
  // The New task defaults: the global model, and the provider's suggested mode.
  expect(created.config).toMatchObject({ provider: "claude/claude-sonnet-5-5", systemPrompt: "INSTRUCTIONS c", modeId: "auto" });
  // No MCP server in the saved config: the agent.open.before hook adds it at launch (PASEO-SESSION-TOOLS-SPEC §4).
  expect(created.config.mcpServers).toBeUndefined();
  // The project's own default wins, and a given prompt is sent as is.
  await x.store.mutate((board) => {
    board.projects[0].agentModel = { provider: "codex", model: "gpt-6", thinking: "high", mode: "full-access" };
  });
  await x.card("d", { ownsWorkspace: true }, "worktree");
  await x.starter.start(x.caller, { taskId: "d", prompt: "Only the tests.", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[1].config).toMatchObject({ provider: "codex/gpt-6", modeId: "full-access", thinkingOptionId: "high" });
  expect(x.createdSessions[1].prompt).toBe("Only the tests.");
  // With no default at all, an earlier session never decides: not even a newer one in the project's cards.
  await x.store.mutate((board) => {
    delete board.projects[0].agentModel;
  });
  x.starter.modelDefault = async () => null;
  x.session("elsewhere", "ws-c");
  await x.card("e", {}, "worktree");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "e", idempotencyKey: "go" }, x.paseo))).toBe("MODEL_UNAVAILABLE");
  expect(x.createdSessions).toHaveLength(2);
});

test("start_card ignores a newer summarizer session and starts on the default's reasoning, else the model's own", async () => {
  const x = await setup();
  x.starter.modelDefault = async () => ({ provider: "claude", model: "claude-sonnet-5-5" });
  await x.card("c", {}, "worktree");
  // A newer Haiku summarizer in the card's workspace (made-up ids).
  x.agents.set("sum-1", { id: "sum-1", workspaceId: "ws-c", title: "Summary", status: "idle", archivedAt: null, createdAt: new Date(Date.now() + 60000).toISOString(), provider: "claude", model: "claude-haiku-5-5", labels: { flowly: "summarizer" }, thinkingOptionId: "low", currentModeId: "plan" } as never);
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  const config = x.createdSessions[0].config;
  expect(config).toMatchObject({ provider: "claude/claude-sonnet-5-5", modeId: "auto" });
  // No reasoning in the default: the model's own (no thinkingOptionId), never Extra High.
  expect(config.thinkingOptionId).toBeUndefined();
});

test("a retried start_card returns the same session", async () => {
  const x = await setup();
  // An owned, empty directory card: the first call makes the worktree and the session.
  await x.card("c", { ownsWorkspace: true });
  const first = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  // The response was lost: the same key returns the same workspace and session, nothing new.
  const again = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  // The worktree it made is reported again (START-CARD-SPEC §11.5).
  expect(again).toEqual({ taskId: "c", workspaceId: first.workspaceId, agentId: first.agentId, replayed: true, base: { ref: "refs/heads/main", from: "project" } });
  expect(x.createdWorkspaces).toHaveLength(1);
  expect(x.createdSessions).toHaveLength(1);
  // Another key on a card with a live session is refused, not a second session.
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "other" }, x.paseo))).toBe("CARD_HAS_SESSION");
});

test("an owned card that never had a session moves to a new worktree and its directory workspace is archived", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces).toHaveLength(1);
  const { source, title } = x.createdWorkspaces[0];
  expect(title).toBe("Card c");
  expect(source).toMatchObject({ kind: "worktree", cwd: x.a, projectId: "native", action: "branch-off", refName: "refs/heads/main" });
  // Without a Linear input the branch name is generated.
  expect(source.branchName).toMatch(/^kanban\/.+-[0-9a-f]{6}$/);
  expect(started.workspaceId).toBe("created-1");
  const task = (await x.store.read()).tasks.find((t) => t.id === "c")!;
  // Kept on the card for the review's own change (GUARDRAILS-SPEC §6.2).
  expect(task).toMatchObject({ workspaceId: "created-1", ownsWorkspace: true, revision: 3, status: "development", baseRef: "refs/heads/main" });
  expect(task.previousWorkspaces).toEqual([expect.objectContaining({ id: "ws-c", kind: "directory", directory: x.a })]);
  expect(task.switch).toBeUndefined();
  expect((await x.store.read()).events.filter((e) => e.taskId === "c" && e.action === "workspace_switched").at(-1)).toMatchObject({
    action: "workspace_switched",
    actor: "agent",
    agentId: "outside",
    note: `directory → worktree ${source.branchName}`,
  });
  expect(x.archived).toEqual(["ws-c"]);
  expect(x.createdSessions[0].workspaceId).toBe("created-1");
});

test("the project's base branch is fetched and the new worktree branches off it (START-CARD-SPEC §4.1)", async () => {
  const x = await setup();
  const remote = join(x.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(x.a, "remote", "add", "origin", remote);
  git(x.a, "push", "-q", "origin", "main:dev");
  // Never fetched here (the push recorded it; forget it): the start fetches it.
  git(x.a, "update-ref", "-d", "refs/remotes/origin/dev");
  expect(() => git(x.a, "rev-parse", "--verify", "refs/remotes/origin/dev")).toThrow();
  await x.store.updateProject({ id: "p", revision: 1, baseRef: "origin/dev" });
  await x.card("c", { ownsWorkspace: true });
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toMatchObject({ action: "branch-off", refName: "refs/remotes/origin/dev" });
  expect(git(x.a, "rev-parse", "refs/remotes/origin/dev").trim()).toBe(git(x.a, "rev-parse", "main").trim());
  expect((await x.store.read()).tasks.find((t) => t.id === "c")?.baseRef).toBe("refs/remotes/origin/dev");
  // Cleared: the main checkout's current branch again.
  await x.store.updateProject({ id: "p", revision: 2, baseRef: "" });
  await x.card("d", { ownsWorkspace: true });
  await x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[1].source).toMatchObject({ action: "branch-off", refName: "refs/heads/main" });
  // A base that does not exist refuses the start before anything is made.
  await x.store.updateProject({ id: "p", revision: 3, baseRef: "origin/missing" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await x.card("e", { ownsWorkspace: true });
  expect(await x.failure(x.starter.start(x.caller, { taskId: "e", idempotencyKey: "go" }, x.paseo))).toBe("NEEDS_WORKTREE");
  expect(x.createdWorkspaces).toHaveLength(2);
});

test("directory cards Flowly did not create for this card, or that had a session, need a worktree first", async () => {
  const x = await setup();
  await x.card("old"); // no ownsWorkspace: created before the marker, or linked to an existing workspace
  await x.card("used", { ownsWorkspace: true });
  x.session("gone", "ws-used", new Date().toISOString());
  await x.card("switched", { ownsWorkspace: true, previousWorkspaces: [{ id: "w0", kind: "worktree", directory: "/x", switchedAt: new Date().toISOString() }] });
  for (const taskId of ["old", "used", "switched"])
    expect(await x.failure(x.starter.start(x.caller, { taskId, idempotencyKey: "go" }, x.paseo)), taskId).toBe("NEEDS_WORKTREE");
  expect(x.createdWorkspaces).toEqual([]);
  expect(x.createdSessions).toEqual([]);
  expect(x.archived).toEqual([]);
});

test("a linked-root project starts in its directory workspace", async () => {
  const x = await setup();
  await x.store.mutate((board) => {
    board.projects[0].links = [{ name: "a", target: x.a }];
  });
  await x.card("c");
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(started.workspaceId).toBe("ws-c");
  expect(x.createdWorkspaces).toEqual([]);
  expect(x.createdSessions[0].workspaceId).toBe("ws-c");
});

test("a Done card cannot be started; other refusals come before anything is created", async () => {
  const x = await setup();
  await x.card("done", { status: "done" }, "worktree");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "done", idempotencyKey: "go" }, x.paseo))).toBe("CARD_FINISHED");
  await x.card("archived", { archivedAt: new Date().toISOString() }, "worktree");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "archived", idempotencyKey: "go" }, x.paseo))).toBe("NOT_FOUND");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "missing", idempotencyKey: "go" }, x.paseo))).toBe("NOT_FOUND");
  await x.card("busy", {}, "worktree");
  x.session("live", "ws-busy");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "busy", idempotencyKey: "go" }, x.paseo))).toBe("CARD_HAS_SESSION");
  await x.card("c", {}, "worktree");
  // Another project's card is not found from this caller.
  expect(await x.failure(x.starter.start({ ...x.caller, projectId: "q" }, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("NOT_FOUND");
  // No default model: nothing else decides, a live session in the project included.
  x.starter.modelDefault = async () => null;
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("MODEL_UNAVAILABLE");
  x.turn(false);
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("AGENT_CARDS_DISABLED");
  x.turn(true);
  await x.store.mutate((board) => {
    board.projects[0].archivedAt = new Date().toISOString();
  });
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("PROJECT_ARCHIVED");
  expect(x.createdSessions).toEqual([]);
});

test("start_card and create_card share the hourly limit", async () => {
  const x = await setup();
  await x.card("c", {}, "worktree");
  await x.card("d", {}, "worktree");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  for (let i = 1; i < agentCardLimits.perHour; i++) await x.cards.create(x.caller, { title: `Card ${i}`, idempotencyKey: `k${i}` });
  expect(await x.failure(x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo))).toBe("CARD_LIMIT");
  expect(await x.failure(x.cards.create(x.caller, { title: "One too many", idempotencyKey: "over" }))).toBe("CARD_LIMIT");
  // A replay is not a new start.
  expect((await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo)).replayed).toBe(true);
});

test("the worktree uses the Linear issue's branch name", async () => {
  const x = await setup();
  let branch = "noah/zen-123-fix-x";
  x.starter.connectors = { resolve: async () => ({}) as never, cached: async () => ({ branchName: branch }) as never };
  await x.card("c", { ownsWorkspace: true });
  await x.linear("c");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toMatchObject({ action: "branch-off", refName: "refs/heads/main", branchName: "noah/zen-123-fix-x" });
  // A branch that already exists and no worktree has checked out is checked out.
  branch = "noah/zen-124-free";
  git(x.a, "branch", branch);
  await x.card("d", { ownsWorkspace: true });
  await x.linear("d");
  await x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[1].source).toMatchObject({ action: "checkout", refName: "noah/zen-124-free" });
  expect(x.createdWorkspaces[1].source.branchName).toBeUndefined();
  // One another worktree has checked out falls back to the generated name.
  branch = "noah/zen-125-taken";
  git(x.a, "worktree", "add", "-q", "-b", branch, join(x.root, "taken"));
  await x.card("e", { ownsWorkspace: true });
  await x.linear("e");
  await x.starter.start(x.caller, { taskId: "e", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[2].source).toMatchObject({ action: "branch-off" });
  expect(x.createdWorkspaces[2].source.branchName).toMatch(/^kanban\/card-e-[0-9a-f]{6}$/);
});

test("a failed Linear fetch or an invalid branch name falls back to the generated name", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  x.starter.connectors = {
    resolve: async () => {
      throw new ExternalError("EXTERNAL_UNAVAILABLE", "Linear is busy.");
    },
    cached: async () => undefined,
  };
  await x.card("c", { ownsWorkspace: true });
  await x.linear("c");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source.branchName).toMatch(/^kanban\/card-c-[0-9a-f]{6}$/);
  expect(logged).toHaveBeenCalledWith("Flowly Linear branch name not read:", "c", "Linear is busy.");
  for (const [id, name] of [["d", "bad..name"], ["e", ""], ["f", "-leading"]] as const) {
    x.starter.connectors = { resolve: async () => ({}) as never, cached: async () => ({ branchName: name }) as never };
    await x.card(id, { ownsWorkspace: true });
    await x.linear(id);
    await x.starter.start(x.caller, { taskId: id, idempotencyKey: "go" }, x.paseo);
    expect(x.createdWorkspaces.at(-1)!.source.branchName, name).toMatch(new RegExp(`^kanban/card-${id}-[0-9a-f]{6}$`));
  }
});

test("a project root that is not a Git repository on a named branch needs a worktree", async () => {
  const x = await setup();
  await rm(join(x.a, ".git"), { recursive: true, force: true });
  await writeFile(join(x.a, "file.txt"), "x");
  await x.card("c", { ownsWorkspace: true });
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("NEEDS_WORKTREE");
  expect(x.createdWorkspaces).toEqual([]);
});

test("a session started in the directory workspace while the worktree is made keeps the card where it is", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  // The user pressed Start session in the drawer meanwhile.
  x.hooks.onCreate = () => x.session("drawer", "ws-c");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("CARD_HAS_SESSION");
  // The unused worktree is archived; the card and its directory workspace are untouched.
  expect(x.archived).toEqual(["created-1"]);
  expect((await x.store.read()).tasks.find((t) => t.id === "c")).toMatchObject({ workspaceId: "ws-c", revision: 1 });
  expect(x.createdSessions).toEqual([]);
  expect(logged).toHaveBeenCalledWith("Flowly start_card worktree not used:", expect.stringContaining("created-1"), expect.any(String));
});

test("a lost worktree response converges on retry, also after a plugin reload", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  x.hooks.lostCreates = 1;
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("START_FAILED");
  expect((await x.store.read()).tasks.find((t) => t.id === "c")!.workspaceId).toBe("ws-c");
  expect(logged).toHaveBeenCalledWith("Flowly start_card worktree not created:", expect.stringContaining("c"), "socket closed");
  // The plugin reloads and the card is renamed: the retry still sends the identical request.
  await x.store.mutate((board) => {
    board.tasks.find((t) => t.id === "c")!.title = "Renamed";
  });
  const started = await x.starterFor().start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(started).toMatchObject({ workspaceId: "created-1", replayed: false });
  expect(x.createdWorkspaces).toHaveLength(1);
  expect(x.createdSessions).toHaveLength(1);
  expect((await x.store.read()).tasks.find((t) => t.id === "c")!.workspaceId).toBe("created-1");
});

test("a card changed while its worktree was made is not moved", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  x.hooks.onCreate = () =>
    x.store.mutate((board) => {
      board.tasks.find((t) => t.id === "c")!.status = "done";
    });
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("START_FAILED");
  expect((await x.store.read()).tasks.find((t) => t.id === "c")!.workspaceId).toBe("ws-c");
  // The unused worktree is archived, as when a session started meanwhile.
  expect(x.archived).toEqual(["created-1"]);
  expect(x.createdSessions).toEqual([]);
  expect(logged).toHaveBeenCalledWith("Flowly start_card card not moved:", expect.stringContaining("created-1"), expect.any(String));
  // Reopened, a retry with the same key gets that archived worktree back from Paseo and is refused.
  x.hooks.onCreate = undefined;
  await x.store.mutate((board) => {
    board.tasks.find((t) => t.id === "c")!.status = "todo";
  });
  const retried = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo).catch((e: unknown) => toolFailure(e));
  expect(retried).toMatchObject({ code: "START_FAILED", message: expect.stringContaining("new idempotencyKey") });
  expect((await x.store.read()).tasks.find((t) => t.id === "c")!.workspaceId).toBe("ws-c");
  expect(x.createdSessions).toEqual([]);
  // A new key makes a new worktree.
  expect(await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "again" }, x.paseo)).toMatchObject({ workspaceId: "created-2" });
});

test("a worktree another card got meanwhile is refused and not archived", async () => {
  const x = await setup();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  await x.card("other", {}, "worktree");
  x.hooks.onCreate = () =>
    x.store.mutate((board) => {
      board.tasks.find((t) => t.id === "other")!.workspaceId = "created-1";
    });
  const refused = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo).catch((e: unknown) => toolFailure(e));
  expect(refused).toMatchObject({ code: "START_FAILED", message: expect.stringContaining("another card") });
  expect((await x.store.read()).tasks.find((t) => t.id === "c")!.workspaceId).toBe("ws-c");
  expect(x.archived).toEqual([]);
});

test("a refused start makes no branch and keeps no worktree request", async () => {
  const x = await setup();
  const starts = async () => (await readdir(join(x.secrets.directory, "starts")).catch(() => [])).length;
  const remote = join(x.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(x.a, "remote", "add", "origin", remote);
  git(x.a, "push", "-q", "origin", "main");
  git(x.a, "branch", "noah/zen-126-remote");
  git(x.a, "push", "-q", "origin", "noah/zen-126-remote");
  git(x.a, "branch", "-q", "-D", "noah/zen-126-remote");
  x.starter.connectors = { resolve: async () => ({}) as never, cached: async () => ({ branchName: "noah/zen-126-remote" }) as never };
  await x.card("c", { ownsWorkspace: true });
  await x.linear("c");
  x.starter.modelDefault = async () => null;
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("MODEL_UNAVAILABLE");
  expect(git(x.a, "branch", "--list", "noah/zen-126-remote").trim()).toBe("");
  expect(await starts()).toBe(0);
  x.starter.modelDefault = async () => ({ provider: "claude", model: "claude-sonnet-5-5" });
  for (let i = 0; i < agentCardLimits.perHour; i++) await x.cards.create(x.caller, { title: `Card ${i}`, idempotencyKey: `k${i}` });
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("CARD_LIMIT");
  expect(git(x.a, "branch", "--list", "noah/zen-126-remote").trim()).toBe("");
  expect(await starts()).toBe(0);
  expect(x.createdWorkspaces.filter((w) => w.source.kind === "worktree")).toEqual([]);
});

test("an unreadable kept worktree request refuses the start and is kept", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  x.hooks.lostCreates = 1;
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("START_FAILED");
  const [kept] = await readdir(join(x.secrets.directory, "starts"));
  const file = join(x.secrets.directory, "starts", kept);
  await writeFile(file, "{");
  const refused = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo).catch((e: unknown) => toolFailure(e));
  expect(refused).toMatchObject({ code: "START_FAILED", message: expect.stringContaining("new idempotencyKey") });
  expect(await readFile(file, "utf8")).toBe("{");
  expect(x.createdWorkspaces).toHaveLength(1);
  expect(logged).toHaveBeenCalledWith("Flowly start_card kept worktree request unreadable:", expect.any(String), expect.any(String));
});

test("a start waiting in one project does not hold up a start in another", async () => {
  const x = await setup();
  const at = new Date().toISOString();
  await x.store.mutate((board) => {
    board.projects.push({ id: "q", paseoProjectId: "native-q", title: "Other", description: "", primaryPath: x.b, repos: [x.b], revision: 1, createdAt: at, updatedAt: at, archivedAt: null });
  });
  await x.card("c", { ownsWorkspace: true });
  await x.card("d", {}, "worktree");
  await x.card("e", { projectId: "q", sourcePath: x.b, repoPaths: [x.b] }, "worktree");
  let open: (value?: unknown) => void = () => undefined;
  const gate = new Promise((resolve) => (open = resolve));
  let inside: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => (inside = resolve));
  // The first start stops inside Paseo's worktree create until the gate opens.
  x.hooks.onCreate = () => {
    inside();
    return gate;
  };
  const blocked = x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  await reached;
  let sameSettled = false;
  const same = x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo).finally(() => (sameSettled = true));
  // Another project's start finishes while the gate is still closed (were it queued behind the first, this would never resolve).
  const other = await x.starter.start({ ...x.caller, projectId: "q" }, { taskId: "e", idempotencyKey: "go" }, x.paseo);
  expect(other).toMatchObject({ workspaceId: "ws-e" });
  // The same project's start has not run: no session in its workspace, and it has not settled.
  expect(sameSettled).toBe(false);
  expect(x.createdSessions.map((s) => s.workspaceId)).toEqual(["ws-e"]);
  open();
  expect(await blocked).toMatchObject({ workspaceId: "created-1" });
  expect(await same).toMatchObject({ workspaceId: "ws-d" });
  expect(x.createdSessions.map((s) => s.workspaceId)).toEqual(["ws-e", "created-1", "ws-d"]);
});

test("the directory workspace is kept when another card refers to it or Paseo does not archive it", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  await x.card("old", { archivedAt: new Date().toISOString(), previousWorkspaces: [{ id: "ws-c", kind: "directory", directory: x.a, switchedAt: new Date().toISOString() }] }, "worktree");
  const shared = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.archived).toEqual([]);
  expect(shared.warnings).toEqual([expect.stringContaining("another card")]);
  await x.card("d", { ownsWorkspace: true });
  x.hooks.archiveFails = true;
  const failed = await x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo);
  expect(failed.workspaceId).toBe("created-2");
  expect(failed.warnings).toEqual([expect.stringContaining("archive refused")]);
  expect(logged).toHaveBeenCalledWith("Flowly start_card directory workspace not archived:", expect.stringContaining("ws-d"), "archive refused");
});

test("two starts of one card at once make one worktree and one session", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  const [a, b] = await Promise.allSettled([
    x.starter.start(x.caller, { taskId: "c", idempotencyKey: "a" }, x.paseo),
    x.starter.start(x.caller, { taskId: "c", idempotencyKey: "b" }, x.paseo),
  ]);
  expect(a.status).toBe("fulfilled");
  expect(b.status === "rejected" && toolFailure(b.reason).code).toBe("CARD_HAS_SESSION");
  // The same key twice at once: one start, the other a replay of it.
  await x.card("d", { ownsWorkspace: true });
  const [c, d] = await Promise.all([
    x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo),
    x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo),
  ]);
  expect(d).toEqual({ ...c, replayed: true });
  expect(x.createdWorkspaces).toHaveLength(2);
  expect(x.createdSessions).toHaveLength(2);
});

test("concurrent creates and starts cannot pass the hourly limit together, and a failed start gives its slot back", async () => {
  const x = await setup();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (let i = 1; i < agentCardLimits.perHour; i++) await x.cards.create(x.caller, { title: `Card ${i}`, idempotencyKey: `k${i}` });
  // A start that fails after its slot was taken returns it.
  await x.card("c", { ownsWorkspace: true });
  x.hooks.lostCreates = 1;
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("START_FAILED");
  await x.card("d", {}, "worktree");
  const results = await Promise.allSettled([
    x.cards.create(x.caller, { title: "Last", idempotencyKey: "last" }),
    x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo),
    x.cards.create(x.caller, { title: "Later", idempotencyKey: "later" }),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected").map((r) => toolFailure((r as PromiseRejectedResult).reason).code)).toEqual(["CARD_LIMIT", "CARD_LIMIT"]);
});

test("a Linear branch that exists only on the remote is checked out as a tracking branch", async () => {
  const x = await setup();
  const remote = join(x.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(x.a, "remote", "add", "origin", remote);
  git(x.a, "push", "-q", "origin", "main");
  git(x.a, "branch", "noah/zen-126-remote");
  git(x.a, "push", "-q", "origin", "noah/zen-126-remote");
  git(x.a, "branch", "-q", "-D", "noah/zen-126-remote");
  x.starter.connectors = { resolve: async () => ({}) as never, cached: async () => ({ branchName: "noah/zen-126-remote" }) as never };
  await x.card("c", { ownsWorkspace: true });
  await x.linear("c");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toMatchObject({ action: "checkout", refName: "noah/zen-126-remote" });
  expect(git(x.a, "rev-parse", "--abbrev-ref", "noah/zen-126-remote@{upstream}").trim()).toBe("origin/noah/zen-126-remote");
});

test("the user's Start again takes the same path without the agent switch or limit, and is recorded as the user's", async () => {
  const x = await setup();
  const user = { agentId: "user", projectId: x.caller.projectId, human: true as const };
  await x.card("c", { ownsWorkspace: true });
  x.turn(false);
  for (let i = 0; i < agentCardLimits.perHour; i++) x.cards.reserve("user");
  const started = await x.starter.start(user, { taskId: "c", idempotencyKey: "again-1" }, x.paseo);
  expect(started).toMatchObject({ taskId: "c", workspaceId: "created-1", replayed: false });
  expect(x.createdSessions[0].labels).toEqual({ "flowly-task": "c", "flowly-started-by": "user" });
  const moved = (await x.store.read()).events.filter((e) => e.taskId === "c" && e.action === "workspace_switched").at(-1);
  expect(moved).toMatchObject({ action: "workspace_switched", actor: "human" });
  expect(moved?.agentId).toBeUndefined();
  // The same refusals as an agent's start: a live session is not started twice.
  expect(await x.failure(x.starter.start(user, { taskId: "c", idempotencyKey: "again-2" }, x.paseo))).toBe("CARD_HAS_SESSION");
});

test("the user's Start again on a used directory card is told to switch to a worktree, in words for the user", async () => {
  const x = await setup();
  const user = { agentId: "user", projectId: x.caller.projectId, human: true as const };
  await x.card("used", { ownsWorkspace: true });
  x.session("gone", "ws-used", new Date().toISOString());
  const failed = await x.starter.start(user, { taskId: "used", idempotencyKey: "again" }, x.paseo).catch((e: unknown) => e);
  expect(toolFailure(failed).code).toBe("NEEDS_WORKTREE");
  expect(toolFailure(failed).message).not.toMatch(/ask the user/i);
  expect(toolFailure(failed).message).toMatch(/Switch to worktree/);
  // Over RPC only the message travels: the code goes with it, for the client to show its own text.
  expect((codedError(failed) as Error).message).toMatch(/^NEEDS_WORKTREE: /);
  expect(codedError(new Error("plain"))).toEqual(new Error("plain"));
});

test("the drawer's Start moves an owned, never-used directory card to a new worktree before the session is prepared (D1)", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  const prepared = await x.starter.prepareStart("c", "session-1", x.paseo);
  // The session is prepared for, and is to be created in, the new worktree; the directory workspace is archived.
  expect(prepared).toMatchObject({ workspaceId: "created-1", agentId: expect.any(String), instructions: "INSTRUCTIONS c" });
  expect(x.createdWorkspaces).toHaveLength(1);
  expect(x.createdWorkspaces[0].source).toMatchObject({ kind: "worktree", cwd: x.a, action: "branch-off", refName: "refs/heads/main" });
  expect(x.archived).toEqual(["ws-c"]);
  const task = (await x.store.read()).tasks.find((t) => t.id === "c")!;
  expect(task).toMatchObject({ workspaceId: "created-1", ownsWorkspace: true, baseRef: "refs/heads/main" });
  expect(task.previousWorkspaces).toEqual([expect.objectContaining({ id: "ws-c", kind: "directory" })]);
  const moved = (await x.store.read()).events.filter((e) => e.taskId === "c" && e.action === "workspace_switched").at(-1);
  expect(moved).toMatchObject({ actor: "human", note: `directory → worktree ${x.createdWorkspaces[0].source.branchName}` });
  // The client creates the session; the move itself starts none.
  expect(x.createdSessions).toEqual([]);
  // The client retries the same operation after a lost response: the same worktree and the same prepared session.
  const again = await x.starter.prepareStart("c", "session-1", x.paseo);
  expect(again).toMatchObject({ workspaceId: "created-1", agentId: prepared.agentId });
  expect(x.createdWorkspaces).toHaveLength(1);
});

test("the drawer's Start keeps a linked, used, switched, not-owned or worktree card where it is, without an error", async () => {
  const x = await setup();
  await x.card("old"); // not created by Flowly for the card
  await x.card("used", { ownsWorkspace: true });
  x.session("gone", "ws-used", new Date().toISOString());
  await x.card("live", { ownsWorkspace: true });
  x.session("running", "ws-live");
  await x.card("switched", { ownsWorkspace: true, previousWorkspaces: [{ id: "w0", kind: "worktree", directory: "/x", switchedAt: new Date().toISOString() }] });
  await x.card("tree", { ownsWorkspace: true }, "worktree");
  for (const taskId of ["old", "used", "live", "switched", "tree"])
    expect((await x.starter.prepareStart(taskId, `session-${taskId}`, x.paseo)).workspaceId, taskId).toBe(`ws-${taskId}`);
  await x.store.mutate((board) => {
    board.projects[0].links = [{ name: "a", target: x.a }];
  });
  await x.card("linked", { ownsWorkspace: true });
  expect((await x.starter.prepareStart("linked", "session-linked", x.paseo)).workspaceId).toBe("ws-linked");
  expect(x.createdWorkspaces).toEqual([]);
  expect(x.archived).toEqual([]);
  expect((await x.store.read()).events.filter((e) => e.action === "workspace_switched")).toEqual([]);
});

test("the drawer's Start shows a failed worktree create as an error, prepares no session and never falls back to the directory", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  x.hooks.lostCreates = 1;
  const failed = await x.starter.prepareStart("c", "session-1", x.paseo).catch((e: unknown) => e);
  expect(toolFailure(failed).code).toBe("START_FAILED");
  expect(logged).toHaveBeenCalledWith("Flowly start_card worktree not created:", expect.stringContaining("c"), "socket closed");
  // Nothing was prepared, so the client has no session id to create.
  expect(await x.secrets.preparedFor("session-1")).toBeNull();
  expect((await x.store.read()).tasks.find((t) => t.id === "c")!.workspaceId).toBe("ws-c");
  expect(x.archived).toEqual([]);
  // A project root that cannot make a worktree is refused too, not started in the directory.
  await x.store.updateProject({ id: "p", revision: 1, baseRef: "origin/missing" });
  await x.card("d", { ownsWorkspace: true });
  expect(toolFailure(await x.starter.prepareStart("d", "session-d", x.paseo).catch((e: unknown) => e)).code).toBe("NEEDS_WORKTREE");
  expect((await x.store.read()).tasks.find((t) => t.id === "d")!.workspaceId).toBe("ws-d");
});

test("the user's Start on a root that cannot make a worktree is refused for the user, with no workspace or session created (ruling 2026-12-01)", async () => {
  const x = await setup();
  await x.store.updateProject({ id: "p", revision: 1, baseRef: "origin/missing" });
  await x.card("d", { ownsWorkspace: true });
  const failed = await x.starter.prepareStart("d", "session-d", x.paseo).catch((e: unknown) => e);
  expect(toolFailure(failed).code).toBe("NEEDS_WORKTREE");
  expect(toolFailure(failed).message).toMatch(/^Flowly cannot make a worktree for this project: /);
  expect(await x.secrets.preparedFor("session-d")).toBeNull();
  expect(x.createdSessions).toEqual([]);
  expect(x.archived).toEqual([]);
  expect((await x.store.read()).tasks.find((t) => t.id === "d")!.workspaceId).toBe("ws-d");
});

test("the drawer's Start fails when the card's workspace cannot be read or is gone, and prepares nothing", async () => {
  const x = await setup();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  const ref = x.paseo.workspaces.ref.bind(x.paseo.workspaces);
  (x.paseo.workspaces as { ref: typeof ref }).ref = (id: string) =>
    id === "ws-c"
      ? ({
          ...ref(id),
          refresh: async () => {
            throw new Error("socket closed");
          },
        } as ReturnType<typeof ref>)
      : ref(id);
  // A transport error is never read as "no workspace": the start would otherwise land on the main checkout.
  expect(toolFailure(await x.starter.prepareStart("c", "session-c", x.paseo).catch((e: unknown) => e)).code).toBe("START_FAILED");
  expect(logged).toHaveBeenCalledWith("Flowly start session workspace not read:", expect.stringContaining("c"), "socket closed");
  expect(await x.secrets.preparedFor("session-c")).toBeNull();
  (x.paseo.workspaces as { ref: typeof ref }).ref = ref;
  // Gone or being archived: as start_card refuses it.
  await x.card("d", { ownsWorkspace: true });
  x.workspaces.delete("ws-d");
  expect(toolFailure(await x.starter.prepareStart("d", "session-d", x.paseo).catch((e: unknown) => e)).code).toBe("RESOURCE_UNAVAILABLE");
  await x.card("e", { ownsWorkspace: true });
  x.workspaces.get("ws-e")!.archivingAt = new Date().toISOString();
  expect(toolFailure(await x.starter.prepareStart("e", "session-e", x.paseo).catch((e: unknown) => e)).code).toBe("RESOURCE_UNAVAILABLE");
  expect(await x.secrets.preparedFor("session-d")).toBeNull();
  expect(await x.secrets.preparedFor("session-e")).toBeNull();
  expect(x.createdWorkspaces).toEqual([]);
});

test("the drawer's Start words its move errors for the user, and asks for a new attempt only when the same one cannot succeed", async () => {
  const x = await setup();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.card("c", { ownsWorkspace: true });
  // A lost create: the same attempt converges, so the user just tries again.
  x.hooks.lostCreates = 1;
  const lost = toolFailure(await x.starter.prepareStart("c", "session-1", x.paseo).catch((e: unknown) => e));
  expect(lost).toMatchObject({ code: "START_FAILED", message: expect.stringContaining("Try again") });
  expect(lost.message).not.toMatch(/idempotencyKey/);
  expect(await x.starter.prepareStart("c", "session-1", x.paseo)).toMatchObject({ workspaceId: "created-1" });
  // The card changed while its worktree was made: that worktree is archived, so the same attempt can never succeed.
  await x.card("d", { ownsWorkspace: true });
  x.hooks.onCreate = () =>
    x.store.mutate((board) => {
      board.tasks.find((t) => t.id === "d")!.title = "Renamed";
      board.tasks.find((t) => t.id === "d")!.workspaceId = "ws-other";
    });
  const changed = toolFailure(await x.starter.prepareStart("d", "session-2", x.paseo).catch((e: unknown) => e));
  expect(changed.code).toBe("NEW_ATTEMPT_NEEDED");
  expect(changed.message).not.toMatch(/idempotencyKey/);
  x.hooks.onCreate = undefined;
  await x.store.mutate((board) => {
    board.tasks.find((t) => t.id === "d")!.workspaceId = "ws-d";
  });
  // The same attempt gets the archived worktree back from Paseo: a new attempt is needed again, in words for the user.
  const same = toolFailure(await x.starter.prepareStart("d", "session-2", x.paseo).catch((e: unknown) => e));
  expect(same.code).toBe("NEW_ATTEMPT_NEEDED");
  expect(same.message).not.toMatch(/idempotencyKey/);
  // A new attempt (the client's new operation id) moves the card.
  expect(await x.starter.prepareStart("d", "session-3", x.paseo)).toMatchObject({ workspaceId: "created-3" });
  // flowly_start_card keeps its agent wording and code.
  await x.card("e", { ownsWorkspace: true });
  x.hooks.lostCreates = 1;
  expect(toolFailure(await x.starter.start(x.caller, { taskId: "e", idempotencyKey: "go" }, x.paseo).catch((e: unknown) => e))).toMatchObject({
    code: "START_FAILED",
    message: expect.stringContaining("Retry with the same idempotencyKey"),
  });
});

test("the user's Start again counts a closed session as the card's, as a running or idle one; an archived one does not (ruling, Noah 2026-11-09)", async () => {
  const x = await setup();
  const user = { agentId: "user", projectId: x.caller.projectId, human: true as const };
  await x.card("c", {}, "worktree");
  x.turn(false);
  const first = await x.starter.start(user, { taskId: "c", idempotencyKey: "again-1" }, x.paseo);
  // Closed is a stopped process that a message resumes: send it instead, for the user as for an agent.
  x.agents.get(first.agentId)!.status = "closed";
  expect(await x.failure(x.starter.start(user, { taskId: "c", idempotencyKey: "again-2" }, x.paseo))).toBe("CARD_HAS_SESSION");
  x.turn(true);
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "agent-1" }, x.paseo))).toBe("CARD_HAS_SESSION");
  x.agents.get(first.agentId)!.status = "idle";
  x.turn(false);
  expect(await x.failure(x.starter.start(user, { taskId: "c", idempotencyKey: "again-3" }, x.paseo))).toBe("CARD_HAS_SESSION");
  // Archived (its asks ended with it): a new session starts next to it, and nothing is archived.
  x.agents.get(first.agentId)!.archivedAt = "2026-11-09T00:00:00.000Z";
  const second = await x.starter.start(user, { taskId: "c", idempotencyKey: "again-4" }, x.paseo);
  expect(second).toMatchObject({ taskId: "c", workspaceId: "ws-c", replayed: false });
  expect(second.agentId).not.toBe(first.agentId);
  expect(x.createdSessions.map((s) => s.workspaceId)).toEqual(["ws-c", "ws-c"]);
  expect(x.archived).toEqual([]);
});

test("a group's default model is used when the project has none, and the project's still wins (board groups spec §5)", async () => {
  const x = await setup();
  await x.store.mutate((board) => {
    delete board.projects[0].agentModel;
    board.groups = [{ id: "g", name: "G", position: 0, revision: 1, createdAt: "2026-11-10T00:00:00.000Z", updatedAt: "2026-11-10T00:00:00.000Z", isDefault: true, defaults: { agentModel: { provider: "codex", model: "gpt-6", mode: "full-access" } } }];
    board.projects[0].groupId = "g";
  });
  await x.card("g1", { ownsWorkspace: true }, "worktree");
  await x.starter.start(x.caller, { taskId: "g1", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].config).toMatchObject({ provider: "codex/gpt-6", modeId: "full-access" });
  await x.store.mutate((board) => {
    board.projects[0].agentModel = { provider: "claude", model: "claude-opus-5-5", mode: "plan" };
  });
  await x.card("g2", { ownsWorkspace: true }, "worktree");
  await x.starter.start(x.caller, { taskId: "g2", idempotencyKey: "go2" }, x.paseo);
  expect(x.createdSessions[1].config).toMatchObject({ provider: "claude/claude-opus-5-5", modeId: "plan" });
});

test("a card with an approved plan starts out of plan mode and its default prompt carries the plan (CARD-PLAN-SPEC §6.1)", async () => {
  const x = await setup();
  x.starter.modelDefault = async () => ({ provider: "claude", model: "claude-sonnet-5-5", mode: "plan" });
  const at = new Date().toISOString();
  const plan = (taskId: string, approvedAt: string | null) =>
    x.store.mutate((board) => {
      board.artifacts.push({
        id: `plan-${taskId}`,
        taskId,
        projectId: "p",
        role: "input",
        kind: "file",
        target: "./plans/ship.md",
        title: "Ship plan",
        note: "",
        createdBy: "human",
        createdAt: at,
        updatedAt: at,
        plan: { approvedAt, ...(approvedAt ? { approvedBy: { kind: "human" as const } } : {}), source: "manual", setAt: at },
      });
    });
  await x.card("c", {}, "worktree");
  await plan("c", at);
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].config.modeId).toBe("auto");
  expect(x.createdSessions[0].prompt).toBe(`Card c\n\nDo c.\n\nApproved plan: ${join(x.a, "plans/ship.md")}. Execute this plan; do not plan again.`);
  // A draft plan: the resolved plan mode stands and the prompt has no plan line.
  await x.card("d", {}, "worktree");
  await plan("d", null);
  await x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[1]).toMatchObject({ prompt: "Card d\n\nDo d.", config: { modeId: "plan" } });
  // An explicit mode wins, also plan mode on an approved card; a given prompt is sent as is.
  await x.card("e", {}, "worktree");
  await plan("e", at);
  await x.starter.start(x.caller, { taskId: "e", mode: "plan", prompt: "Plan again.", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[2]).toMatchObject({ prompt: "Plan again.", config: { modeId: "plan" } });
});

test("an explicit mode is checked against the provider's modes for the card's directory", async () => {
  const x = await setup();
  const asked: { provider: string; cwd?: string }[] = [];
  let listing: () => Promise<unknown> = async () => ({ modes: [{ id: "auto" }, { id: "plan" }, { id: "acceptEdits" }] });
  Object.assign(x.paseo as unknown as Record<string, unknown>, {
    providers: {
      listModes: async (provider: string, options?: { cwd?: string }) => {
        asked.push({ provider, cwd: options?.cwd });
        return listing();
      },
    },
  });
  await x.card("c", {}, "worktree");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", mode: "yolo", idempotencyKey: "go" }, x.paseo))).toBe("MODE_UNAVAILABLE");
  await expect(x.starter.start(x.caller, { taskId: "c", mode: "yolo", idempotencyKey: "go2" }, x.paseo)).rejects.toThrow("auto, plan, acceptEdits");
  expect(asked[0]).toEqual({ provider: "claude", cwd: x.a });
  expect(x.createdSessions).toEqual([]);
  await x.starter.start(x.caller, { taskId: "c", mode: "acceptEdits", idempotencyKey: "go3" }, x.paseo);
  expect(x.createdSessions[0].config.modeId).toBe("acceptEdits");
  // When the list can't be read, the mode is passed as given.
  listing = async () => {
    throw new Error("provider offline");
  };
  await x.card("d", {}, "worktree");
  await x.starter.start(x.caller, { taskId: "d", mode: "custom-mode", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[1].config.modeId).toBe("custom-mode");
});

test("a directory card's plan in the project folder still opens after the start moves the card to a worktree", async () => {
  const x = await setup();
  const { ArtifactService } = await import("./artifacts");
  await writeFile(join(x.a, "plan.md"), "# Plan\n");
  await x.card("c", { ownsWorkspace: true });
  await x.cards.setPlan(x.caller, { taskId: "c", target: "plan.md", approved: true });
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(started.workspaceId).not.toBe("ws-c");
  const plan = (await x.store.read()).artifacts.find((a) => a.taskId === "c" && a.plan)!;
  expect(plan.target).toBe(join(x.a, "plan.md"));
  expect((await new ArtifactService(x.store).status({ taskId: "c" }, x.paseo)).missing).toEqual([]);
  expect(x.createdSessions[0].prompt).toContain(`Approved plan: ${join(x.a, "plan.md")}.`);
});

// A started card leaves Backlog/Todo for the project's active-work lane (DISPATCHER-SPEC §4.1, START-CARD-SPEC §7).
const statusOf = async (x: Awaited<ReturnType<typeof setup>>, id: string) => (await x.store.read()).tasks.find((t) => t.id === id)!.status;

test.each(["backlog", "todo"] as const)("start_card moves a card in %s to Development", async (from) => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true, status: from }, "worktree");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(await statusOf(x, "c")).toBe("development");
  const board = await x.store.read();
  const moved = board.events.filter((e) => e.taskId === "c" && e.action === "status_changed");
  expect(moved).toMatchObject([{ actor: "system", from, to: "development" }]);
  expect(board.tasks.find((t) => t.id === "c")!.revision).toBe(2);
});

test.each(["development", "test", "in_review", "blocked"] as const)("start_card leaves a card in %s where it is", async (from) => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true, status: from }, "worktree");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(await statusOf(x, "c")).toBe(from);
  const board = await x.store.read();
  expect(board.events.filter((e) => e.taskId === "c" && e.action === "status_changed")).toEqual([]);
  expect(board.tasks.find((t) => t.id === "c")!.revision).toBe(1);
});

test("start_card picks the lane by role when Backlog or Development is removed", async () => {
  const x = await setup();
  await x.store.mutate((board) => {
    const p = board.projects.find((q) => q.id === "p")!;
    p.lanes = ["backlog", "todo", "design", "development", "test", "in_review", "committed", "integrated", "blocked", "done", "cancelled"].map((status) => ({
      status,
      enabled: status !== "backlog" && status !== "development",
    })) as typeof p.lanes;
  });
  await x.card("c", { ownsWorkspace: true, status: "todo" }, "worktree");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  // No Development lane: the first enabled work lane after Backlog/Todo.
  expect(await statusOf(x, "c")).toBe("design");
});

test("start_card leaves a Backlog card in Backlog when the session fails to start", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true, status: "backlog" }, "worktree");
  vi.spyOn(x.paseo.workspaces, "ref").mockImplementation(((id: string) => ({ refresh: async () => x.workspaces.get(id) ?? null, agents: { create: async () => { throw new Error("boom"); } } })) as never);
  await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo));
  expect(await statusOf(x, "c")).toBe("backlog");
});

/** A Linear connection that knows ZEN-9132 and gives it a branch name. */
const linearConnection = (branch: string) => ({
  recognizeLinear: async () => ({
    external: { connectionId: "lin", provider: "linear" as const, itemType: "issue" as const, key: "ZEN-9132", remoteId: "uuid" },
    url: "https://linear.app/acme/issue/ZEN-9132",
    title: "ZEN-9132 Link cards",
  }),
  resolve: async () => ({}) as never,
  cached: async () => ({ summary: "Link cards", status: "Todo", branchName: branch }) as never,
});

test("a card created with linear gets the Linear branch name when it starts (LINEAR-LINK-SPEC §5)", async () => {
  const x = await setup();
  const connection = linearConnection("noah/zen-9132-link-cards");
  x.cards.connectors = connection;
  x.starter.connectors = connection;
  const made = await x.cards.create(x.caller, { title: "Linked card", idempotencyKey: "linked", linear: "ZEN-9132" });
  await x.starter.start(x.caller, { taskId: made.card.taskId, idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces.at(-1)!.source).toMatchObject({ action: "branch-off", branchName: "noah/zen-9132-link-cards" });
});

test("linking after the card started does not rename its branch; it only applies to a worktree made later", async () => {
  const x = await setup();
  const connection = linearConnection("noah/zen-9132-link-cards");
  x.cards.connectors = connection;
  x.starter.connectors = connection;
  const made = await x.cards.create(x.caller, { title: "Late link", idempotencyKey: "late" });
  await x.starter.start(x.caller, { taskId: made.card.taskId, idempotencyKey: "go" }, x.paseo);
  const started = x.createdWorkspaces.length;
  const before = (await x.store.read()).tasks.find((t) => t.id === made.card.taskId)!.workspaceId;
  expect(x.createdWorkspaces.at(-1)!.source.branchName).toMatch(/^kanban\/late-link-[0-9a-f]{6}$/);
  await x.cards.setLinear(x.caller, { taskId: made.card.taskId, issue: "ZEN-9132" });
  // No workspace was made or moved, and a second start still finds the session.
  expect(x.createdWorkspaces).toHaveLength(started);
  expect((await x.store.read()).tasks.find((t) => t.id === made.card.taskId)!.workspaceId).toBe(before);
  expect(await x.failure(x.starter.start(x.caller, { taskId: made.card.taskId, idempotencyKey: "again" }, x.paseo))).toBe("CARD_HAS_SESSION");
  expect((await x.cards.get(x.caller, { taskId: made.card.taskId })).card.linear).toMatchObject({ key: "ZEN-9132" });
});

/** Where a follow-up branches from (START-CARD-SPEC §11). */
async function followUps() {
  const x = await setup();
  const commit = (dir: string, m: string) => git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", m);
  /** A parent card working in a real worktree of the project on `branch`, `commits` commits ahead of main. */
  const parent = async (id: string, branch: string, commits: number, fields: Partial<Task> = {}) => {
    const dir = join(x.root, `wt-${id}`);
    git(x.a, "worktree", "add", "-q", "-b", branch, dir);
    for (let i = 0; i < commits; i++) commit(dir, `${id} ${i}`);
    await x.card(id, { status: "development", ...fields }, "worktree");
    x.workspaces.get(`ws-${id}`)!.workspaceDirectory = dir;
    return { dir, tip: git(dir, "rev-parse", "HEAD").trim() };
  };
  /** `child` follows up `of` (a derived link from the child, CARD-LINKS-SPEC §2). */
  const follow = (child: string, of: string) =>
    x.store.mutate((board) => {
      board.links.push({ id: `l-${child}-${of}`, projectId: "p", kind: "derived", from: child, to: of, createdBy: "human", createdAt: new Date().toISOString() });
    });
  const setting = async (followUpBase: "parent" | "base" | "ask") =>
    x.store.updateProject({ id: "p", revision: (await x.store.read()).projects[0].revision, followUpBase });
  const read = async (id: string) => (await x.store.read()).tasks.find((t) => t.id === id)!;
  // Paseo's branch-off makes a real worktree, so the recorded commit is the worktree's own HEAD (§11.4).
  x.hooks.materialize = (source, directory) => {
    if (source.action === "branch-off") git(x.a, "worktree", "add", "-q", "-b", source.branchName!, directory, source.refName!);
  };
  return { ...x, commit, parent, follow, setting, read };
}

test("a follow-up whose parent is ahead branches from the parent's branch, keeps the project base and gets a blocks link (§11.3, §11.4)", async () => {
  const x = await followUps();
  const { tip } = await x.parent("par", "feature/par", 2);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "par");
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toMatchObject({ action: "branch-off", refName: "refs/heads/feature/par" });
  expect(started.base).toEqual({ ref: "refs/heads/feature/par", from: "parent", parentTaskId: "par", ahead: 2 });
  expect(started.warnings).toBeUndefined();
  const task = await x.read("c");
  // Where the card lands, not where it branched (§11.4).
  expect(task.baseRef).toBe("refs/heads/main");
  expect(task.branchedFrom).toEqual({ taskId: "par", branch: "feature/par", commit: tip, ahead: 2 });
  expect((await x.store.read()).links.filter((l) => l.kind === "blocks")).toEqual([expect.objectContaining({ from: "par", to: "c", createdBy: "system" })]);
  const line = `This card branched from feature/par (card "Card par"), which has 2 commits not in main. Before shipping, rebase onto main once the parent has landed: git rebase --onto main ${tip}.`;
  expect(x.createdSessions[0].prompt).toBe(`Card c\n\nDo c.\n\n${line}`);
  // A caller's own prompt gets the line too; an existing blocks link is not doubled.
  await x.card("d", { ownsWorkspace: true });
  await x.follow("d", "par");
  await x.store.mutate((board) => {
    board.links.push({ id: "pre", projectId: "p", kind: "blocks", from: "par", to: "d", createdBy: "human", createdAt: new Date().toISOString() });
  });
  await x.starter.start(x.caller, { taskId: "d", prompt: "Only the tests.", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[1].prompt).toBe(`Only the tests.\n\n${line}`);
  expect((await x.store.read()).links.filter((l) => l.kind === "blocks" && l.to === "d")).toHaveLength(1);
});

test("a parent with nothing ahead, or Done, leaves the follow-up on the project base with nothing recorded", async () => {
  const x = await followUps();
  await x.parent("merged", "merged", 0);
  await x.parent("done", "done-branch", 1, { status: "done" });
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "merged");
  await x.follow("c", "done");
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toMatchObject({ action: "branch-off", refName: "refs/heads/main" });
  expect(started.base).toEqual({ ref: "refs/heads/main", from: "project" });
  const task = await x.read("c");
  expect(task.baseRef).toBe("refs/heads/main");
  expect(task.branchedFrom).toBeUndefined();
  expect((await x.store.read()).links.filter((l) => l.kind === "blocks")).toEqual([]);
  expect(x.createdSessions[0].prompt).toBe("Card c\n\nDo c.");
});

test("the setting decides: ask refuses before anything is made, base warns; the user's own Start again acts as base (§11.3)", async () => {
  const x = await followUps();
  await x.parent("par", "par", 1);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "par");
  await x.setting("ask");
  const refused = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo).catch((e) => toolFailure(e));
  expect(refused).toMatchObject({ code: "BASE_CHOICE_NEEDED" });
  expect((refused as { message: string }).message).toContain('Parent "Card par" (par) has 1 commit not in main. Ask the user where to branch from and pass baseRef ("parent" or a branch).');
  expect(x.createdWorkspaces).toEqual([]);
  expect(x.createdSessions).toEqual([]);
  expect((await x.read("c")).workspaceId).toBe("ws-c");
  // Start again from the dispatcher chat: the user is the one who would be asked.
  const user = { agentId: "user", projectId: "p", human: true as const };
  const again = await x.starter.start(user, { taskId: "c", idempotencyKey: "again" }, x.paseo);
  expect(again.base).toEqual({ ref: "refs/heads/main", from: "project" });
  expect(again.warnings).toEqual(['Parent "Card par" has 1 commit not in main; the card branched from main.']);
  // Setting base: the project base with the same warning.
  await x.setting("base");
  await x.card("d", { ownsWorkspace: true });
  await x.follow("d", "par");
  const based = await x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[1].source).toMatchObject({ refName: "refs/heads/main" });
  expect(based.warnings).toEqual(['Parent "Card par" has 1 commit not in main; the card branched from main.']);
  expect((await x.read("d")).branchedFrom).toBeUndefined();
});

test("an explicit baseRef wins over the setting; parent needs exactly one parent; invalid names are refused (§11.5)", async () => {
  const x = await followUps();
  const { tip } = await x.parent("par", "par", 1);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "par");
  // A plain branch: the request's own base, stored as the card's base too.
  const own = await x.starter.start(x.caller, { taskId: "c", baseRef: "main", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toMatchObject({ refName: "main" });
  expect(own.base).toEqual({ ref: "main", from: "explicit" });
  expect(await x.read("c")).toMatchObject({ baseRef: "main" });
  expect((await x.read("c")).branchedFrom).toBeUndefined();
  // "parent" under setting base: the parent's branch anyway.
  await x.setting("base");
  await x.card("d", { ownsWorkspace: true });
  await x.follow("d", "par");
  const chosen = await x.starter.start(x.caller, { taskId: "d", baseRef: "parent", idempotencyKey: "go" }, x.paseo);
  expect(chosen.base).toEqual({ ref: "refs/heads/par", from: "explicit", parentTaskId: "par", ahead: 1 });
  expect(await x.read("d")).toMatchObject({ baseRef: "refs/heads/main", branchedFrom: { taskId: "par", branch: "par", commit: tip, ahead: 1 } });
  // A branch that names the parent's counts as branched from it.
  await x.card("e", { ownsWorkspace: true });
  await x.follow("e", "par");
  await x.starter.start(x.caller, { taskId: "e", baseRef: "par", idempotencyKey: "go" }, x.paseo);
  expect(await x.read("e")).toMatchObject({ baseRef: "refs/heads/main", branchedFrom: { taskId: "par", branch: "par" } });
  // "parent" without a parent, and a name git would refuse: nothing is made.
  await x.card("f", { ownsWorkspace: true });
  expect(await x.failure(x.starter.start(x.caller, { taskId: "f", baseRef: "parent", idempotencyKey: "go" }, x.paseo))).toBe("BASE_CHOICE_NEEDED");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "f", baseRef: "a..b", idempotencyKey: "go" }, x.paseo))).toBe("BASE_INVALID");
  expect(await x.failure(x.starter.start(x.caller, { taskId: "f", baseRef: "no-such-branch", idempotencyKey: "go" }, x.paseo))).toBe("BASE_INVALID");
  expect(x.createdWorkspaces).toHaveLength(3);
  // A card already in its worktree ignores baseRef with a warning.
  await x.card("g", {}, "worktree");
  const ignored = await x.starter.start(x.caller, { taskId: "g", baseRef: "main", idempotencyKey: "go" }, x.paseo);
  expect(ignored.warnings).toEqual([expect.stringContaining("baseRef was ignored")]);
  expect(ignored.base).toBeUndefined();
});

test("two parents ahead need a choice; a retry with the same key makes the same branch (§11.3)", async () => {
  const x = await followUps();
  await x.parent("one", "one", 1);
  await x.parent("two", "two", 2);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "one");
  await x.follow("c", "two");
  const refused = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo).catch((e) => toolFailure(e));
  expect(refused).toMatchObject({ code: "BASE_CHOICE_NEEDED" });
  expect((refused as { message: string }).message).toMatch(/Card one.*Card two/s);
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", baseRef: "parent", idempotencyKey: "go" }, x.paseo))).toBe("BASE_CHOICE_NEEDED");
  expect(x.createdWorkspaces).toEqual([]);
  // The response of the create is lost; meanwhile the first parent lands and the second moves on.
  x.hooks.lostCreates = 1;
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", baseRef: "two", idempotencyKey: "pick" }, x.paseo))).toBe("START_FAILED");
  const branchedAt = git(x.a, "rev-parse", "two").trim();
  x.commit(join(x.root, "wt-two"), "more");
  await x.store.mutate((board) => {
    board.tasks.find((t) => t.id === "two")!.status = "done";
  });
  const retried = await x.starterFor().start(x.caller, { taskId: "c", baseRef: "two", idempotencyKey: "pick" }, x.paseo);
  expect(x.createdWorkspaces).toHaveLength(1);
  expect(retried.base).toEqual({ ref: "refs/heads/two", from: "explicit", parentTaskId: "two", ahead: 2 });
  expect(await x.read("c")).toMatchObject({ baseRef: "refs/heads/main", branchedFrom: { taskId: "two", branch: "two", commit: branchedAt, ahead: 2 } });
});

test("projects.update stores the follow-up setting, parent as absent, and refuses other values (§11.1)", async () => {
  const x = await followUps();
  expect((await x.setting("ask")).followUpBase).toBe("ask");
  expect((await x.setting("base")).followUpBase).toBe("base");
  expect("followUpBase" in (await x.setting("parent"))).toBe(false);
  expect(projectEdit.safeParse({ id: "p", revision: 9, followUpBase: "sometimes" }).success).toBe(false);
  await expect(x.store.updateProject({ id: "p", revision: 1, followUpBase: "ask" })).rejects.toThrow(/Revision conflict/);
});

test("the recorded parent commit is the one the worktree really branched from, also when the parent moved meanwhile (§11.4)", async () => {
  const x = await followUps();
  const { dir } = await x.parent("par", "par", 1);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "par");
  // The parent commits between the decision and Paseo's create.
  const make = x.hooks.materialize!;
  x.hooks.materialize = (source, directory) => {
    x.commit(dir, "meanwhile");
    make(source, directory);
  };
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  const head = git(join(x.root, "created-1"), "rev-parse", "HEAD").trim();
  expect(head).toBe(git(dir, "rev-parse", "HEAD").trim());
  expect((await x.read("c")).branchedFrom).toEqual({ taskId: "par", branch: "par", commit: head, ahead: 2 });
  expect(x.createdSessions[0].prompt).toContain(`git rebase --onto main ${head}.`);
  // flowly_create_card's worktree too.
  const made = await x.cards.create({ agentId: "par-agent", projectId: "p", taskId: "par" }, { title: "Made", workspace: "worktree", idempotencyKey: "made" });
  const madeHead = git(join(x.root, "created-2"), "rev-parse", "HEAD").trim();
  expect(madeHead).toBe(git(dir, "rev-parse", "HEAD").trim());
  expect((await x.read(made.card.taskId)).branchedFrom).toEqual({ taskId: "par", branch: "par", commit: madeHead, ahead: 3 });
});

test("a follow-up made by flowly_create_card, or one whose first start failed after the move, still gets the rebase line (§11.4)", async () => {
  const x = await followUps();
  const { tip } = await x.parent("par", "par", 1);
  // Created from the parent's own session in a worktree, then started: no move, but its first session.
  const made = await x.cards.create({ agentId: "par-agent", projectId: "p", taskId: "par" }, { title: "Next", workspace: "worktree", idempotencyKey: "next" });
  expect(made.base).toEqual({ ref: "refs/heads/par", from: "parent", parentTaskId: "par", ahead: 1 });
  expect((await x.read(made.card.taskId)).branchedFrom).toEqual({ taskId: "par", branch: "par", commit: tip, ahead: 1 });
  await x.starter.start(x.caller, { taskId: made.card.taskId, idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].prompt).toBe(
    `Next\n\nThis card branched from par (card "Card par"), which has 1 commit not in main. Before shipping, rebase onto main once the parent has landed: git rebase --onto main ${tip}.`,
  );
  // A start that moved the card but whose session failed: the retry keeps the line and the base, with no warning.
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "par");
  const ref = x.paseo.workspaces.ref;
  let fail = true;
  vi.spyOn(x.paseo.workspaces, "ref").mockImplementation(((id: string) => {
    const real = ref(id);
    return {
      ...real,
      agents: {
        create: async (options: never) => {
          if (fail) {
            fail = false;
            throw new Error("boom");
          }
          return real.agents.create(options);
        },
      },
    };
  }) as never);
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", baseRef: "parent", idempotencyKey: "go" }, x.paseo))).toBe("START_FAILED");
  expect((await x.read("c")).workspaceId).not.toBe("ws-c");
  const retried = await x.starter.start(x.caller, { taskId: "c", baseRef: "parent", idempotencyKey: "go" }, x.paseo);
  expect(retried.base).toEqual({ ref: "refs/heads/par", from: "explicit", parentTaskId: "par", ahead: 1 });
  expect(retried.warnings).toBeUndefined();
  expect(x.createdSessions.at(-1)!.prompt).toContain("This card branched from par");
});

test("the user's Start again with several parents ahead branches from the base and warns about each (§11.3)", async () => {
  const x = await followUps();
  await x.parent("one", "one", 1);
  await x.parent("two", "two", 2);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "one");
  await x.follow("c", "two");
  const started = await x.starter.start({ agentId: "user", projectId: "p", human: true }, { taskId: "c", idempotencyKey: "again" }, x.paseo);
  expect(started.base).toEqual({ ref: "refs/heads/main", from: "project" });
  expect(started.warnings).toEqual([
    'Parent "Card one" has 1 commit not in main; the card branched from main.',
    'Parent "Card two" has 2 commits not in main; the card branched from main.',
  ]);
  expect((await x.read("c")).branchedFrom).toBeUndefined();
});

test("a parent chosen explicitly with nothing ahead gives the project base; one that can't be compared is refused (§11.3)", async () => {
  const x = await followUps();
  await x.parent("par", "par", 0);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "par");
  const started = await x.starter.start(x.caller, { taskId: "c", baseRef: "parent", idempotencyKey: "go" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toMatchObject({ refName: "refs/heads/main" });
  expect(started.base).toEqual({ ref: "refs/heads/main", from: "project" });
  expect(started.warnings).toEqual(['Parent "Card par" (par) has no commits not in main; the card branched from main.']);
  expect((await x.read("c")).branchedFrom).toBeUndefined();
  expect((await x.store.read()).links.filter((l) => l.kind === "blocks")).toEqual([]);
  expect(x.createdSessions[0].prompt).toBe("Card c\n\nDo c.");
  // A parent on a branch with no commit yet: named explicitly, it is refused, never stored as the card's base.
  const { dir } = await x.parent("unborn", "unborn-base", 0);
  git(dir, "checkout", "-q", "--orphan", "fresh");
  await x.card("d", { ownsWorkspace: true });
  await x.follow("d", "unborn");
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await x.failure(x.starter.start(x.caller, { taskId: "d", baseRef: "fresh", idempotencyKey: "go" }, x.paseo))).toBe("BASE_CHOICE_NEEDED");
  expect(x.createdWorkspaces).toHaveLength(1);
  expect((await x.read("d")).baseRef).toBeUndefined();
});

test("a worktree request kept before §11 (no base) still parses and starts on its own ref", async () => {
  const x = await followUps();
  await x.card("c", { ownsWorkspace: true });
  const operationId = `start-card:${digest(JSON.stringify(["c", x.caller.agentId, "old"]))}`;
  await x.secrets.keepStart(operationId, {
    title: "Card c",
    idempotencyKey: `flowly-start:${operationId}`,
    source: { kind: "worktree", cwd: x.a, projectId: "native", action: "branch-off", refName: "refs/heads/main", branchName: "kanban/old-request" },
  });
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "old" }, x.paseo);
  expect(x.createdWorkspaces[0].source).toEqual({ kind: "worktree", cwd: x.a, projectId: "native", action: "branch-off", refName: "refs/heads/main", branchName: "kanban/old-request" });
  expect(started.base).toEqual({ ref: "refs/heads/main", from: "project" });
  expect(await x.read("c")).toMatchObject({ baseRef: "refs/heads/main", workspaceId: "created-1" });
});

/** The card's own directory workspace was archived outside Flowly (START-CARD-SPEC "Archived own workspace at start"). */
test("start_card restores a card's own archived workspace, then moves it to a worktree", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  x.workspaces.delete("ws-c");
  const started = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.recover.restores).toEqual(["ws-c"]);
  expect(started.replayed).toBe(false);
  expect(x.createdSessions).toHaveLength(1);
  const board = await x.store.read();
  expect(board.events.filter((e) => e.taskId === "c" && e.action === "workspace_restored")).toHaveLength(1);
  expect(board.events.find((e) => e.action === "workspace_restored")?.note).toBe("Archived outside Flowly; restored for the card's start.");
  expect(x.recover.closes).toBe(1);
  // The same key again after the restore: the session is replayed, nothing is restored or recorded twice.
  const again = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(again).toMatchObject({ replayed: true, agentId: started.agentId });
  expect(x.recover.restores).toEqual(["ws-c"]);
  expect((await x.store.read()).events.filter((e) => e.action === "workspace_restored")).toHaveLength(1);
});

test("start_card does not restore a shared or switched card's archived workspace", async () => {
  const x = await setup();
  await x.card("shared", { ownsWorkspace: false });
  await x.card("moved", { ownsWorkspace: true, previousWorkspaces: [{ id: "old", kind: "directory", directory: x.a, switchedAt: new Date().toISOString() }] });
  for (const id of ["shared", "moved"]) {
    x.workspaces.delete(`ws-${id}`);
    expect(await x.failure(x.starter.start(x.caller, { taskId: id, idempotencyKey: "go" }, x.paseo)), id).toBe("WORKSPACE_ARCHIVED");
  }
  expect(x.recover.connects).toBe(0);
  expect(x.recover.restores).toEqual([]);
  expect(x.createdSessions).toEqual([]);
});

test("start_card refuses with Paseo's reason when the archived workspace cannot be restored", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  x.workspaces.delete("ws-c");
  x.recover.state = { kind: "unavailable", workspaceId: "ws-c", reason: "directory_missing", message: "The folder is gone." };
  const error = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo).catch((e: unknown) => toolFailure(e));
  expect(error).toMatchObject({ code: "WORKSPACE_ARCHIVED", message: expect.stringContaining("The folder is gone.") });
  expect(x.recover.restores).toEqual([]);
  expect(x.createdSessions).toEqual([]);
  expect(x.recover.closes).toBe(1);
  x.recover.state = null;
  x.recover.restoreFails = true;
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go3" }, x.paseo))).toBe("WORKSPACE_ARCHIVED");
  expect(x.recover.closes).toBe(2);
  x.recover.restoreFails = false;
  x.recover.connectFails = true;
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go2" }, x.paseo))).toBe("WORKSPACE_ARCHIVED");
});

test("start_card still refuses a workspace that is being archived", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  x.workspaces.get("ws-c")!.archivingAt = new Date().toISOString();
  expect(await x.failure(x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo))).toBe("RESOURCE_UNAVAILABLE");
  expect(x.recover.connects).toBe(0);
});

test("start_card does not restore an archived workspace that had sessions", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  x.workspaces.delete("ws-c");
  x.recover.archivedSessions = [{ id: "old", archivedAt: new Date().toISOString(), labels: {} }];
  const error = await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo).catch((e: unknown) => toolFailure(e));
  expect(error).toMatchObject({ code: "WORKSPACE_ARCHIVED", message: expect.stringContaining("had sessions") });
  expect(x.recover.restores).toEqual([]);
  expect(x.recover.closes).toBe(1);
  expect(x.createdSessions).toEqual([]);
});

test("restoreOwnWorkspace (the drawer's Start) restores an eligible card and refuses an ineligible one", async () => {
  const x = await setup();
  await x.card("own", { ownsWorkspace: true });
  await x.card("shared", { ownsWorkspace: false });
  await x.card("used", { ownsWorkspace: true });
  for (const id of ["own", "shared", "used"]) x.workspaces.delete(`ws-${id}`);
  const run = (id: string) => restoreOwnWorkspace(x.store, x.recovery, x.paseo, id, true);
  await run("own");
  expect(x.recover.restores).toEqual(["ws-own"]);
  expect((await x.store.read()).events.filter((e) => e.taskId === "own" && e.action === "workspace_restored")).toHaveLength(1);
  expect(await x.failure(run("shared"))).toBe("WORKSPACE_ARCHIVED");
  x.recover.archivedSessions = [{ id: "old", archivedAt: new Date().toISOString(), labels: {} }];
  expect(await x.failure(run("used"))).toBe("WORKSPACE_ARCHIVED");
  expect(x.recover.restores).toEqual(["ws-own"]);
  expect(await x.failure(run("nope"))).toBe("NOT_FOUND");
});

test("restoreOwnWorkspace refuses a finished card and leaves a live workspace alone", async () => {
  const x = await setup();
  await x.card("done", { ownsWorkspace: true, status: "done" });
  await x.card("live", { ownsWorkspace: true });
  x.workspaces.delete("ws-done");
  const run = (id: string) => restoreOwnWorkspace(x.store, x.recovery, x.paseo, id, true);
  expect(await x.failure(run("done"))).toBe("CARD_FINISHED");
  expect(await run("live")).toEqual({ restored: false });
  expect(x.recover.connects).toBe(0);
  expect(x.recover.restores).toEqual([]);
  expect((await x.store.read()).events.filter((e) => e.action === "workspace_restored")).toEqual([]);
  x.workspaces.get("ws-live")!.archivingAt = new Date().toISOString();
  expect(await x.failure(run("live"))).toBe("RESOURCE_UNAVAILABLE");
});

test("restoreOwnWorkspace refuses a card of an archived project", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  x.workspaces.delete("ws-c");
  await x.store.mutate((board) => {
    board.projects[0].archivedAt = new Date().toISOString();
  });
  expect(await x.failure(restoreOwnWorkspace(x.store, x.recovery, x.paseo, "c", true))).toBe("PROJECT_ARCHIVED");
  expect(x.recover.connects).toBe(0);
});

test("two concurrent restores make one restore and one event", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  x.workspaces.delete("ws-c");
  const run = () => restoreOwnWorkspace(x.store, x.recovery, x.paseo, "c", true);
  const results = await Promise.all([run(), run()]);
  expect(results.map((r) => r.restored).sort()).toEqual([false, true]);
  expect(x.recover.restores).toEqual(["ws-c"]);
  expect((await x.store.read()).events.filter((e) => e.action === "workspace_restored")).toHaveLength(1);
});

test("a restore that throws is WORKSPACE_ARCHIVED and closes the connection; summarizer sessions do not count", async () => {
  const x = await setup();
  await x.card("c", { ownsWorkspace: true });
  x.workspaces.delete("ws-c");
  x.recover.restoreFails = true;
  expect(await x.failure(restoreOwnWorkspace(x.store, x.recovery, x.paseo, "c", true))).toBe("WORKSPACE_ARCHIVED");
  expect(x.recover.closes).toBe(1);
  x.recover.restoreFails = false;
  x.recover.archivedSessions = [{ id: "sum", archivedAt: new Date().toISOString(), labels: { flowly: "summarizer" } }];
  expect(await restoreOwnWorkspace(x.store, x.recovery, x.paseo, "c", true)).toEqual({ restored: true });
});

/** The project's Start prompt (START-PROMPT-TEMPLATE-SPEC §4). */
async function withTemplate(text: string) {
  const x = await followUps();
  await x.store.updateProject({ id: "p", revision: (await x.store.read()).projects[0].revision, sessionStartText: text });
  return x;
}

test("a project's Start prompt is sent rendered for the card as it was before the move, when the caller gives no prompt (START-PROMPT-TEMPLATE-SPEC §4)", async () => {
  const x = await withTemplate("[{{lane}}] {{title}} ({{deliveryMode}}){{#if firstSession}} first{{/if}}{{#if planApproved}} plan {{plan}}{{/if}}");
  x.starter.deliveryDefault = async () => "draft_pr";
  await x.card("c", { ownsWorkspace: true, status: "backlog" });
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].prompt).toBe("[backlog] Card c (draft_pr) first");
  // The card's own delivery mode wins over the host's.
  await x.card("d", { ownsWorkspace: true, status: "design", deliveryMode: "ship_main" });
  await x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go2" }, x.paseo);
  expect(x.createdSessions[1].prompt).toBe("[design] Card d (ship_main) first");
});

test("a caller's own prompt wins over the Start prompt, and a template that renders empty falls back to the default prompt", async () => {
  const x = await withTemplate("{{#if planApproved}}never{{/if}}");
  await x.card("c", { ownsWorkspace: true });
  await x.starter.start(x.caller, { taskId: "c", prompt: "Only the tests.", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].prompt).toBe("Only the tests.");
  await x.card("d", { ownsWorkspace: true });
  await x.starter.start(x.caller, { taskId: "d", idempotencyKey: "go2" }, x.paseo);
  expect(x.createdSessions[1].prompt).toBe("Card d\n\nDo d.");
});

test("a rendered Start prompt on a branched first session still carries the rebase line (START-PROMPT-TEMPLATE-SPEC §4)", async () => {
  const x = await withTemplate("Work on {{title}}.");
  const { tip } = await x.parent("par", "feature/par", 1);
  await x.card("c", { ownsWorkspace: true });
  await x.follow("c", "par");
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].prompt).toBe(
    `Work on Card c.\n\nThis card branched from feature/par (card "Card par"), which has 1 commit not in main. Before shipping, rebase onto main once the parent has landed: git rebase --onto main ${tip}.`,
  );
});

test("a stored Start prompt that does not parse is logged and the default prompt is sent", async () => {
  const x = await withTemplate("Go.");
  // Stored text is validated on save, so write the broken one past it.
  await x.store.mutate((board) => {
    board.projects[0].sessionStartText = "{{#if planApproved}}open";
  });
  await x.card("c", { ownsWorkspace: true });
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].prompt).toBe("Card c\n\nDo c.");
  expect(logged).toHaveBeenCalled();
});

test("an unreadable host delivery default does not fail the start: the template renders with branch mode", async () => {
  const x = await withTemplate("{{title}} ({{deliveryMode}})");
  x.starter.deliveryDefault = async () => {
    throw new Error("settings unreadable");
  };
  await x.card("c", { ownsWorkspace: true });
  await x.starter.start(x.caller, { taskId: "c", idempotencyKey: "go" }, x.paseo);
  expect(x.createdSessions[0].prompt).toBe("Card c (branch)");
});
