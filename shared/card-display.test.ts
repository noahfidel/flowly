import { expect, test } from "vitest";
import { activityLines, cardDisplay, cardFields, cardFooter, cardWorkspace, withCardField, type CardFooterInput } from "./card-display";

test("everything shows by default; hidden ids hide their field and unknown ids are ignored", () => {
  expect(cardDisplay(null)).toMatchObject({ activity: "auto", priority: true, type: true, external: true, workspace: true, tags: true, sessions: true, workpad: true, ideas: true });
  expect(cardDisplay({ cardHidden: ["workspace"] }).workspace).toBe(false);
  expect(cardDisplay({ cardHidden: ["tags", "ideas", "later"], cardActivity: "none" })).toMatchObject({ activity: "none", tags: false, ideas: false, type: true });
  expect(cardDisplay({ cardActivity: "bogus" }).activity).toBe("auto");
});

test("umbrella is a hideable card field", () => {
  expect(cardFields).toContain("umbrella");
  expect(cardDisplay(null).umbrella).toBe(true);
  expect(cardDisplay({ cardHidden: ["umbrella"] }).umbrella).toBe(false);
  expect(withCardField([], "umbrella", false)).toEqual(["umbrella"]);
});

test("the ticket field's old id still hides the external key (CONNECTORS-SPEC §3.3)", () => {
  expect(cardDisplay({ cardHidden: ["ticket"] }).external).toBe(false);
  expect(withCardField(["ticket", "later"], "external", true)).toEqual(["later"]);
});

test("toggling a field keeps ids from newer clients", () => {
  expect(withCardField(["later"], "tags", false)).toEqual(["later", "tags"]);
  expect(withCardField(["later", "tags"], "tags", true)).toEqual(["later"]);
  expect(withCardField(["tags"], "tags", false)).toEqual(["tags"]);
});

test("auto shows the progress summary and falls back to the latest output", () => {
  expect(activityLines("auto", true, true)).toEqual({ progress: true, output: false });
  expect(activityLines("auto", false, true)).toEqual({ progress: false, output: true });
  expect(activityLines("both", true, true)).toEqual({ progress: true, output: true });
  expect(activityLines("progress", false, true)).toEqual({ progress: false, output: false });
  expect(activityLines("output", true, true)).toEqual({ progress: false, output: true });
  expect(activityLines("none", true, true)).toEqual({ progress: false, output: false });
});

test("only a Paseo worktree reads as Worktree; every other kind is Local; no kind shows nothing (§8)", () => {
  expect(cardWorkspace("worktree")).toBe("worktree");
  for (const kind of ["local_checkout", "checkout", "directory"]) expect(cardWorkspace(kind)).toBe("local");
  expect(cardWorkspace(undefined)).toBeNull();
  expect(cardWorkspace("")).toBeNull();
});

const quiet = { questions: 0, permissions: 0, errors: 0, running: 0, starting: 0, unread: 0, total: 1 };
function footer(over: Partial<CardFooterInput> = {}) {
  return cardFooter({
    questions: 0, available: true, wrapped: false, summaryState: "ready", summary: quiet, running: 0, subagents: 0, sessions: 1,
    waiting: 0, archived: false, legacy: false, review: null, sessionsShown: true, snoozed: false, ...over,
  });
}
const kinds = (f: ReturnType<typeof cardFooter>) => f.attention.map((item) => item.kind);

test("questions and approvals merge into one Needs you; errors stay a separate danger item (§2.1)", () => {
  expect(footer({ questions: 1 }).attention).toEqual([{ kind: "needs-you", tone: "needsYou" }]);
  expect(footer({ summary: { ...quiet, permissions: 2 } }).attention).toEqual([{ kind: "needs-you", tone: "needsYou" }]);
  expect(footer({ questions: 1, summary: { ...quiet, questions: 1, permissions: 1, errors: 2 } }).attention).toEqual([
    { kind: "needs-you", tone: "needsYou" },
    { kind: "errors", tone: "danger", count: 2 },
  ]);
  // Session asks count only while the workspace is there and the state is known.
  expect(kinds(footer({ summaryState: "loading", summary: { ...quiet, permissions: 1, errors: 1 } }))).toEqual([]);
});

