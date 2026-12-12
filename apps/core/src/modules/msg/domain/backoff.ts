/** Outbox retry (TC-19 F-19): 30 s, 2 m, 10 m, 1 h, then hourly; the 20th failed attempt is terminal (`FAILED`). */
export const MAX_ATTEMPTS = 20;
const SCHEDULE_MS = [30_000, 120_000, 600_000, 3_600_000] as const;

/** Delay before attempt `failedAttempts + 1` (`failedAttempts >= 1`), or `null` when the budget is spent. */
export function retryDelayMs(failedAttempts: number): number | null {
  if (!Number.isInteger(failedAttempts) || failedAttempts < 1)
    throw new RangeError('failedAttempts is a positive integer');
  if (failedAttempts >= MAX_ATTEMPTS) return null;
  return SCHEDULE_MS[Math.min(failedAttempts, SCHEDULE_MS.length) - 1] ?? 3_600_000;
}
