import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { OpsLockHolder, OpsLockHolders } from '../app/ops-lock-watchdog.js';

/**
 * Which sessions of the ops-api login hold a lock, read as `app_core` (`pg_locks`, and the login and database of a backend, are visible to every role; its query, `backend_start` and `xact_start` are NULL
 * without `pg_read_all_stats`), and the one act on it: `ops.terminate_ops_session` (0046), which checks the same again.
 */
export class KyselyOpsLockHolders implements OpsLockHolders {
  constructor(private readonly db: Database) {}

  async holders(): Promise<readonly OpsLockHolder[]> {
    const { rows } = await sql<OpsLockHolder>`
      SELECT l.pid, max(l.virtualtransaction) AS transaction, bool_or(l.locktype = 'advisory') AS advisory
        FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
       WHERE a.usename = 'ops_api_server' AND a.datname = current_database()
         AND l.granted AND l.locktype <> 'virtualxid'
       GROUP BY l.pid`.execute(this.db);
    return rows;
  }

  async terminate(pid: number): Promise<boolean> {
    const { rows } = await sql<{
      ended: boolean;
    }>`SELECT ops.terminate_ops_session(${pid}::integer) AS ended`.execute(this.db);
    return rows[0]?.ended === true;
  }
}
