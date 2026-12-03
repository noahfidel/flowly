// Shared with the daemon count-only sidebar read; one rule for every surface.
export * from "../shared/attention";

/**
 * The count to show: null when it was never loaded (`updatedAt` 0) or its last successful read is older than
 * `maxAgeMs`, so a hung or failing read never keeps an old number on screen (DISPATCHER-SPEC §9.4).
 */
export function freshCount(count: number | null | undefined, updatedAt: number, now: number, maxAgeMs = 15_000): number | null {
  if (count == null || !updatedAt || now - updatedAt > maxAgeMs) return null;
  return count;
}
