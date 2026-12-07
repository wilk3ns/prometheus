import type { DocumentMime } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import {
  CLOSED_STATUSES,
  FINAL_OUTCOMES,
  isSlotGroupFrozenIn,
  retentionPurgeAfter,
} from '../../apps/index.js';
import type { ConfirmResult, DocumentRow, DocumentStore } from '../app/document-service.js';

/** Upload slots, confirms and reads of `vault.document` over `app_core`; every query is scoped to the caller's applicant id. */
export class KyselyDocumentStore implements DocumentStore {
  constructor(private readonly db: Database) {}

  async createUpload(args: {
    readonly id: string;
    readonly applicantId: string;
    readonly slotGroupId: string;
    readonly mime: DocumentMime;
    readonly sizeBytes: number;
  }): Promise<{ readonly documentType: string; readonly quarantineKey: string } | undefined> {
    const slot = await this.db
      .selectFrom('apps.slot_group')
      .select('requirement_code')
      .where('id', '=', args.slotGroupId)
      .where('applicant_id', '=', args.applicantId)
      .executeTakeFirst();
    if (slot === undefined) return undefined;
    const quarantineKey = `doc/${args.id}/q`;
    await this.db
      .insertInto('vault.document')
      .values({
        id: args.id,
        applicant_id: args.applicantId,
        slot_group_id: args.slotGroupId,
        document_type: slot.requirement_code,
        quarantine_blob: quarantineKey,
        size_bytes: args.sizeBytes.toString(),
        mime: args.mime,
      })
      .execute();
    return { documentType: slot.requirement_code, quarantineKey };
  }

