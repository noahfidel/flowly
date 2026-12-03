import { afterEach, describe, expect, test } from "vitest";
import { fakeService, fixtures, type Route } from "./fake";
import { fingerprintChanged } from "./fingerprint";
import { recentFilter } from "./linear";

const env = fixtures();
afterEach(() => env.cleanup());

const api = "https://api.linear.app/graphql";
const workspace = "https://linear.app/acme";

type Issue = {
  key: string;
  title: string;
  state?: string;
  type?: string;
  assignee?: string | null;
  mine?: boolean;
  description?: string;
  updated?: string;
  priority?: string;
  /** Linear's suggested git branch; returned only when the query asks for branchName. */
  branch?: string;
  /** The issue's UUID when the create sent one; else `uuid(key)`. */
  id?: string;
  comments?: { id: string; body: string; at: string; updated?: string }[];
};
type ProjectFixture = { name: string; state: string; targetDate: string | null; issues: Issue[] };
type Request = { query: string; variables: Record<string, unknown> };
type Options = { status?: number; errors?: { message: string; extensions?: { code: string } }[]; headers?: Record<string, string>; aliasNulls?: boolean };

const uuid = (key: string) => `uuid-${key.toLowerCase()}`;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Linear's GraphQL API as recorded shapes: the operations the adapter sends, answered from `issues`. */
function linear(issues: Issue[], options: () => Options = () => ({}), project?: ProjectFixture | ((n: number) => ProjectFixture | undefined), viewerKeys: string[] = []) {
  let projectReads = 0;
  const summary = (x: Issue) => ({
    id: x.id ?? uuid(x.key),
    identifier: x.key,
    title: x.title,
    url: `${workspace}/issue/${x.key}/${x.title.toLowerCase().replace(/\W+/g, "-")}`,
    updatedAt: x.updated || "2026-11-01T08:00:00.000Z",
    priorityLabel: x.priority ?? "High",
    state: { name: x.state || "In Progress", type: x.type || "started" },
    assignee: x.assignee === null ? null : { name: "bob", displayName: x.assignee || "Bob" },
    team: { key: x.key.split("-")[0], name: "Engineering" },
    ...(x.branch && asked.query.includes("branchName") ? { branchName: x.branch } : {}),
  });
  // The query being answered, so a field comes back only when the adapter asked for it.
  const asked = { query: "" };
  const full = (x: Issue) => ({
    ...summary(x),
    description: x.description ?? "Steps:\n\n- open the app\n- sign in",
    creator: { name: "ada", displayName: "Ada" },
    project: { name: "Checkout" },
    labels: { nodes: [{ name: "bug" }, { name: "auth" }] },
    parent: { identifier: "ENG-1", title: "Login epic" },
    // Newest first, as Linear orders createdAt.
    comments: { nodes: [...(x.comments || [])].reverse().map((c) => ({ id: c.id, body: c.body, createdAt: c.at, updatedAt: c.updated || c.at, user: { name: "rev", displayName: "Reviewer" } })) },
  });
  const notFound = { message: "Entity not found: Issue", extensions: { code: "INVALID_INPUT" } };
  const requests: Request[] = [];
  const route: Route = (url, body) => {
    if (`${url.origin}${url.pathname}` !== api) return undefined;
    const request = JSON.parse(body || "{}") as Request;
    requests.push(request);
    const o = options();
    if (o.status || o.errors) return { status: o.status ?? 200, body: { data: null, errors: o.errors || [] }, headers: o.headers };
    const { query, variables } = request;
    asked.query = query;
    if (query.startsWith("query Viewer")) return { body: { data: { viewer: { name: "Ada Lovelace", displayName: "ada", email: "ada@acme.test", organization: { name: "Acme", urlKey: viewerKeys.shift() ?? "acme" } } } } };
    if (query.startsWith("query Issue(")) {
      // issue(id:) takes the key or the UUID.
      const found = issues.find((x) => x.key === variables.id || (x.id ?? uuid(x.key)) === variables.id);
      if (!found) return { body: { data: { issue: null }, errors: [notFound] } };
      return { body: { data: { issue: query.includes("comments") ? full(found) : summary(found) } } };
    }
    if (query.startsWith("query Issues")) {
      const filter = variables.filter as { assignee?: unknown; number?: { eq: number }; and?: { title: { containsIgnoreCase: string } }[] };
      const matches = issues.filter((x) => {
        if (filter.assignee) return x.mine !== false && !["completed", "canceled"].includes(x.type || "started");
        if (filter.number) return x.key.endsWith(`-${filter.number.eq}`);
        return (filter.and || []).every((c) => x.title.toLowerCase().includes(c.title.containsIgnoreCase.toLowerCase()));
      });
      return { body: { data: { issues: { nodes: matches.map(summary) } } } };
    }
    if (query.startsWith("query Project(")) {
      projectReads++;
      const found = typeof project === "function" ? project(projectReads) : project;
      // project(id:) answers for the slug id and for the key alike.
      if (!query.includes("project(id: $id)")) return { status: 400, body: { errors: [{ message: "Unknown operation", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] } };
      if (!found || (variables.id !== "1a2b3c4d5e6f" && variables.id !== "P-ZEN-391")) return { body: { data: { project: null }, errors: [{ message: "Entity not found: Project", extensions: { code: "INVALID_INPUT" } }] } };
      return {
        body: {
          data: {
            project: {
              name: found.name,
              status: { name: found.state },
              targetDate: found.targetDate,
              url: `${workspace}/project/${found.name.toLowerCase().replace(/\W+/g, "-")}-1a2b3c4d5e6f`,
              issues: { nodes: found.issues.map((x) => ({ identifier: x.key, title: x.title, url: `${workspace}/issue/${x.key}`, state: { name: x.state || "In Progress" } })) },
            },
          },
        },
      };
    }
    if (query.startsWith("query Teams(")) return { body: { data: { teams: { nodes: [{ id: "team-zen", key: "ZEN", name: "Zenlytic" }, { id: "team-ops", key: "OPS", name: "Operations" }] } } } };
    if (query.startsWith("query ProjectId(")) {
      if (variables.id !== "P-ZEN-391" && variables.id !== "1a2b3c4d5e6f") return { body: { data: { project: null }, errors: [{ message: "Entity not found: Project", extensions: { code: "INVALID_INPUT" } }] } };
      return { body: { data: { project: { id: "project-uuid", name: "Fresh context" } } } };
    }
    if (query.startsWith("mutation IssueCreate(")) {
      const input = variables.input as { id?: string; teamId: string; title: string; description: string; projectId?: string };
      // A client-given id that is taken: Linear refuses the create.
      if (input.id && issues.some((x) => (x.id ?? uuid(x.key)) === input.id))
        return { status: 400, body: { data: null, errors: [{ message: "Argument Validation Error: id already exists", extensions: { code: "INVALID_INPUT" } }] } };
      const team = input.teamId === "team-ops" ? "OPS" : "ZEN";
      const key = `${team}-${500 + issues.length}`;
      issues.push({ key, ...(input.id ? { id: input.id } : {}), title: input.title, description: input.description, branch: `ada/${key.toLowerCase()}-${input.title.toLowerCase().replace(/\W+/g, "-")}` });
      return { body: { data: { issueCreate: { success: true, issue: summary(issues.at(-1)!) } } } };
    }
    if (query.startsWith("query Batch")) {
      const data: Record<string, unknown> = {};
      const errors: unknown[] = [];
      for (const [name, key] of Object.entries(variables)) {
        const found = issues.find((x) => x.key === key);
        data[name.replace("k", "i")] = found ? summary(found) : null;
        if (!found) errors.push({ ...notFound, path: [name.replace("k", "i")] });
      }
      // issue(id:) is Issue! (non-null): one failing alias nulls the whole data, unless a test asks for per-alias nulls.
      if (errors.length && !o.aliasNulls) return { body: { data: null, errors } };
      return { body: { data, ...(errors.length ? { errors } : {}) } };
    }
    return { status: 400, body: { errors: [{ message: "Unknown operation", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] } };
  };
  return { ...fakeService(route), requests, issues };
}

async function connected(issues: Issue[], options?: () => Options, project?: Parameters<typeof linear>[2]) {
  const fake = linear(issues, options, project);
  const service = await env.service(fake.fetchImpl);
  const connection = await service.save({ provider: "linear", secret: "lin_api_secret" });
  return { service, connection, ...fake };
}

const ref = (connectionId: string, key: string) => ({ connectionId, provider: "linear" as const, itemType: "issue" as const, key, remoteId: uuid(key) });

describe("Linear (CONNECTORS-SPEC §14)", () => {
  test("connecting sends the key without Bearer to the fixed API and takes the workspace address from the account", async () => {
    const x = await connected([]);
    expect(x.connection).toMatchObject({ provider: "linear", baseUrl: workspace, name: "linear.app/acme", account: "Ada Lovelace (ada@acme.test)" });
    expect(x.calls[0]!.method).toBe("POST");
    expect(x.calls[0]!.url.href).toBe(api);
    expect(x.calls[0]!.headers.Authorization).toBe("lin_api_secret");
    expect(JSON.stringify(await x.service.list())).not.toContain("lin_api_secret");
    // Editing keeps the stored key although the saved address (the workspace) differs from the fixed API.
    const edited = await x.service.save({ id: x.connection.id, provider: "linear", name: "Acme Linear" });
    expect(edited).toMatchObject({ id: x.connection.id, name: "Acme Linear", baseUrl: workspace });
    expect(x.calls.at(-1)!.headers.Authorization).toBe("lin_api_secret");
    // An address typed by hand is ignored: the key only ever goes to api.linear.app.
    await x.service.test({ provider: "linear", baseUrl: "https://evil.example.com", secret: "other" });
    expect(x.calls.every((c) => c.url.href === api)).toBe(true);
  });

  test("the issue summary carries its branch name", async () => {
    const x = await connected([
      { key: "ZEN-123", title: "Fix x", branch: "noah/zen-123-fix-x" },
      { key: "ZEN-124", title: "No branch" },
    ]);
    await x.service.resolve(x.connection.id, "ZEN-123", "issue");
    expect(x.requests.at(-1)!.query).toContain("branchName");
    expect(await x.service.cached({ connectionId: x.connection.id, key: "ZEN-123", itemType: "issue" })).toMatchObject({ branchName: "noah/zen-123-fix-x" });
    // Batched summaries carry it too; an issue without one has no field.
    const found = await x.service.summaries([ref(x.connection.id, "ZEN-123"), ref(x.connection.id, "ZEN-124")], 0, false);
    expect(found.get(`${x.connection.id}:issue:ZEN-123`)!.summary.branchName).toBe("noah/zen-123-fix-x");
    expect(found.get(`${x.connection.id}:issue:ZEN-124`)!.summary).not.toHaveProperty("branchName");
  });

  test("a refused key is not saved: HTTP 401, or a 400 with AUTHENTICATION_ERROR", async () => {
    const unauthorized = linear([], () => ({ status: 401 }));
    await expect((await env.service(unauthorized.fetchImpl)).save({ provider: "linear", secret: "bad" })).rejects.toThrow(/refused the token/);
    const refused = linear([], () => ({ status: 400, errors: [{ message: "Authentication required, not authenticated", extensions: { code: "AUTHENTICATION_ERROR" } }] }));
    const service = await env.service(refused.fetchImpl);
    await expect(service.save({ provider: "linear", secret: "bad" })).rejects.toThrow(/refused the token/);
    expect(await service.list()).toEqual([]);
  });

  test("issue links and keys become inputs; other workspaces don't match and missing issues are not found", async () => {
    const x = await connected([{ key: "ENG-42", title: "Login retry loops" }]);
    expect(await x.service.recognize(`${workspace}/issue/ENG-42/login-retry-loops#comment-9f`)).toMatchObject({
      external: { provider: "linear", itemType: "issue", key: "ENG-42", remoteId: uuid("ENG-42") },
      url: `${workspace}/issue/ENG-42/login-retry-loops`,
      title: "ENG-42 Login retry loops",
    });
    expect((await x.service.recognize("eng-42"))!.external.key).toBe("ENG-42");
    expect(x.requests.at(-1)!.variables).toEqual({ id: "ENG-42" });
    expect(await x.service.recognize("https://linear.app/other/issue/ENG-42/login")).toBeNull();
    await expect(x.service.recognize(`${workspace}/issue/ENG-99`)).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
    // A bare key that doesn't exist may be something else (a file name): it stays a plain target.
    expect(await x.service.recognize("ENG-99")).toBeNull();
  });

  test("picker: my open issues by update time, a key, a number across teams, and title words as variables", async () => {
    const x = await connected([
      { key: "ENG-7", title: "Old login bug", updated: "2026-10-01T00:00:00.000Z", priority: "No priority", type: "backlog", state: "Backlog" },
      { key: "ENG-42", title: "Login retry loops", updated: "2026-11-02T00:00:00.000Z", assignee: "Bob B." },
      { key: "OPS-42", title: "Rotate keys", updated: "2026-10-20T00:00:00.000Z", mine: false },
      { key: "ENG-50", title: "Shipped", type: "completed", state: "Done" },
    ]);
    const recent = await x.service.search({ connectionId: x.connection.id, query: "" });
    expect(recent.results.map((r) => r.key)).toEqual(["ENG-42", "ENG-7"]);
    expect(x.requests.at(-1)!.variables).toEqual({ filter: recentFilter, first: 10 });
    expect(recent.results[0]).toMatchObject({ itemType: "issue", status: "In Progress", statusCategory: "indeterminate", priority: "High", assignee: "Bob B.", container: "Engineering", type: "" });
    expect(recent.results[1]).toMatchObject({ statusCategory: "new", priority: "" });

    expect((await x.service.search({ connectionId: x.connection.id, query: "OPS-42" })).results.map((r) => r.key)).toEqual(["OPS-42"]);
    expect((await x.service.search({ connectionId: x.connection.id, query: "ENG-404" })).results).toEqual([]);
    expect((await x.service.search({ connectionId: x.connection.id, query: "42" })).results.map((r) => r.key)).toEqual(["ENG-42", "OPS-42"]);
    expect(x.requests.at(-1)!.variables).toEqual({ filter: { number: { eq: 42 } }, first: 20 });

    const words = 'login "retry" }) { mutation';
    expect((await x.service.search({ connectionId: x.connection.id, query: words })).results).toEqual([]);
    const sent = x.requests.at(-1)!;
    expect(sent.variables.filter).toEqual({ and: ["login", '"retry"', "})", "{", "mutation"].map((w) => ({ title: { containsIgnoreCase: w } })) });
    // User text never reaches the query document.
    expect(sent.query).not.toContain("retry");
    expect((await x.service.search({ connectionId: x.connection.id, query: "LOGIN loops" })).results.map((r) => r.key)).toEqual(["ENG-42"]);
  });

  test("full issue as Markdown; description or comments change the fingerprint, state and assignee don't", async () => {
    const issues: Issue[] = [{ key: "ENG-42", title: "Login retry loops", description: "It loops.\n\n```\nretry()\n```", comments: [{ id: "c1", body: "Can reproduce", at: "2026-11-01T09:00:00.000Z" }, { id: "c2", body: "On Safari only", at: "2026-11-01T10:00:00.000Z" }] }];
    const x = await connected(issues);
    const first = await x.service.detail(ref(x.connection.id, "ENG-42"));
    for (const part of [
      "# ENG-42 Login retry loops",
      `${workspace}/issue/ENG-42/login-retry-loops`,
      "- State: In Progress",
      "- Priority: High",
      "- Assignee: Bob",
      "- Created by: Ada",
      "- Team: Engineering (ENG)",
      "- Project: Checkout",
      "- Labels: bug, auth",
      "- Parent: ENG-1 Login epic",
      "## Description",
      "```\nretry()\n```",
      "## Comments (latest 2)",
      "### Reviewer · 2026-11-01T09:00:00.000Z",
    ])
      expect(first.markdown).toContain(part);
    // Oldest comment first, whatever order the API sent.
    expect(first.markdown.indexOf("Can reproduce")).toBeLessThan(first.markdown.indexOf("On Safari only"));
    issues[0]!.state = "Done";
    issues[0]!.type = "completed";
    issues[0]!.assignee = "Cy";
    const moved = await x.service.detail(ref(x.connection.id, "ENG-42"), true);
    expect(moved.summary.statusCategory).toBe("done");
    expect(moved.fingerprint).toBe(first.fingerprint);
    issues[0]!.description = "It loops twice.";
    const edited = await x.service.detail(ref(x.connection.id, "ENG-42"), true);
    expect(fingerprintChanged("input", first.fingerprint, edited.fingerprint)).toBe(true);
    issues[0]!.comments!.push({ id: "c3", body: "Fixed in 2.1", at: "2026-11-02T09:00:00.000Z" });
    expect(fingerprintChanged("output", edited.fingerprint, (await x.service.detail(ref(x.connection.id, "ENG-42"), true)).fingerprint)).toBe(true);
  });

  test("an empty description says so", async () => {
    const x = await connected([{ key: "ENG-3", title: "Blank", description: "" }]);
    expect((await x.service.detail(ref(x.connection.id, "ENG-3"))).markdown).toContain("## Description\n\n(empty)");
  });

  test("summaries for several cards come from one aliased request", async () => {
    const x = await connected([
      { key: "ENG-1", title: "A" },
      { key: "OPS-2", title: "B" },
    ]);
    const before = x.requests.length;
    const badges = await x.service.badges([ref(x.connection.id, "ENG-1"), ref(x.connection.id, "OPS-2")], true);
    expect(x.requests.length - before).toBe(1);
    expect(x.requests.at(-1)!.variables).toEqual({ k0: "ENG-1", k1: "OPS-2" });
    expect([...badges.values()].map((b) => ({ key: b.summary.key, stale: b.stale }))).toEqual([
      { key: "ENG-1", stale: false },
      { key: "OPS-2", stale: false },
    ]);
  });

  test("one deleted or hidden issue doesn't stop the others' summaries, whichever way Linear nulls it", async () => {
    const x = await connected([
      { key: "ENG-1", title: "A" },
      { key: "OPS-2", title: "B" },
    ]);
    const refs = [ref(x.connection.id, "ENG-1"), ref(x.connection.id, "ENG-404"), ref(x.connection.id, "OPS-2")];
    // Schema-correct reply (data: null): the chunk is read again one issue at a time.
    const before = x.requests.length;
    const badges = await x.service.badges(refs, true);
    expect(x.requests.slice(before).map((r) => r.query.split("(")[0])).toEqual(["query Batch", "query Issue", "query Issue", "query Issue"]);
    expect([...badges.values()].map((b) => ({ key: b.summary.key, stale: b.stale }))).toEqual([
      { key: "ENG-1", stale: false },
      { key: "OPS-2", stale: false },
    ]);
    // Per-alias nulls: the missing alias is left out without more requests.
    const nulls = await connected([{ key: "ENG-1", title: "A" }], () => ({ aliasNulls: true }));
    const start = nulls.requests.length;
    const kept = await nulls.service.badges([ref(nulls.connection.id, "ENG-1"), ref(nulls.connection.id, "ENG-404")], true);
    expect(nulls.requests.length - start).toBe(1);
    expect([...kept.values()].map((b) => b.summary.key)).toEqual(["ENG-1"]);
  });

  test("a server failure is unavailable whatever its body says, so the cached copy answers", async () => {
    let options: Options = {};
    let now = 1_000_000;
    const fake = linear([{ key: "ENG-1", title: "A" }], () => options);
    const service = await env.service(fake.fetchImpl, () => now);
    const c = await service.save({ provider: "linear", secret: "k" });
    const cached = await service.detail(ref(c.id, "ENG-1"));
    options = { status: 503, errors: [{ message: "Internal server error", extensions: { code: "INTERNAL_SERVER_ERROR" } }] };
    await expect(service.search({ connectionId: c.id, query: "" })).rejects.toMatchObject({ code: "EXTERNAL_UNAVAILABLE" });
    now += 301_000;
    options = { status: 500, errors: [{ message: "Entity not found: Team", extensions: { code: "INTERNAL_SERVER_ERROR" } }] };
    const stale = await service.detail(ref(c.id, "ENG-1"), true);
    expect(stale).toMatchObject({ stale: true, markdown: cached.markdown });
    expect((await service.list())[0]!.authFailed).toBe(false);
  });

  test("rate limits back off; a hidden issue is not found without disabling the connection; a refused key does", async () => {
    let options: Options = {};
    let now = 1_000_000;
    const fake = linear([{ key: "ENG-1", title: "A" }], () => options);
    const service = await env.service(fake.fetchImpl, () => now);
    const c = await service.save({ provider: "linear", secret: "k" });

    options = { status: 429, errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }], headers: { "retry-after": "30" } };
    await expect(service.search({ connectionId: c.id, query: "" })).rejects.toMatchObject({ code: "EXTERNAL_UNAVAILABLE", retryAfter: 30 });
    options = {};
    const sent = fake.calls.length;
    // Still inside the 30 s Linear asked for: no request goes out.
    await expect(service.search({ connectionId: c.id, query: "" })).rejects.toMatchObject({ code: "EXTERNAL_UNAVAILABLE" });
    expect(fake.calls.length).toBe(sent);
    now += 31_000;
    // The older form: HTTP 400 with RATELIMITED, and only the reset time (epoch ms) to go by.
    options = { status: 400, errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }], headers: { "x-ratelimit-requests-reset": String(Date.now() + 60_000) } };
    await expect(service.search({ connectionId: c.id, query: "" })).rejects.toMatchObject({ code: "EXTERNAL_UNAVAILABLE" });
    now += 301_000;

    options = { errors: [{ message: "You don't have access to this issue", extensions: { code: "FORBIDDEN" } }] };
    await expect(service.detail(ref(c.id, "ENG-1"))).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
    expect((await service.list())[0]!.authFailed).toBe(false);

    options = { status: 400, errors: [{ message: "Authentication required, not authenticated", extensions: { code: "AUTHENTICATION_ERROR" } }] };
    await expect(service.search({ connectionId: c.id, query: "" })).rejects.toMatchObject({ code: "EXTERNAL_AUTH" });
    expect((await service.list())[0]!.authFailed).toBe(true);
  });

  test("only POSTs of read-only queries to api.linear.app/graphql", async () => {
    const x = await connected([{ key: "ENG-1", title: "A", comments: [{ id: "c1", body: "x", at: "2026-11-01T00:00:00.000Z" }] }]);
    await x.service.search({ connectionId: x.connection.id, query: "" });
    await x.service.search({ connectionId: x.connection.id, query: "1" });
    await x.service.search({ connectionId: x.connection.id, query: "a b" });
    await x.service.detail(ref(x.connection.id, "ENG-1"));
    await x.service.badges([ref(x.connection.id, "ENG-1")], true);
    expect(x.calls.every((c) => c.method === "POST" && c.url.href === api)).toBe(true);
    expect(x.requests.length).toBeGreaterThanOrEqual(6);
    expect(x.requests.every((r) => /^query \w+/.test(r.query) && !/\bmutation\b/.test(r.query))).toBe(true);
  });

  test("the project query is read-only and returns name, state, target date and issues", async () => {
    const x = await connected([], undefined, {
      name: "Fresh context",
      state: "started",
      targetDate: "2026-12-15",
      issues: [{ key: "ZEN-9301", title: "Correction detector", state: "Todo" }, { key: "ZEN-9302", title: "Context loader" }],
    });
    const found = await x.service.linearProject({ url: "https://linear.app/acme/project/fresh-context-1a2b3c4d5e6f" });
    expect(found).toMatchObject({
      connectionId: x.connection.id,
      name: "Fresh context",
      state: "started",
      targetDate: "2026-12-15",
      url: `${workspace}/project/fresh-context-1a2b3c4d5e6f`,
      issues: [
        { identifier: "ZEN-9301", title: "Correction detector", state: "Todo", url: `${workspace}/issue/ZEN-9301` },
        { identifier: "ZEN-9302", title: "Context loader", state: "In Progress", url: `${workspace}/issue/ZEN-9302` },
      ],
    });
    const asked = x.requests.filter((r) => r.query.startsWith("query Project("));
    expect(asked).toHaveLength(1);

    expect(asked[0]!.variables).toEqual({ id: "1a2b3c4d5e6f" });
    const byKey = await x.service.linearProject({ key: "p-zen-391" });
    expect(byKey.name).toBe("Fresh context");
    expect(x.requests.filter((r) => r.query.startsWith("query Project("))[1]!.variables).toEqual({ id: "P-ZEN-391" });
    expect(asked[0]!.query).toContain("status { name }");
    expect(asked[0]!.query).toContain("project(id: $id) { name status { name } targetDate url issues(first: 100)");
    expect(asked.every((r) => /^query /.test(r.query) && !/\b(mutation|subscription)\b/.test(r.query))).toBe(true);
    expect(x.calls.every((c) => c.method === "POST" && c.url.href === api)).toBe(true);
  });

  test("text that is neither a project URL nor a key is invalid and never queried", async () => {
    const x = await connected([], undefined, { name: "Fresh", state: "started", targetDate: null, issues: [] });
    await expect(x.service.linearProject({ url: "https://linear.app/acme/issue/ZEN-1/x" })).rejects.toMatchObject({ code: "EXTERNAL_INVALID" });
    await expect(x.service.linearProject({ key: "foo" })).rejects.toMatchObject({ code: "EXTERNAL_INVALID" });
    expect(x.requests.filter((r) => r.query.startsWith("query Project("))).toHaveLength(0);
  });

  test("a project the key can't see is not found; no Linear connection is not found either", async () => {
    const x = await connected([], undefined, undefined);
    await expect(x.service.linearProject({ url: "https://linear.app/acme/project/gone-aaaaaaaaaaaa" })).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
    const none = await env.service(linear([]).fetchImpl);
    await expect(none.linearProject({ url: "https://linear.app/acme/project/fresh-1a2b3c4d5e6f" })).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
  });

  const fresh = { name: "Fresh", state: "started", targetDate: null, issues: [] };
  const projectAuth = (x: { calls: { headers: Record<string, string>; body?: string }[] }) =>
    x.calls.filter((c) => (c.body || "").includes("query Project(")).map((c) => c.headers.Authorization ?? c.headers.authorization);

  test("with two Linear connections the URL's workspace picks the connection", async () => {
    const fake = linear([], undefined, fresh, ["acme", "beta"]);
    const service = await env.service(fake.fetchImpl);
    const one = await service.save({ provider: "linear", secret: "lin_api_one" });
    const two = await service.save({ provider: "linear", secret: "lin_api_two" });
    expect(one.baseUrl).toBe("https://linear.app/acme");
    expect(two.baseUrl).toBe("https://linear.app/beta");
    const found = await service.linearProject({ url: "https://linear.app/beta/project/fresh-1a2b3c4d5e6f" });
    expect(found.connectionId).toBe(two.id);
    expect(projectAuth(fake)).toEqual(["lin_api_two"]);
  });

  test("when no workspace matches, each Linear connection is tried while the project is not found", async () => {
    const fake = linear([], undefined, (n) => (n === 1 ? undefined : fresh), ["acme", "beta"]);
    const service = await env.service(fake.fetchImpl);
    const one = await service.save({ provider: "linear", secret: "lin_api_one" });
    const two = await service.save({ provider: "linear", secret: "lin_api_two" });
    const found = await service.linearProject({ url: "https://linear.app/gamma/project/fresh-1a2b3c4d5e6f" });
    expect(found.connectionId).toBe(two.id);
    expect(projectAuth(fake)).toEqual(["lin_api_one", "lin_api_two"]);
    expect(one.id).not.toBe(two.id);
  });

  test("a not found from a working connection wins over a later auth failure; failed tokens are skipped", async () => {
    let n = 0;
    const fake = linear([], undefined, undefined, ["acme", "beta"]);
    const inner = fake.fetchImpl;
    const service = await env.service(async (input, init) => {
      const body = String((init as { body?: string } | undefined)?.body || "");
      if (body.includes("query Project(") && ++n === 2) return new Response(JSON.stringify({ errors: [{ message: "x", extensions: { code: "AUTHENTICATION_ERROR" } }] }), { status: 401, headers: { "content-type": "application/json" } });
      return inner(input, init);
    });
    await service.save({ provider: "linear", secret: "lin_api_one" });
    await service.save({ provider: "linear", secret: "lin_api_two" });
    await expect(service.linearProject({ url: "https://linear.app/gamma/project/fresh-1a2b3c4d5e6f" })).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
    // The second connection's token is now marked failed: a later read skips it.
    await expect(service.linearProject({ url: "https://linear.app/gamma/project/fresh-1a2b3c4d5e6f" })).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
    expect(n).toBe(3);
  });
});

