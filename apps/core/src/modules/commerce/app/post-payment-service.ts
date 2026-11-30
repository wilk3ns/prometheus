import { ApiError, type ScenarioAChoice, type SwapRequest } from '@prometheus/contracts';
import { pricingError, type CheckoutService } from './checkout-service.js';
import type { CommerceConfig, CommerceWorkflowsPort, OrderStore, PostPaymentStore } from './ports.js';

/**
 * Post-payment student actions (ENG-T4 §4.1): the pre-submission swap and the Scenario A choice. The money moves in
 * the store's SERIALIZABLE transactions (swap) or in durable WF-07 (Scenario A); this layer maps outcomes to the
 * API contract.
 */
export interface PostPaymentServiceDeps {
  readonly orders: OrderStore;
  readonly post: PostPaymentStore;
  readonly checkout: CheckoutService;
  readonly workflows: CommerceWorkflowsPort;
  readonly config: CommerceConfig;
  readonly log: (event: Record<string, unknown>) => void;
}

export class PostPaymentService {
  constructor(private readonly deps: PostPaymentServiceDeps) {}

  async swap(applicantId: string, applicationId: string, body: SwapRequest) {
    const item = { program_id: body.new_program_id, admission_season: body.admission_season };
    const outcome = await this.deps.post.swap(applicantId, applicationId, item);
    switch (outcome.kind) {
      case 'NOT_FOUND':
        throw new ApiError('NOT_FOUND');
      case 'LOCKED':
        throw new ApiError('SWAP_LOCKED');
      case 'PRICING_FAILED':
        throw pricingError(outcome.failure);
      case 'SWAPPED':
        return {
          result: 'SWAPPED' as const,
          application_id: outcome.applicationId,
          swap_credit_eur_cents: Number(outcome.swapCreditCents),
        };
      case 'PAYMENT_REQUIRED': {
        // dearer replacement: a delta quote; paying it (POST /orders) performs the swap in WF-01
        const buyer = await this.deps.orders.readBuyer(applicantId);
        if (buyer === undefined) throw new ApiError('UNAUTHENTICATED');
        const inputs = {
          kind: 'SWAP_DELTA' as const,
          items: [item],
          promoCode: null,
          seasonCode: this.deps.config.seasonCode,
          swap: {
            applicationId,
            oldItemId: outcome.oldItemId,
            paidCashCents: outcome.paidCashCents.toString(),
          },
        };
        const priced = await this.deps.orders.price(
          buyer,
          inputs,
          await this.deps.orders.openOrderIds(applicantId),
        );
        if (!priced.ok) throw pricingError(priced.failure);
        const waived = priced.cart.priced.waivedBelowMinimumCents ?? 0n;
        if (waived > 0n) {
          // M-11: below Stripe's 50-cent minimum the delta is waived (gross 0), logged for finance
          this.deps.log({
            event: 'SWAP_DELTA_WAIVED',
            severity: 'P3',
            applicationId,
            waivedCents: Number(waived),
          });
        }
        const quote = await this.deps.checkout.persistQuote(applicantId, inputs, priced.cart);
        return {
          result: 'PAYMENT_REQUIRED' as const,
          delta_quote_id: quote.quote_id,
          delta_eur_cents: Number(outcome.deltaCents),
          gross_eur_cents: quote.gross_eur_cents,
          expires_at: quote.expires_at,
        };
      }
    }
  }

  async scenarioAChoice(applicantId: string, orderId: string, itemId: string, choice: ScenarioAChoice) {
    const item = await this.deps.post.scenarioAItem(applicantId, orderId, itemId);
    if (item === undefined) throw new ApiError('NOT_FOUND');
    if (item.itemStatus !== 'CREDITED_INELIGIBLE' || !item.scenarioAChoicePending) {
      throw new ApiError('STATE_CONFLICT', 'no Scenario A choice is pending for this item');
    }
    if (choice === 'CARD_REFUND') {
      const order = await this.deps.orders.findOrder(orderId);
      const refundable =
        order === undefined || order.providerPaymentIntentId === null
          ? 0n
          : order.gross - order.items.reduce((a, i) => a + i.refunded, 0n);
      if (refundable < item.effectiveCash) {
        throw new ApiError('STATE_CONFLICT', 'this item was not paid by card; choose SWAP_CREDIT');
      }
    }
    const result = await this.deps.workflows.scenarioA(orderId, itemId, choice);
    return { item_id: itemId, choice, result };
  }
}

/** Redaction of an order's compliance PII (implemented by the compliance module's store). */
export interface RedactionPort {
  redactOrderPii(orderId: string, reason: string): Promise<number>;
}

/**
 * U-2 AccountCleanupHook (ENG-T4 §4.3): before the cascade, (1) every open order is closed through
 * `closeUnpaidOrder(id, 'OPS')`, (2) live credit heads are expired / clawed back and the guardian fields scrubbed,
 * (3) every remaining order's compliance rows are redacted (`U2_ACCOUNT_DELETE`). The OÜ's tax totals and the
 * unbroken hash chains survive; `order.applicant_id` becomes NULL through `ON DELETE SET NULL`.
 */
export function commerceCleanupHook(deps: {
  readonly orders: OrderStore;
  readonly post: PostPaymentStore;
  readonly workflows: CommerceWorkflowsPort;
  readonly redaction: RedactionPort;
}) {
  return {
    name: 'commerce.orders-credits-compliance',
    async run(applicantId: string): Promise<void> {
      for (const id of await deps.orders.openOrderIds(applicantId))
        await deps.workflows.closeUnpaidOrder(id, 'OPS');
      // architect ruling (pre-merge): a payment still in flight (processing, or a cancel that did not land) could
      // settle onto an erased account. Refuse BEFORE any destructive step; retryable once the payment resolved.
      const receiptsInFlight = await Promise.all(
        (await deps.orders.undeliveredReceiptOrderIds(applicantId)).map((id) =>
          deps.workflows.receiptPending(id),
        ),
      );
      if ((await deps.orders.openOrderIds(applicantId)).length > 0 || receiptsInFlight.some(Boolean)) {
        throw new ApiError('ACCOUNT_DELETE_PAYMENT_IN_FLIGHT', undefined, { retryAfterSeconds: 900 });
      }
      for (const id of await deps.post.prepareAccountDeletion(applicantId)) {
        await deps.redaction.redactOrderPii(id, 'U2_ACCOUNT_DELETE');
      }
    },
  };
}
