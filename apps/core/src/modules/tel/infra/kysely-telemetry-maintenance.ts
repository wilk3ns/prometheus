import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { AnalyticsOptOutPort, ApplicantDirectory, TelemetryMaintenance } from '../app/ports.js';

/** The `tel.*` SECURITY DEFINER functions of migration 0017 that `app_core` may execute (partition upkeep, view refresh, session stitch). */
export class KyselyTelemetryMaintenance implements TelemetryMaintenance {
  constructor(private readonly db: Database) {}

  async ensureMonthlyPartitions(monthsAhead: number): Promise<number> {
    const r = (
      await sql<{ n: number }>`SELECT tel.ensure_monthly_partitions(${monthsAhead}::integer) AS n`.execute(
        this.db,
      )
    ).rows[0];
    return r?.n ?? 0;
  }

  async dropExpiredPartitions(): Promise<number> {
    const r = (await sql<{ n: number }>`SELECT tel.drop_expired_partitions() AS n`.execute(this.db)).rows[0];
    return r?.n ?? 0;
  }

  async refreshObservatoryViews(): Promise<void> {
    await sql`SELECT tel.refresh_observatory_views()`.execute(this.db);
  }

  async stitchSession(sessionId: string, applicantId: string): Promise<number> {
    const r = (
      await sql<{
        n: number;
      }>`SELECT tel.fn_stitch_session_applicant(${sessionId}::uuid, ${applicantId}::uuid) AS n`.execute(
        this.db,
      )
    ).rows[0];
    return r?.n ?? 0;
  }
}

/** The one analytics switch of an applicant (READ here: identity owns the write, `PATCH /me/privacy`). */
export class KyselyAnalyticsOptOut implements AnalyticsOptOutPort {
  constructor(private readonly db: Database) {}

  async isOptedOut(applicantId: string): Promise<boolean> {
    const r = (
      await sql<{ analytics_opt_out: boolean }>`
        SELECT analytics_opt_out FROM identity.applicant WHERE id = ${applicantId}::uuid`.execute(this.db)
    ).rows[0];
    // an unknown applicant is treated as opted out: nothing is recorded for it
    return r === undefined || r.analytics_opt_out;
  }
}

/** Which applicants still exist (read from `identity.applicant` by primary key, as `KyselyAnalyticsOptOut` does). */
export class KyselyApplicantDirectory implements ApplicantDirectory {
  constructor(private readonly db: Database) {}

  async existing(applicantIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (applicantIds.length === 0) return new Set();
    const rows = (
      await sql<{ id: string }>`
        SELECT id FROM identity.applicant WHERE id = ANY(${sql.val([...applicantIds])}::uuid[])`.execute(
        this.db,
      )
    ).rows;
    return new Set(rows.map((r) => r.id));
  }
}
