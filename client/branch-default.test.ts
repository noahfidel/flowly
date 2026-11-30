import { describe, expect, test } from "vitest";
import type { ConnectorProvider, ExternalSummary } from "../shared/connectors";
import { linearBranchDefault, nextBranchValue } from "./branch-default";

const item = (over: Partial<ExternalSummary>): ExternalSummary => ({
  connectionId: "c1",
  itemType: "issue",
  key: "ENG-42",
  remoteId: "r1",
  url: "https://linear.app/acme/issue/ENG-42",
  summary: "Login",
  status: "Todo",
  statusCategory: "new",
  type: "",
  priority: "",
  assignee: "",
  container: "",
  updated: "2026-11-01T00:00:00.000Z",
  ...over,
});
const ext = (over: Partial<ExternalSummary>, provider: ConnectorProvider = "linear") => ({ item: item(over), provider });

describe("linearBranchDefault", () => {
  test("a Linear issue seeds its trimmed branch name", () => {
    expect(linearBranchDefault([ext({ branchName: " noah/eng-42-login " })])).toBe("noah/eng-42-login");
  });
  test("a non-Linear item gives an empty default", () => {
    expect(linearBranchDefault([ext({ branchName: "x/y", key: "o/r#1" }, "github")])).toBe("");
  });
  test("an issue without a branch name gives an empty default", () => {
    expect(linearBranchDefault([ext({})])).toBe("");
    expect(linearBranchDefault([])).toBe("");
  });
});

describe("nextBranchValue", () => {
  test("attaching fills an empty field", () => {
    expect(nextBranchValue({ current: "", lastDefault: "", nextDefault: "noah/eng-42" })).toBe("noah/eng-42");
  });
  test("removing clears an untouched field", () => {
    expect(nextBranchValue({ current: "noah/eng-42", lastDefault: "noah/eng-42", nextDefault: "" })).toBe("");
  });
  test("a typed value is never overwritten", () => {
    expect(nextBranchValue({ current: "mine", lastDefault: "", nextDefault: "noah/eng-42" })).toBe("mine");
    expect(nextBranchValue({ current: "mine", lastDefault: "noah/eng-42", nextDefault: "" })).toBe("mine");
  });
});
