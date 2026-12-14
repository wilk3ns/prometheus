import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PaymentIdempotencyMismatchError } from '@prometheus/infra-ports';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T7-M-Q][founder directive 2026-12-17: Stripe payments are idempotent][guardrails: money integrity, exactly-once side effects] a PaymentIntent create carries a DETERMINISTIC key from the order record, a
 * resumed checkout reuses the one intent, a lost response is replayed by the vendor under the same key, a key reused with other parameters is an alarm, and a webhook event is applied once.
 * What the fake cannot prove: Stripe's real 24 h key retention, its 409 concurrent-request behaviour and `Stripe-Should-Retry` handling (the SDK owns those; T8 verifies them in test mode).
 */
describe('[T7-M-Q][Stripe idempotency] one order, one intent, deterministic keys', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const fake = () => h.runtime.adapters.stripeFake;

  it('the create key is pi-create:<order>:<price hash 16>:<attempt 0> (derived from the order row, no nonce); a resumed checkout and an idempotent replay create no second intent', async () => {
    const s = await c.buyer('idem-key');
    const before = fake().createCalls.length;
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    const sha = adminSql(`SELECT priced_sha256 FROM commerce.order WHERE id = '${placed.orderId}'`);
    const mine = fake()
      .createCalls.slice(before)
      .filter((r) => r.orderId === placed.orderId);
    expect(mine.map((r) => r.idempotencyKey)).toEqual([`pi-create:${placed.orderId}:${sha.slice(0, 16)}:0`]);
    expect(mine[0]?.idempotencyKey.length).toBeLessThanOrEqual(255);
    // resumed checkout: the same intent and secret, no second create
    const session = (): Promise<{ status: number; body: Record<string, unknown> }> =>
      call(h, 'POST', `/api/v1/orders/${placed.orderId}/payment-session`, { token: s.accessToken });
    const a = await session();
    const b = await session();
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body['payment_intent_client_secret']).toBe(b.body['payment_intent_client_secret']);
    expect(
      fake()
        .createCalls.slice(before)
        .filter((r) => r.orderId === placed.orderId),
    ).toHaveLength(1);
    expect(await fake().listIntentsForOrder(placed.orderId)).toHaveLength(1);
    // CONTROL: another order has another key
    const other = await c.placeOrder(await c.buyer('idem-key-2'), [cat.t1, cat.t2]);
    const keys = new Set(fake().createCalls.map((r) => r.idempotencyKey));
    expect(
      keys.has(
        `pi-create:${other.orderId}:${adminSql(`SELECT priced_sha256 FROM commerce.order WHERE id = '${other.orderId}'`).slice(0, 16)}:0`,
      ),
    ).toBe(true);
    expect(other.orderId).not.toBe(placed.orderId);
  });

  it('a create whose response was lost is replayed by the vendor under the SAME key: one intent, the same id; the same key with other parameters is an alarm, never a second intent', async () => {
    const req = {
      orderId: randomUUID(),
      amountCents: 5_000n,
      pricedSha256: 'a'.repeat(64),
      idempotencyKey: `pi-create:${randomUUID()}:aaaaaaaaaaaaaaaa:0`,
    };
    fake().loseNextCreateResponses(1);
    await expect(fake().createPaymentIntent(req)).rejects.toThrow(/response lost/);
    const replay = await fake().createPaymentIntent(req);
    expect(await fake().listIntentsForOrder(req.orderId)).toEqual([
      { intentId: replay.intentId, status: 'requires_payment_method' },
    ]);
    await expect(fake().createPaymentIntent({ ...req, amountCents: 6_000n })).rejects.toBeInstanceOf(
      PaymentIdempotencyMismatchError,
    );
    expect(await fake().listIntentsForOrder(req.orderId)).toHaveLength(1);
    // CONTROL: a DIFFERENT key (the random-nonce bug this replaced) would have made a second intent
    await fake().createPaymentIntent({
      ...req,
      idempotencyKey: `pi-create:${randomUUID()}:aaaaaaaaaaaaaaaa:0`,
    });
    expect(await fake().listIntentsForOrder(req.orderId)).toHaveLength(2);
  });

  it('a webhook event is applied once by its event id: a redelivery answers duplicate and writes nothing', async () => {
    const s = await c.buyer('idem-webhook');
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    fake().confirm(placed.intentId, { outcome: 'succeeded' });
    const signed = fake().signedEvent('payment_intent.succeeded', placed.intentId);
    const first = await c.webhook(signed);
    const again = await c.webhook(signed);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body['duplicate']).toBe(true);
    expect(first.body['duplicate']).not.toBe(true);
    await c.settle();
    expect((await c.obligations(placed.orderId)).filter((o) => o.kind === 'ORDER_PAID')).toHaveLength(1);
  });
});
