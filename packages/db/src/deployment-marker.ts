import { sql, type Kysely } from 'kysely';
import type { DB } from './generated/db.js';

/**
 * Reads `ops.deployment_marker` (migration 0034, A1 H-2): did a rehearsal ever run in this database? Implements `DeploymentMarkerPort` of `@prometheus/infra-ports` structurally (this package
 * depends on no port package). Core, ops-api and the curator hold SELECT on the table; only the migrate one-shot writes it. A missing singleton row is read as "unknown", which refuses
 * (`false` would let a live boot proceed over data nobody can vouch for).
 */
export class KyselyDeploymentMarker {
  constructor(private readonly db: Kysely<DB>) {}

  async rehearsalEver(): Promise<boolean> {
    const { rows } = await sql<{ rehearsal_ever: boolean }>`
      SELECT rehearsal_ever FROM ops.deployment_marker WHERE singleton`.execute(this.db);
    const row = rows[0];
    if (row === undefined)
      throw new Error('ops.deployment_marker has no row: the migrations are not applied');
    return row.rehearsal_ever;
  }
}
