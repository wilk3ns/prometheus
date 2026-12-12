import type { CorrectionFlagCode } from '@prometheus/contracts';
import { runTx, type Database, type DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { CorrectionStore, CorrectionView, OpenCorrectionResult } from '../app/correction-ports.js';
import { MAX_CORRECTIONS_PER_24H } from '../domain/corrections.js';

type Trx = Transaction<DB>;

const view = (r: {
  readonly id: string;
  readonly checklist_item_id: string;
  readonly source: string;
  readonly flag_code: string;
  readonly status: string;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly resolved_at: Date | null;
}): CorrectionView => ({
  id: r.id,
  checklist_item_id: r.checklist_item_id,
  source: r.source as CorrectionView['source'],
  flag_code: r.flag_code as CorrectionFlagCode,
  status: r.status as CorrectionView['status'],
  created_at: r.created_at.toISOString(),
  expires_at: r.expires_at.toISOString(),
  resolved_at: r.resolved_at?.toISOString() ?? null,
});

/**
 * `apps.document_correction_request` over `app_core` (TC-21 B-8, B-9): column-level INSERT and UPDATE grants only, so a status or a
 * timestamp can never be inserted. Every statement is scoped to the principal through the application: a mismatched `:id`, `:itemId` or
 * `:cid`, or another applicant's request, is the same absent row (404), never a different answer.
 */
export class KyselyCorrectionStore implements CorrectionStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
  ) {}

  open(
    applicantId: string,
    applicationId: string,
    itemId: string,
    flagCode: CorrectionFlagCode,
  ): Promise<OpenCorrectionResult> {
    return runTx(this.db, 'DEFAULT', async (trx): Promise<OpenCorrectionResult> => {
      // L4: the application row, FOR UPDATE: the status check, the rate count and the insert see one state
      const app = await trx
        .selectFrom('apps.application')
        .select(['id', 'status'])
        .where('id', '=', applicationId)
        .where('applicant_id', '=', applicantId)
        .forUpdate()
        .executeTakeFirst();
      if (app === undefined) return { kind: 'NOT_FOUND' };
      const item = await trx
        .selectFrom('apps.checklist_item')
        .select(['id', 'phase', 'linked_document_id'])
        .where('id', '=', itemId)
        .where('application_id', '=', applicationId)
        .executeTakeFirst();
      if (item === undefined) return { kind: 'NOT_FOUND' };
      if (app.status !== 'SUBMITTED' || item.phase !== 'SUBMISSION' || item.linked_document_id === null)
        return { kind: 'STATE_CONFLICT' };
      // an OPEN request past its expiry is dead: close it now so the one-open-per-item index cannot block a new request (the sweep is M-A3b)
      await sql`UPDATE apps.document_correction_request SET status = 'EXPIRED', resolved_at = now()
                 WHERE checklist_item_id = ${itemId}::uuid AND status = 'OPEN' AND expires_at <= now()`.execute(
        trx,
      );
      const recent = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM apps.document_correction_request r
          JOIN apps.checklist_item ci ON ci.id = r.checklist_item_id
          JOIN apps.application a ON a.id = ci.application_id
         WHERE a.applicant_id = ${applicantId}::uuid AND r.created_at > now() - interval '24 hours'`.execute(
        trx,
      );
      if (Number(recent.rows[0]?.n ?? '0') >= MAX_CORRECTIONS_PER_24H) return { kind: 'RATE_LIMITED' };
      const inserted = await sql<{ id: string }>`
        INSERT INTO apps.document_correction_request (id, checklist_item_id, source, flag_code)
        VALUES (${this.ids.next()}::uuid, ${itemId}::uuid, 'STUDENT', ${flagCode})
        ON CONFLICT (checklist_item_id) WHERE status = 'OPEN' DO NOTHING
        RETURNING id`.execute(trx);
      const id = inserted.rows[0]?.id;
      if (id === undefined) return { kind: 'ALREADY_OPEN' };
      return { kind: 'OPENED', request: await this.read(trx, applicantId, applicationId, itemId, id) };
    });
  }

  /** ONE scoped statement (B-8): 0 rows is then told apart by the same scoped read without the status filter. */
  decline(
    applicantId: string,
    applicationId: string,
    itemId: string,
    requestId: string,
  ): Promise<'DECLINED' | 'NOT_FOUND' | 'STATE_CONFLICT'> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const done = await sql`
        UPDATE apps.document_correction_request r SET status = 'DECLINED', resolved_at = now()
          FROM apps.checklist_item ci JOIN apps.application a ON a.id = ci.application_id
         WHERE r.id = ${requestId}::uuid AND r.checklist_item_id = ${itemId}::uuid AND ci.id = r.checklist_item_id
           AND a.id = ${applicationId}::uuid AND a.applicant_id = ${applicantId}::uuid AND r.status = 'OPEN'
        RETURNING 1`.execute(trx);
      if (done.rows.length === 1) return 'DECLINED' as const;
      const present = await sql`
        SELECT 1 FROM apps.document_correction_request r
          JOIN apps.checklist_item ci ON ci.id = r.checklist_item_id JOIN apps.application a ON a.id = ci.application_id
         WHERE r.id = ${requestId}::uuid AND r.checklist_item_id = ${itemId}::uuid
           AND a.id = ${applicationId}::uuid AND a.applicant_id = ${applicantId}::uuid`.execute(trx);
      return present.rows.length === 0 ? ('NOT_FOUND' as const) : ('STATE_CONFLICT' as const);
    });
  }

  /**
   * WF-21 daily sweep (TC-20 3.3, no new timer kind): OPEN requests past `expires_at` move to EXPIRED with `resolved_at` set. The application
   * and its checklist are never touched (the correction never changed them). Idempotent: an EXPIRED row is not OPEN any more.
   */
  async expireDue(limit: number): Promise<{ readonly expired: number }> {
    const r = await sql<{ id: string }>`
      UPDATE apps.document_correction_request
         SET status = 'EXPIRED', resolved_at = now()
       WHERE id IN (SELECT id FROM apps.document_correction_request
                     WHERE status = 'OPEN' AND expires_at <= now() ORDER BY expires_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
   RETURNING id`.execute(this.db);
    return { expired: r.rows.length };
  }

  async list(applicantId: string, applicationId: string): Promise<readonly CorrectionView[] | undefined> {
    const own = await this.db
      .selectFrom('apps.application')
      .select('id')
      .where('id', '=', applicationId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (own === undefined) return undefined;
    const rows = await this.db
      .selectFrom('apps.document_correction_request as r')
      .innerJoin('apps.checklist_item as ci', 'ci.id', 'r.checklist_item_id')
      .select([
        'r.id',
        'r.checklist_item_id',
        'r.source',
        'r.flag_code',
        'r.status',
        'r.created_at',
        'r.expires_at',
        'r.resolved_at',
      ])
      .where('ci.application_id', '=', applicationId)
      .orderBy('r.created_at')
      .orderBy('r.id')
      .execute();
    return rows.map(view);
  }

  private async read(trx: Trx, applicantId: string, applicationId: string, itemId: string, id: string) {
    const r = await trx
      .selectFrom('apps.document_correction_request as r')
      .innerJoin('apps.checklist_item as ci', 'ci.id', 'r.checklist_item_id')
      .innerJoin('apps.application as a', 'a.id', 'ci.application_id')
      .select([
        'r.id',
        'r.checklist_item_id',
        'r.source',
        'r.flag_code',
        'r.status',
        'r.created_at',
        'r.expires_at',
        'r.resolved_at',
      ])
      .where('r.id', '=', id)
      .where('r.checklist_item_id', '=', itemId)
      .where('a.id', '=', applicationId)
      .where('a.applicant_id', '=', applicantId)
      .executeTakeFirstOrThrow();
    return view(r);
  }
}

/**
 * The WF-04 effect of a VALIDATED document (TC-20 3.3): every OPEN request on an item of the document's slot group (of this applicant)
 * is VERIFIED with the document as its replacement, provided the request has not expired and the document was created AFTER the request
 * (an older document of the slot cannot answer a request opened later). It never writes `checklist_item` or `application`: the original
 * link stays. Returns how many requests it verified.
 */
export async function verifyCorrectionsIn(
  trx: Trx,
  applicantId: string,
  slotGroupId: string,
  documentId: string,
): Promise<number> {
  const r = await sql`
    UPDATE apps.document_correction_request r
       SET status = 'VERIFIED', replacement_document_id = ${documentId}::uuid, resolved_at = now()
      FROM apps.checklist_item ci JOIN apps.application a ON a.id = ci.application_id
     WHERE ci.id = r.checklist_item_id AND ci.slot_group_id = ${slotGroupId}::uuid
       AND a.applicant_id = ${applicantId}::uuid AND a.status = 'SUBMITTED' AND r.status = 'OPEN' AND r.expires_at > now()
       AND EXISTS (SELECT 1 FROM vault.document d WHERE d.id = ${documentId}::uuid AND d.created_at > r.created_at)
    RETURNING 1`.execute(trx);
  return r.rows.length;
}
