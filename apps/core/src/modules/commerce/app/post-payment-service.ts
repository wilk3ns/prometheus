import { ApiError, type SwapRequest } from '@prometheus/contracts';
import type { SwapStore } from './ports.js';
import type { Database, DB } from '@prometheus/db';
import type { Kysely } from 'kysely';

/**
 * Post-payment student actions (ENG-T4 §4.2): the pre-submission swap (equal-tier and downgrade, `M-B`) and the
 * Scenario A choice. Upgrading swaps (`N > E`) and Scenario A are T5 (`L4` / `S-3`, `L5` / `S-4`): they answer a typed
 * 503 without touching any state.
 */
export class PostPaymentService {
  constructor(private readonly swaps: SwapStore) {}

  async swap(applicantId: string, applicationId: string, body: SwapRequest) {
    const out = await this.swaps.swap(applicantId, applicationId, {
      program_id: body.new_program_id,
      admission_season: body.admission_season,
    });
    switch (out.kind) {
      case 'SWAPPED':
        return {
          swap_kind: out.swapKind,
          closed_application_id: out.closedApplicationId,
          application_id: out.applicationId,
          order_item_id: out.orderItemId,
          new_price_eur_cents: Number(out.newPriceCents),
          swap_credit_eur_cents: Number(out.swapCreditCents),
        };
      case 'NOT_FOUND':
        throw new ApiError('NOT_FOUND');
      case 'SWAP_LOCKED':
        throw new ApiError('SWAP_LOCKED');
      case 'STATE_CONFLICT':
        throw new ApiError('STATE_CONFLICT', out.detail);
      case 'OUT_OF_CATALOG':
        throw new ApiError('OUT_OF_CATALOG');
      case 'DEADLINE_BUFFER':
        throw new ApiError('DEADLINE_BUFFER');
      case 'UPGRADE_DEFERRED':
        throw new ApiError('UPGRADE_SWAP_DEFERRED_TO_T5');
    }
  }

  scenarioAChoice(): never {
    throw new ApiError('SCENARIO_A_DEFERRED_TO_T5');
  }
}

/** Redaction of an order's compliance PII (implemented by the compliance module's store). */
export interface RedactionPort {
  redactOrderPii(orderId: string, reason: string): Promise<number>;
}

type Queryable = Pick<Kysely<DB>, 'selectFrom'>;

/** True when the applicant has ANY commerce history: an order, a credit ledger row or a Non-EU VAT evidence link. */
async function hasCommerceHistory(q: Queryable, applicantId: string): Promise<boolean> {
  const [order, credit, evidence] = await Promise.all([
    q
      .selectFrom('commerce.order')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .limit(1)
      .executeTakeFirst(),
    q
      .selectFrom('commerce.credit_ledger')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .limit(1)
      .executeTakeFirst(),
    q
      .selectFrom('compliance.applicant_vat_evidence_link')
      .select('evidence_id')
      .where('applicant_id', '=', applicantId)
      .limit(1)
      .executeTakeFirst(),
  ]);
  return order !== undefined || credit !== undefined || evidence !== undefined;
}

/**
 * U-2 R-9 gate in `M-A` / `M-B`: an applicant with ANY commerce history cannot be deleted yet
 * (`503 ACCOUNT_DELETE_DEFERRED_TO_M_C`): the redaction cascade of M-C is what makes erasure safe with the 7-year
 * accounting rows and the location-proof chains.
 *
 * This is the AUTHORITATIVE check: it runs INSIDE the deletion transaction, after the applicant row is locked
 * `FOR UPDATE` (L1; conflicts with every writer's `FOR NO KEY UPDATE`). A writer that committed before the lock is
 * seen here; a writer that comes after it blocks and finds the applicant gone. A check outside the transaction is a
 * check-then-act race (the order / evidence would survive with `applicant_id` nulled or the link cascaded away).
 */
export function commerceErasureGate() {
  return {
    name: 'commerce.orders-credits-compliance',
    async assertErasable(trx: Queryable, applicantId: string): Promise<void> {
      if (await hasCommerceHistory(trx, applicantId)) throw new ApiError('ACCOUNT_DELETE_DEFERRED_TO_M_C');
    },
  };
}

/**
 * Early, ADVISORY copy of the same gate as an `AccountCleanupHook`: it runs first so a refusal happens before any
 * destructive vendor step (voice purge, tombstone). It is not the guarantee; {@link commerceErasureGate} is.
 */
export function commerceCleanupHook(deps: { readonly db: Database }) {
  return {
    name: 'commerce.orders-credits-compliance',
    async run(applicantId: string): Promise<void> {
      if (await hasCommerceHistory(deps.db, applicantId))
        throw new ApiError('ACCOUNT_DELETE_DEFERRED_TO_M_C');
    },
  };
}
