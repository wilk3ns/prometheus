import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { JobClaimPort } from '../app/job-claim.js';

/** `ops.core_job_claim` (app_core: SELECT, INSERT, UPDATE; the ops-api: nothing), on the database's clock. `claimed_at` says when a job last ran and is not touched by a release. */
export class KyselyJobClaims implements JobClaimPort {
  constructor(private readonly db: Database) {}

  async claim(job: string, ttlMs: number): Promise<boolean> {
    const r = await sql`
      INSERT INTO ops.core_job_claim (job, claimed_until, claimed_at)
      VALUES (${job}, now() + ${ttlMs}::float8 * interval '1 millisecond', now())
      ON CONFLICT (job) DO UPDATE SET claimed_until = EXCLUDED.claimed_until, claimed_at = now()
        WHERE core_job_claim.claimed_until <= now()
      RETURNING 1`.execute(this.db);
    return r.rows.length > 0;
  }

  async release(job: string): Promise<void> {
    await sql`UPDATE ops.core_job_claim SET claimed_until = now() WHERE job = ${job}`.execute(this.db);
  }
}
