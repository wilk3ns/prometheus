import type { RateLimitPort } from '@prometheus/infra-ports';

/**
 * The persisted watermark of a watermark-gated sweep (architect M-C1 C1 section 4, carry C-1): `ops.sweep_watermark` replaces a process-local cursor and
 * a fixed look-back window, so a sweep that was down for a day resumes where it stopped instead of missing everything older than its window.
 */
export const SWEEP_KEYS = {
  VAULT_RETENTION_RECOMPUTE: 'vault-retention-recompute',
} as const;
export type SweepKey = (typeof SWEEP_KEYS)[keyof typeof SWEEP_KEYS];

export interface SweepWatermarkPort {
  /** `undefined` before the first successful run. */
  read(key: SweepKey): Promise<{ readonly watermarkAt: Date } | undefined>;
  /** Moves the watermark FORWARD (never back) and stamps `last_success_at = now()` (database clock) with the run id. */
  advance(key: SweepKey, args: { readonly watermarkAt: Date; readonly runId: string }): Promise<void>;
  /** `true` when the last success is older than `olderThanMs` on the database clock; a sweep that never ran is not stale (nothing to resume). */
  isStale(key: SweepKey, olderThanMs: number): Promise<boolean>;
}

/** A tick that is in flight when a row commits can still carry a timestamp older than the run's start: the watermark stays this far behind "now". */
export const WATERMARK_SAFETY_MARGIN_MS = 5 * 60_000;
/** How long one stale alarm silences itself (a stuck sweep would otherwise page every tick). */
export const SWEEP_STALE_REPEAT_MS = 60 * 60_000;

/**
 * The stale-success alarm: `P2 SWEEP_STALE:{key}` when the last successful run is older than TWO periods of the sweep, deduped by a cooldown (one alarm
 * per key per hour, across replicas). The alarm is a log event the ops alert dispatcher already pages on; it opens no ticket (a ticket category is a
 * schema change).
 */
export class SweepStaleGuard {
  constructor(
    private readonly watermarks: SweepWatermarkPort,
    private readonly rateLimit: RateLimitPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async check(key: SweepKey, periodMs: number): Promise<boolean> {
    if (!(await this.watermarks.isStale(key, 2 * periodMs))) return false;
    if (await this.rateLimit.startCooldown(`sweep-stale:${key}`, SWEEP_STALE_REPEAT_MS))
      this.log({ event: `SWEEP_STALE:${key}`, severity: 'P2', key, periodMs });
    return true;
  }
}
