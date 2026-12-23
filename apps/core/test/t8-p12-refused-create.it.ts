import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CartItem } from '@prometheus/contracts';
import type * as Guards from '../src/modules/commerce/app/checkout-guards.js';
import type * as Refusal from '../src/modules/commerce/infra/order-refusal.js';
import { PASS, call, openHarness, type Harness, type Session } from './support/core-it.js';
import { FOUNDING_BETA_ID, openSeatHeadroom, seatsTakenNow } from './support/campaign-seats-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Failing controls: each of the two rules switched off on its own. */
const off = vi.hoisted(() => ({ preCheck: false, rollback: false }));
vi.mock('../src/modules/commerce/app/checkout-guards.js', async (importOriginal) => {
  const real = await importOriginal<typeof Guards>();
  return {
    ...real,
    assertSeatClaimVerified: (...a: Parameters<typeof real.assertSeatClaimVerified>) =>
      off.preCheck ? Promise.resolve() : real.assertSeatClaimVerified(...a),
  };
});
vi.mock('../src/modules/commerce/infra/order-refusal.js', async (importOriginal) => {
  const real = await importOriginal<typeof Refusal>();
  return {
    ...real,
    commitOnlyCreated: (...a: Parameters<typeof real.commitOnlyCreated>) =>
      off.rollback ? a[0] : real.commitOnlyCreated(...a),
  };
});
describe('[T8-P12][ADR-S-T8-11][H-6] a refused create changes nothing about the open order', () => {
  let h: Harness;
  let cat: Catalog;
  let restoreCap: (() => void) | undefined;
  const buyers: string[] = [];
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', CAMPAIGNS_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    restoreCap = openSeatHeadroom(60);
  });
  afterAll(async () => {
    // the database is shared with later files: hand back every seat still held
    if (buyers.length > 0)
      adminSql(
        `UPDATE commerce."order" SET status = 'CANCELLED', close_reason = 'OPS'
          WHERE status IN ('PENDING_PAYMENT','PENDING_PARENT') AND applicant_id IN (${buyers.map((id) => `'${id}'`).join(',')})`,
      );
    restoreCap?.();
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const items = (): CartItem[] => [cat.t2, cat.t3];

  const buyer = async (tag: string) => {
    const s = await c.buyer(`p12-${tag}-${randomUUID().slice(0, 6)}`);
    buyers.push(s.applicantId);
    return s;
  };
  const parentLink = (s: Session, quoteId: unknown, over: Record<string, unknown> = {}) =>
    call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: quoteId, replace: true, ...over },
    });
  const tokenless = (s: Session, quoteId: unknown) =>
    call(h, 'POST', '/api/v1/orders', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: quoteId, attestations: attestations() },
      headers: { 'x-test-ip-country': 'AZ' },
    });
  const linkStates = async (orderId: string) =>
    (
      await db()
        .selectFrom('commerce.parent_pay_link')
        .select('status')
        .where('order_id', '=', orderId)
        .execute()
    ).map((l) => l.status);
  const openOrderIds = async (applicantId: string) =>
    (
      await db()
        .selectFrom('commerce.order')
        .select('id')
        .where('applicant_id', '=', applicantId)
        .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT'])
        .execute()
    ).map((o) => o.id);

  it('F-1: a create without a Turnstile token leaves the open campaign order (with its intent) open and its seat held, on both paths', async () => {
    const s = await buyer('f1');
    const first = await c.placeOrder(s, items());
    expect((await c.orderRow(first.orderId)).campaign_id).toBe(FOUNDING_BETA_ID);
    const seats = seatsTakenNow();
    const q = await c.quoteOk(s, items());
    for (const refused of [await tokenless(s, q['quote_id']), await parentLink(s, q['quote_id'])]) {
      expect([refused.status, refused.body['code']]).toEqual([403, 'TURNSTILE_FAILED']);
      expect((await c.orderRow(first.orderId)).status).toBe('PENDING_PAYMENT');
    }
    expect((await c.obligations(first.orderId)).map((o) => o.kind)).toEqual([]);
    expect((await c.fake().retrievePaymentFacts(first.intentId)).status).toBe('requires_payment_method');
    expect(seatsTakenNow()).toBe(seats);
  });

  it('R4-M2: a refusal decided inside the order transaction (PRICE_CHANGED) rolls the inline close back: order and parent link stay live', async () => {
    const s = await buyer('rollback');
    const q = await c.quoteOk(s, items());
    const link = await parentLink(s, q['quote_id'], { turnstile_token: PASS });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const firstId = String(link.body['order_id']);
    const again = await c.quoteOk(s, items());
    // the price moves after the quote
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
    for (const refused of [
      await c.order(s, again['quote_id']),
      await parentLink(s, again['quote_id'], { turnstile_token: PASS }),
    ]) {
      expect([refused.status, refused.body['code']]).toEqual([409, 'PRICE_CHANGED']);
      expect(await openOrderIds(s.applicantId)).toEqual([firstId]);
      expect(await linkStates(firstId)).toEqual(['ACTIVE']);
      expect(await c.obligations(firstId)).toEqual([]);
    }
  });

  it('CONTROL: without the pre-check the tokenless create cancels the campaign order that has an intent', async () => {
    const s = await buyer('f1-control');
    const first = await c.placeOrder(s, items());
    const q = await c.quoteOk(s, items());
    off.preCheck = true;
    try {
      expect((await tokenless(s, q['quote_id'])).body['code']).toBe('TURNSTILE_FAILED');
      expect((await c.orderRow(first.orderId)).status).toBe('CANCELLED');
    } finally {
      off.preCheck = false;
    }
  });

  it('CONTROL: without the rollback a PRICE_CHANGED refusal commits the inline close', async () => {
    const s = await buyer('rollback-control');
    const q = await c.quoteOk(s, items());
    const link = await parentLink(s, q['quote_id'], { turnstile_token: PASS });
    const firstId = String(link.body['order_id']);
    const again = await c.quoteOk(s, items());
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
    off.rollback = true;
    try {
      expect((await c.order(s, again['quote_id'])).body['code']).toBe('PRICE_CHANGED');
      expect((await c.orderRow(firstId)).status).toBe('CANCELLED');
      expect(await linkStates(firstId)).toEqual(['REVOKED']);
    } finally {
      off.rollback = false;
    }
  });
});
