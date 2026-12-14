import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PaymentIdempotencyMismatchError, PaymentRejectedError } from '@prometheus/infra-ports';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T7-M-R][R1b N-W] a Stripe idempotency error on the CANCEL and REFUND paths is the same named P0 as on the create path (PAYMENT_IDEMPOTENCY_MISMATCH): our key was reused
 * with other parameters, which is a bug in OUR derivation and must page a human, never read as an ordinary vendor refusal.
 */
describe('[T7-M-R][N-W] the idempotency-mismatch alarm on the cancel and refund paths', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });

  it('CANCEL_INTENT: a mismatch on the cancel pages P0 once per attempt; an ordinary cancel pages nothing (control)', async () => {
    const s = await c.buyer('na-cancel');
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    const spy = vi
      .spyOn(c.fake(), 'cancelPaymentIntent')
      .mockRejectedValue(new PaymentIdempotencyMismatchError('cancel key reused'));
    const events = captureEvents();
    try {
      await h.runtime.commerce.orders.enqueueCancelIntent(placed.orderId, placed.intentId);
      await c.settle();
    } finally {
      events.restore();
      spy.mockRestore();
    }
    expect(events.named('PAYMENT_IDEMPOTENCY_MISMATCH').length).toBeGreaterThanOrEqual(1);
    expect(events.named('PAYMENT_IDEMPOTENCY_MISMATCH')[0]).toMatchObject({
      severity: 'P0',
      operation: 'CANCEL_INTENT',
    });
    // control: with no fault the same kind of cancel raises no alarm
    const t = await c.buyer('na-cancel-ok');
    const other = await c.placeOrder(t, [cat.t1, cat.t2]);
    const quiet = captureEvents();
    try {
      await h.runtime.commerce.orders.enqueueCancelIntent(other.orderId, other.intentId);
      await c.settle();
    } finally {
      quiet.restore();
    }
    expect(quiet.named('PAYMENT_IDEMPOTENCY_MISMATCH')).toEqual([]);
  });

  it("REFUND: Stripe's idempotency_error is a named P0 and the obligation goes to a human; an ordinary rejection pages no mismatch (control)", async () => {
    const s = await c.buyer('na-refund');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2300);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const o = await c.order(s, q['quote_id'], {}, { 'x-test-ip-country': 'DE' });
    expect(o.status).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    const spy = vi
      .spyOn(c.fake(), 'createRefund')
      .mockRejectedValue(new PaymentRejectedError('idempotency_error', 'REJECTED'));
    const events = captureEvents();
    try {
      await c.pay(row.provider_payment_intent_id ?? '', { cardCountry: 'DE' });
      await c.approveRefunds();
    } finally {
      events.restore();
      spy.mockRestore();
    }
    expect(events.named('PAYMENT_IDEMPOTENCY_MISMATCH')[0]).toMatchObject({
      severity: 'P0',
      operation: 'REFUND',
    });
    const ob = (await c.obligations(row.id)).find((x) => x.kind === 'FULL_REFUND');
    expect(ob?.status).toBe('MANUAL_PAYOUT_REQUIRED');
    // control: a different definite rejection is a manual obligation WITHOUT the mismatch alarm
    const t = await c.buyer('na-refund-other');
    await c.earn(t.applicantId, 'SWAP_CREDIT', 2300);
    const q2 = await c.quoteOk(t, [cat.t2, cat.t3]);
    const o2 = await c.order(t, q2['quote_id'], {}, { 'x-test-ip-country': 'DE' });
    const row2 = await c.orderRow(String(o2.body['order_id']));
    const spy2 = vi
      .spyOn(c.fake(), 'createRefund')
      .mockRejectedValue(new PaymentRejectedError('amount_too_small', 'REJECTED'));
    const quiet = captureEvents();
    try {
      await c.pay(row2.provider_payment_intent_id ?? '', { cardCountry: 'DE' });
      await c.approveRefunds();
    } finally {
      quiet.restore();
      spy2.mockRestore();
    }
    expect(quiet.named('PAYMENT_IDEMPOTENCY_MISMATCH')).toEqual([]);
  });
});
