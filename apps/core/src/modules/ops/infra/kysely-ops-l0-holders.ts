import { L0_ADVISORY_KEY, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { OpsL0Holder, OpsL0Holders } from '../app/l0-watchdog.js';

/** Who holds L0, read as `app_core` (`pg_locks` and a backend's login are visible to every role; its query, `backend_start` and `xact_start` are NULL without `pg_read_all_stats`), and the one act on it: `ops.terminate_ops_l0_holder` (0041), which checks again. */
export class KyselyOpsL0Holders implements OpsL0Holders {
  constructor(private readonly db: Database) {}

  async holders(): Promise<readonly OpsL0Holder[]> {
    const { rows } = await sql<OpsL0Holder>`
      SELECT DISTINCT l.pid, l.virtualtransaction AS transaction
        FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory' AND l.classid = ${L0_ADVISORY_KEY.classId} AND l.objid = ${L0_ADVISORY_KEY.objectId} AND l.objsubid = 2 AND l.granted
         AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
         AND a.usename = 'ops_api_server'`.execute(this.db);
    return rows;
  }

  async terminate(pid: number): Promise<boolean> {
    const { rows } = await sql<{
      ended: boolean;
    }>`SELECT ops.terminate_ops_l0_holder(${pid}::integer) AS ended`.execute(this.db);
    return rows[0]?.ended === true;
  }
}
