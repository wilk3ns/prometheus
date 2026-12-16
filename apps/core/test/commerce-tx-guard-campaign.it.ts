import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { traceScenario } from '../../../packages/db/test/tx-trace.js';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, seedCatalog, type Catalog } from './support/commerce-it.js';
import { defineGuardScenarios, guardKit, type GuardScenario } from './support/commerce-tx-guard-suite.js';

/**
 * [ADR-S-T8-14][ADR-S-T7-23b] The structural guard over the campaign seat path: an order create that takes the LAST seat (the leaf
 * campaign lock, then the seat count) and one at the cap (the campaign applies but no seat is left, so the order is priced at the bundle).
 * The cap is lowered for the test through admin SQL, as in `t7-mr-campaign-seats.it.ts`, and restored after.
 */
const SEED = '5eed0000-0000-4000-8000-00000000be7a';

describe('[ADR-S-T8-14][ADR-S-T7-23b] commerceTx structural guard (campaign seats)', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', CAMPAIGNS_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    setCap(50);
    await h?.close();
  });
  const { c, items, buyer } = guardKit(
    () => h,
    () => cat,
  );

  const setCap = (cap: number): void => {
    adminSql(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER trg_price_campaign_guard;
      UPDATE commerce.price_campaign SET seat_cap = ${String(cap)} WHERE id = '${SEED}';
      ALTER TABLE commerce.price_campaign ENABLE TRIGGER trg_price_campaign_guard`);
  };
  const seatsTaken = async (): Promise<number> =>
    Number(
      (
        await h.runtime.db
          .selectNoFrom((eb) => eb.fn<number>('commerce.campaign_seats_taken', [eb.val(SEED)]).as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    );

  /** Cap = the seats held now + `free`, then one order create for a fresh buyer. */
  const createWithFreeSeats = async (free: number, tag: string) => {
    setCap((await seatsTaken()) + free);
    const s = await buyer(tag);
    const q = await c.quoteOk(s, items(2));
    const { value, txs, dropped } = await traceScenario(() => c.order(s, q['quote_id']));
    expect(value.status, JSON.stringify(value.body)).toBe(201);
    const order = await c.orderRow(String(value.body['order_id']));
    return { txs, dropped, campaign: order.campaign_id };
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
  ];
  defineGuardScenarios(scenarios);
});
