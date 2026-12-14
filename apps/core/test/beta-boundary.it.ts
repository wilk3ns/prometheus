import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { runTx } from '@prometheus/db';
import type * as CampaignLock from '../src/modules/commerce/infra/campaign-lock.js';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

const probe = vi.hoisted(() => ({ noCampaignLock: false }));
vi.mock('../src/modules/commerce/infra/campaign-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof CampaignLock>();
  return {
    ...real,
    lockCampaignIn: (...a: Parameters<typeof real.lockCampaignIn>) =>
      probe.noCampaignLock ? Promise.resolve() : real.lockCampaignIn(...a),
  };
});

/**
 * [T4-G5][P5][consult 8][ADR-S-T7-23b R3] BETA boundary: with 47 seats held and 10 buyers ordering AT ONCE (20 rounds), exactly 3 orders take the campaign and 7 are priced at the bundle (the campaign is
 * full), all 10 then pay and end PAID (no customer inside the window is refunded for the cap), and the seats never pass 50. Two serialisers own the count: L0 and the campaign's leaf lock; controls
 * remove L0 (the lock alone still keeps the count) and then both (the cap breaks).
 */
describe('[T4-G5][P5] Founding Beta cap boundary', () => {
  let h: Harness;
  let cat: Catalog;
  const SEED = '5eed0000-0000-4000-8000-00000000be7a';
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', FOUNDING_BETA_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    probe.noCampaignLock = false;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  const seatsTaken = async (): Promise<number> =>
    Number(
      (await sql<{ n: number }>`SELECT commerce.campaign_seats_taken(${SEED}::uuid) AS n`.execute(db()))
        .rows[0]?.n,
    );

  /** Buys through the real path until 47 seats are held (paid campaign orders). */
  const preload = async (target: number): Promise<void> => {
    while ((await seatsTaken()) < target) {
      const s = await c.buyer(`beta-pre-${randomUUID().slice(0, 8)}`);
      const { intentId } = await place(s);
      expect(await c.payStatus(intentId)).toBe('PAID');
    }
  };

  /** Quote then order; a `409 PRICE_CHANGED` (the last seat went in between) re-quotes, as the client does. */
  const place = async (s: Session): Promise<{ orderId: string; intentId: string }> => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const q = await c.quoteOk(s, [cat.t2, cat.t3]);
      const o = await c.order(s, q['quote_id']);
      if (o.status === 201) {
        const row = await c.orderRow(String(o.body['order_id']));
        return { orderId: row.id, intentId: row.provider_payment_intent_id ?? '' };
      }
      expect(o.body['code'], JSON.stringify(o.body)).toBe('PRICE_CHANGED');
    }
    throw new Error('the price kept moving');
  };

  /**
   * Ten buyers complete their profile AT ONCE (SERIALIZABLE): when the server answers 503 "contention: serialization failure (retries exhausted)" the
   * contract is "retry shortly", so a client retries with a fresh account. The cap under test is untouched by it.
   */
  const buyerRetrying = async (tag: string): ReturnType<typeof c.buyer> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await c.buyer(`${tag}-${attempt}`);
      } catch (error) {
        if (attempt >= 3 || !String(error).includes('retries exhausted')) throw error;
      }
    }
  };

  /** Ten orders placed together, then all paid together. */
  const round = async (): Promise<{
    withCampaign: string[];
    withoutCampaign: string[];
    statuses: string[];
  }> => {
    const orders = await Promise.all(
      Array.from({ length: 10 }, async (_, i) =>
        place(await buyerRetrying(`beta-r-${i}-${randomUUID().slice(0, 4)}`)),
      ),
    );
    for (const o of orders) c.fake().confirm(o.intentId, { outcome: 'succeeded' });
    await Promise.all(
      orders.map((o) => c.webhook(c.fake().signedEvent('payment_intent.succeeded', o.intentId))),
    );
    await c.settle();
    const rows = await Promise.all(orders.map(async (o) => ({ o, row: await c.orderRow(o.orderId) })));
    return {
      withCampaign: rows.filter((r) => r.row.campaign_id === SEED).map((r) => r.o.orderId),
      withoutCampaign: rows.filter((r) => r.row.campaign_id === null).map((r) => r.o.orderId),
      statuses: rows.map((r) => r.row.status),
    };
  };

  /** Puts the seat count back to 47 for the next round (admin SQL: the order rows stay as evidence, minus their campaign). */
  const resetSeats = (withCampaign: readonly string[]): void => {
    // the freeze trigger refuses every role; a test database's admin SQL switches it off BY NAME for this one statement (it is back on when the statement ends, even if it fails)
    if (withCampaign.length === 0) return;
    adminSql(`ALTER TABLE commerce."order" DISABLE TRIGGER trg_order_campaign_freeze;
      UPDATE commerce."order" SET founding_beta_applied = false, campaign_id = NULL, campaign_pct = NULL WHERE id IN (${withCampaign.map((id) => `'${id}'`).join(',')});
      ALTER TABLE commerce."order" ENABLE TRIGGER trg_order_campaign_freeze`);
  };

  it('47 seats + 10 concurrent: exactly 3 orders take the campaign, 7 are priced at the bundle, all 10 end PAID, never above 50 seats (20 rounds)', async () => {
    await preload(47);
    expect(await seatsTaken()).toBe(47);
    for (let r = 0; r < 20; r += 1) {
      const out = await round();
      expect(out.withCampaign, `round ${r}`).toHaveLength(3);
      expect(out.withoutCampaign, `round ${r}`).toHaveLength(7);
      expect(out.statuses, `round ${r}: nobody inside the window is refunded for the cap`).toEqual(
        Array(10).fill('PAID'),
      );
      expect(await seatsTaken(), `round ${r}`).toBe(50);
      resetSeats(out.withCampaign);
    }
  }, 900_000);

  it('control 1: with L0 removed from the order-create path the leaf lock alone still keeps the seats at 50', async () => {
    expect(await seatsTaken()).toBe(47);
    const noL0 = vi
      .spyOn(h.runtime.commerce.runner, 'http')
      .mockImplementation((_applicant, work) => runTx(db(), 'DEFAULT', work));
    try {
      for (let r = 0; r < 5; r += 1) {
        const out = await round();
        expect(await seatsTaken(), `round ${r}`).toBeLessThanOrEqual(50);
        resetSeats(out.withCampaign);
      }
    } finally {
      noL0.mockRestore();
    }
  }, 900_000);

  it('control 2: with L0 AND the leaf lock removed the cap breaks (more than 50 seats in at least one round)', async () => {
    expect(await seatsTaken()).toBe(47);
    probe.noCampaignLock = true;
    const noL0 = vi
      .spyOn(h.runtime.commerce.runner, 'http')
      .mockImplementation((_applicant, work) => runTx(db(), 'DEFAULT', work));
    let worst = 0;
    try {
      for (let r = 0; r < 20 && worst <= 50; r += 1) {
        const out = await round();
        worst = Math.max(worst, await seatsTaken());
        resetSeats(out.withCampaign);
      }
    } finally {
      noL0.mockRestore();
      probe.noCampaignLock = false;
    }
    expect(worst).toBeGreaterThan(50);
  }, 900_000);
});
