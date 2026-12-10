import { sql } from 'kysely';
import type { Database } from '@prometheus/db';
import type { SweepKey, SweepWatermarkPort } from '../app/sweep-watermark.js';

/** `ops.sweep_watermark` over `app_core` (SELECT, INSERT, UPDATE): the row of a sweep is written only by that sweep. */
export class KyselySweepWatermark implements SweepWatermarkPort {
  constructor(private readonly db: Database) {}

  async read(key: SweepKey): Promise<{ readonly watermarkAt: Date } | undefined> {
    const row = (
      await sql<{
        watermark_at: Date;
      }>`SELECT watermark_at FROM ops.sweep_watermark WHERE sweep_key = ${key}`.execute(this.db)
    ).rows[0];
    return row === undefined ? undefined : { watermarkAt: row.watermark_at };
  }

  async advance(key: SweepKey, args: { readonly watermarkAt: Date; readonly runId: string }): Promise<void> {
    await sql`
      INSERT INTO ops.sweep_watermark (sweep_key, watermark_at, last_success_at, last_run_id)
      VALUES (${key}, ${args.watermarkAt}, now(), ${args.runId}::uuid)
      ON CONFLICT (sweep_key) DO UPDATE
         SET watermark_at = GREATEST(ops.sweep_watermark.watermark_at, EXCLUDED.watermark_at),
             last_success_at = now(), last_run_id = EXCLUDED.last_run_id`.execute(this.db);
  }

  async isStale(key: SweepKey, olderThanMs: number): Promise<boolean> {
    const row = (
      await sql<{ stale: boolean }>`
        SELECT last_success_at < now() - make_interval(secs => ${olderThanMs / 1000}) AS stale
          FROM ops.sweep_watermark WHERE sweep_key = ${key}`.execute(this.db)
    ).rows[0];
    return row?.stale === true;
  }
}