  async find(applicantId: string, documentId: string): Promise<DocumentRow | undefined> {
    const d = await this.db
      .selectFrom('vault.document')
      .select([
        'id',
        'applicant_id',
        'slot_group_id',
        'document_type',
        'validation_status',
        'mime',
        'size_bytes',
        'quarantine_blob',
        'clean_blob',
        'sha256',
        'out_sha256',
        'pades_present',
        'report_json',
      ])
      .where('id', '=', documentId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (d === undefined) return undefined;
    const report: unknown = d.report_json;
    const codes =
      typeof report === 'object' &&
      report !== null &&
      'reason_codes' in report &&
      Array.isArray(report.reason_codes)
        ? report.reason_codes.filter((x): x is string => typeof x === 'string')
        : [];
    return {
      id: d.id,
      applicantId: d.applicant_id,
      slotGroupId: d.slot_group_id,
      documentType: d.document_type,
      status: d.validation_status,
      mime: d.mime as DocumentMime,
      sizeBytes: Number(d.size_bytes),
      quarantineKey: d.quarantine_blob,
      cleanKey: d.clean_blob,
      sha256: d.sha256,
      outSha256: d.out_sha256,
      padesPresent: d.pades_present,
      reasonCodes: codes,
    };
  }

  async isSlotFrozen(applicantId: string, slotGroupId: string): Promise<boolean | undefined> {
    const own = await this.db
      .selectFrom('apps.slot_group')
      .select('id')
      .where('id', '=', slotGroupId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    return own === undefined ? undefined : isSlotGroupFrozenIn(this.db, slotGroupId);
  }

  async slotProfile(
    applicantId: string,
    slotGroupId: string,
  ): Promise<{ readonly requirementCode: string; readonly phases: readonly string[] } | undefined> {
    const slot = await this.db
      .selectFrom('apps.slot_group')
      .select('requirement_code')
      .where('id', '=', slotGroupId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (slot === undefined) return undefined;
    const items = await this.db
      .selectFrom('apps.checklist_item')
      .select('phase')
      .where('slot_group_id', '=', slotGroupId)
      .execute();
    return { requirementCode: slot.requirement_code, phases: items.map((i) => i.phase) };
  }

  confirm(applicantId: string, documentId: string, sha256: string): Promise<ConfirmResult> {
    return runTx(this.db, 'DEFAULT', async (trx): Promise<ConfirmResult> => {
      const d = await trx
        .selectFrom('vault.document')
        .select(['validation_status', 'sha256'])
        .where('id', '=', documentId)
        .where('applicant_id', '=', applicantId)
        .forUpdate()
        .executeTakeFirst();
      if (d === undefined) return 'NOT_FOUND';
      if (d.validation_status !== 'PENDING' && d.validation_status !== 'VALIDATING') return 'WRONG_STATUS';
      if (d.sha256 !== null) return d.sha256 === sha256 ? 'OK' : 'HASH_CONFLICT';
      await trx
        .updateTable('vault.document')
        .set({ sha256, updated_at: sql`now()` })
        .where('id', '=', documentId)
        .execute();
      return 'OK';
    });
  }

  /** WF-21: confirmed documents whose workflow never started (the process died between the confirm and the start). */
  async unstarted(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('vault.document')
      .select('id')
      .where('validation_status', '=', 'PENDING')
      .where('sha256', 'is not', null)
      .where('updated_at', '<', olderThan)
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  }

  /** WF-21: documents that sit in VALIDATING and have not moved since `olderThan` (their run may have died without a verdict). */
  async stuckValidating(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('vault.document')
      .select('id')
      .where('validation_status', '=', 'VALIDATING')
      .where('updated_at', '<', olderThan)
      .orderBy('updated_at')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  }

  /** WF-21: VALIDATED documents whose effects never completed and that have not moved since `olderThan` (the run ended in ERROR between the two). */
  async stuckEffects(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('vault.document')
      .select('id')
      .where('validation_status', '=', 'VALIDATED')
      .where('effects_done_at', 'is', null)
      .where('updated_at', '<', olderThan)
      .orderBy('updated_at')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  }

  /** Uploads the applicant has opened and not confirmed yet (the open-upload cap of reviewer M-4). */
  async countOpenUploads(applicantId: string): Promise<number> {
    const r = await this.db
      .selectFrom('vault.document')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('applicant_id', '=', applicantId)
      .where('validation_status', '=', 'PENDING')
      .where('sha256', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * WF-21: an upload slot that was never confirmed within `olderThan` is deleted; the document trigger enqueues its quarantine
   * object for erasure in the same transaction (H5), so an abandoned presigned PUT leaves neither a row nor an object behind.
   */
  async deleteUnconfirmed(olderThan: Date, limit: number): Promise<number> {
    const r = await sql<{ id: string }>`
      DELETE FROM vault.document
       WHERE id IN (SELECT id FROM vault.document
                     WHERE validation_status = 'PENDING' AND sha256 IS NULL AND created_at < ${olderThan}
                     ORDER BY created_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
   RETURNING id`.execute(this.db);
    return r.rows.length;
  }

  /**
   * WF-21 (the ONLY writer of `purge_after`, TC-14 MEDIUM-2): for every applicant whose active applications all have a final answer
   * and whose documents carry no clock yet, sets `purge_after` to the date `retentionPurgeAfter` implies. Reads `apps.application`
   * without locks and writes only vault rows, so it can never close a lock cycle with Stage 6 `decide`.
   */
  async startRetentionClocks(limit: number): Promise<number> {
    // the finality test is in the selection (TC-16 MEDIUM-3): an applicant with a pending application never occupies a slot of the batch,
    // so a large backlog of non-final applicants cannot starve the final ones. Ordered, so a batch always makes progress.
    const closed = [...CLOSED_STATUSES];
    const final = [...FINAL_OUTCOMES];
    const applicants = await sql<{ applicant_id: string }>`
      SELECT a.applicant_id
        FROM apps.application a
       WHERE EXISTS (SELECT 1 FROM vault.document d WHERE d.applicant_id = a.applicant_id AND d.purge_after IS NULL)
       GROUP BY a.applicant_id
      HAVING bool_and(a.status = ANY(${closed}::text[])
                      OR (a.status = 'DECISION_RECEIVED' AND a.decision_outcome = ANY(${final}::text[]) AND a.decided_at IS NOT NULL))
         AND bool_or(NOT (a.status = ANY(${closed}::text[])))
       ORDER BY a.applicant_id
       LIMIT ${limit}`.execute(this.db);
    let started = 0;
    for (const { applicant_id: applicantId } of applicants.rows) {
      const apps = await this.db
        .selectFrom('apps.application')
        .select(['status', 'decision_outcome', 'decided_at'])
        .where('applicant_id', '=', applicantId)
        .execute();
      const purgeAfter = retentionPurgeAfter(
        apps.map((r) => ({ status: r.status, decisionOutcome: r.decision_outcome, decidedAt: r.decided_at })),
      );
      if (purgeAfter === null) continue;
      const r = await this.db
        .updateTable('vault.document')
        .set({ purge_after: purgeAfter, updated_at: sql`now()` })
        .where('applicant_id', '=', applicantId)
        .where('purge_after', 'is', null)
        .executeTakeFirst();
      started += Number(r.numUpdatedRows);
    }
    return started;
  }

  /**
   * The reverse pass (TC-16 MEDIUM-3, TC-17 M-3): a clock is cleared again when the applicant has since got an active application
   * without a final answer (a new purchase, a swap) and the documents are not yet purged (blobs or text still present) - an expired
   * clock included, so `purgeExpired` (which runs after this pass) can never drop the documents of a live application. A purged row
   * has nothing left to protect and keeps its clock as the record of when it was dropped.
   */
  async clearStaleRetentionClocks(limit: number): Promise<number> {
    const closed = [...CLOSED_STATUSES];
    const final = [...FINAL_OUTCOMES];
    const r = await sql<{ id: string }>`
      UPDATE vault.document
         SET purge_after = NULL, updated_at = now()
       WHERE id IN (SELECT d.id FROM vault.document d
                     WHERE d.purge_after IS NOT NULL
                       AND (d.clean_blob IS NOT NULL OR d.preview_blob IS NOT NULL OR d.extracted_text IS NOT NULL)
                       AND EXISTS (SELECT 1 FROM apps.application a
                                    WHERE a.applicant_id = d.applicant_id AND NOT (a.status = ANY(${closed}::text[]))
                                      AND NOT (a.status = 'DECISION_RECEIVED' AND a.decision_outcome = ANY(${final}::text[])
                                               AND a.decided_at IS NOT NULL))
                     ORDER BY d.id LIMIT ${limit} FOR UPDATE OF d SKIP LOCKED)
   RETURNING id`.execute(this.db);
    return r.rows.length;
  }

  /**
   * WF-21 retention (ENG-T5 5.4): the blobs of every document past `purge_after` are dropped. Nulling the references enqueues the
   * objects in the transactional erasure outbox (H5), so the drainer deletes them; the row keeps its verdict, hashes and report.
   */
  async purgeExpired(now: Date, limit: number): Promise<number> {
    const r = await sql<{ id: string }>`
      UPDATE vault.document
         SET clean_blob = NULL, preview_blob = NULL, extracted_text = NULL, updated_at = now()
       WHERE id IN (SELECT id FROM vault.document
                     WHERE purge_after IS NOT NULL AND purge_after <= ${now}
                       AND (clean_blob IS NOT NULL OR preview_blob IS NOT NULL OR extracted_text IS NOT NULL)
                     ORDER BY purge_after, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
   RETURNING id`.execute(this.db);
    return r.rows.length;
  }
}