describe("creating one Linear issue for the dispatcher (DISPATCHER-SPEC §5.13)", () => {
  const title = 'Fix "login" }) { mutation x';
  const description = "People get signed out after a minute.\n\n} mutation Evil {";

  test("resolves the team with a query, then sends one constant mutation with every value as a variable", async () => {
    const x = await connected([]);
    const before = x.requests.length;
    const created = await x.service.createLinearIssue({ team: "zenlytic", title, description });
    const sent = x.requests.slice(before);
    expect(sent.map((r) => r.query.split("(")[0])).toEqual(["query Teams", "mutation IssueCreate"]);
    const mutation = sent[1]!;
    // With no id given, a random UUID goes along, so a lost reply can still be looked up.
    expect(mutation.variables).toEqual({ input: { id: expect.stringMatching(uuidV4), teamId: "team-zen", title, description } });
    // User text never reaches the document.
    expect(mutation.query).not.toContain("login");
    expect(mutation.query).not.toContain("Evil");
    expect(created).toMatchObject({ key: "ZEN-500", title, team: "ZEN", branchName: 'ada/zen-500-fix-login-mutation-x' });
    expect(created.url).toContain("/issue/ZEN-500");
    // The same document goes out whatever the input: a team key in another case, a project.
    await x.service.createLinearIssue({ team: "ops", project: "p-zen-391", title: "Other", description: "" });
    const again = x.requests.slice(before + 2);
    expect(again.map((r) => r.query.split("(")[0])).toEqual(["query Teams", "query ProjectId", "mutation IssueCreate"]);
    expect(again[1]!.variables).toEqual({ id: "P-ZEN-391" });
    expect(again[2]!.query).toBe(mutation.query);
    expect(again[2]!.variables).toEqual({ input: { id: expect.stringMatching(uuidV4), teamId: "team-ops", title: "Other", description: "", projectId: "project-uuid" } });
    expect(x.calls.every((c) => c.method === "POST" && c.url.href === api)).toBe(true);
  });

  test("the new issue is cached with its branch, so a card linked right after branches from it", async () => {
    const x = await connected([]);
    const created = await x.service.createLinearIssue({ team: "ZEN", title: "Cache me", description: "d" });
    expect(await x.service.cached({ connectionId: x.connection.id, key: created.key, itemType: "issue" })).toMatchObject({ key: created.key, branchName: created.branchName });
  });

  test("an unknown team or project creates nothing", async () => {
    const x = await connected([]);
    await expect(x.service.createLinearIssue({ team: "Nope", title: "T", description: "" })).rejects.toMatchObject({ code: "EXTERNAL_INVALID", message: expect.stringContaining("Nope") });
    await expect(x.service.createLinearIssue({ team: "ZEN", project: "not a project", title: "T", description: "" })).rejects.toMatchObject({ code: "EXTERNAL_INVALID" });
    await expect(x.service.createLinearIssue({ team: "ZEN", project: "https://linear.app/acme/project/gone-ffffffffffff", title: "T", description: "" })).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
    expect(x.requests.some((r) => r.query.startsWith("mutation"))).toBe(false);
  });

  test("a key that may only read is refused as write-denied, and its reads keep working", async () => {
    let options: Options = {};
    const fake = linear([{ key: "ENG-1", title: "A" }], () => options);
    const service = await env.service(fake.fetchImpl);
    const c = await service.save({ provider: "linear", secret: "read-only" });
    const { LinearWriteDenied } = await import("./linear");
    // Linear answers the mutation with FORBIDDEN, as HTTP 400 or as HTTP 200 with errors, or with a bare 403.
    const forbidden = [{ message: "Invalid scope: `write` required", extensions: { code: "FORBIDDEN" } }];
    for (const status of [400, 200, 403]) {
      const route = fake.fetchImpl;
      const denied = await env.service(async (input, init) => {
        const body = String((init as { body?: string } | undefined)?.body || "");
        if (body.includes("mutation IssueCreate("))
          return new Response(JSON.stringify(status === 403 ? {} : { data: status === 200 ? { issueCreate: null } : null, errors: forbidden }), { status, headers: { "content-type": "application/json" } });
        return route(input, init);
      });
      await denied.save({ provider: "linear", secret: "read-only" });
      const error = await denied.createLinearIssue({ team: "ZEN", title: "T", description: "" }).catch((e: unknown) => e);
      expect(error, String(status)).toBeInstanceOf(LinearWriteDenied);
      expect((error as Error).message).toContain("can only read");
      expect((await denied.list())[0]!.authFailed, String(status)).toBe(false);
    }
    // FORBIDDEN on a read is still "not found" there, never write-denied.
    options = { errors: forbidden };
    await expect(service.detail(ref(c.id, "ENG-1"))).rejects.toMatchObject({ code: "EXTERNAL_NOT_FOUND" });
  });

  const id = "5b6c7d8e-1f2a-4b3c-8d4e-5f6a7b8c9d0e";
  /** The fake Linear, with the create's reply replaced: it lands in Linear, but the caller sees `lost` instead. */
  async function lossy(lost: () => Response | undefined, read: () => Response | undefined = () => undefined) {
    let now = Date.parse("2026-12-03T10:00:00.000Z");
    const fake = linear([]);
    const service = await env.service(async (input, init) => {
      const body = String((init as { body?: string } | undefined)?.body || "");
      const reply = await fake.fetchImpl(input, init);
      if (body.includes("mutation IssueCreate(")) return lost() ?? reply;
      if (body.includes("query Issue(")) return read() ?? reply;
      return reply;
    }, () => now);
    await service.save({ provider: "linear", secret: "lin_api_secret" });
    return { service, fake, wait: () => void (now += 10 * 60_000) };
  }
  const status = (code: number) => new Response("{}", { status: code, headers: { "content-type": "application/json" } });
  const creates = (requests: Request[]) => requests.filter((r) => r.query.startsWith("mutation")).length;

  test("a create whose reply is lost is found by its id: the caller gets the issue, and Linear has one", async () => {
    const x = await lossy(() => status(503));
    const created = await x.service.createLinearIssue({ id, team: "ZEN", title: "Lost reply", description: "" });
    expect(created).toMatchObject({ key: "ZEN-500", title: "Lost reply", existed: false });
    expect(x.fake.issues).toHaveLength(1);
    expect(x.fake.requests.filter((r) => r.query.startsWith("query Issue(")).map((r) => r.variables)).toEqual([{ id }]);
    expect(await x.service.cached({ connectionId: (await x.service.list())[0]!.id, key: "ZEN-500", itemType: "issue" })).toMatchObject({ branchName: created.branchName });
  });

  test("a lost reply that the id read can't settle is an unknown outcome; a recheck by id then finds the issue without a second create", async () => {
    let readDown = true;
    const x = await lossy(() => status(503), () => (readDown ? status(502) : undefined));
    const { LinearOutcomeUnknown } = await import("./linear");
    const unknown = await x.service.createLinearIssue({ id, team: "ZEN", title: "Maybe", description: "" }).catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(LinearOutcomeUnknown);
    expect((unknown as Error).message).toContain("may have been created");
    expect(x.fake.issues).toHaveLength(1);
    readDown = false;
    x.wait();
    const found = await x.service.createLinearIssue({ id, team: "ZEN", title: "Maybe", description: "", recheck: true });
    expect(found).toMatchObject({ key: "ZEN-500", existed: true });
    expect(creates(x.fake.requests)).toBe(1);
    expect(x.fake.issues).toHaveLength(1);
  });

  test("a recheck that finds no issue creates it with the same id; an unavailable create that never landed stays unavailable", async () => {
    let down = true;
    let now = Date.parse("2026-12-03T10:00:00.000Z");
    const fake = linear([]);
    const service = await env.service(async (input, init) => {
      const body = String((init as { body?: string } | undefined)?.body || "");
      // Linear is down for the create (nothing lands); reads work.
      if (down && body.includes("mutation IssueCreate(")) return status(503);
      return fake.fetchImpl(input, init);
    }, () => now);
    await service.save({ provider: "linear", secret: "k" });
    const { LinearOutcomeUnknown } = await import("./linear");
    const error = await service.createLinearIssue({ id, team: "ZEN", title: "Later", description: "" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "EXTERNAL_UNAVAILABLE" });
    expect(error).not.toBeInstanceOf(LinearOutcomeUnknown);
    down = false;
    now += 10 * 60_000;
    const made = await service.createLinearIssue({ id, team: "ZEN", title: "Later", description: "", recheck: true });
    expect(made).toMatchObject({ key: "ZEN-500", existed: false });
    expect(fake.issues.map((i) => i.id)).toEqual([id]);
  });

  test("a create Linear refuses because its id is taken returns the issue that has it", async () => {
    const x = await connected([]);
    const first = await x.service.createLinearIssue({ id, team: "ZEN", title: "Once", description: "" });
    const second = await x.service.createLinearIssue({ id, team: "ZEN", title: "Once", description: "" });
    expect(second).toMatchObject({ key: first.key, existed: true });
    expect(x.issues).toHaveLength(1);
    expect(creates(x.requests)).toBe(2);
  });

  test("no read path sends a mutation", async () => {
    const x = await connected([{ key: "ENG-1", title: "A", comments: [{ id: "c1", body: "x", at: "2026-11-01T00:00:00.000Z" }] }], undefined, { name: "Fresh", state: "started", targetDate: null, issues: [] });
    await x.service.search({ connectionId: x.connection.id, query: "" });
    await x.service.search({ connectionId: x.connection.id, query: "ENG-1" });
    await x.service.search({ connectionId: x.connection.id, query: "a b" });
    await x.service.detail(ref(x.connection.id, "ENG-1"));
    await x.service.badges([ref(x.connection.id, "ENG-1")], true);
    await x.service.linearProject({ key: "P-ZEN-391" });
    await x.service.linearTeams({ connectionId: x.connection.id });
    await x.service.linearIssues({ assignee: "any", team: "ENG", limit: 5 }).catch(() => undefined);
    await x.service.linearBoard({ connectionId: x.connection.id }).catch(() => undefined);
    expect(x.requests.length).toBeGreaterThanOrEqual(8);
    expect(x.requests.every((r) => /^query \w+/.test(r.query) && !/\bmutation\b/.test(r.query))).toBe(true);
  });
});
