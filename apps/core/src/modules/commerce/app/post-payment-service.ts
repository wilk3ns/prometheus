import { ApiError, type SwapRequest } from '@prometheus/contracts';
import type { SwapStore } from './ports.js';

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
