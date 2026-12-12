/**
 * The WF-21 sweep's decision for a document stuck in VALIDATING (TC-18 6.3): the engine's own workflow table (`runsOf`) decides, never a
 * clock window. Any queued or running run, of any replica and however old, means leave it; otherwise the next run id follows the highest
 * run so far, and past `maxRedrives` a human is paged instead.
 */
/** A document is re-driven at most this many times (runs r1..r6); then a human is paged. */
export const MAX_REDRIVES = 6;

export type RedrivePlan =
  | { readonly kind: 'SKIP_ACTIVE' }
  | { readonly kind: 'EXHAUSTED'; readonly runs: number }
  | { readonly kind: 'RESTART'; readonly run: number };

export function planRedrive(
  runs: { readonly active: boolean; readonly highestRun: number },
  maxRedrives: number,
): RedrivePlan {
  if (runs.active) return { kind: 'SKIP_ACTIVE' };
  const next = Math.max(1, runs.highestRun + 1);
  return next > maxRedrives ? { kind: 'EXHAUSTED', runs: runs.highestRun } : { kind: 'RESTART', run: next };
}
