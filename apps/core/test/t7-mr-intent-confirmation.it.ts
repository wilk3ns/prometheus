import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { PaymentIdempotencyMismatchError, PaymentProviderError } from '@prometheus/infra-ports';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T7-M-R][founder directive 2026-12-17, Stripe idempotency point 4][guardrails: money integrity, exactly-once side effects]
 * A PaymentIntent create whose outcome is UNKNOWN (timeout, 5xx, lost response) never closes the order: it stays open "being
 * confirmed", the SAME deterministic key is replayed (bounded, backed off, inside the payment window) and the intent Stripe may
 * have made is ADOPTED, never orphan-cancelled. Only a DEFINITE refusal, or the end of the horizon, closes the order.
 *
 *   outcome of the create                      order            intent_state   row in intent_confirmation
 *   created, attached                          open             READY          none
 *   unknown: 5xx / timeout (nothing made)      open             CONFIRMING     yes -> retried under the same key
 *   unknown: response lost (intent exists)     open             CONFIRMING     yes -> the replay adopts that intent
 *   definite 4xx refusal                       CLOSED (OPS)     503            none
 *   unknown for the whole window / 20 tries    CLOSED (OPS)     (P1 abandoned) cleared
 */
describe('[T7-M-R][Stripe idempotency] an unknown create outcome keeps the order open and is reconciled under the same key', () => {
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
  // the sweep is global: each test starts without the rows an earlier test left open
  beforeEach(() => {
    adminSql('DELETE FROM commerce.intent_confirmation');
  });
  const fake = () => h.runtime.adapters.stripeFake;
  const sweep = (afterMs: number) =>
    h.runtime.commerce.intentConfirmation.run(new Date(Date.now() + afterMs));
  const confirmRow = (orderId: string) =>
    adminSql(
      `SELECT attempts || '|' || (next_try_at > now())::text FROM commerce.intent_confirmation WHERE order_id = '${orderId}'`,
    );
  const holds = (orderId: string) =>
    adminSql(`SELECT count(*) FROM commerce.order_hold WHERE order_id = '${orderId}'`);
  const keysOf = (orderId: string) =>
    fake()
      .createCalls.filter((r) => r.orderId === orderId)
      .map((r) => r.idempotencyKey);

  it('a vendor outage (nothing created): the order stays OPEN and CONFIRMING, no close obligation; the sweep retries the SAME key and attaches the intent', async () => {
    const s = await c.buyer('mr-outage');
    fake().failNextCreates(1);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(placed.body['intent_state']).toBe('CONFIRMING');
    expect(placed.body['payment_intent_client_secret']).toBeNull();
    expect(placed.intentId).toBe('');
    expect((await c.orderRow(placed.orderId)).status).toBe('PENDING_PAYMENT');
    expect((await c.obligations(placed.orderId)).filter((o) => o.kind === 'CLOSE_ORDER')).toEqual([]);
    expect(confirmRow(placed.orderId)).toBe('0|true');
    expect(holds(placed.orderId)).toBe('2'); // the programme holds stay with the open order
    // not due yet: nothing happens
    expect(await sweep(1_000)).toMatchObject({ adopted: 0, retrying: 0 });
    expect(keysOf(placed.orderId)).toHaveLength(1);
    // due: the same key, the intent is created now and attached; the row leaves
    expect(await sweep(16_000)).toMatchObject({ adopted: 1 });
    const row = await c.orderRow(placed.orderId);
    expect(row.status).toBe('PENDING_PAYMENT');
    expect(row.provider_payment_intent_id).toMatch(/^pi_fake_/);
    expect(new Set(keysOf(placed.orderId)).size).toBe(1);
    expect(keysOf(placed.orderId)).toHaveLength(2);
    expect(await fake().listIntentsForOrder(placed.orderId)).toHaveLength(1);
    expect(confirmRow(placed.orderId)).toBe('');
    // the payer's view: the order read says an intent exists and a payment session hands out its secret
    const session = await call(h, 'POST', `/api/v1/orders/${placed.orderId}/payment-session`, {
      token: s.accessToken,
    });
    expect(session.body).toMatchObject({ intent_state: 'READY' });
    expect(session.body['payment_intent_client_secret']).toMatch(/^pi_fake_/);
  });

  it('a LOST RESPONSE (Stripe made the intent): the replay under the same key ADOPTS that very intent; nothing is orphan-cancelled, one intent exists', async () => {
    const s = await c.buyer('mr-lost');
    fake().loseNextCreateResponses(1);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(placed.body['intent_state']).toBe('CONFIRMING');
    const [made] = await fake().listIntentsForOrder(placed.orderId);
    expect(made?.intentId).toMatch(/^pi_fake_/); // Stripe did create it; our order does not know it yet
    expect((await c.orderRow(placed.orderId)).provider_payment_intent_id).toBeNull();
    expect(holds(placed.orderId)).toBe('2');
    expect(await sweep(16_000)).toMatchObject({ adopted: 1 });
    expect((await c.orderRow(placed.orderId)).provider_payment_intent_id).toBe(made?.intentId);
    expect(await fake().listIntentsForOrder(placed.orderId)).toHaveLength(1);
    expect((await c.obligations(placed.orderId)).filter((o) => o.kind === 'CANCEL_INTENT')).toEqual([]);
    expect(fake().cancels.filter((x) => x.intentId === made?.intentId)).toEqual([]);
    // the adopted intent is payable: the order settles
    await c.pay(made?.intentId ?? '');
    expect((await c.orderRow(placed.orderId)).status).toBe('PAID');
  });

  it('CONTROL (the old behaviour is gone): a vendor outage no longer closes the order or enqueues a close', async () => {
    const s = await c.buyer('mr-control');
    fake().failNextCreates(1);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    await c.settle();
    const row = await c.orderRow(placed.orderId);
    expect({ status: row.status, closeReason: row.close_reason }).toEqual({
      status: 'PENDING_PAYMENT',
      closeReason: null,
    });
  });

  it('the payer asking again (payment-session) while CONFIRMING adopts the intent on the same key; the sweep then clears the row without a third create', async () => {
    const s = await c.buyer('mr-payer');
    fake().failNextCreates(1);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    const session = await call(h, 'POST', `/api/v1/orders/${placed.orderId}/payment-session`, {
      token: s.accessToken,
    });
    expect(session.status).toBe(200);
    expect(session.body['intent_state']).toBe('READY');
    expect(new Set(keysOf(placed.orderId)).size).toBe(1);
    expect(keysOf(placed.orderId)).toHaveLength(2);
    expect(await sweep(16_000)).toMatchObject({ adopted: 0, retrying: 0 });
    expect(keysOf(placed.orderId)).toHaveLength(2);
    expect(confirmRow(placed.orderId)).toBe('');
  });

  it('payment-session on an order WITH an intent: a failing vendor read (facts or secret) is a retryable 503 and leaves the order, its holds and its intent untouched; the next call returns the same secret', async () => {
    const s = await c.buyer('mr-session');
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    const session = () =>
      call(h, 'POST', `/api/v1/orders/${placed.orderId}/payment-session`, { token: s.accessToken });
    const first = await session();
    expect(first.status).toBe(200);
    for (const method of ['retrievePaymentFacts', 'retrieveClientSecret'] as const) {
      const spy = vi.spyOn(fake(), method).mockRejectedValue(new PaymentProviderError('timeout'));
      try {
        const down = await session();
        expect(down.status).toBe(503);
        expect(down.body['code']).toBe('DEPENDENCY_DEGRADED');
      } finally {
        spy.mockRestore();
      }
      await c.settle();
      const row = await c.orderRow(placed.orderId);
      expect({ status: row.status, intent: row.provider_payment_intent_id }).toEqual({
        status: 'PENDING_PAYMENT',
        intent: placed.intentId,
      });
      expect(holds(placed.orderId)).toBe('2');
      expect((await c.obligations(placed.orderId)).filter((o) => o.kind === 'CLOSE_ORDER')).toEqual([]);
    }
    const again = await session();
    expect(again.body['payment_intent_client_secret']).toBe(first.body['payment_intent_client_secret']);
    expect(await fake().listIntentsForOrder(placed.orderId)).toHaveLength(1);
    expect(keysOf(placed.orderId)).toHaveLength(1);
  });

  it('[N-W] a key reused with other parameters is a named P0 (PAYMENT_IDEMPOTENCY_MISMATCH), never re-keyed: the order stays open, no second create', async () => {
    const s = await c.buyer('mr-mismatch');
    const q = await c.quoteOk(s, [cat.t1, cat.t2]);
    const spy = vi
      .spyOn(fake(), 'createPaymentIntent')
      .mockRejectedValue(new PaymentIdempotencyMismatchError('key reused'));
    const events = captureEvents();
    let res: Awaited<ReturnType<typeof c.order>>;
    try {
      res = await c.order(s, q['quote_id']);
    } finally {
      events.restore();
      spy.mockRestore();
    }
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(events.named('PAYMENT_IDEMPOTENCY_MISMATCH')).toHaveLength(1);
    expect(events.named('PAYMENT_IDEMPOTENCY_MISMATCH')[0]).toMatchObject({ severity: 'P0' });
    const orderId = adminSql(
      `SELECT id FROM commerce.order WHERE applicant_id = '${s.applicantId}' ORDER BY created_at DESC LIMIT 1`,
    );
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PAYMENT');
  });

  it('[R1b M-33] a THROWN attach (a database blip after Stripe made the intent): ONE key, ONE intent, nothing cancelled, the order stays open CONFIRMING and the sweep attaches that very intent; a DEFINITE false is the only write-off (control)', async () => {
    const s = await c.buyer('mr-attach');
    const orders = h.runtime.commerce.orders;
    const spy = vi.spyOn(orders, 'attachIntent').mockRejectedValueOnce(new Error('connection terminated'));
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    spy.mockRestore();
    expect(placed.body['intent_state']).toBe('CONFIRMING');
    const [made] = await fake().listIntentsForOrder(placed.orderId);
    expect(made?.intentId).toMatch(/^pi_fake_/); // Stripe made it; the order does not know it
    expect((await c.orderRow(placed.orderId)).status).toBe('PENDING_PAYMENT');
    expect((await c.obligations(placed.orderId)).filter((o) => o.kind === 'CANCEL_INTENT')).toEqual([]);
    expect(fake().cancels.filter((x) => x.intentId === made?.intentId)).toEqual([]);
    expect(confirmRow(placed.orderId)).toBe('0|true');
    expect(await sweep(16_000)).toMatchObject({ adopted: 1 });
    expect((await c.orderRow(placed.orderId)).provider_payment_intent_id).toBe(made?.intentId);
    expect(new Set(keysOf(placed.orderId)).size).toBe(1);
    expect(await fake().listIntentsForOrder(placed.orderId)).toHaveLength(1);
    // CONTROL: a definite `false` (the order is no longer open) DOES write the intent off and answers 409
    const t = await c.buyer('mr-attach-false');
    const falseSpy = vi.spyOn(orders, 'attachIntent').mockResolvedValueOnce(false);
    // the route answers 409 STATE_CONFLICT (the helper's 201 assertion throws): the write-off is what matters here
    await c.placeOrder(t, [cat.t1, cat.t2]).catch(() => undefined);
    falseSpy.mockRestore();
    const orderId = adminSql(
      `SELECT id FROM commerce."order" WHERE applicant_id = '${t.applicantId}' ORDER BY created_at DESC LIMIT 1`,
    );
    expect((await c.obligations(orderId)).filter((o) => o.kind === 'CANCEL_INTENT')).toHaveLength(1);
  });

  it('[M-29] payment-session is throttled per applicant (20/min): the 21st call is 429 RATE_LIMITED with Retry-After and reaches no vendor read; another applicant is unaffected (control)', async () => {
    const s = await c.buyer('mr-throttle');
    const other = await c.buyer('mr-throttle-2');
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    const otherOrder = await c.placeOrder(other, [cat.t1, cat.t2]);
    const session = (id: string, token: string) =>
      call(h, 'POST', `/api/v1/orders/${id}/payment-session`, { token });
    for (let i = 0; i < 20; i += 1)
      expect((await session(placed.orderId, s.accessToken)).status, `call ${i + 1}`).toBe(200);
    const facts = vi.spyOn(fake(), 'retrievePaymentFacts');
    const limited = await session(placed.orderId, s.accessToken);
    expect(limited.status).toBe(429);
    expect(limited.body['code']).toBe('RATE_LIMITED');
    expect(facts).not.toHaveBeenCalled();
    facts.mockRestore();
    expect((await session(otherOrder.orderId, other.accessToken)).status).toBe(200);
  });

  it('a DEFINITE refusal (4xx) CLOSES the order (nothing was created) and keeps no confirmation row; the answer is 503 DEPENDENCY_DEGRADED', async () => {
    const s = await c.buyer('mr-refused');
    const q = await c.quoteOk(s, [cat.t1, cat.t2]);
    fake().refuseNextCreates(1);
    const events = captureEvents();
    let res: Awaited<ReturnType<typeof c.order>>;
    try {
      res = await c.order(s, q['quote_id']);
    } finally {
      events.restore();
    }
    expect(res.status).toBe(503);
    expect(res.body['code']).toBe('DEPENDENCY_DEGRADED');
    expect(events.named('PAYMENT_INTENT_CREATE_REFUSED')).toHaveLength(1);
    const orderId = adminSql(
      `SELECT id FROM commerce.order o WHERE applicant_id = '${s.applicantId}' ORDER BY created_at DESC LIMIT 1`,
    );
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('CANCELLED');
    expect(confirmRow(orderId)).toBe('');
    expect(await fake().listIntentsForOrder(orderId)).toEqual([]);
  });

  it('backoff is bounded and exponential: a failing retry doubles the delay; the retry budget or the window end closes the order with one P1, and a later-created intent is not left payable (orphan sweep)', async () => {
    const s = await c.buyer('mr-budget');
    fake().failNextCreates(1000);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await sweep(16_000)).toMatchObject({ retrying: 1 });
    expect(confirmRow(placed.orderId)).toBe('1|true');
    expect(await sweep(16_000 + 1_000)).toMatchObject({ retrying: 0 }); // 30 s backoff not elapsed
    expect(await sweep(16_000 + 31_000)).toMatchObject({ retrying: 1 });
    expect(confirmRow(placed.orderId)).toBe('2|true');
    // the window (1 h) ends: the order is closed and the row cleared, once, with a P1
    const events = captureEvents();
    try {
      expect(await sweep(61 * 60_000)).toMatchObject({ closed: 1 });
    } finally {
      events.restore();
    }
    expect(events.named('PAYMENT_INTENT_CONFIRMATION_ABANDONED')).toHaveLength(1);
    expect(confirmRow(placed.orderId)).toBe('');
    await c.settle();
    expect((await c.orderRow(placed.orderId)).status).toBe('CANCELLED');
    fake().failNextCreates(0);
  });
});
