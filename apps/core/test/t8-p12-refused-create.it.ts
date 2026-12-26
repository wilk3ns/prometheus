import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CartItem } from '@prometheus/contracts';
import type * as Guards from '../src/modules/commerce/app/checkout-guards.js';
import type * as CampaignHolds from '../src/modules/commerce/infra/campaign-holds.js';
import type * as Refusal from '../src/modules/commerce/infra/order-refusal.js';
import type * as PaidPending from '../src/modules/commerce/infra/paid-pending.js';
import { PaidCommitter } from '../src/modules/commerce/infra/paid-commit.js';
import { PASS, call, openHarness, type Harness, type Session } from './support/core-it.js';
import {
  FOUNDING_BETA_ID,
  openSeatHeadroom,
  readSeatCap,
  seatsTakenNow,
  setSeatCap,
} from './support/campaign-seats-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Failing controls: each rule switched off on its own. */
const off = vi.hoisted(() => ({ preCheck: false, rollback: false, paidPending: false, ownSeat: false }));
vi.mock('../src/modules/commerce/infra/campaign-holds.js', async (importOriginal) => {
  const real = await importOriginal<typeof CampaignHolds>();
  return {
    ...real,
    seatStandingIn: async (...a: Parameters<typeof real.seatStandingIn>) => {
      const standing = await real.seatStandingIn(...a);
      return off.ownSeat ? { ...standing, ownReplaceableSeats: 0 } : standing;
    },
  };
});
vi.mock('../src/modules/commerce/app/checkout-guards.js', async (importOriginal) => {
  const real = await importOriginal<typeof Guards>();
  return {
    ...real,
    refusalBeforeClose: (...a: Parameters<typeof real.refusalBeforeClose>) =>
      off.preCheck ? Promise.resolve(undefined) : real.refusalBeforeClose(...a),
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

  /** Nothing about the order moved: still open, no close asked for, its intent still payable, its seat still held. */
  const expectUntouched = async (placed: { orderId: string; intentId: string }, seats: number) => {
    expect((await c.orderRow(placed.orderId)).status).toBe('PENDING_PAYMENT');
    expect(await c.obligations(placed.orderId)).toEqual([]);
    expect((await c.fake().retrievePaymentFacts(placed.intentId)).status).toBe('requires_payment_method');
    expect(seatsTakenNow()).toBe(seats);
  };

  it('R-1: the price moved after the quote: 409 PRICE_CHANGED on both paths, before the bot check, with the open order and its intent untouched', async () => {
    const s = await buyer('moved');
    const first = await c.placeOrder(s, items());
    const q = await c.quoteOk(s, items());
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
    const seats = seatsTakenNow();
    for (const create of [
      () => c.order(s, q['quote_id']),
      () => tokenless(s, q['quote_id']),
      () => parentLink(s, q['quote_id'], { turnstile_token: PASS }),
      () => parentLink(s, q['quote_id']),
    ]) {
      const refused = await create();
      expect([refused.status, refused.body['code']]).toEqual([409, 'PRICE_CHANGED']);
      await expectUntouched(first, seats);
    }
  });

  it('R-1: a programme that left the catalogue after the quote is OUT_OF_CATALOG on both paths, with the open order untouched', async () => {
    const gone = cat.more[0];
    if (gone === undefined) throw new Error('fixture');
    const s = await buyer('gone');
    const first = await c.placeOrder(s, items());
    const q = await c.quoteOk(s, [cat.t2, gone]);
    const seats = seatsTakenNow();
    const setStatus = (status: string) =>
      adminSql(
        `UPDATE wiki.program_season_spec SET wiki_status = '${status}' WHERE program_id = '${gone.program_id}'`,
      );
    setStatus('ARCHIVED');
    try {
      for (const refused of [
        await c.order(s, q['quote_id']),
        await parentLink(s, q['quote_id'], { turnstile_token: PASS }),
      ]) {
        expect(refused.body['code'], JSON.stringify(refused.body)).toBe('OUT_OF_CATALOG');
        await expectUntouched(first, seats);
      }
    } finally {
      setStatus('ACTIVE');
    }
  });

  it('CONTROL: without the guard a PRICE_CHANGED create cancels the open order that has an intent', async () => {
    const s = await buyer('moved-control');
    const first = await c.placeOrder(s, items());
    const q = await c.quoteOk(s, items());
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
    off.preCheck = true;
    try {
      expect((await c.order(s, q['quote_id'])).body['code']).toBe('PRICE_CHANGED');
      expect((await c.orderRow(first.orderId)).status).toBe('CANCELLED');
    } finally {
      off.preCheck = false;
    }
  });

  /** A buyer whose own open order (with an intent) holds the last seat of the campaign. */
  const lastSeatHolder = async (tag: string) => {
    const s = await buyer(tag);
    const first = await c.placeOrder(s, items());
    expect((await c.orderRow(first.orderId)).campaign_id).toBe(FOUNDING_BETA_ID);
    const found = readSeatCap();
    setSeatCap(seatsTakenNow());
    return { s, first, restore: () => setSeatCap(found) };
  };

  it('R-1: the holder of the last seat edits the cart and keeps it: the quote shows the campaign, the create takes it, nobody else is offered it', async () => {
    const other = await buyer('last-other');
    const { s, first, restore } = await lastSeatHolder('last');
    try {
      const q = await c.quoteOk(s, [cat.t3b, cat.t1]);
      expect(q['campaign']).not.toBeNull();
      expect((await c.quoteOk(other, items()))['campaign']).toBeNull();
      const placed = await c.order(s, q['quote_id']);
      expect(placed.status, JSON.stringify(placed.body)).toBe(201);
      expect(placed.body['replaced_order_ids']).toEqual([first.orderId]);
      expect((await c.orderRow(String(placed.body['order_id']))).campaign_id).toBe(FOUNDING_BETA_ID);
      expect(seatsTakenNow()).toBe(readSeatCap());
    } finally {
      restore();
    }
  });

  it("CONTROL: with the buyer's own seat counted against them the quote has no campaign and the create loses the order", async () => {
    const { s, first, restore } = await lastSeatHolder('last-control');
    off.ownSeat = true;
    try {
      const q = await c.quoteOk(s, [cat.t3b, cat.t1]);
      expect(q['campaign']).toBeNull();
      expect((await c.order(s, q['quote_id'])).body['code']).toBe('PRICE_CHANGED');
      expect((await c.orderRow(first.orderId)).status).toBe('CANCELLED');
    } finally {
      off.ownSeat = false;
      restore();
    }
  });

  it('R-1: over an open parent order (no intent) the order transaction itself decides, in the same order: 409 PRICE_CHANGED, then 403; order and link stay live', async () => {
    const s = await buyer('store-order');
    const q = await c.quoteOk(s, items());
    const link = await parentLink(s, q['quote_id'], { turnstile_token: PASS });
    const firstId = String(link.body['order_id']);
    expect((await c.orderRow(firstId)).campaign_id).toBe(FOUNDING_BETA_ID);
    const seats = seatsTakenNow();
    const again = await c.quoteOk(s, items());
    const refusedWith = async (code: string) => {
      for (const guardOff of [false, true]) {
        off.preCheck = guardOff;
        try {
          expect((await tokenless(s, again['quote_id'])).body['code']).toBe(code);
        } finally {
          off.preCheck = false;
        }
        expect(await openOrderIds(s.applicantId)).toEqual([firstId]);
        expect(await linkStates(firstId)).toEqual(['ACTIVE']);
        expect(await c.obligations(firstId)).toEqual([]);
        expect(seatsTakenNow()).toBe(seats);
      }
    };
    await refusedWith('TURNSTILE_FAILED');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
    await refusedWith('PRICE_CHANGED');
  });

  /** A buyer with a paid order that holds a T1 application; `quoteUpgrade` prices the paid upgrade of that application to T3. */
  const upgrader = async (tag: string) => {
    const s = await buyer(tag);
    const paid = await c.placeOrder(s, [cat.t1, cat.t2, cat.t3b]);
    expect(await c.payStatus(paid.intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    await c.eligible(s.applicantId, [cat.t3]);
    const swap = await call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3.program_id, admission_season: cat.t3.admission_season },
    });
    expect(swap.body['result'], JSON.stringify(swap.body)).toBe('PAYMENT_REQUIRED');
    const quoteUpgrade = async () => {
      const q = await call(h, 'POST', '/api/v1/cart/quote', {
        token: s.accessToken,
        idem: true,
        body: swap.body['swap_quote_inputs'],
      });
      expect(q.status, JSON.stringify(q.body)).toBe(201);
      return q.body;
    };
    return { s, quoteUpgrade };
  };
  const openUpgrade = async (tag: string) => {
    const u = await upgrader(tag);
    const placed = await c.order(u.s, (await u.quoteUpgrade())['quote_id']);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const row = await c.orderRow(String(placed.body['order_id']));
    expect([row.order_kind, row.status]).toEqual(['SWAP_DELTA', 'PENDING_PAYMENT']);
    const again = await u.quoteUpgrade();
    await c.earn(u.s.applicantId, 'SWAP_CREDIT', 500);
    return {
      s: u.s,
      again,
      first: { orderId: row.id, intentId: row.provider_payment_intent_id ?? '' },
    };
  };

  it('R-1: a refused upgrade create leaves the earlier open upgrade of the application open', async () => {
    const { s, again, first } = await openUpgrade('swap');
    const seats = seatsTakenNow();
    const refused = await c.order(s, again['quote_id']);
    expect([refused.status, refused.body['code']]).toEqual([409, 'PRICE_CHANGED']);
    await expectUntouched(first, seats);
  });

  it('CONTROL: without the guard the refused upgrade create cancels the earlier one', async () => {
    const { s, again, first } = await openUpgrade('swap-control');
    off.preCheck = true;
    try {
      expect((await c.order(s, again['quote_id'])).body['code']).toBe('PRICE_CHANGED');
      expect((await c.orderRow(first.orderId)).status).toBe('CANCELLED');
    } finally {
      off.preCheck = false;
    }
  });

  /** The next paid commit is put off once, for the calls `work` makes. */
  const withDelayedPaidCommit = async <T>(work: () => Promise<T>): Promise<T> => {
    const delayed = vi
      .spyOn(PaidCommitter.prototype, 'paidIn')
      .mockResolvedValueOnce({ kind: 'TRANSIENT', reason: 'IT_DELAY' });
    try {
      return await work();
    } finally {
      delayed.mockRestore();
    }
  };

  /** A 100 % credit order whose paid commit is delayed once: it stays open with a pending `ORDER_PAID`, past the intent grace period. */
  const unsettledZeroOrder = async (tag: string) => {
    const s = await buyer(tag);
    await c.earn(s.applicantId, 'SWAP_CREDIT', 100_000);
    const q = await c.quoteOk(s, items());
    expect(q['gross_eur_cents']).toBe(0);
    const placed = await withDelayedPaidCommit(() => c.order(s, q['quote_id']));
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

  it('R4-M1: a zero-gross upgrade waiting for its ORDER_PAID is not replaced: 409 PAYMENT_IN_PROGRESS, then PAID', async () => {
    const { s, quoteUpgrade } = await upgrader('zero-swap');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 100_000);
    const q = await quoteUpgrade();
    expect(q['gross_eur_cents']).toBe(0);
    const placed = await withDelayedPaidCommit(() => c.order(s, q['quote_id']));
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = String(placed.body['order_id']);
    const refused = await c.order(s, (await quoteUpgrade())['quote_id']);
    expect([refused.status, refused.body['code']]).toEqual([409, 'PAYMENT_IN_PROGRESS']);
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PAYMENT');
    await drainAll();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    await drainAll();
    const close = (await c.obligations(orderId)).filter((o) => o.kind === 'CLOSE_ORDER');
    expect(close.map((o) => [o.status, o.reason_code])).toEqual([['SUCCEEDED', 'NOT_OPEN']]);
  });

  it('R4-M1: an erasure asked for while a zero-gross order waits for its ORDER_PAID is 409 SETTLEMENT_IN_FLIGHT; the order ends PAID and the close NOT_OPEN', async () => {
    const { s, orderId } = await unsettledZeroOrder('erase');
    const refused = await call(h, 'DELETE', '/api/v1/account', {
      token: s.accessToken,
      body: { confirm: true },
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
      blocked_reason: 'SETTLEMENT_IN_FLIGHT',
    });
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PAYMENT');
    await drainAll();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    await drainAll();
    const close = (await c.obligations(orderId)).filter((o) => o.kind === 'CLOSE_ORDER');
    expect(close.map((o) => [o.status, o.reason_code])).toEqual([['SUCCEEDED', 'NOT_OPEN']]);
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
