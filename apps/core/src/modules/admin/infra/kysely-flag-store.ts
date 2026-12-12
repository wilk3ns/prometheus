import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type { FeatureFlagPort } from '../app/ops-ports.js';

/**
 * `ops.system_feature_flag` on the `ops_api_server` pool (column-level UPDATE grants; trigger K, in the database, refuses the write unless a step-up for the flag's
 * action was consumed in the same transaction). Exactly one flag per call, named by the key: there is no multi-row form.
 */
export class KyselyFlagStore implements FeatureFlagPort {
  async set(
    tx: TxScope,
    i: {
      readonly flagKey: string;
      readonly enabled: boolean;
      readonly adminId: string;
      readonly reason: string;
    },
  ): Promise<{ readonly before: boolean; readonly after: boolean } | undefined> {
    const db = toKysely(tx);
    const current = (
      await sql<{
        enabled: boolean;
      }>`SELECT enabled FROM ops.system_feature_flag WHERE flag_key = ${i.flagKey} FOR UPDATE`.execute(db)
    ).rows[0];
    if (current === undefined) return undefined;
    await sql`
      UPDATE ops.system_feature_flag
         SET enabled = ${i.enabled}, source = 'ADMIN', updated_by_admin_id = ${i.adminId}::uuid, reason = ${i.reason}, updated_at = now()
       WHERE flag_key = ${i.flagKey}`.execute(db);
    return { before: current.enabled, after: i.enabled };
  }
}
