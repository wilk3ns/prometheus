import { ApiError, type ScenarioAChoice, type SwapRequest } from '@prometheus/contracts';
import type { BlueprintResolutionPort } from '../../apps/index.js';
import type { ScenarioAStore, SwapStore } from './ports.js';

/**
 * Post-payment student actions: the pre-submission swap (ENG-T4 §4.2, ENG-T5 `S-3`: equal tier, downgrade, waived or
 * paid upgrade) and the Scenario A choice (ENG-T5 `S-4`). The stores own the transactions; this layer maps their typed
 * outcomes to HTTP errors and does the work that must happen AFTER the commit: starting the Blueprint resolution of a
 * new application and kicking the refund obligations a Scenario A card refund enqueued.
 */
export class PostPaymentService {
  constructor(
    private readonly swaps: SwapStore,
    private readonly scenarios: ScenarioAStore,
    private readonly blueprint: BlueprintResolutionPort,
    private readonly kick: (obligationIds: readonly string[]) => Promise<void>,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  private async startBlueprint(applicationId: string): Promise<void> {
    try {
      await this.blueprint.start(applicationId);
    } catch {
      // never undo a committed swap / payment (the WF-21 `blueprintRestart` sweep starts WF-02 for any application still PAID_RESOLVING_REQ after 2 min with no workflow row)
      this.log({ event: 'BLUEPRINT_START_FAILED', severity: 'P1', applicationId });
    }
  }

  async swap(applicantId: string, applicationId: string, body: SwapRequest) {
    const out = await this.swaps.swap(applicantId, applicationId, {
      program_id: body.new_program_id,
      admission_season: body.admission_season,
    });
    switch (out.kind) {
      case 'SWAPPED':
        await this.startBlueprint(out.applicationId);
        return {
          result: 'SWAPPED' as const,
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
      case 'PAYMENT_REQUIRED':
        return {
          result: 'PAYMENT_REQUIRED' as const,
          swap_quote_inputs: out.quoteInputs,
          delta_eur_cents: Number(out.deltaCents),
        };
    }
  }

  /** `POST /orders/:id/items/:itemId/scenario-a-choice` (S-4). */
  async scenarioAChoice(applicantId: string, orderId: string, itemId: string, choice: ScenarioAChoice) {
    const out = await this.scenarios.choose(applicantId, orderId, itemId, choice);
    switch (out.kind) {
      case 'CHOSEN':
        if (out.obligationIds.length > 0) await this.kick(out.obligationIds).catch(() => undefined);
        return {
          choice: out.choice,
          item_status: out.itemStatus,
          swap_credit_eur_cents: Number(out.swapCreditCents),
          card_refund_eur_cents: Number(out.cardRefundCents),
          application_id: out.applicationId,
        };
      case 'NOT_FOUND':
        throw new ApiError('NOT_FOUND');
      case 'SWAP_LOCKED':
        throw new ApiError('SWAP_LOCKED');
      case 'REFUND_NOT_ALLOWED':
        throw new ApiError('REFUND_NOT_ALLOWED');
      case 'STATE_CONFLICT':
        throw new ApiError('STATE_CONFLICT', out.detail);
    }
  }
}

/** Redaction of an order's compliance PII (implemented by the compliance module's store). */
export interface RedactionPort {
  redactOrderPii(orderId: string, reason: string): Promise<number>;
}
