import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';

/**
 * The write side of the human-takeover flag of `msg.conversation_thread` (T6 M-C1). It runs INSIDE the admin plane's transaction (the step-up, the
 * flag and the audit row commit together) as one call of `msg.api_set_takeover` (0043), the only way the ops-api login may write the flag or create a thread: the
 * definer proves that exactly these arguments were signed. The thread row is created on the first takeover of an applicant who has not talked to the counselor yet.
 */
export class KyselyThreadTakeover {
  constructor(private readonly ids: IdGen) {}

  async set(
    tx: TxScope,
    input: {
      readonly applicantId: string;
      readonly active: boolean;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reasonCode: string;
      readonly reason: string;
    },
  ): Promise<{ readonly wasActive: boolean } | undefined> {
    const { rows } = await sql<{ was_active: boolean | null }>`
      SELECT msg.api_set_takeover(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${this.ids.next()}::uuid, ${input.applicantId}::uuid,
                                  ${input.active}::boolean, ${input.reasonCode}::text, ${input.reason}::text) AS was_active`.execute(
      toKysely(tx),
    );
    const wasActive = rows[0]?.was_active ?? null;
    return wasActive === null ? undefined : { wasActive };
  }
}
