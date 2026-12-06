import { randomUUID } from 'node:crypto';
import { dropConnectionAfterNextCommit } from '@prometheus/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { KIND_PRIORITY } from '../src/modules/commerce/domain/obligations.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G2][consult 9.3] COMMIT ambiguity: the server commits T-PAID but the client loses the connection before it reads
 * the COMMIT result. The obligation machine re-runs the unit of work; the replay must converge to ONE outcome
 * (one PAID order, one application set, one consumption, one receipt, no manual obligation).
 */
describe('[T4-G2] COMMIT with an unknown outcome converges on replay', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  it('drops the connection right after COMMIT is sent for the ORDER_PAID transaction; the replay settles exactly once', async () => {
    const s = await c.buyer('commit-ambiguity');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 700);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);

    let armed = false;
    const realDriver = h.runtime.commerce.runner.driver.bind(h.runtime.commerce.runner);
    const driverSpy = vi
      .spyOn(h.runtime.commerce.runner, 'driver')
      .mockImplementation(async (priority, work) => {
        armed = priority === KIND_PRIORITY.ORDER_PAID || armed;
        try {
          return await realDriver(priority, work);
        } finally {
          armed = false;
        }
      });
    const drop = dropConnectionAfterNextCommit(() => armed);
    try {
      c.fake().confirm(intentId, { outcome: 'succeeded' });
      await c.webhook(c.fake().signedEvent('payment_intent.succeeded', intentId));
      // a direct drain can touch the pooled connection that is about to die (the production loop logs and goes on)
      await c.settle().catch((e: unknown) => expect((e as Error).name).toBe('DbSessionLostError'));
    } finally {
      drop.restore();
      driverSpy.mockRestore();
    }
    expect(drop.drops(), 'the ambiguous COMMIT was actually injected').toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200)); // the dead connection leaves the pool
    await c.makeDue();
    await c.settle();

    expect((await c.orderRow(orderId)).status).toBe('PAID');
    const obs = await c.obligations(orderId);
    expect(obs.filter((o) => o.kind === 'ORDER_PAID').map((o) => o.status)).toEqual(['SUCCEEDED']);
    expect(obs.filter((o) => o.status === 'MANUAL_PAYOUT_REQUIRED')).toEqual([]);
    expect(
      obs.filter((o) => o.kind === 'SEND_RECEIPT' && o.dedupe_key.startsWith('mail:vos55:')),
    ).toHaveLength(1);
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['CONSUMED']);
    const apps = await h.runtime.db
      .selectFrom('apps.application')
      .select('id')
      .where('order_id', '=', orderId)
      .execute();
    expect(apps).toHaveLength(2);
  }, 120_000);
});
