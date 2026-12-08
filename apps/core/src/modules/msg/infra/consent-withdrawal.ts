import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';

type Trx = Transaction<DB>;

export type MarketingKind = 'MARKETING_EMAIL' | 'MARKETING_TELEGRAM' | 'MARKETING_WHATSAPP';
export const ALL_MARKETING_KINDS: readonly MarketingKind[] = [
  'MARKETING_EMAIL',
  'MARKETING_TELEGRAM',
  'MARKETING_WHATSAPP',
];

/** The outbox channel each marketing consent governs (WhatsApp has no outbox channel yet). */
const CHANNEL_OF: Readonly<Record<MarketingKind, 'EMAIL' | 'TELEGRAM' | null>> = {
  MARKETING_EMAIL: 'EMAIL',
  MARKETING_TELEGRAM: 'TELEGRAM',
  MARKETING_WHATSAPP: null,
};

/**
 * System-written marketing withdrawals (one-click unsubscribe, COMPLAINT, Telegram STOP): ONE definition. Per kind, a withdrawal row
 * records the consent statement being withdrawn: copy key, hash and locale come from the latest row, so the triple is guaranteed consistent
 * (TC-21 A-6). No grant, or already withdrawn: no row. The queued marketing rows of the governed channels are suppressed either way (the
 * gate already refuses them at dispatch). Returns how many withdrawal rows were written.
 */
export async function withdrawMarketingIn(
  trx: Trx,
  nextId: () => string,
  applicantId: string,
  kinds: readonly MarketingKind[],
): Promise<number> {
  let written = 0;
  for (const kind of kinds) {
    const inserted = await sql`
      INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale)
      SELECT ${nextId()}::uuid, c.applicant_id, c.consent_kind, false, c.copy_key, c.copy_sha256, c.locale
        FROM (SELECT * FROM identity.consent_record WHERE applicant_id = ${applicantId}::uuid AND consent_kind = ${kind}
               ORDER BY created_at DESC, id DESC LIMIT 1) c
       WHERE c.granted RETURNING 1`.execute(trx);
    written += inserted.rows.length;
  }
  const channels = kinds.flatMap((kind) => CHANNEL_OF[kind] ?? []);
  if (channels.length > 0)
    await sql`UPDATE msg.outbox SET status = 'SUPPRESSED', recipient_override_ciphertext = NULL, next_attempt_at = NULL
               WHERE applicant_id = ${applicantId}::uuid AND purpose = 'MARKETING' AND channel = ANY(${channels}::text[])
                 AND status IN ('QUEUED','BOUNCED_SOFT')`.execute(trx);
  return written;
}
