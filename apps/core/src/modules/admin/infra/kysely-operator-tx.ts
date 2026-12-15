import { OpsRoleError, asTxScope, runTx, toKysely, type Database, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { PROVISIONING_IP_HMAC, PROVISIONING_ROLE } from '../app/enrollment-service.js';
import type { OperatorTx } from '../app/operator-re-resolve.js';

/**
 * The transaction of an operator CLI on the `migrator` login (`connectAsMigratorCli`, the way `ops:admin` runs): every transaction re-asserts `current_user` before it writes, so a recycled
 * connection that is not the migrator fails closed, and its audit row is the append-only `ops.admin_audit_log` entry of a session-less actor (`admin_user_id` NULL, role `PROVISIONING_CLI`).
 */
export class KyselyOperatorTx implements OperatorTx {
  constructor(private readonly db: Database) {}

  run<T>(work: (tx: TxScope) => Promise<T>): Promise<T> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const who = (await sql<{ current_user: string }>`SELECT current_user`.execute(trx)).rows[0]
        ?.current_user;
      if (who !== 'migrator') throw new OpsRoleError('an operator CLI runs as the migrator role only');
      return work(asTxScope(trx));
    });
  }

  async appendAudit(
    tx: TxScope,
    a: {
      readonly eventUuid: string;
      readonly action: string;
      readonly targetType: string;
      readonly targetId: string;
      readonly before: unknown;
      readonly after: unknown;
      readonly reason: string;
    },
  ): Promise<void> {
    await sql`
      INSERT INTO ops.admin_audit_log (event_uuid, admin_user_id, admin_role, action, target_type, target_id, before_json, after_json,
                                       reason, step_up_challenge_sha256, ip_hmac)
      VALUES (${a.eventUuid}::uuid, NULL, ${PROVISIONING_ROLE}, ${a.action}, ${a.targetType}, ${a.targetId},
              ${a.before === null ? null : JSON.stringify(a.before)}::jsonb, ${a.after === null ? null : JSON.stringify(a.after)}::jsonb,
              ${a.reason}, NULL, ${PROVISIONING_IP_HMAC})`.execute(toKysely(tx));
  }
}
