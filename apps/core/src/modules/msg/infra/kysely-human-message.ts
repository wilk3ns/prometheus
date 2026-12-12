import { pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { scrubText, type IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import type { RecipientHasher } from '../app/ports.js';
import type { StaffDelivery } from '../domain/staff-message.js';
import { enqueueStaffMessageIn } from './staff-message-outbox.js';

export type StaffMessageOutcome =
  | { readonly kind: 'SENT'; readonly messageId: string; readonly delivery: StaffDelivery }
  | { readonly kind: 'REPLAY'; readonly messageId: string }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'NO_TAKEOVER' };

/**
 * `POST /admin/applicants/:applicantId/messages` on the msg side (docs/08 Module 3): a staff reply in the student's thread, written INSIDE the admin transaction. It exists only
 * while the human takeover is active: this adapter answers `NO_TAKEOVER` first, and the row's own trigger (`msg.guard_human_message`, 0024) refuses any other writer. The content
 * is scrubbed of card, IBAN, passport and FIN numbers before it is stored (the column is `content_scrubbed`), and a retry with the same `client_message_id` is the same message. A student with a linked Telegram chat also gets ONE outbox row in the same transaction (the dispatcher pushes the stored text through the student bot).
 */
export class KyselyHumanMessages {
  constructor(
    private readonly ids: IdGen,
    private readonly hasher: RecipientHasher,
  ) {}

  async send(
    tx: TxScope,
    input: {
      readonly applicantId: string;
      readonly adminId: string;
      readonly clientMessageId: string;
      readonly content: string;
    },
  ): Promise<StaffMessageOutcome> {
    const trx = toKysely(tx);
    const thread = await sql<{ id: string; active: boolean }>`
      SELECT t.id, t.human_takeover_active AS active FROM msg.conversation_thread t
       WHERE t.applicant_id = ${input.applicantId}::uuid FOR UPDATE`.execute(trx);
    const row = thread.rows[0];
    if (row === undefined) {
      const applicant = await trx
        .selectFrom('identity.applicant')
        .select('id')
        .where('id', '=', input.applicantId)
        .executeTakeFirst();
      return applicant === undefined ? { kind: 'NOT_FOUND' } : { kind: 'NO_TAKEOVER' };
    }
    const key = `ops:${input.clientMessageId}`;
    const existing = await trx
      .selectFrom('msg.conversation_message')
      .select(['id', 'applicant_id', 'admin_user_id'])
      .where('idempotency_key', '=', key)
      .executeTakeFirst();
    if (existing !== undefined)
      return existing.applicant_id === input.applicantId && existing.admin_user_id === input.adminId
        ? { kind: 'REPLAY', messageId: existing.id }
        : { kind: 'NO_TAKEOVER' };
    if (!row.active) return { kind: 'NO_TAKEOVER' };
    const id = this.ids.next();
    try {
      await sql`
        INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
        VALUES (${id}::uuid, ${row.id}::uuid, ${input.applicantId}::uuid, 'OPS_CONSOLE', 'OUTBOUND_HUMAN', ${scrubText(input.content).text},
                ${input.adminId}::uuid, ${key})`.execute(trx);
    } catch (error) {
      if (pgErrorCode(error) === '42501') return { kind: 'NO_TAKEOVER' };
      throw error;
    }
    await sql`UPDATE msg.conversation_thread SET last_message_at = now() WHERE id = ${row.id}::uuid`.execute(
      trx,
    );
    const delivery = await enqueueStaffMessageIn(
      tx,
      { ids: this.ids, hasher: this.hasher },
      { applicantId: input.applicantId, conversationMessageId: id },
    );
    return { kind: 'SENT', messageId: id, delivery };
  }
}
