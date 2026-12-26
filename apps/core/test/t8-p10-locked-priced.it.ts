import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import type * as Reads from '../src/modules/commerce/infra/commerce-reads.js';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { FOUNDING_BETA_ID, openSeatHeadroom } from './support/campaign-seats-it.js';
import { restoreSeed, setSeedAside } from './support/campaign-it.js';

/**
 * A change of the campaign calendar committed by someone else BETWEEN the order-create's lock decision and its price (READ COMMITTED: the price reads it). The hook fires once, right after the
 * read the lock decision makes (`campaign-seats.ts` imports it; the pricing's own read is inside `commerce-reads.ts` and is not wrapped).
 */
const probe = vi.hoisted(() => ({ afterLockRead: undefined as (() => void) | undefined }));
vi.mock('../src/modules/commerce/infra/commerce-reads.js', async (importOriginal) => {
  const real = await importOriginal<typeof Reads>();
  return {
    ...real,
    loadActiveCampaign: async (...a: Parameters<typeof real.loadActiveCampaign>) => {
      const read = await real.loadActiveCampaign(...a);
      const hook = probe.afterLockRead;
      probe.afterLockRead = undefined;
      hook?.();
      return read;
    },
  };
});

/**
 * [ENG-T8 P10][ADR-S-T8-10 "locked = priced"][guardrails: finance/02 3.2 (the seat count is exact only under its lock)] an order is never priced under a campaign whose seat lock it did not take:
 * a campaign that starts or ends between the lock and the price answers 409 PRICE_CHANGED, and the client confirms the new price.
 */
describe('[T8-P10] the boundary between the campaign lock and the price', () => {
  let h: Harness;
  let cat: Catalog;
  let restoreSeats: () => void = () => undefined;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', CAMPAIGNS_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    restoreSeats = openSeatHeadroom(50);
  });
  afterEach(() => {
    probe.afterLockRead = undefined;
    restoreSeed();
  });
  afterAll(async () => {
    restoreSeats();
    await h?.close();
  });
  const c = commerceIt(() => h);
  const quoted = async (tag: string): Promise<{ s: Session; quoteId: string; campaign: unknown }> => {
    const s = await c.buyer(`${tag}-${randomUUID().slice(0, 6)}`);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    return { s, quoteId: String(q['quote_id']), campaign: q['campaign'] };
  };
  const ordersOf = (quoteId: string): string =>
    adminSql(`SELECT count(*) FROM commerce."order" WHERE quote_id = '${quoteId}'`).trim();

  it('CONTROL: nothing moves between the lock and the price: the order is created under the campaign', async () => {
    const { s, quoteId } = await quoted('steady');
    const o = await c.order(s, quoteId);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expect((await c.orderRow(String(o.body['order_id']))).campaign_id).toBe(FOUNDING_BETA_ID);
  });

  it('a campaign that STARTS between the lock and the price is not applied without its lock: PRICE_CHANGED although the quote hash matches; no order is written', async () => {
    const { s, quoteId, campaign } = await quoted('starts');
    expect(campaign, 'the quote saw the campaign').not.toBeNull();
    setSeedAside(); // not yet in force when the order decides about the lock
    probe.afterLockRead = restoreSeed; // in force when the order prices
    const o = await c.order(s, quoteId);
    expect([o.status, o.body['code']], JSON.stringify(o.body)).toEqual([409, 'PRICE_CHANGED']);
    expect(ordersOf(quoteId)).toBe('0');
    // the client confirms the price again: now the lock and the price agree
    const again = await c.order(s, quoteId);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
  });

  it('a campaign that ENDS between the lock and the price is not applied: PRICE_CHANGED with the price without it', async () => {
    const { s, quoteId } = await quoted('ends');
    probe.afterLockRead = setSeedAside;
    const o = await c.order(s, quoteId);
    expect([o.status, o.body['code']], JSON.stringify(o.body)).toEqual([409, 'PRICE_CHANGED']);
    expect(ordersOf(quoteId)).toBe('0');
  });

  it('CONTROL (a sold-out campaign is not a changed price): the order is created without the campaign, although the lock was taken for it', async () => {
    const restore = openSeatHeadroom(0);
    try {
      const { s, quoteId, campaign } = await quoted('soldout');
      expect(campaign).toBeNull();
      const o = await c.order(s, quoteId);
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      expect((await c.orderRow(String(o.body['order_id']))).campaign_id).toBeNull();
    } finally {
      restore();
    }
  });
});