test("attention items keep their order and survive every switch off (§2.1, §3)", () => {
  const all = footer({ questions: 1, available: false, waiting: 2, archived: true, legacy: true, sessionsShown: false, snoozed: true });
  expect(kinds(all)).toEqual(["needs-you", "workspace-unavailable", "waiting", "archived", "legacy"]);
  expect(all.after).toEqual([{ kind: "snoozed", tone: "muted" }]);
  expect(all.attention.filter((item) => item.kind !== "needs-you").every((item) => item.tone === "muted")).toBe(true);
  expect(kinds(footer({ available: false, wrapped: true, sessionsShown: false }))).toEqual(["wrapped"]);
  expect(footer({ summary: { ...quiet, errors: 1, permissions: 1 }, sessionsShown: false }).attention.map((item) => item.kind)).toEqual(["needs-you", "errors"]);
  expect(footer({ review: { state: "failed" }, sessionsShown: false }).activity).toEqual({ kind: "review", tone: "danger" });
});

test("one activity item: review result, then running, then unread, then Loading (§2.1)", () => {
  const busy = { ...quiet, running: 1, unread: 2 };
  expect(footer({ review: { state: "passed" }, summary: busy }).activity).toEqual({ kind: "review", tone: "muted" });
  expect(footer({ summary: busy }).activity).toEqual({ kind: "running", tone: "muted", count: 1 });
  expect(footer({ summary: { ...quiet, starting: 2 } }).activity).toEqual({ kind: "starting", tone: "muted", count: 2 });
  expect(footer({ summary: { ...quiet, unread: 2 } }).activity).toEqual({ kind: "unread", tone: "muted", count: 2 });
  expect(footer({ summary: undefined, summaryState: "loading" }).activity).toEqual({ kind: "loading", tone: "muted" });
  expect(footer({ summary: undefined, summaryState: "unavailable" }).activity).toEqual({ kind: "state-unavailable", tone: "muted" });
  // No summary yet: the count-only fallback.
  expect(footer({ summary: undefined, running: 1, sessions: 3 }).activity).toEqual({ kind: "running", tone: "muted", count: 1, of: 3 });
  // Only subagents work (SUBAGENTS-SPEC §10).
  expect(footer({ subagents: 2 }).activity).toEqual({ kind: "subagents", tone: "muted", count: 2 });
  // A running review has its own strip, so the session item shows.
  expect(footer({ review: { state: "running" }, summary: busy }).activity?.kind).toBe("running");
});

test("only a failed or sent-back review is coloured", () => {
  expect(footer({ review: { state: "rework" } }).activity?.tone).toBe("danger");
  for (const state of ["passed", "unavailable", "cancelled"]) expect(footer({ review: { state } }).activity?.tone).toBe("muted");
});

test("unread is not shown while Needs you shows", () => {
  expect(footer({ questions: 1, summary: { ...quiet, unread: 3 } }).activity).toBeNull();
  expect(footer({ summary: { ...quiet, permissions: 1, unread: 3 } }).activity).toBeNull();
});

test("the Session activity switch hides running, unread, Loading and the hover row's count", () => {
  const off = footer({ summary: { ...quiet, running: 1, unread: 1, total: 2 }, summaryState: "stale", sessionsShown: false });
  expect(off.activity).toBeNull();
  expect(off).toMatchObject({ sessions: 0, after: [] });
  expect(footer({ summary: { ...quiet, total: 2 }, summaryState: "stale" })).toMatchObject({ sessions: 2, after: [{ kind: "last-known", tone: "muted" }] });
  expect(footer({ summary: undefined, sessions: 3 }).sessions).toBe(3);
  expect(footer({ available: false }).sessions).toBe(0);
});

test("Last known and Snoozed stay on the card face after the activity item (§2.1)", () => {
  const f = footer({ summary: { ...quiet, running: 1 }, summaryState: "stale", snoozed: true });
  expect(f.activity?.kind).toBe("running");
  expect(f.after.map((item) => item.kind)).toEqual(["last-known", "snoozed"]);
  expect(footer({ summaryState: "ready" }).after).toEqual([]);
});
