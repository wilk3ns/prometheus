import type { RateLimitPort } from '@prometheus/infra-ports';

/**
 * The persisted state of a watermark-gated sweep (architect M-C1 C1 section 4, carry C-1; M-C2 C2 section 4, reviewer M-4): `ops.sweep_watermark` replaces a
 * process-local cursor and a fixed look-back window, so a sweep that was down for a day resumes where it stopped instead of missing everything older than
 * its window. A PASS is one walk of every row changed since the watermark; it may span several runs (each walks a bounded number of batches), and the row
 * remembers the keyset cursor and the start of the pass between them. The watermark moves only when a pass COMPLETES.
 *
 * Every instant travels as the database's own TEXT form and is bound back as `::timestamptz`: `updated_at` has microsecond precision, a JS `Date` has
 * millisecond precision, and a cursor truncated on the way would re-admit the same tie group of rows on every batch (the stall of reviewer M-4).
 */
export const SWEEP_KEYS = {
  VAULT_RETENTION_RECOMPUTE: 'vault-retention-recompute',
} as const;
export type SweepKey = (typeof SWEEP_KEYS)[keyof typeof SWEEP_KEYS];

export interface SweepCursor {
  readonly atText: string;
  readonly applicantId: string;
}

export interface SweepState {
  readonly watermarkAtText: string;
  /** Set between the runs of one pass. */
  readonly cursor?: SweepCursor;
  /** Set exactly when `cursor` is: the database instant the pass began (the next watermark is this minus the safety margin). */
  readonly passStartedAtText?: string;
}

/** The row of a sweep is seeded by its migration: a missing row is a deployment fault, never "the first run". */
export class SweepNotSeededError extends Error {
  override readonly name = 'SweepNotSeededError';
  constructor(readonly key: SweepKey) {
    super(`ops.sweep_watermark has no row for ${key}`);
  }
}

/** The database refused a run that did not move the cursor forward (`SWEEP_NO_PROGRESS`): a stalled run must not stamp success. */
export class SweepNoProgressError extends Error {
  override readonly name = 'SweepNoProgressError';
  constructor(readonly key: SweepKey) {
    super(`the sweep ${key} did not advance its cursor`);
  }
}

export interface SweepWatermarkPort {
  /** Throws {@link SweepNotSeededError}. */
  read(key: SweepKey): Promise<SweepState>;
  /**
   * Ends a pass: the watermark moves forward (never back) to the pass start minus the safety margin, the cursor and the pass start clear, and the
   * database stamps `last_success_at` and `last_completed_at`. UPDATE only: zero rows is {@link SweepNotSeededError}.
   */
  completePass(
    key: SweepKey,
    args: { readonly passStartedAtText: string; readonly runId: string },
  ): Promise<void>;
  /** Ends a run that did not finish its pass: stores the keyset cursor (it must have moved: {@link SweepNoProgressError}) and the pass start; the watermark stays. */
  savePartial(
    key: SweepKey,
    args: { readonly cursor: SweepCursor; readonly passStartedAtText: string; readonly runId: string },
  ): Promise<void>;
  /**
   * `true` when the last success is older than TWO periods of the sweep (a sweep that stopped running or stalled) or the last COMPLETED pass is older than
   * `maxPassPeriods` periods (a pass that never converges); on the database clock. A missing row is stale.
   */
  isStale(
    key: SweepKey,
    args: { readonly periodMs: number; readonly maxPassPeriods?: number },
  ): Promise<boolean>;
}

/** A pass that has not completed after this many sweep periods does not converge: the alarm fires although every run succeeded. */
export const DEFAULT_MAX_PASS_PERIODS = 6;

/** A tick that is in flight when a row commits can still carry a timestamp older than the run's start: the watermark stays this far behind "now". */
export const WATERMARK_SAFETY_MARGIN_MS = 5 * 60_000;
/** How long one stale alarm silences itself (a stuck sweep would otherwise page every tick). */
export const SWEEP_STALE_REPEAT_MS = 60 * 60_000;

/**
 * The stale-success alarm: `P2 SWEEP_STALE:{key}` when the last successful run is older than TWO periods of the sweep or the last completed pass older than
 * {@link DEFAULT_MAX_PASS_PERIODS} periods, deduped by a cooldown (one alarm per key per hour, across replicas). The alarm is a log event the ops alert
 * dispatcher already pages on; it opens no ticket (a ticket category is a schema change).
 */
export class SweepStaleGuard {
  constructor(
    private readonly watermarks: SweepWatermarkPort,
    private readonly rateLimit: RateLimitPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async check(key: SweepKey, periodMs: number): Promise<boolean> {
    if (!(await this.watermarks.isStale(key, { periodMs }))) return false;
    if (await this.rateLimit.startCooldown(`sweep-stale:${key}`, SWEEP_STALE_REPEAT_MS))
      this.log({ event: `SWEEP_STALE:${key}`, severity: 'P2', key, periodMs });
    return true;
  }
}
