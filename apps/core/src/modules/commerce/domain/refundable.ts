import { REFUND_KINDS } from './obligations.js';

/** The order states a card refund may be requested in: paid, or paid and already partly refunded (a refunded order has nothing left; a disputed one belongs to the dispute machine). */
export const REFUNDABLE_ORDER_STATUSES: ReadonlySet<string> = new Set(['PAID', 'PARTIALLY_REFUNDED']);

export interface RefundLeg {
  readonly kind: string;
  readonly amountCents: bigint | null;
}

export interface RefundableOrder {
  readonly status: string;
  readonly grossCents: bigint;
  readonly hasPaymentIntent: boolean;
}

/** What one refund promise takes from the order: a FULL_REFUND moves what the vendor holds, i.e. the whole gross. */
export const refundLegCents = (leg: RefundLeg, grossCents: bigint): bigint =>
  leg.kind === 'FULL_REFUND' ? grossCents : (leg.amountCents ?? 0n);

/**
 * What the card can still get back: the gross less every refund promise of the order, whatever its state (a failed leg that ops settled is still money out). The ONE formula: the staff refund refuses above it
 * and the orders read shows it. May be negative when the promises exceed the gross; a caller that shows it floors it.
 */
export function refundableCents(order: RefundableOrder, legs: readonly RefundLeg[]): bigint {
  if (!REFUNDABLE_ORDER_STATUSES.has(order.status) || !order.hasPaymentIntent) return 0n;
  return legs
    .filter((leg) => REFUND_KINDS.some((kind) => kind === leg.kind))
    .reduce((left, leg) => left - refundLegCents(leg, order.grossCents), order.grossCents);
}
