import { ApiError } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';

/**
 * Post-payment student actions in `M-A` (ENG-T4 §4.2): the pre-submission swap (`M-B+`, `M-r`) and the Scenario A
 * choice (`L5` / `S-4`, T5) are NOT available yet and answer a typed 503 without touching any state. Their pricing
 * helpers stay in `domain/` for the tranche that ships them.
 */
export class PostPaymentService {
  swap(): never {
    throw new ApiError('SWAP_DEFERRED_TO_M_B');
  }

  scenarioAChoice(): never {
    throw new ApiError('SCENARIO_A_DEFERRED_TO_T5');
  }
}

/** Redaction of an order's compliance PII (implemented by the compliance module's store). */
export interface RedactionPort {
  redactOrderPii(orderId: string, reason: string): Promise<number>;
}

/**
 * U-2 AccountCleanupHook in `M-A` / `M-B` (R-9 gate): an applicant with ANY commerce history (an order, a credit
 * ledger row, or a Non-EU VAT evidence link) cannot be deleted yet (`503 ACCOUNT_DELETE_DEFERRED_TO_M_C`): the
 * redaction cascade of M-C is what makes erasure safe with the 7-year accounting rows and the location-proof chains.
 * The check runs before any destructive step, so nothing is half-deleted.
 */
export function commerceCleanupHook(deps: { readonly db: Database }) {
  return {
    name: 'commerce.orders-credits-compliance',
    async run(applicantId: string): Promise<void> {
      const [order, credit, evidence] = await Promise.all([
        deps.db
          .selectFrom('commerce.order')
          .select('id')
          .where('applicant_id', '=', applicantId)
          .limit(1)
          .executeTakeFirst(),
        deps.db
          .selectFrom('commerce.credit_ledger')
          .select('id')
          .where('applicant_id', '=', applicantId)
          .limit(1)
          .executeTakeFirst(),
        deps.db
          .selectFrom('compliance.applicant_vat_evidence_link')
          .select('evidence_id')
          .where('applicant_id', '=', applicantId)
          .limit(1)
          .executeTakeFirst(),
      ]);
      if (order !== undefined || credit !== undefined || evidence !== undefined) {
        throw new ApiError('ACCOUNT_DELETE_DEFERRED_TO_M_C');
      }
    },
  };
}
