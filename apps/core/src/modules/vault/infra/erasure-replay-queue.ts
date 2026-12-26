import { sql } from 'kysely';
import { toKysely, type Database, type TxScope } from '@prometheus/db';

/**
 * A restore brings back the files AND the rows of the backup, so an erasure that is applied again must queue every object a document can have, not only those its restored row happens to name (a
 * sandbox write that was under way when the backup was taken leaves an object no row points at). The queue is written only by the database (`app_core` has no INSERT on it): deleting a document
 * queues the keys its row holds, so the rows are pointed at their three deterministic keys first. Call it before the account is deleted, in the same transaction.
 */
export async function nameEveryObjectOfApplicantIn(tx: TxScope, applicantId: string): Promise<void> {
  await sql`
    UPDATE vault.document
       SET quarantine_blob = 'doc/' || id::text || '/q',
           clean_blob = 'doc/' || id::text || '/c',
           preview_blob = 'doc/' || id::text || '/p'
     WHERE applicant_id = ${applicantId}::uuid`.execute(toKysely(tx));
}

/** Whose document this is; `undefined` when the restored data has none by that id (its account was erased, or it was uploaded after the backup). */
export async function applicantOfDocument(db: Database, documentId: string): Promise<string | undefined> {
  const rows = await sql<{ applicant_id: string }>`
    SELECT applicant_id FROM vault.document WHERE id = ${documentId}::uuid`.execute(db);
  return rows.rows[0]?.applicant_id;
}

/** The ids of an applicant's documents, read while the rows exist. */
export async function documentIdsOfApplicantIn(tx: TxScope, applicantId: string): Promise<string[]> {
  const rows = await sql<{ id: string }>`
    SELECT id FROM vault.document WHERE applicant_id = ${applicantId}::uuid ORDER BY id`.execute(
    toKysely(tx),
  );
  return rows.rows.map((r) => r.id);
}

/** Queued objects of these documents are due now, with a fresh retry budget: what the backup's queue had given up on is tried again. */
export async function makeErasureDueIn(tx: TxScope, documentIds: readonly string[]): Promise<void> {
  for (const id of documentIds)
    await sql`
      UPDATE vault.blob_erasure_queue SET not_before = now(), attempts = 0
       WHERE starts_with(object_key, ${`doc/${id}/`})`.execute(toKysely(tx));
}
