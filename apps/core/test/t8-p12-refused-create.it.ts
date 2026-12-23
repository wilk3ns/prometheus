import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CartItem } from '@prometheus/contracts';
import type * as Guards from '../src/modules/commerce/app/checkout-guards.js';
import type * as Refusal from '../src/modules/commerce/infra/order-refusal.js';
import type * as PaidPending from '../src/modules/commerce/infra/paid-pending.js';
import { PaidCommitter } from '../src/modules/commerce/infra/paid-commit.js';
import { PASS, call, openHarness, type Harness, type Session } from './support/core-it.js';
import { FOUNDING_BETA_ID, openSeatHeadroom, seatsTakenNow } from './support/campaign-seats-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Failing controls: each of the three rules switched off on its own. */
const off = vi.hoisted(() => ({ preCheck: false, rollback: false, paidPending: false }));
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
vi.mock('../src/modules/commerce/infra/paid-pending.js', async (importOriginal) => {
  const real = await importOriginal<typeof PaidPending>();
  return {
    ...real,
    paidPendingIn: (...a: Parameters<typeof real.paidPendingIn>) =>
      off.paidPending ? Promise.resolve(false) : real.paidPendingIn(...a),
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

  /** A 100 % credit order whose paid commit is delayed once: it stays open with a pending `ORDER_PAID`, past the intent grace period. */
  const unsettledZeroOrder = async (tag: string) => {
    const s = await buyer(tag);
    await c.earn(s.applicantId, 'SWAP_CREDIT', 100_000);
    const q = await c.quoteOk(s, items());
    expect(q['gross_eur_cents']).toBe(0);
    const delayed = vi
      .spyOn(PaidCommitter.prototype, 'paidIn')
      .mockResolvedValueOnce({ kind: 'TRANSIENT', reason: 'IT_DELAY' });
    const placed = await c.order(s, q['quote_id']);
    delayed.mockRestore();
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = String(placed.body['order_id']);
    adminSql(`UPDATE commerce."order" SET created_at = now() - interval '1 minute' WHERE id = '${orderId}'`);
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PAYMENT');
    expect((await c.obligations(orderId)).map((o) => [o.kind, o.status])).toEqual([
      ['ORDER_PAID', 'PENDING'],
    ]);
    return { s, orderId };
  };
  const drainAll = async () => {
    await c.makeDue();
    await c.settle();
  };

  it('R4-M1: the next create answers 409 PAYMENT_IN_PROGRESS while a zero-gross order waits for its ORDER_PAID; the order is then PAID', async () => {
    const { s, orderId } = await unsettledZeroOrder('zero');
    const next = await c.quoteOk(s, [cat.t3b, cat.t1]);
    for (const refused of [
      await c.order(s, next['quote_id']),
      await parentLink(s, next['quote_id'], { turnstile_token: PASS }),
    ]) {
      expect([refused.status, refused.body['code']]).toEqual([409, 'PAYMENT_IN_PROGRESS']);
      expect(await openOrderIds(s.applicantId)).toEqual([orderId]);
    }
    await drainAll();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
  });

  it('R4-M1: no other close cancels it either (the payment window expires first): it waits for the paid commit', async () => {
    const { orderId } = await unsettledZeroOrder('expiry');
    await c.timeTravel(2);
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PAYMENT');
    await drainAll();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    await drainAll();
    expect((await c.obligations(orderId)).filter((o) => o.status !== 'SUCCEEDED')).toEqual([]);
  });

  it('CONTROL: without the pending-ORDER_PAID rule the next create cancels the zero-gross order, and so does the expiry', async () => {
    off.paidPending = true;
    try {
      const replaced = await unsettledZeroOrder('zero-control');
      const next = await c.quoteOk(replaced.s, [cat.t3b, cat.t1]);
      expect((await c.order(replaced.s, next['quote_id'])).status).toBe(201);
      expect((await c.orderRow(replaced.orderId)).status).toBe('CANCELLED');
      const expired = await unsettledZeroOrder('expiry-control');
      await c.timeTravel(2);
      expect((await c.orderRow(expired.orderId)).status).toBe('CANCELLED');
    } finally {
      off.paidPending = false;
      await drainAll();
    }
  });
});
