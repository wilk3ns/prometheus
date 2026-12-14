import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { runTx } from '@prometheus/db';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G5][P5][consult 8] BETA boundary: with 47 settled Founding Beta seats and 10 more Beta orders paid at once
 * (20 rounds), exactly 3 end PAID, 7 end FAILED(BETA_CAP_EXCEEDED) with a FULL_REFUND, and the settled count never
 * exceeds 50. L0 is the ONLY owner of that global count: the control removes L0 from the driver and breaks it.
 */
describe('[T4-G5][P5] Founding Beta cap boundary', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', FOUNDING_BETA_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  const settledSeats = async (): Promise<number> =>
    Number(
      (
        await sql<{ n: string }>`SELECT count(*) AS n FROM commerce."order"
          WHERE founding_beta_applied AND status IN ('PAID','PARTIALLY_REFUNDED','REFUNDED','DISPUTED')`.execute(
          db(),
        )
      ).rows[0]?.n,
    );

  const preload = async (target: number): Promise<void> => {
    while ((await settledSeats()) < target) {
      const s = await c.buyer(`beta-pre-${randomUUID().slice(0, 8)}`);
      const { intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
      expect(await c.payStatus(intentId)).toBe('PAID');
    }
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

  /** Ten Beta orders pending at 47 settled seats, all paid together. Returns their final statuses. */
  const round = async (): Promise<{ paid: string[]; failed: string[]; refunds: string[] }> => {
    const orders = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const s = await buyerRetrying(`beta-r-${i}-${randomUUID().slice(0, 4)}`);
        return c.placeOrder(s, [cat.t2, cat.t3]);
      }),
    );
    for (const o of orders) c.fake().confirm(o.intentId, { outcome: 'succeeded' });
    await Promise.all(
      orders.map((o) => c.webhook(c.fake().signedEvent('payment_intent.succeeded', o.intentId))),
    );
    await c.settle();
    const rows = await Promise.all(orders.map(async (o) => ({ o, row: await c.orderRow(o.orderId) })));
    const refunds: string[] = [];
    for (const { o, row } of rows) {
      if (row.status !== 'FAILED') continue;
      const refund = (await c.obligations(o.orderId)).find((x) => x.kind === 'FULL_REFUND');
      refunds.push(String(refund?.kind));
    }
    return {
      paid: rows.filter((r) => r.row.status === 'PAID').map((r) => r.o.orderId),
      failed: rows.filter((r) => r.row.status === 'FAILED').map((r) => r.o.orderId),
      refunds,
    };
  };

  /** Puts the settled count back to 47 for the next round (admin SQL: the order rows stay as evidence). */
  const resetSeats = (paid: readonly string[]): void => {
    for (const id of paid)
      adminSql(
        `UPDATE commerce."order" SET founding_beta_applied = false, campaign_id = NULL, campaign_pct = NULL WHERE id = '${id}'`,
      );
  };

  it('47 settled + 10 concurrent: exactly 3 PAID, 7 FAILED each with a FULL_REFUND, never above 50 (20 rounds)', async () => {
    await preload(47);
    expect(await settledSeats()).toBe(47);
    for (let r = 0; r < 20; r += 1) {
      const out = await round();
      expect(out.paid, `round ${r}`).toHaveLength(3);
      expect(out.failed, `round ${r}`).toHaveLength(7);
      expect(out.refunds, `round ${r}`).toEqual(Array(7).fill('FULL_REFUND'));
      expect(await settledSeats(), `round ${r}`).toBeLessThanOrEqual(50);
      resetSeats(out.paid);
    }
  }, 600_000);

  it('control: with L0 removed from the driver the cap breaks (more than 50 settled in at least one round)', async () => {
    expect(await settledSeats()).toBe(47);
    const noL0 = vi
      .spyOn(h.runtime.commerce.runner, 'driver')
      .mockImplementation((_priority, work) => runTx(db(), 'DEFAULT', work));
    let worst = 0;
    try {
      for (let r = 0; r < 20 && worst <= 50; r += 1) {
        const out = await round();
        worst = Math.max(worst, await settledSeats());
        resetSeats(out.paid);
      }
    } finally {
      noL0.mockRestore();
    }
    expect(worst).toBeGreaterThan(50);
  }, 600_000);
});
