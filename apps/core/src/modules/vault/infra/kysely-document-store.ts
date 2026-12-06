import type { DocumentMime } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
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
