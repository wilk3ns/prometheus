import { runTx, type Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import { scheduleTimerIn } from '../../apps/index.js';
import type {
  HandoverBlueprint,
  HandoverDocument,
  HandoverExportRow,
  HandoverStore,
} from '../app/handover-service.js';

const FK_VIOLATION = '23503';

/**
 * The validation statuses at which a submission receipt may be exported besides VALIDATED: NEEDS_HUMAN_GLANCE (a doubt about the page, whose
 * sanitised `clean_blob` is the applicant's own proof of submission). PENDING and VALIDATING are still in the pipeline (not yet judged) and
 * REJECTED has no `clean_blob`. A new status must be added here on purpose.
 */
const RECEIPT_EXTRA_STATUSES = ['NEEDS_HUMAN_GLANCE'];

/**
 * The document (SQL alias `d` in scope) is NOT one whose Article 9 health consent was withdrawn: its newest `ART9_HEALTH_UPLOAD` record is not `granted = false` (A1 H-4). A document with no such record
 * (every non-health document) is not withdrawn. One predicate for choosing the files and for recording the export.
 */
const notWithdrawn = () =>
  sql`COALESCE((SELECT c.granted FROM identity.consent_record c WHERE c.consent_kind = 'ART9_HEALTH_UPLOAD' AND c.document_id = d.id
                  ORDER BY c.created_at DESC, c.id DESC LIMIT 1), true)`;

/** `vault.handover_export` over `app_core` (F-16). Reads are scoped to the caller's applicant id; the object keys it returns are bucket-relative. */
export class KyselyHandoverStore implements HandoverStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
  ) {}

  async plan(
    applicantId: string,
    notBefore: Date,
  ): Promise<{
    readonly documents: readonly HandoverDocument[];
    readonly blueprints: readonly HandoverBlueprint[];
  }> {
    // VALIDATED documents (and the applicant's own submission receipts) that still hold a sanitised object. A document whose own clock ends
    // before `notBefore` is about to be purged: the archive would be gone with it, so it is left out.
    const documents = await sql<{
      id: string;
      document_type: string;
      mime: string;
      size_bytes: string;
      clean_blob: string;
      purge_after: Date | null;
    }>`
      SELECT d.id, d.document_type, d.mime, d.size_bytes::text AS size_bytes, d.clean_blob, d.purge_after
        FROM vault.document d
       WHERE d.applicant_id = ${applicantId}::uuid AND d.clean_blob IS NOT NULL
         AND (d.validation_status = 'VALIDATED'
              OR (d.validation_status = ANY(${RECEIPT_EXTRA_STATUSES}::text[]) AND d.id IN (SELECT a.receipt_document_id FROM apps.application a
                           WHERE a.applicant_id = ${applicantId}::uuid AND a.receipt_document_id IS NOT NULL)))
         AND (d.purge_after IS NULL OR d.purge_after > ${notBefore})
         AND ${notWithdrawn()}
       ORDER BY d.id`.execute(this.db);
    const blueprints = await sql<{ id: string; payload_json: unknown }>`
      SELECT a.id, b.payload_json
        FROM apps.application a
        JOIN apps.compiled_blueprint b ON b.id = a.compiled_blueprint_id
       WHERE a.applicant_id = ${applicantId}::uuid
       ORDER BY a.id`.execute(this.db);
    return {
      documents: documents.rows.map((r) => ({
        id: r.id,
        requirementCode: r.document_type,
        mime: r.mime,
        sizeBytes: Number(r.size_bytes),
        cleanKey: r.clean_blob,
        purgeAfter: r.purge_after,
      })),
      blueprints: blueprints.rows.map((r) => ({ applicationId: r.id, payload: r.payload_json })),
    };
  }

  async insertExport(
    row: HandoverExportRow,
    documentIds: readonly string[],
  ): Promise<'INSERTED' | 'APPLICANT_GONE' | 'DOCUMENT_WITHDRAWN'> {
    try {
      return await runTx(this.db, 'DEFAULT', async (trx) => {
        // lock order L1 -> document -> export (architect ruling M-2): KEY SHARE on the applicant first (the export's foreign key would otherwise take it AFTER the documents and deadlock with an account
        // deletion), then the documents ascending FOR SHARE, so a withdrawal either committed before this check (and is seen) or waits for this transaction
        const gone = await sql<{
          id: string;
        }>`SELECT id FROM identity.applicant WHERE id = ${row.applicantId}::uuid FOR KEY SHARE`.execute(trx);
        if (gone.rows.length === 0) return 'APPLICANT_GONE' as const;
        await sql`SELECT id FROM vault.document WHERE id = ANY(${documentIds}::uuid[]) ORDER BY id FOR SHARE`.execute(
          trx,
        );
        // (a health document withdrawn WITHOUT a consent record has no newer consent row, but no clean object any more) the plan was read before the object was built: a withdrawal that committed since deleted the applicant's archives, so a row recorded now would hold an erased document (A1 H-4)
        const withdrawn = await sql<{ id: string }>`
          SELECT d.id FROM vault.document d WHERE d.id = ANY(${documentIds}::uuid[]) AND (d.clean_blob IS NULL OR NOT ${notWithdrawn()})`.execute(
          trx,
        );
        if (withdrawn.rows.length > 0) return 'DOCUMENT_WITHDRAWN' as const;
        await trx
          .insertInto('vault.handover_export')
          .values({
            id: row.id,
            applicant_id: row.applicantId,
            export_blob: row.exportBlob,
            size_bytes: row.sizeBytes.toString(),
            created_at: row.createdAt,
            expires_at: row.expiresAt,
          })
          .execute();
        await scheduleTimerIn(trx, this.ids, {
          kind: 'HANDOVER_EXPORT_EXPIRE',
          dedupeKey: `handover-expire:${row.id}`,
          targetId: row.id,
          runAt: row.expiresAt,
        });
        return 'INSERTED' as const;
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === FK_VIOLATION)
        return 'APPLICANT_GONE';
      throw error;
    }
  }

  async exportStillValid(id: string, documentIds: readonly string[]): Promise<boolean> {
    const r = await sql<{ valid: boolean }>`
      SELECT EXISTS (SELECT 1 FROM vault.handover_export WHERE id = ${id}::uuid)
         AND (SELECT count(*) FROM vault.document WHERE id = ANY(${documentIds}::uuid[])) = ${documentIds.length} AS valid`.execute(
      this.db,
    );
    return r.rows[0]?.valid === true;
  }

  async deleteExport(id: string): Promise<void> {
    await this.db.deleteFrom('vault.handover_export').where('id', '=', id).execute();
  }

  /** `HANDOVER_EXPORT_EXPIRE`: the timer fires at or after the row's `expires_at`, so the row goes; the trigger enqueues its object. */
  async expireExport(id: string): Promise<boolean> {
    const r = await this.db
      .deleteFrom('vault.handover_export')
      .where('id', '=', id)
      .returning('id')
      .executeTakeFirst();
    return r !== undefined;
  }

  /** The backstop of a lost timer: every row past its `expires_at` (`app_core` holds no UPDATE here, so the batch takes no row lock: the DELETE itself arbitrates two replicas). */
  async expireOverdue(limit: number): Promise<number> {
    const r = await sql<{ id: string }>`
      DELETE FROM vault.handover_export
       WHERE id IN (SELECT id FROM vault.handover_export WHERE expires_at <= now()
                     ORDER BY expires_at, id LIMIT ${limit})
   RETURNING id`.execute(this.db);
    return r.rows.length;
  }
}
