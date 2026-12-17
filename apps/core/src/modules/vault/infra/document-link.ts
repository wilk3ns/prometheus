import type { Transaction } from 'kysely';
import { sql } from 'kysely';
import type { DB } from '@prometheus/db';
import { linkDocumentIn, verifyCorrectionsIn } from '../../apps/index.js';

/**
 * Links a VALIDATED document to the checklist items of its slot group and moves every application whose mandatory items are now all validated to READY_TO_SUBMIT
 * (ENG-T5 5.2 WF-04 `link`). One definition for the two callers: the pipeline's own `link` step (its own transaction) and the manual document override of the admin plane
 * (the admin's transaction, which has locked the applicant's applications first: the order the Stage 6 `decision` path takes). Idempotent: replaying it changes nothing.
 */
export async function linkValidatedDocumentIn(
  trx: Transaction<DB>,
  documentId: string,
  asOf: Date,
): Promise<{ readonly validated: number; readonly ready: readonly string[] }> {
  // L4 BEFORE the document read (architect ruling M-3): a withdrawal that commits between the status read and the link would otherwise leave a VALIDATED item on an erased document.
  // The applicant id never changes, so it is read first, unlocked; the callers that already hold the applications re-take the same locks (re-entrant).
  const owner = await trx
    .selectFrom('vault.document')
    .select('applicant_id')
    .where('id', '=', documentId)
    .executeTakeFirst();
  if (owner === undefined) return { validated: 0, ready: [] };
  await trx
    .selectFrom('apps.application')
    .select('id')
    .where('applicant_id', '=', owner.applicant_id)
    .orderBy('id')
    .forUpdate()
    .execute();
  const d = await trx
    .selectFrom('vault.document')
    .select([
      'applicant_id',
      'slot_group_id',
      'size_bytes',
      'mime',
      'report_json',
      'expires_on',
      'validation_status',
    ])
    .where('id', '=', documentId)
    .executeTakeFirst();
  if (d === undefined || d.validation_status !== 'VALIDATED') return { validated: 0, ready: [] };
  const report: unknown = d.report_json;
  const pages =
    typeof report === 'object' && report !== null && 'pages' in report && typeof report.pages === 'number'
      ? report.pages
      : undefined;
  const newer = await sql<{ id: string }>`
    SELECT n.id FROM vault.document n
     WHERE n.slot_group_id = ${d.slot_group_id}::uuid AND n.id <> ${documentId}::uuid
       AND n.validation_status = 'VALIDATED' AND n.clean_blob IS NOT NULL
       AND n.created_at > (SELECT created_at FROM vault.document WHERE id = ${documentId}::uuid)`.execute(
    trx,
  );
  const out = await linkDocumentIn(trx, {
    applicantId: d.applicant_id,
    slotGroupId: d.slot_group_id,
    document: {
      id: documentId,
      sizeBytes: Number(d.size_bytes),
      mime: d.mime,
      pages,
      expiresOn: d.expires_on ?? undefined,
    },
    newerDocumentIds: new Set(newer.rows.map((r) => r.id)),
    asOf,
  });
  // FO-T6-2: a VALIDATED corrected document verifies the OPEN correction requests of its slot group (the checklist stays untouched)
  await verifyCorrectionsIn(trx, d.applicant_id, d.slot_group_id, documentId);
  return { validated: out.validated, ready: out.ready };
}
