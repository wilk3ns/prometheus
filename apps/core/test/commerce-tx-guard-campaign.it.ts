import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { traceScenario } from '../../../packages/db/test/tx-trace.js';
import { openHarness, type Harness } from './support/core-it.js';
import { readSeatCap, seatsTakenNow, setSeatCap, FOUNDING_BETA_ID } from './support/campaign-seats-it.js';
import { restoreSeed, setSeedAside } from './support/campaign-it.js';
import { ensurePeerCode, seedCatalog, type Catalog } from './support/commerce-it.js';
import { defineGuardScenarios, guardKit, type GuardScenario } from './support/commerce-tx-guard-suite.js';

/**
 * [ADR-S-T8-14][ADR-S-T7-23b] The structural guard over the campaign seat path: an order create that takes the LAST seat (the leaf
 * campaign lock, then the seat count) and one at the cap (the campaign applies but no seat is left, so the order is priced at the bundle).
 * The cap is lowered for the test through admin SQL, as in `t7-mr-campaign-seats.it.ts`, and restored after.
 *
 * ENG-T8 P10: two creates racing for one seat; the referral reward of a paid commit (only a full campaign lets a code apply); a payment landing after the campaign ended; and one landing when no
 * seat is left (the oversold check of the late payment).
 */
const SEED = FOUNDING_BETA_ID;

describe('[ADR-S-T8-14][ADR-S-T7-23b] commerceTx structural guard (campaign seats)', () => {
  let h: Harness;
  let cat: Catalog;
  let foundCap: number | undefined;
  beforeAll(async () => {
    foundCap = readSeatCap();
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', CAMPAIGNS_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    // as found, not a hard-coded 50 (a file that ran earlier may have left it changed), and only when it was read: a failed beforeAll must show ITS error, not a write of undefined
    if (foundCap !== undefined && Number.isFinite(foundCap)) setSeatCap(foundCap);
    await h?.close();
  });
  const { c, items, buyer } = guardKit(
    () => h,
    () => cat,
  );

  /** Cap = the seats held now + `free`, then one order create for a fresh buyer. */
  const createWithFreeSeats = async (free: number, tag: string) => {
    setSeatCap(seatsTakenNow() + free);
    const s = await buyer(tag);
    const q = await c.quoteOk(s, items(2));
    const { value, txs, dropped } = await traceScenario(() => c.order(s, q['quote_id']));
    expect(value.status, JSON.stringify(value.body)).toBe(201);
    const order = await c.orderRow(String(value.body['order_id']));
    return { txs, dropped, campaign: order.campaign_id };
  };

  /** A CANCELLED campaign order whose intent can still succeed (a close that never reached Stripe). */
  const cancelledOrder = async (tag: string) => {
    setSeatCap(seatsTakenNow() + 1);
    const s = await buyer(tag);
    const placed = await c.placeOrder(s, items(2));
    expect((await c.orderRow(placed.orderId)).campaign_id).toBe(SEED);
    await h.runtime.db
      .updateTable('commerce.order')
      .set({ status: 'CANCELLED', close_reason: 'OPS' })
      .where('id', '=', placed.orderId)
      .execute();
    return placed;
  };
  const tracedLatePayment = async (placed: { orderId: string; intentId: string }) => {
    const { txs, dropped } = await traceScenario(async () => {
      await c.pay(placed.intentId);
      await c.approveRefunds();
    });
    expect((await c.orderRow(placed.orderId)).status).toBe('FAILED');
    return { txs, dropped };
  };

  const budget = { maxStatementsPerTx: 30, maxTxs: 2, growth: [] } as const;
  const scenarios: GuardScenario[] = [
    {
      name: 'campaign-order-last-seat',
      sized: false,
      budget,
      run: async () => {
        const r = await createWithFreeSeats(1, 'seat-last');
        expect(r.campaign, 'the last seat carries the campaign').toBe(SEED);
        return { txs: r.txs, dropped: r.dropped };
      },
    },
    {
      name: 'campaign-order-at-cap',
      sized: false,
      budget,
      run: async () => {
        const r = await createWithFreeSeats(0, 'seat-full');
        expect(r.campaign, 'a full campaign prices the order at the bundle').toBeNull();
        return { txs: r.txs, dropped: r.dropped };
      },
    },
    {
      name: 'campaign-parallel-create',
      sized: false,
      budget: { maxStatementsPerTx: 30, maxTxs: 4, growth: [] },
      run: async () => {
        setSeatCap(seatsTakenNow() + 1);
        const [a, b] = [await buyer('par-a'), await buyer('par-b')];
        const quotes = [await c.quoteOk(a, items(2)), await c.quoteOk(b, items(2))];
        const { value, txs, dropped } = await traceScenario(() =>
          Promise.all([c.order(a, quotes[0]?.['quote_id']), c.order(b, quotes[1]?.['quote_id'])]),
        );
        expect(value.map((r) => r.status).sort()).toEqual([201, 409]);
        return { txs, dropped };
      },
    },
    {
      name: 'paid-commit-referral',
      sized: false,
      budget: { maxStatementsPerTx: 75, maxTxs: 2, growth: [] },
      run: async () => {
        const owner = await buyer('ref-owner');
        const code = await ensurePeerCode(
          h.runtime.db,
          owner.applicantId,
          `PRM-TG${randomUUID().slice(0, 8).toUpperCase()}`,
        );
        setSeatCap(seatsTakenNow()); // full: the campaign does not block the code
        const s = await buyer('ref-buyer');
        const q = await c.quoteOk(s, items(2), code);
        const placed = await c.order(s, q['quote_id']);
        expect(placed.status, JSON.stringify(placed.body)).toBe(201);
        const orderId = String(placed.body['order_id']);
        const intent = (await c.orderRow(orderId)).provider_payment_intent_id ?? '';
        const { txs, dropped } = await traceScenario(() => c.pay(intent));
        expect(await c.orderRow(orderId)).toMatchObject({ status: 'PAID', promo_code: code });
        expect(await c.heads(owner.applicantId), 'the referrer was rewarded').not.toEqual([]);
        return { txs, dropped };
      },
    },
    {
      name: 'late-payment-campaign-ended',
      sized: false,
      budget: { maxStatementsPerTx: 40, maxTxs: 2, growth: [] },
      run: async () => {
        const placed = await cancelledOrder('late-ended');
        setSeedAside();
        try {
          return await tracedLatePayment(placed);
        } finally {
          restoreSeed();
        }
      },
    },
    {
      name: 'late-payment-campaign-full',
      sized: false,
      budget: { maxStatementsPerTx: 40, maxTxs: 2, growth: [] },
      run: async () => {
        const placed = await cancelledOrder('late-full');
        const taker = await c.placeOrder(await buyer('late-taker'), items(2));
        expect((await c.orderRow(taker.orderId)).campaign_id, 'another buyer took the released seat').toBe(
          SEED,
        );
        return tracedLatePayment(placed);
      },
    },
  ];
  defineGuardScenarios(scenarios);
});
