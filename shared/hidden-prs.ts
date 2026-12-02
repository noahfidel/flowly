import { z } from "zod";

/**
 * Hiding a PR from the board's pull requests menu (PR-MENU-SPEC D11, D28): entries are stored per card and trimmed PR URL,
 * and a PR is hidden on every card once any entry names the same PR (`hiddenPrSet` in `pr-rows.ts`). The PR stays linked
 * to its cards; only the menu and its count leave it out.
 */
export const hiddenPrLimits = { records: 2000, url: 2000 } as const;

export const hiddenPrSchema = z.strictObject({
  taskId: z.string().min(1).max(200),
  url: z.string().min(1).max(hiddenPrLimits.url),
  hiddenAt: z.string().datetime(),
});
export type HiddenPr = z.infer<typeof hiddenPrSchema>;

export const hidePrInput = z.strictObject({ taskId: z.string().min(1).max(200), url: z.string().trim().min(1).max(hiddenPrLimits.url) });
export type HidePrInput = z.infer<typeof hidePrInput>;
export const restorePrInput = hidePrInput;
export type RestorePrInput = HidePrInput;
