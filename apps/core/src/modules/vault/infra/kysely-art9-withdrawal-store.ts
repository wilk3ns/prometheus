import { pgErrorCode, runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import { reopenItemsOfDocumentIn } from '../../apps/index.js';
import type { Art9WithdrawalOutcome, Art9WithdrawalStore } from '../app/art9-withdrawal-service.js';

const NO_DATA_FOUND = 'P0002';

/**
 * The withdrawal over `app_core`. One transaction, the lock order of every document writer (L4 applications of the applicant ascending, then the document row inside the definer), then the checklist:
 * the items the document satisfied are open again and the readiness of those applications is recomputed (a SUBMITTED application keeps its status). The definer
 * `vault.withdraw_art9_upload` does every erasing step in SQL: the consent row, the rejected document, the queued keys, the archives, the grants and the erasure ledger.
 */
export class KyselyArt9WithdrawalStore implements Art9WithdrawalStore {
  constructor(private readonly db: Database) {}

  async withdraw(input: {
    readonly applicantId: string;
    readonly documentId: string;
    readonly consentId: string;
  }): Promise<Art9WithdrawalOutcome> {
    try {
      return await runTx(this.db, 'DEFAULT', async (trx) => {
        await trx
          .selectFrom('apps.application')
          .select('id')
          .where('applicant_id', '=', input.applicantId)
          .orderBy('id')
          .forUpdate()
          .execute();
        const r = await sql<{ at: Date }>`
          SELECT vault.withdraw_art9_upload(${input.applicantId}::uuid, ${input.documentId}::uuid, ${input.consentId}::uuid) AS at`.execute(
          trx,
        );
        const at = r.rows[0]?.at;
        if (at === undefined) throw new Error('vault.withdraw_art9_upload returned no instant');
        await reopenItemsOfDocumentIn(trx, input.documentId);
        return { kind: 'WITHDRAWN', withdrawnAt: at } as const;
      });
    } catch (error) {
      if (pgErrorCode(error) === NO_DATA_FOUND) return { kind: 'NOT_FOUND' };
      throw error;
    }
  }
}
