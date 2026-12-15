import type { DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';

/**
 * The explicit GDPR Art. 9(2)(a) consent a health document is uploaded under (ENG-T7 M-Q A): ONE append-only `identity.consent_record` row per upload, written in the SAME transaction as the
 * document row. Who (the applicant), when (`created_at`), which text (key + SHA-256 + locale) and which upload (document and slot group). The consent ledger has one owner, so this is its writer for the kind.
 */
export async function appendHealthUploadConsentIn(
  trx: Transaction<DB>,
  nextId: () => string,
  consent: {
    readonly applicantId: string;
    readonly documentId: string;
    readonly slotGroupId: string;
    readonly copyKey: string;
    readonly copySha256: string;
    readonly locale: string;
  },
): Promise<void> {
  await sql`
    INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, document_id, slot_group_id)
    VALUES (${nextId()}::uuid, ${consent.applicantId}::uuid, 'ART9_HEALTH_UPLOAD', true, ${consent.copyKey}, ${consent.copySha256}, ${consent.locale}, ${consent.documentId}::uuid, ${consent.slotGroupId}::uuid)`.execute(
    trx,
  );
}
