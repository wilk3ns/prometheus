import { describe, expect, it } from 'vitest';
import {
  decidePayment,
  euResidencyViolation,
  type DecideFacts,
  type DecideInput,
  type DecideOrder,
} from '../src/modules/commerce/domain/decide-payment.js';

const SHA = 'a'.repeat(64);
const order = (o: Partial<DecideOrder> = {}): DecideOrder => ({
  id: 'order-1',
  status: 'PENDING_PAYMENT',
  providerPaymentIntentId: 'pi_1',
  applicantId: 'app-1',
  grossCents: 16_700n,
  pricedSha256: SHA,
  ...o,
});
const facts = (f: Partial<DecideFacts> = {}): DecideFacts => ({
  status: 'succeeded',
  amountCents: 16_700n,
  currency: 'eur',
  metadataOrderId: 'order-1',
  metadataPricedSha256: SHA,
  paymentMethodType: 'card',
  cardCountry: 'AZ',
  amountRefundedCents: 0n,
  ...f,
});
const input = (i: Partial<DecideInput> = {}): DecideInput => ({
  paymentIntentId: 'pi_1',
  facts: facts(),
  order: order(),
  fullRefundExists: false,
  checkoutIpCountry: 'AZ',
  lateFundingPossible: true,
  lateHoldsPossible: true,
  lateSeatPossible: true,
  ...i,
});

