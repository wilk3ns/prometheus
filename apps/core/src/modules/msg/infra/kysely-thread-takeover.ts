import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';

/**
 * The write side of the human-takeover flag of `msg.conversation_thread` (T6 M-C1). It runs INSIDE the admin plane's transaction (the step-up, the
 * flag and the audit row commit together) on the `ops_api_server`, which inherits the `app_core` grants on the table. The thread row is created on
 * the first takeover of an applicant who has not talked to the counselor yet. `takeover_admin_id` names the admin while the flag is on.
 */
export class KyselyThreadTakeover {
  constructor(private readonly ids: IdGen) {}

  async set(
    tx: TxScope,
    input: {
      readonly applicantId: string;
      readonly active: boolean;
      readonly adminId: string;
      readonly reasonCode: string;
    },
  ): Promise<{ readonly wasActive: boolean } | undefined> {
    const trx = toKysely(tx);
    const applicant =
      await sql`SELECT 1 FROM identity.applicant WHERE id = ${input.applicantId}::uuid`.execute(trx);
    if (applicant.rows.length === 0) return undefined;
    await sql`
      INSERT INTO msg.conversation_thread (id, applicant_id) VALUES (${this.ids.next()}::uuid, ${input.applicantId}::uuid)
      ON CONFLICT (applicant_id) DO NOTHING`.execute(trx);
    const previous = (
      await sql<{ human_takeover_active: boolean }>`
        SELECT human_takeover_active FROM msg.conversation_thread WHERE applicant_id = ${input.applicantId}::uuid FOR UPDATE`.execute(
        trx,
      )
    ).rows[0];
    const wasActive = previous?.human_takeover_active === true;
    if (wasActive !== input.active) {
      await sql`
        UPDATE msg.conversation_thread
           SET human_takeover_active = ${input.active},
               takeover_admin_id = ${input.active ? input.adminId : null}::uuid,
               takeover_started_at = ${input.active ? sql`now()` : null},
               takeover_reason_code = ${input.active ? input.reasonCode : null}
         WHERE applicant_id = ${input.applicantId}::uuid`.execute(trx);
    }
    return { wasActive };
  }
}
