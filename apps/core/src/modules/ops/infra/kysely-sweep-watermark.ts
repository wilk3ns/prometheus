import { sql } from 'kysely';
import { PG_INSUFFICIENT_PRIVILEGE, pgErrorCode, type Database } from '@prometheus/db';
import {
  DEFAULT_MAX_PASS_PERIODS,
  SweepNoProgressError,
  SweepNotSeededError,
  WATERMARK_SAFETY_MARGIN_MS,
  type SweepCursor,
  type SweepKey,
  type SweepState,
  type SweepWatermarkPort,
} from '../app/sweep-watermark.js';

/**
 * `ops.sweep_watermark` over `app_core` (SELECT, UPDATE; no INSERT: the row of a sweep is seeded by its migration). The database owns the invariants
 * (`guard_sweep_watermark`: no regression, no cursor that stands still, `last_success_at` stamped by the database clock, no watermark in the future).
 */
export class KyselySweepWatermark implements SweepWatermarkPort {
  constructor(private readonly db: Database) {}

  async read(key: SweepKey): Promise<SweepState> {
    const row = (
      await sql<{
        watermark_at: string;
        cursor_at: string | null;
        cursor_applicant_id: string | null;
        pass_started_at: string | null;
      }>`
        SELECT watermark_at::text AS watermark_at, cursor_at::text AS cursor_at, cursor_applicant_id::text AS cursor_applicant_id,
               pass_started_at::text AS pass_started_at
          FROM ops.sweep_watermark WHERE sweep_key = ${key}`.execute(this.db)
    ).rows[0];
    if (row === undefined) throw new SweepNotSeededError(key);
    return {
      watermarkAtText: row.watermark_at,
      ...(row.cursor_at === null || row.cursor_applicant_id === null || row.pass_started_at === null
        ? {}
        : {
            cursor: { atText: row.cursor_at, applicantId: row.cursor_applicant_id },
            passStartedAtText: row.pass_started_at,
          }),
    };
  }

  async completePass(
    key: SweepKey,
    args: { readonly passStartedAtText: string; readonly runId: string },
  ): Promise<void> {
    const updated = await sql`
      UPDATE ops.sweep_watermark
         SET watermark_at = GREATEST(watermark_at, ${args.passStartedAtText}::timestamptz - make_interval(secs => ${WATERMARK_SAFETY_MARGIN_MS / 1000})),
             cursor_at = NULL, cursor_applicant_id = NULL, pass_started_at = NULL, last_run_id = ${args.runId}::uuid
       WHERE sweep_key = ${key}`.execute(this.db);
    if (Number(updated.numAffectedRows ?? 0) !== 1) throw new SweepNotSeededError(key);
  }

  async savePartial(
    key: SweepKey,
    args: { readonly cursor: SweepCursor; readonly passStartedAtText: string; readonly runId: string },
  ): Promise<void> {
    try {
      const updated = await sql`
        UPDATE ops.sweep_watermark
           SET cursor_at = ${args.cursor.atText}::timestamptz, cursor_applicant_id = ${args.cursor.applicantId}::uuid,
               pass_started_at = ${args.passStartedAtText}::timestamptz, last_run_id = ${args.runId}::uuid
         WHERE sweep_key = ${key}`.execute(this.db);
      if (Number(updated.numAffectedRows ?? 0) !== 1) throw new SweepNotSeededError(key);
    } catch (error) {
      if (
        pgErrorCode(error) === PG_INSUFFICIENT_PRIVILEGE &&
        error instanceof Error &&
        error.message === 'SWEEP_NO_PROGRESS'
      )
        throw new SweepNoProgressError(key);
      throw error;
    }
  }

  async isStale(
    key: SweepKey,
    args: { readonly periodMs: number; readonly maxPassPeriods?: number },
  ): Promise<boolean> {
    const lastSuccessMs = 2 * args.periodMs;
    const lastPassMs = (args.maxPassPeriods ?? DEFAULT_MAX_PASS_PERIODS) * args.periodMs;
    const row = (
      await sql<{ stale: boolean }>`
        SELECT (last_success_at < now() - make_interval(secs => ${lastSuccessMs / 1000})
                OR last_completed_at < now() - make_interval(secs => ${lastPassMs / 1000})) AS stale
          FROM ops.sweep_watermark WHERE sweep_key = ${key}`.execute(this.db)
    ).rows[0];
    return row === undefined || row.stale;
  }
}
