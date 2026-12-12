import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';

type Trx = Transaction<DB>;

export type MarketingKind = 'MARKETING_EMAIL' | 'MARKETING_TELEGRAM' | 'MARKETING_WHATSAPP';
export const ALL_MARKETING_KINDS: readonly MarketingKind[] = [
  'MARKETING_EMAIL',
  'MARKETING_TELEGRAM',
  'MARKETING_WHATSAPP',
];

/**
 * System-written marketing withdrawals (one-click unsubscribe, COMPLAINT, Telegram STOP): the ONLY writer of those ledger rows, so the
 * consent ledger has one owner (architect F3 of M-A2). Per kind, a withdrawal row records the consent statement being withdrawn: copy key,
 * hash and locale come from the latest row, so the triple is guaranteed consistent (TC-21 A-6). No grant, or already withdrawn: no row.
 * Returns how many withdrawal rows were written; what else a withdrawal stops (queued messages) belongs to the module that owns them.
 */
export async function withdrawMarketingConsentIn(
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
  return written;
}
