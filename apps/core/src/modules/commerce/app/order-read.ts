import type { OrderPaymentState, OrderTotals } from '@prometheus/contracts';
import { FAILED_CONFIRM_CAP, OPEN_ORDER_STATUSES, eurAmount } from '../domain/rules.js';
import { FOUNDING_BETA_SEED } from '../domain/campaign.js';
import { orderCampaignView } from './campaign-view.js';
import type { OrderLinkRow, OrderView, ProgramFacts } from './ports.js';

/**
 * The student's view of an order (`GET /orders`, `GET /orders/:id`; ENG-T7 M-Q): the stored totals and items with the programme names, the payment state the server's own records support, the
 * parent link's state (never its token) and how many failed confirmations the vendor reported. Pure: every input is read by the caller.
 */
export function orderTotalsView(o: OrderView, vatBlockState: OrderTotals['vat_block_state']): OrderTotals {
  return {
    list_subtotal_eur_cents: Number(o.listSubtotal),
    tier1_discount_eur_cents: Number(o.tier1Discount),
    promo_discount_eur_cents: Number(o.promoDiscount),
    swap_credit_used_eur_cents: Number(o.swapCreditUsed),
    promo_credit_used_eur_cents: Number(o.promoCreditUsed),
    gross_eur_cents: Number(o.gross),
    vat_eur_cents: Number(o.vat),
    net_eur_cents: Number(o.net),
    approx_azn: Number((o.gross * 188n + 9_999n) / 10_000n),
    vat_block_state: vatBlockState,
  };
}

/** The VAT block state of a stored order (same rule as the waterfall's split). */
export function vatBlockStateOf(o: OrderView): OrderTotals['vat_block_state'] {
  if (o.taxJurisdiction === 'AZ') {
    return o.azVatRegime === 'PRE_STS_BETA' ? 'BETA_BANK_WITHHOLDING_NOTICE' : 'VAT_18_INCLUDED_BADGE';
  }
  return o.vat > 0n ? 'VAT_INCLUDED' : null;
}

export const isOpenOrder = (o: OrderView): boolean => OPEN_ORDER_STATUSES.includes(o.status);

/** What the server knows of the payment (it never asks the vendor on a read). See `ORDER_PAYMENT_STATES` in the contracts for the meaning of each value. */
export function paymentStateOf(o: OrderView, failedConfirms: number): OrderPaymentState {
  switch (o.status) {
    case 'PAID':
    case 'PARTIALLY_REFUNDED':
    case 'DISPUTED':
      return 'PAID';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'FAILED':
    case 'CANCELLED':
      return 'CLOSED';
    case 'PENDING_PARENT':
    case 'PENDING_PAYMENT':
      if (o.processingRearmCount > 0) return 'PROCESSING';
      if (failedConfirms > 0) return 'DECLINED';
      if (o.status === 'PENDING_PARENT') return 'AWAITING_PARENT';
      return o.providerPaymentIntentId === null ? 'NOT_STARTED' : 'AWAITING_PAYMENT';
  }
}

export function attemptsView(failedConfirms: number) {
  return {
    failed_confirms_24h: failedConfirms,
    max_failed_confirms_24h: FAILED_CONFIRM_CAP,
    remaining: Math.max(0, FAILED_CONFIRM_CAP - failedConfirms),
  };
}

function parentLinkView(link: OrderLinkRow | undefined, now: Date) {
  if (link === undefined) return null;
  return {
    state: link.status === 'ACTIVE' && link.expiresAt.getTime() <= now.getTime() ? 'EXPIRED' : link.status,
    created_at: link.createdAt.toISOString(),
    expires_at: link.expiresAt.toISOString(),
  } as const;
}

export interface OrderReadContext {
  readonly names: ReadonlyMap<string, ProgramFacts>;
  readonly link: OrderLinkRow | undefined;
  readonly failedConfirms: number;
  readonly now: Date;
}

/** The programmes an order names (its items, or the target of an open SWAP_DELTA): the ids to look the Wiki names up for. */
export function programIdsOfOrder(o: OrderView): string[] {
  return [
    ...new Set([...o.items.map((i) => i.programId), ...o.inputs.items.slice(0, 1).map((i) => i.program_id)]),
  ];
}

export function orderRead(o: OrderView, ctx: OrderReadContext) {
  const named = (programId: string) => ({
    program_name: ctx.names.get(programId)?.programName ?? '',
    university_name: ctx.names.get(programId)?.universityName ?? '',
  });
  const target = o.orderKind === 'SWAP_DELTA' && o.items.length === 0 ? o.inputs.items[0] : undefined;
  return {
    order_id: o.id,
    order_ref: o.orderRef,
    kind: o.orderKind,
    status: o.status,
    is_open: isOpenOrder(o),
    payment_state: paymentStateOf(o, ctx.failedConfirms),
    paid_by_role: o.paidByRole,
    catalog: o.catalogUsed,
    founding_beta_applied: o.foundingBetaApplied,
    campaign: o.foundingBetaApplied ? orderCampaignView(FOUNDING_BETA_SEED) : null,
    promo_code: o.promoCode,
    priced_sha256: o.pricedSha256,
    ...orderTotalsView(o, vatBlockStateOf(o)),
    total_eur: eurAmount(o.gross),
    requires_guardian: o.requiresGuardian,
    created_at: o.createdAt.toISOString(),
    payment_window_expires_at: o.paymentWindowExpiresAt.toISOString(),
    paid_at: o.paidAt?.toISOString() ?? null,
    close_reason: o.closeReason,
    items: o.items.map((i) => ({
      item_id: i.id,
      program_id: i.programId,
      admission_season: i.admissionSeason,
      ...named(i.programId),
      pricing_tier: i.pricingTier,
      unit_price_eur_cents: Number(i.unitPrice),
      discount_eur_cents: Number(i.discount),
      effective_cash_eur_cents: Number(i.effectiveCash),
      refunded_eur_cents: Number(i.refunded),
      item_status: i.itemStatus,
      scenario_a_choice_pending: i.scenarioAChoicePending,
      refund_state: i.refundState,
    })),
    swap_target:
      target === undefined
        ? null
        : {
            program_id: target.program_id,
            admission_season: target.admission_season,
            ...named(target.program_id),
          },
    parent_link: o.paidByRole === 'PARENT' ? parentLinkView(ctx.link, ctx.now) : null,
    attempts: attemptsView(ctx.failedConfirms),
  };
}
