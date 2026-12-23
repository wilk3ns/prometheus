import { ApiError } from '@prometheus/contracts';
import type { ManualRefundResult, ManualRefundService } from '../app/manual-refund-service.js';
import type {
  OrderOpsService,
  PromoMintService,
  SettlementResolveService,
  SiblingHoldService,
} from '../app/order-ops-services.js';
import type { StepUpProof } from '../app/ports.js';
import type { ActionCtx } from './admin-route-table.js';
import { stepUpHandler, type AdminHandlerPart } from './handler-kit.js';

export interface MoneyHandlerDeps {
  readonly manualRefunds: ManualRefundService;
  readonly siblingHolds: SiblingHoldService;
  readonly promos: PromoMintService;
  readonly orderOps: OrderOpsService;
  readonly settlements: SettlementResolveService;
}

type MoneyId =
  | 'ORDER_REFUND'
  | 'SIBLING_HOLD_RESOLVE'
  | 'ORDER_PII_REDACT'
  | 'PROMO_MINT'
  | 'OPS_MAIL_RESEND'
  | 'SETTLEMENT_RESOLVE'
  | 'SETTLEMENT_RETRY_NOW';

const proofOf = (ctx: ActionCtx): StepUpProof => {
  if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
  return ctx.stepUp;
};

/**
 * M2/M6 mutations (ENG-T6 section 6): every one is a step-up bound to its target (the table's `targets`), so its signature moves one order, one obligation or one
 * code. A handler never checks a role, never opens a transaction and never calls the runner: the registration did all three.
 */
export function moneyHandlers(d: MoneyHandlerDeps): AdminHandlerPart<MoneyId> {
  return {
    ORDER_REFUND: stepUpHandler(
      'MANUAL_REFUND_REQUEST',
      (tx, input, ctx) => d.manualRefunds.request(tx, ctx.principal, proofOf(ctx), input),
      // a created request is 201; the same request id again (a client retry) is the existing request, 200
      (result) => ((result as ManualRefundResult).created ? 201 : 200),
    ),
    SIBLING_HOLD_RESOLVE: stepUpHandler('SIBLING_CARD_OVERRIDE', (tx, input, ctx) =>
      d.siblingHolds.resolve(tx, ctx.principal, proofOf(ctx), input),
    ),
    ORDER_PII_REDACT: stepUpHandler('ORDER_PII_REDACT', (tx, input, ctx) =>
      d.orderOps.redact(tx, ctx.principal, proofOf(ctx), input),
    ),
    PROMO_MINT: stepUpHandler(
      'PROMO_MINT',
      (tx, input, ctx) => d.promos.mint(tx, ctx.principal, proofOf(ctx), input),
      201,
    ),
    OPS_MAIL_RESEND: stepUpHandler('OPS_MAIL_RESEND', (tx, input, ctx) =>
      d.orderOps.resendMail(tx, ctx.principal, proofOf(ctx), input),
    ),
    SETTLEMENT_RESOLVE: stepUpHandler(
      'SETTLEMENT_RESOLVE',
      (tx, input, ctx) => d.settlements.resolve(tx, ctx.principal, proofOf(ctx), input, ctx.gathered),
      undefined,
      // M-5: the vendor reads happen here, before the runner opens its transaction
      (input) => d.settlements.gather(input),
    ),
    SETTLEMENT_RETRY_NOW: stepUpHandler('SETTLEMENT_RESOLVE', (tx, input, ctx) =>
      d.settlements.retryNow(tx, ctx.principal, proofOf(ctx), input),
    ),
  };
}
