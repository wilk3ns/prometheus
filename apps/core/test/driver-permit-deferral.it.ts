import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T4-G2][consult-3 Q10] A driver-permit wait that times out is back-pressure, not a failure: the claim is released,
 * the timer moves 100-500 ms ahead, `consecutive_failures` stays 0, no P2 OBLIGATION_ATTEMPT_FAILED is emitted and a
 * counter is incremented; once the permit is free the obligation completes.
 */
describe('[T4-G2][Q10] driver L0 permit timeout is a deferral', () => {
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

  it('holding the only permit past the 3 s wait defers the CLOSE_ORDER without counting a failure', async () => {
    const s = await c.buyer('permit-defer');
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const closeId = await h.runtime.commerce.orders.requestClose(orderId, 'WINDOW_EXPIRED');
    expect(closeId).toBeDefined();

    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const holder = h.runtime.commerce.runner.driverQueue.run(0, () => held);
    const events = captureEvents();
    const before = h.runtime.commerce.driver.permitDeferrals;
    try {
      await h.runtime.commerce.driver.kick(closeId ?? '');
    } finally {
      events.restore();
    }
    release();
    await holder;

    const ob = (await c.obligations(orderId)).find((o) => o.kind === 'CLOSE_ORDER');
    expect(ob).toMatchObject({ status: 'PENDING', consecutive_failures: 0 });
    expect(h.runtime.commerce.driver.permitDeferrals).toBe(before + 1);
    expect(events.named('OBLIGATION_ATTEMPT_FAILED')).toEqual([]);
    const timer = await h.runtime.db
      .selectFrom('apps.due_timer')
      .select('run_at')
      .where('dedupe_key', '=', `drive:${closeId ?? ''}`)
      .executeTakeFirstOrThrow();
    expect(timer.run_at.getTime() - Date.now()).toBeLessThan(1_000);

    await c.makeDue();
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('CANCELLED');
  }, 60_000);
});
