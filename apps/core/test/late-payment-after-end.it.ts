import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, afterEach, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import {
  FOUNDING_BETA_ID,
  openSeatHeadroom,
  seatsTakenNow,
  setSeatCap,
  readSeatCap,
} from './support/campaign-seats-it.js';
import { restoreSeed } from './support/campaign-it.js';
// @ts-expect-error: the operations scripts are plain ES modules without types
import { assertNoCampaignOversold } from '../../../scripts/db-campaigns.mjs';

/**
 * [ENG-T8 P10][A1 S-1][ADR-S-T8-10][guardrails: finance/02 3.2 (the first 50 paid; nobody inside the payment window is refunded for the cap), no charge at a price that no longer exists] a payment that
 * lands after its campaign ended or filled. The four S-1 rows: an OPEN order keeps its price; a CANCELLED order of an ENDED campaign (by hand or by its window) is refunded in full; a CANCELLED order
 * of a running campaign with a seat free is paid as before; with no seat left it is refunded in full. And Seat #50: the settling order never counts against itself.
 */
describe('[T8-P10][S-1] late payment after the campaign ended', () => {
  let h: Harness;
  let cat: Catalog;
  const restores: Array<() => void> = [];
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', CAMPAIGNS_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterEach(() => {
    restoreSeed();
    for (const restore of restores.splice(0).reverse()) restore();
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  /** An order under the Founding Beta, made with a free seat. */
  const order = async (tag: string): Promise<{ orderId: string; intent: string }> => {
    const s = await c.buyer(`${tag}-${randomUUID().slice(0, 6)}`);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const orderId = String(o.body['order_id']);
    const row = await c.orderRow(orderId);
    expect(row.campaign_id).toBe(FOUNDING_BETA_ID);
    return { orderId, intent: row.provider_payment_intent_id ?? '' };
  };
  /** A close that never reached Stripe: the order is CANCELLED but its intent can still succeed. */
  const forceCancelled = async (orderId: string): Promise<void> => {
    await h.runtime.db
      .updateTable('commerce.order')
      .set({ status: 'CANCELLED', close_reason: 'OPS' })
      .where('id', '=', orderId)
      .execute();
  };
  const endSeed = (assignment: string): void => {
    adminSql(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER trg_price_campaign_guard;
      UPDATE commerce.price_campaign SET ${assignment} WHERE id = '${FOUNDING_BETA_ID}';
      ALTER TABLE commerce.price_campaign ENABLE TRIGGER trg_price_campaign_guard`);
  };
  const ENDED_BY_HAND = "status = 'ENDED', ended_at = now()";
  const WINDOW_OVER = "ends_at = now() - interval '1 second'";
  const fullRefunds = async (orderId: string): Promise<number> =>
    (await c.obligations(orderId)).filter((o) => o.kind === 'FULL_REFUND').length;
  const seats = (headroom: number): void => {
    restores.push(openSeatHeadroom(headroom));
  };

  it('row 1: an OPEN order of a campaign that has ended (by hand, or its window passed) keeps its price and is PAID', async () => {
    seats(5);
    for (const end of [ENDED_BY_HAND, WINDOW_OVER]) {
      const a = await order('open-end');
      endSeed(end);
      expect(await c.payStatus(a.intent), end).toBe('PAID');
      expect((await c.orderRow(a.orderId)).campaign_id).toBe(FOUNDING_BETA_ID);
      expect(await fullRefunds(a.orderId)).toBe(0);
      restoreSeed();
    }
  }, 300_000);

  it('row 2: a CANCELLED order of an ENDED campaign is refunded in full and takes no seat, although a seat is free (ended by hand, and by the window)', async () => {
    seats(5);
    for (const end of [ENDED_BY_HAND, WINDOW_OVER]) {
      const a = await order('late-end');
      await forceCancelled(a.orderId);
      endSeed(end);
      const before = seatsTakenNow();
      expect(await c.payStatus(a.intent), end).toBe('FAILED');
      expect(await fullRefunds(a.orderId), end).toBe(1);
      expect(seatsTakenNow()).toBe(before);
      restoreSeed();
    }
  }, 300_000);

  it('row 3 (the control of row 2: nothing differs but the end): a CANCELLED order of a RUNNING campaign with a seat free is PAID', async () => {
    seats(5);
    const a = await order('late-run');
    await forceCancelled(a.orderId);
    expect(await c.payStatus(a.intent)).toBe('PAID');
    expect(await fullRefunds(a.orderId)).toBe(0);
  }, 300_000);

  it('row 4: with no seat left a CANCELLED order is refunded in full, running or ended', async () => {
    for (const end of [undefined, ENDED_BY_HAND]) {
      seats(1);
      const a = await order('late-full');
      await forceCancelled(a.orderId);
      const taker = await order('late-taker');
      expect(seatsTakenNow(), 'full').toBe(readSeatCap());
      if (end !== undefined) endSeed(end);
      expect(await c.payStatus(a.intent)).toBe('FAILED');
      expect(await fullRefunds(a.orderId)).toBe(1);
      expect((await c.orderRow(taker.orderId)).campaign_id).toBe(FOUNDING_BETA_ID);
      restoreSeed();
      for (const restore of restores.splice(0).reverse()) restore();
    }
  }, 300_000);

  it('Seat #50: the holder of the last seat pays at a full campaign; a late payment with exactly one seat free is PAID and fills it; nothing is ever oversold', async () => {
    seats(1);
    const last = await order('seat50-open');
    expect(seatsTakenNow(), 'the campaign is full').toBe(readSeatCap());
    expect(await c.payStatus(last.intent), 'the settling order does not count against itself').toBe('PAID');

    setSeatCap(seatsTakenNow() + 1);
    const late = await order('seat50-late');
    await forceCancelled(late.orderId);
    expect(seatsTakenNow(), 'exactly one seat free').toBe(readSeatCap() - 1);
    expect(await c.payStatus(late.intent)).toBe('PAID');
    expect(seatsTakenNow()).toBe(readSeatCap());
    expect(() => assertNoCampaignOversold((s: string) => adminSql(s))).not.toThrow();
  }, 300_000);

  it('[db:verify] CAMPAIGN_OVERSOLD names a campaign holding more than its cap (the control of the check above)', async () => {
    seats(2);
    await order('oversold-a');
    await order('oversold-b');
    setSeatCap(seatsTakenNow() - 1);
    expect(() => assertNoCampaignOversold((s: string) => adminSql(s))).toThrow('CAMPAIGN_OVERSOLD: 1');
  }, 300_000);
});
