import { sql, type Kysely } from 'kysely';
import type { DB } from '@prometheus/db';

/**
 * Follows the database instead of a clock: resolves `PARKED` as soon as a backend of this database waits for a lock, or `DONE` as soon
 * as `work` settles without ever having done so. A test that needs "B is now blocked behind A" asks this; the short pause between two
 * looks only paces the polling and decides nothing.
 */
export async function parkedOrDone(db: Kysely<DB>, work: Promise<unknown>): Promise<'PARKED' | 'DONE'> {
  let settled = false;
  const done = (): void => {
    settled = true;
  };
  void work.then(done, done);
  for (;;) {
    const { rows } = await sql<{ n: string }>`
      SELECT count(*) AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(db);
    if (Number(rows[0]?.n) > 0) return 'PARKED';
    if (settled) return 'DONE';
    await new Promise((r) => setTimeout(r, 10));
  }
}
