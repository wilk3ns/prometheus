import { asTxScope, pgErrorCode, runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import { reopenItemsOfDocumentIn } from '../../apps/index.js';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { Art9WithdrawalOutcome, Art9WithdrawalStore } from '../app/art9-withdrawal-service.js';

const NO_DATA_FOUND = 'P0002';

/**
 * The withdrawal over `app_core`. One transaction, the lock order of every document writer: L1 the applicant (KEY SHARE: the consent rows it inserts reference it, and an account deletion must not
 * interleave), L4 the applicant's applications ascending, then each document inside the definer (ids ascending), then the checklist. The definer `vault.withdraw_art9_upload` does every erasing step
 * in SQL: the consent row, the rejected document, the queued keys, the archives, the grants and the erasure ledger. A SUBMITTED or pack-locked application whose item was reopened cannot change status:
 * the same transaction raises ONE P2 `SUBMITTED_DOCUMENT_ERASED` per document so a person tells the student.
 */
export class KyselyArt9WithdrawalStore implements Art9WithdrawalStore {
  constructor(
    private readonly db: Database,
    private readonly incidents: IncidentSinkPort,
  ) {}

  async withdraw(input: {
    readonly applicantId: string;
    readonly documentId: string | undefined;
    readonly newConsentId: () => string;
  }): Promise<Art9WithdrawalOutcome> {
    try {
      return await runTx(this.db, 'DEFAULT', async (trx) => {
        const owner = await sql<{ id: string }>`
          SELECT id FROM identity.applicant WHERE id = ${input.applicantId}::uuid FOR KEY SHARE`.execute(trx);
        if (owner.rows.length === 0) return { kind: 'NOT_FOUND' } as const;
        await trx
          .selectFrom('apps.application')
          .select('id')
          .where('applicant_id', '=', input.applicantId)
          .orderBy('id')
          .forUpdate()
          .execute();
        const documents =
          input.documentId !== undefined
            ? [input.documentId]
            : (
                await sql<{ id: string }>`
                  SELECT DISTINCT d.id FROM vault.document d
                    JOIN identity.consent_record c ON c.document_id = d.id AND c.consent_kind = 'ART9_HEALTH_UPLOAD'
                   WHERE d.applicant_id = ${input.applicantId}::uuid ORDER BY d.id`.execute(trx)
              ).rows.map((r) => r.id);
        let latest: Date | null = null;
        for (const documentId of documents) {
          const r = await sql<{ at: Date }>`
            SELECT vault.withdraw_art9_upload(${input.applicantId}::uuid, ${documentId}::uuid, ${input.newConsentId()}::uuid) AS at`.execute(
            trx,
          );
          const at = r.rows[0]?.at;
          if (at === undefined) throw new Error('vault.withdraw_art9_upload returned no instant');
          if (latest === null || at > latest) latest = at;
          const { frozen } = await reopenItemsOfDocumentIn(trx, documentId);
          if (frozen.length > 0)
            await this.incidents.raiseIn(asTxScope(trx), {
              priority: 'P2',
              category: 'SUBMITTED_DOCUMENT_ERASED',
              dedupeKey: incidentKey('doc-erased', documentId),
              summary: { documentId, applicationIds: frozen },
            });
        }
        return { kind: 'WITHDRAWN', withdrawnAt: latest, count: documents.length } as const;
      });
    } catch (error) {
      if (pgErrorCode(error) === NO_DATA_FOUND) return { kind: 'NOT_FOUND' };
      throw error;
    }
  }
}