/** [T4-G5][T4-G6] decidePayment rules 0..13 (ENG-T4 §4.4 T-PAID): one test per branch, numbered as the spec. */
describe('[T4-G5][T4-G6] decidePayment (pure, rules 0..13)', () => {
  it('0: an existing full refund ends the decision, whatever else is true', () => {
    expect(decidePayment(input({ fullRefundExists: true, order: undefined }))).toEqual({
      kind: 'DONE',
      reason: 'REFUND_EXISTS',
    });
  });

  it('a succeeded intent without a reported payment method is transient, never a refund', () => {
    expect(decidePayment(input({ facts: facts({ paymentMethodType: undefined }) }))).toEqual({
      kind: 'TRANSIENT',
      reason: 'PAYMENT_METHOD_UNREPORTED',
    });
  });

  it('1: canceled -> DONE P1; any other non-succeeded status is transient', () => {
    expect(decidePayment(input({ facts: facts({ status: 'canceled' }) }))).toMatchObject({
      kind: 'DONE',
      severity: 'P1',
    });
    expect(decidePayment(input({ facts: facts({ status: 'processing' }) }))).toMatchObject({
      kind: 'TRANSIENT',
    });
  });

  it('2: no order -> UNKNOWN_ORDER', () => {
    expect(decidePayment(input({ order: undefined }))).toEqual({ kind: 'UNKNOWN_ORDER' });
  });

  it('3: a succeeded intent that is not the order attached one is refunded in full, the order untouched', () => {
    expect(decidePayment(input({ order: order({ providerPaymentIntentId: 'pi_other' }) }))).toEqual({
      kind: 'REFUND_ONLY',
      refundReason: 'FOREIGN_INTENT',
      orderId: 'order-1',
    });
  });

  it.each(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED'])('4: %s is already settled', (status) => {
    expect(decidePayment(input({ order: order({ status }) }))).toEqual({
      kind: 'DONE',
      reason: 'ALREADY_SETTLED',
    });
  });

  it('5: a FAILED order is refunded', () => {
    expect(decidePayment(input({ order: order({ status: 'FAILED' }) }))).toMatchObject({
      kind: 'REFUND_ONLY',
      refundReason: 'FAILED_ORDER',
    });
  });

  it.each([
    ['amount', { amountCents: 100n }],
    ['currency', { currency: 'usd' }],
    ['metadata order id', { metadataOrderId: 'other' }],
    ['metadata priced hash', { metadataPricedSha256: 'b'.repeat(64) }],
  ] as const)('6: a %s mismatch FAILS as MISMATCH without evidence', (_name, patch) => {
    expect(decidePayment(input({ facts: facts(patch) }))).toEqual({
      kind: 'FAIL',
      reason: 'MISMATCH',
      evidence: undefined,
    });
  });

  it('7: an externally refunded charge FAILS', () => {
    expect(decidePayment(input({ facts: facts({ amountRefundedCents: 1n }) }))).toMatchObject({
      kind: 'FAIL',
      reason: 'EXTERNALLY_REFUNDED',
    });
  });

  it('8: EU residency (NEW-3): non-card, or EU / unknown / Tor IP together with an EU / unknown card', () => {
    expect(euResidencyViolation('sepa_debit', 'AZ', 'AZ')).toBe(true);
    expect(euResidencyViolation('card', 'DE', 'DE')).toBe(true);
    expect(euResidencyViolation('card', null, 'DE')).toBe(true);
    expect(euResidencyViolation('card', 'T1', undefined)).toBe(true);
    expect(euResidencyViolation('card', 'DE', 'AZ')).toBe(false);
    expect(euResidencyViolation('card', 'AZ', 'DE')).toBe(false);
    expect(decidePayment(input({ checkoutIpCountry: 'DE', facts: facts({ cardCountry: 'DE' }) }))).toEqual({
      kind: 'FAIL',
      reason: 'EU_RESIDENCY',
      evidence: { cardCountry: 'DE', verdict: 'REJECTED' },
    });
  });

  it('9: an erased applicant FAILS (the evidence is kept)', () => {
    expect(decidePayment(input({ order: order({ applicantId: null }) }))).toMatchObject({
      kind: 'FAIL',
      reason: 'APPLICANT_ERASED',
      evidence: { verdict: 'ACCEPTED' },
    });
  });

  it('[ADR-S-T7-23b] there is no cap rule inside the window: an order that holds its seat pays however full its campaign is (rule 10b is gone)', () => {
    // the decision has no seat count to compare: a PENDING_PAYMENT order with lateSeatPossible=false (it is never asked) still pays
    expect(decidePayment(input({ lateSeatPossible: false }))).toMatchObject({ kind: 'PAY', late: false });
  });

  it('11/12: a CANCELLED order pays late iff its credits can be re-reserved, else FAILS unfunded', () => {
    const cancelled = order({ status: 'CANCELLED' });
    expect(decidePayment(input({ order: cancelled }))).toMatchObject({ kind: 'PAY', late: true });
    expect(decidePayment(input({ order: cancelled, lateFundingPossible: false }))).toMatchObject({
      kind: 'FAIL',
      reason: 'LATE_UNFUNDED',
    });
    // [R1b M-27] the programmes were bought elsewhere while the order was closed: the late payment is refunded, never a second PAID order
    expect(decidePayment(input({ order: cancelled, lateHoldsPossible: false }))).toMatchObject({
      kind: 'FAIL',
      reason: 'HELD_ELSEWHERE',
    });
    // control: a live (on-time) order is never judged on holds
    expect(decidePayment(input({ lateHoldsPossible: false })).kind).toBe('PAY');
    // [ADR-S-T7-23b] the campaign seat its expiry released was taken meanwhile: the late payment is refunded in full (the stored reason keeps its pre-campaign name)
    expect(decidePayment(input({ order: cancelled, lateSeatPossible: false }))).toMatchObject({
      kind: 'FAIL',
      reason: 'BETA_CAP_EXCEEDED',
    });
    // control: a seat still free pays late; a live order is never judged on seats
    expect(decidePayment(input({ order: cancelled, lateSeatPossible: true }))).toMatchObject({
      kind: 'PAY',
      late: true,
    });
    expect(decidePayment(input({ lateSeatPossible: false })).kind).toBe('PAY');
  });

  it('13: the happy path pays on time with ACCEPTED evidence', () => {
    expect(decidePayment(input())).toEqual({
      kind: 'PAY',
      late: false,
      evidence: { cardCountry: 'AZ', verdict: 'ACCEPTED' },
    });
  });

  it('a zero-gross order (no PaymentIntent) skips the vendor rules and pays', () => {
    expect(decidePayment(input({ facts: undefined, order: order({ grossCents: 0n }) }))).toEqual({
      kind: 'PAY',
      late: false,
      evidence: undefined,
    });
  });
});
