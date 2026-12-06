import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DbBusyError } from '@prometheus/db';
import { PaymentProviderError } from '@prometheus/infra-ports';
import { RESERVED_LANE, SettlementAudit } from '../src/modules/commerce/index.js';
import { openHarness, type Harness } from './support/core-it.js';
import {
  adminSql,
  commerceIt,
  seedCatalog,
  settlementStoreFor,
  type Catalog,
} from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T4-G5][M-A acceptance][M-B] CANCEL_INTENT: (1) only a failed DURABLE enqueue is a P0, a failed kick is not;
 * (2) the enqueue runs in a reserved lane that a saturated F-8 HTTP queue cannot starve, with a bounded retry;
 * (3) an orphan intent that no obligation knows is found and cancelled by the sweep (control: without it, it stays payable).
 */
describe('[T4-G5][M-B] CANCEL_INTENT split, reserved lane and orphan-intent sweep', () => {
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
  const db = () => h.runtime.db;

  /** A CANCELLED order whose view claims no attached intent: minting for it can never attach (the orphan path). */
  const closedOrderView = async (tag: string) => {
    const s = await c.buyer(tag);
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const closeId = await h.runtime.commerce.orders.requestClose(orderId, 'OPS');
    if (closeId !== undefined) await h.runtime.commerce.driver.kick(closeId);
    await c.settle();
    const view = await h.runtime.commerce.orders.findOrder(orderId);
    if (view === undefined) throw new Error('order vanished');
    expect(view.status).toBe('CANCELLED');
    return { orderId, view: { ...view, providerPaymentIntentId: null } };
  };
  const cancelObligations = (orderId: string) =>
    db()
      .selectFrom('commerce.settlement_obligation')
      .select(['id', 'status', 'payment_intent_id', 'reason_code'])
      .where('order_id', '=', orderId)
      .where('kind', '=', 'CANCEL_INTENT')
      .execute();

  it('a failed KICK is not a P0: the durable CANCEL_INTENT exists and the driver finishes it', async () => {
    const { orderId, view } = await closedOrderView('ci-kick');
    const kick = vi.spyOn(h.runtime.commerce.driver, 'kick').mockRejectedValue(new Error('kick down'));
    const events = captureEvents();
    try {
      await expect(h.runtime.commerce.checkout.mintIntent(view)).rejects.toMatchObject({
        code: 'STATE_CONFLICT',
      });
    } finally {
      events.restore();
      kick.mockRestore();
    }
    expect(events.named('CANCEL_INTENT_NOT_ENQUEUED')).toEqual([]);
    const [ob] = await cancelObligations(orderId);
    expect(ob).toMatchObject({ status: 'PENDING', reason_code: 'ORPHAN_INTENT' });
    await c.makeDue(ob?.id);
    await c.settle();
    expect((await cancelObligations(orderId))[0]?.status).toBe('SUCCEEDED');
    expect(
      (await h.runtime.adapters.stripeFake.retrievePaymentFacts(ob?.payment_intent_id ?? '')).status,
    ).toBe('canceled');
  });

  it('a failed DURABLE enqueue is the P0 CANCEL_INTENT_NOT_ENQUEUED (and nothing is kicked)', async () => {
    const { orderId, view } = await closedOrderView('ci-enq');
    const enqueue = vi
      .spyOn(h.runtime.commerce.orders, 'enqueueCancelIntent')
      .mockRejectedValue(new Error('db down'));
    const kick = vi.spyOn(h.runtime.commerce.driver, 'kick');
    const events = captureEvents();
    try {
      await expect(h.runtime.commerce.checkout.mintIntent(view)).rejects.toMatchObject({
        code: 'STATE_CONFLICT',
      });
    } finally {
      events.restore();
      enqueue.mockRestore();
    }
    expect(events.named('CANCEL_INTENT_NOT_ENQUEUED')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId }),
    );
    expect(kick).not.toHaveBeenCalled();
    kick.mockRestore();
    expect(await cancelObligations(orderId)).toEqual([]);
  });

  it('reserved lane: with the F-8 HTTP queue saturated, http() is refused 503 but the CANCEL_INTENT enqueue still succeeds', async () => {
    const runner = h.runtime.commerce.runner;
    const { orderId } = await closedOrderView('ci-lane');
    const gate = runner['httpGate'];
    let open!: () => void;
    const done = new Promise<void>((resolve) => (open = resolve));
    const held = Array.from({ length: 8 + 32 }, () => gate.run(0, () => done).catch(() => undefined));
    await new Promise((r) => setTimeout(r, 100));
    try {
      await expect(runner.http(undefined, () => Promise.resolve(1))).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      const id = await h.runtime.commerce.orders.enqueueCancelIntent(
        orderId,
        `pi_lane_${randomUUID().slice(0, 8)}`,
      );
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      open();
      await Promise.all(held);
    }
  });

  it('reserved lane retry is bounded: 2 transient failures succeed on the 3rd attempt, 3 end in a typed 503', async () => {
    const runner = h.runtime.commerce.runner;
    let calls = 0;
    const flaky = (failures: number) => () => {
      calls += 1;
      return calls <= failures
        ? Promise.reject(new DbBusyError('LOCK_TIMEOUT', new Error('x')))
        : Promise.resolve('ok');
    };
    calls = 0;
    await expect(runner.reserved(flaky(2))).resolves.toBe('ok');
    expect(calls).toBe(RESERVED_LANE.attempts);
    calls = 0;
    await expect(runner.reserved(flaky(99))).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(calls).toBe(RESERVED_LANE.attempts);
    // a non-transient error is not retried
    calls = 0;
    await expect(
      runner.reserved(() => {
        calls += 1;
        return Promise.reject(new Error('bug'));
      }),
    ).rejects.toThrow('bug');
    expect(calls).toBe(1);
  });

  // ---- the orphan sweep ---------------------------------------------------------------------------------------------

  /** An order that settled, with one stray intent Stripe knows and nothing in our database does. */
  const orderWithStray = async (tag: string) => {
    const { orderId, view } = await closedOrderView(tag);
    const stray = await h.runtime.adapters.stripeFake.createPaymentIntent({
      orderId,
      amountCents: view.gross,
      pricedSha256: view.pricedSha256,
      idempotencyKey: `stray:${randomUUID()}`,
    });
    return { orderId, strayId: stray.intentId };
  };
  /** The sweep measures its grace from the payment-window end of an unpaid order (the order has no closed-at column). */
  const windowEnd = async (orderId: string) =>
    (
      await db()
        .selectFrom('commerce.order')
        .select('payment_window_expires_at')
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).payment_window_expires_at;
  const MIN = 60_000;
  const firstPass = async (orderId: string) => new Date((await windowEnd(orderId)).getTime() + 20 * MIN);
  const confirmPass = async (orderId: string) =>
    new Date((await windowEnd(orderId)).getTime() + 25 * 60 * MIN);
  /** Runs the audit until `done` holds (the batch is shared with the other orders of the test database). */
  const sweepUntil = async (at: Date, done: () => Promise<boolean>) => {
    for (let i = 0; i < 40; i += 1) {
      await h.runtime.commerce.audit.run(at);
      if (await done()) return;
    }
    throw new Error('sweepUntil: the condition never held');
  };
  const sweptRow = (orderId: string) =>
    db().selectFrom('commerce.intent_sweep').selectAll().where('order_id', '=', orderId).executeTakeFirst();

  it('the sweep cancels a payable intent nobody attached (durable CANCEL_INTENT), records both passes, and asks the vendor twice', async () => {
    const { orderId, strayId } = await orderWithStray('sw-real');
    const status = async () => (await h.runtime.adapters.stripeFake.retrievePaymentFacts(strayId)).status;
    expect(await status()).toBe('requires_payment_method'); // payable: this is the hole
    const list = vi.spyOn(h.runtime.adapters.stripeFake, 'listIntentsForOrder');
    const events = captureEvents();
    try {
      const first = await firstPass(orderId);
      await sweepUntil(first, async () => (await sweptRow(orderId)) !== undefined);
      await c.settle();
      expect(await status()).toBe('canceled');
      const forThisOrder = () => list.mock.calls.filter((a) => a[0] === orderId).length;
      expect(forThisOrder()).toBe(1);
      expect(events.named('ORPHAN_INTENTS_FOUND')).toContainEqual(
        expect.objectContaining({ orderId, count: 1 }),
      );
      expect(await sweptRow(orderId)).toMatchObject({ passes: 1, intents_found: 2, intents_cancelled: 1 });
      expect((await cancelObligations(orderId)).map((o) => o.payment_intent_id)).toEqual([strayId]);
      await h.runtime.commerce.audit.run(first);
      expect(forThisOrder()).toBe(1); // not asked again before the confirming pass
      const confirm = await confirmPass(orderId);
      await sweepUntil(confirm, async () => (await sweptRow(orderId))?.passes === 2);
      expect(forThisOrder()).toBe(2);
      await h.runtime.commerce.audit.run(confirm);
      expect(forThisOrder()).toBe(2); // two passes are final
      expect(await sweptRow(orderId)).toMatchObject({ passes: 2 });
    } finally {
      events.restore();
      list.mockRestore();
    }
  });

  it('a first pass that finds nothing is not trusted: an intent that appears later is cancelled by the confirming pass (control: one pass misses it)', async () => {
    const { orderId, view } = await closedOrderView('sw-late');
    const first = await firstPass(orderId);
    await sweepUntil(first, async () => (await sweptRow(orderId)) !== undefined);
    expect(await sweptRow(orderId)).toMatchObject({ passes: 1, intents_found: 1, intents_cancelled: 0 });
    // the lagging search index / in-flight mint: the stray exists only after pass 1
    const stray = await h.runtime.adapters.stripeFake.createPaymentIntent({
      orderId,
      amountCents: view.gross,
      pricedSha256: view.pricedSha256,
      idempotencyKey: `stray:${randomUUID()}`,
    });
    await h.runtime.commerce.audit.run(first); // control: a single-pass sweep never looks again
    await c.settle();
    expect((await h.runtime.adapters.stripeFake.retrievePaymentFacts(stray.intentId)).status).toBe(
      'requires_payment_method',
    );
    expect(await cancelObligations(orderId)).toEqual([]);
    const confirm = await confirmPass(orderId);
    await sweepUntil(confirm, async () => (await sweptRow(orderId))?.passes === 2);
    await c.settle();
    expect((await h.runtime.adapters.stripeFake.retrievePaymentFacts(stray.intentId)).status).toBe(
      'canceled',
    );
    expect((await cancelObligations(orderId)).map((o) => o.payment_intent_id)).toEqual([stray.intentId]);
  });

  it('control: without the sweep the stray intent stays payable', async () => {
    const { orderId, strayId } = await orderWithStray('sw-control');
    const { writer } = await settlementStoreFor(h);
    const noSweep = new SettlementAudit({
      db: db(),
      writer,
      log: () => undefined,
      kick: () => Promise.resolve(),
      claimStaleAfterMs: 24 * 3_600_000,
      orphanIntents: { run: () => Promise.resolve({ ordersSwept: 0, cancelsEnqueued: 0 }) },
    });
    await noSweep.run(await firstPass(orderId));
    await c.settle();
    expect((await h.runtime.adapters.stripeFake.retrievePaymentFacts(strayId)).status).toBe(
      'requires_payment_method',
    );
    expect(await sweptRow(orderId)).toBeUndefined();
    expect(await cancelObligations(orderId)).toEqual([]);
  });

  it('a vendor outage leaves the order unmarked (retried next sweep); an unattached SUCCEEDED intent is a P0 for a human', async () => {
    const { orderId, strayId } = await orderWithStray('sw-outage');
    const fake = h.runtime.adapters.stripeFake;
    const original = fake.listIntentsForOrder.bind(fake);
    let failed = false;
    const list = vi.spyOn(fake, 'listIntentsForOrder').mockImplementation((id) => {
      if (id !== orderId || failed) return original(id);
      failed = true;
      return Promise.reject(new PaymentProviderError('stripe down'));
    });
    const events = captureEvents();
    try {
      const first = await firstPass(orderId);
      await sweepUntil(first, () => Promise.resolve(failed));
      expect(events.named('ORPHAN_SWEEP_ORDER_FAILED')).toContainEqual(expect.objectContaining({ orderId }));
      expect(await sweptRow(orderId)).toBeUndefined();
      // it paid after all: the payment path (webhook) owns refunding it; the sweep only raises the alarm
      h.runtime.adapters.stripeFake.confirm(strayId, { outcome: 'succeeded' });
      await sweepUntil(first, async () => (await sweptRow(orderId)) !== undefined);
    } finally {
      events.restore();
      list.mockRestore();
    }
    expect(events.named('ORPHAN_INTENT_SUCCEEDED')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId, intentId: strayId }),
    );
    expect(await sweptRow(orderId)).toMatchObject({ intents_cancelled: 0 });
    expect(await cancelObligations(orderId)).toEqual([]);
  });

  it('open orders are not swept (their intent may still be minted); the sweep needs the order old enough', async () => {
    const s = await c.buyer('sw-open');
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    await h.runtime.commerce.audit.run(new Date(Date.now() + 400 * 24 * 60 * MIN));
    expect(await sweptRow(orderId)).toBeUndefined();
    const fresh = await orderWithStray('sw-young');
    await h.runtime.commerce.audit.run(new Date());
    expect(await sweptRow(fresh.orderId)).toBeUndefined();
    expect(adminSql(`SELECT count(*) FROM commerce.intent_sweep WHERE order_id = '${orderId}'`)).toBe('0');
  });
});
