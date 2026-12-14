import { toKysely, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import type { RecipientHasher } from '../app/ports.js';
import {
  STAFF_MESSAGE_PAYLOAD_KEY,
  STAFF_MESSAGE_TEMPLATE,
  staffMessageIdempotencyKey,
  telegramRecipientRef,
  type StaffDelivery,
} from '../domain/staff-message.js';
import { FRESH_ROW_DUE } from './outbox-due.js';

/**
 * Queues the Telegram push of one staff message INSIDE the admin's transaction, so the push exists exactly when the message committed (a rolled-back request leaves neither).
 * The student has a linked, live chat or has not: an unlinked student reads the reply in the web thread only (`WEB_ONLY`, no row).
 */
export async function enqueueStaffMessageIn(
  tx: TxScope,
  d: { readonly ids: IdGen; readonly hasher: RecipientHasher },
  input: { readonly applicantId: string; readonly conversationMessageId: string },
): Promise<StaffDelivery> {
  const trx = toKysely(tx);
  const chat = (
    await sql<{ chat: string; language: string }>`
      SELECT telegram_chat_id::text AS chat, preferred_language::text AS language FROM identity.applicant
       WHERE id = ${input.applicantId}::uuid AND telegram_chat_id IS NOT NULL AND deletion_requested_at IS NULL`.execute(
      trx,
    )
  ).rows[0];
  if (chat === undefined) return 'WEB_ONLY';
  const locale = chat.language === 'az' || chat.language === 'ru' ? chat.language : 'en';
  await sql`
    INSERT INTO msg.outbox (id, idempotency_key, applicant_id, recipient_role, channel, purpose, recipient_hmac, template_key, locale, payload_json, next_attempt_at)
    VALUES (${d.ids.next()}::uuid, ${staffMessageIdempotencyKey(input.conversationMessageId)}, ${input.applicantId}::uuid, 'APPLICANT', 'TELEGRAM',
            'TRANSACTIONAL', ${d.hasher.hash(telegramRecipientRef(chat.chat))}, ${STAFF_MESSAGE_TEMPLATE}, ${locale},
            ${JSON.stringify({ [STAFF_MESSAGE_PAYLOAD_KEY]: input.conversationMessageId })}::jsonb, ${FRESH_ROW_DUE})
    ON CONFLICT (idempotency_key) DO NOTHING`.execute(trx);
  return 'TELEGRAM_QUEUED';
}
