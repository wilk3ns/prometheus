import { describe, expect, it } from 'vitest';
import { refundableCents, type RefundableOrder } from '../src/modules/commerce/domain/refundable.js';

const paid = (o: Partial<RefundableOrder> = {}): RefundableOrder => ({
  status: 'PAID',
  grossCents: 10_000n,
  hasPaymentIntent: true,
  ...o,
});
const partial = (amountCents: bigint) => ({ kind: 'PARTIAL_REFUND', amountCents });

/** [ENG-T8 H-11] the one refundable formula: the staff refund's ceiling and the orders read's number. */
describe('[T8-P13][H-11] refundableCents', () => {
  it('is the gross less every refund promise; a full refund takes the whole gross whatever amount it carries', () => {
    expect(refundableCents(paid(), [])).toBe(10_000n);
    expect(refundableCents(paid({ status: 'PARTIALLY_REFUNDED' }), [partial(2_500n), partial(500n)])).toBe(
      7_000n,
    );
    expect(refundableCents(paid(), [{ kind: 'FULL_REFUND', amountCents: null }])).toBe(0n);
    expect(refundableCents(paid(), [{ kind: 'FULL_REFUND', amountCents: 1n }])).toBe(0n);
    expect(refundableCents(paid(), [{ kind: 'ORDER_PAID', amountCents: 9_000n }])).toBe(10_000n);
  });

  it('is nothing for an order that was not paid by card, or is refunded or disputed', () => {
    for (const status of ['PENDING_PAYMENT', 'CANCELLED', 'FAILED', 'REFUNDED', 'DISPUTED'])
      expect(refundableCents(paid({ status }), [])).toBe(0n);
    expect(refundableCents(paid({ hasPaymentIntent: false }), [])).toBe(0n);
  });
});
