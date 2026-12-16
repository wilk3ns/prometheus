import { randomUUID } from 'node:crypto';
import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';

/**
 * The Art. 9 withdrawal as the store runs it, HELD open before its commit: the applicant (KEY SHARE), its applications and the document are locked and erased inside the transaction. A test starts a
 * competing statement while it is held, checks that it waits, then `release()`s and awaits `done`. The lock order is the production one (applicant, applications ascending, document).
 */
export function holdWithdrawal(db: Database, applicantId: string, documentId: string) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  let locked: () => void = () => undefined;
  const ready = new Promise<void>((r) => (locked = r));
  const done = runTx(db, 'DEFAULT', async (trx) => {
    await sql`SELECT id FROM identity.applicant WHERE id = ${applicantId}::uuid FOR KEY SHARE`.execute(trx);
    await trx
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .orderBy('id')
      .forUpdate()
      .execute();
    await sql`SELECT vault.withdraw_art9_upload(${applicantId}::uuid, ${documentId}::uuid, ${randomUUID()}::uuid)`.execute(
      trx,
    );
    await sql`UPDATE apps.checklist_item SET status = 'MISSING', linked_document_id = NULL WHERE linked_document_id = ${documentId}::uuid`.execute(
      trx,
    );
    locked();
    await gate;
  });
  return { ready, release, done };
}
