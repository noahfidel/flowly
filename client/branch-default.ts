import { familyOf, type ConnectorProvider, type ExternalSummary } from "../shared/connectors";

/**
 * The New branch default of a worktree card (START-CARD-SPEC §6): the Linear branch of the first attached Linear
 * issue, "" when there is none or it has no branch name.
 */
export function linearBranchDefault(externals: { item: ExternalSummary; provider: ConnectorProvider }[]): string {
  const found = externals.find((x) => familyOf(x.provider) === "linear" && x.item.itemType === "issue");
  return found?.item.branchName?.trim() || "";
}

/** The field follows its default only while the user has not typed their own value. */
export function nextBranchValue(input: { current: string; lastDefault: string; nextDefault: string }): string {
  return input.current === input.lastDefault ? input.nextDefault : input.current;
}
