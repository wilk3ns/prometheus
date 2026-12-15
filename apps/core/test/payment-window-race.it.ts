import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T4-G5] payment-window-race: `closeUnpaidOrder` vs `WF-01 OrderPaid` against stripe-fake + Postgres, all five race
 * branches plus a concurrent interleaving run. Invariant: a payment that succeeded at Stripe always ends PAID (or
 * FAILED + fully refunded when its credits are gone); credits are released only after Stripe confirmed the cancel.
 */
describe('[T4-G5] closeUnpaidOrder vs OrderPaid race safety', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ STRIPE_WEBHOOK_AWAIT_MS: '15000' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const cart = () => [cat.t1, cat.t3];

  const applications = async (orderId: string) =>
    (
      await h.runtime.db
        .selectFrom('apps.application')
        .select(['status'])
        .where('order_id', '=', orderId)
        .execute()
    ).map((a) => a.status);

  it('(a) PI succeeded before expiry, webhook delayed: close no-ops, WF-01 pays, consumes credits, opens applications', async () => {
    const s = await c.buyer('race-a');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_000);
    const { orderId, intentId } = await c.placeOrder(s, cart());
    expect((await c.heads(s.applicantId)).some((x) => x.status === 'RESERVED')).toBe(true);
    c.fake().confirm(intentId, { outcome: 'succeeded' }); // the payer paid 5 s before expiry; the webhook is late
    await c.timeTravel(1.1);
    const paid = await c.orderRow(orderId);
    expect(paid.status).toBe('PAID');
    expect(paid.paid_at).not.toBeNull();
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['CONSUMED']);
    expect(await applications(orderId)).toEqual(['PAID_RESOLVING_REQ', 'PAID_RESOLVING_REQ']);
    // the late webhook is a harmless duplicate of the same WF-01 run
    const late = await c.webhook(c.fake().signedEvent('payment_intent.succeeded', intentId));
    expect(late.status).toBe(200);
    await c.settle();
    const paidRows = (await c.obligations(orderId)).filter((o) => o.kind === 'ORDER_PAID');
    expect(paidRows.map((o) => `${o.status}:${o.reason_code}`)).toHaveLength(1);
    expect(paidRows[0]?.status).toBe('SUCCEEDED');
    expect(c.fake().cancels.filter((x) => x.intentId === intentId)).toEqual([]);
  });

  it('(b) unconfirmed PI at expiry: cancelled at Stripe first, then CANCELLED with credits AVAILABLE again', async () => {
    const s = await c.buyer('race-b');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_000);
    const { orderId, intentId } = await c.placeOrder(s, cart());
    await c.timeTravel(1.1);
    expect(c.fake().status(intentId)).toBe('canceled');
    const closed = await c.orderRow(orderId);
    expect(closed.status).toBe('CANCELLED');
    expect(closed.close_reason).toBe('WINDOW_EXPIRED');
    expect((await c.heads(s.applicantId)).map((x) => `${x.status}:${x.amount_eur_cents}`)).toEqual([
      'AVAILABLE:1000',
    ]);
  });

  it('(c) processing at the window re-arms +15 min without release; 8 re-arms -> P1, then success -> PAID', async () => {
    const s = await c.buyer('race-c');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_000);
    const { orderId, intentId } = await c.placeOrder(s, cart());
    c.fake().confirm(intentId, { outcome: 'processing' });
    const events = captureEvents();
    try {
      // the window timer enqueues CLOSE_ORDER (re-arm 1); every further look is pulled due on the database clock
      await c.timeTravel(1.1);
      for (let i = 1; i < 8; i += 1) {
        await c.makeDue();
        await c.settle();
      }
    } finally {
      events.restore();
    }
    const stuck = await c.orderRow(orderId);
    expect(stuck.status).toBe('PENDING_PAYMENT');
    expect(stuck.processing_rearm_count).toBe(8);
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);
    expect(events.named('PAYMENT_STUCK_PROCESSING')).toContainEqual(
      expect.objectContaining({ severity: 'P1', orderId, rearms: 8 }),
    );
    c.fake().settleProcessing(intentId, true);
    const r = await c.webhook(c.fake().signedEvent('payment_intent.succeeded', intentId));
    expect(r.status).toBe(200);
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['CONSUMED']);
    // the still-open close obligation finds a PAID order and ends NOT_OPEN
    await c.makeDue();
    await c.settle();
    const close = (await c.obligations(orderId)).find((o) => o.kind === 'CLOSE_ORDER');
    expect(close?.status).toBe('SUCCEEDED');
  });

  it('(d) cancel hits unexpected_state because the PI just succeeded: re-read -> no-op -> PAID', async () => {
    const s = await c.buyer('race-d');
    const { orderId, intentId } = await c.placeOrder(s, cart());
    c.fake().raceSucceedOnCancel(intentId);
    await c.timeTravel(1.1);
    // the cancel hit unexpected_state: the close looks again after 5 s (pulled due), now sees `succeeded`
    await c.makeDue();
    await c.settle();
    expect(c.fake().cancels.filter((x) => x.intentId === intentId)).toHaveLength(1);
    expect(c.fake().status(intentId)).toBe('succeeded');
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect(await applications(orderId)).toHaveLength(2);
  });

  it('(e1) a forced CANCELLED order with a late success re-reserves the still AVAILABLE credits -> PAID', async () => {
    const s = await c.buyer('race-e1');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
    const { orderId, intentId } = await c.placeOrder(s, cart());
    // forced close that never reached Stripe (ops / crash): reservation released, order CANCELLED
    await sql`SELECT commerce.credit_release_for_order(${orderId}::uuid)`.execute(h.runtime.db);
    await h.runtime.db
      .updateTable('commerce.order')
      .set({ status: 'CANCELLED', close_reason: 'OPS' })
      .where('id', '=', orderId)
      .execute();
    const events = captureEvents();
    let r;
    try {
      r = await c.pay(intentId);
    } finally {
      events.restore();
    }
    expect(r.status).toBe(200);
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['CONSUMED']);
    expect(c.fake().refunds.filter((x) => x.intentId === intentId)).toEqual([]);
    expect(events.named('PAYMENT_LATE_SUCCESS')).toContainEqual(
      expect.objectContaining({ severity: 'P1', orderId }),
    );
  });

  const forceCancelled = async (orderId: string) => {
    await h.runtime.db
      .updateTable('commerce.order')
      .set({ status: 'CANCELLED', close_reason: 'OPS' })
      .where('id', '=', orderId)
      .execute();
  };
  const holdsOf = async (orderId: string) =>
    (
      await h.runtime.db
        .selectFrom('commerce.order_hold')
        .select('program_id')
        .where('order_id', '=', orderId)
        .execute()
    ).length;

  it('(e3) [R1b M-27] a late success on a CANCELLED order restores its programme holds with the PAID order', async () => {
    const s = await c.buyer('race-e3');
    const { orderId, intentId } = await c.placeOrder(s, cart());
    expect(await holdsOf(orderId)).toBe(2);
    await forceCancelled(orderId);
    expect(await holdsOf(orderId), 'the close released the holds').toBe(0);
    await c.pay(intentId);
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect(await holdsOf(orderId), 'the PAID order keeps its programmes again').toBe(2);
  });

  it("(e4) [R1b M-27] A is cancelled, B buys the same programmes and is PAID, then A's late success lands: A is FAILED and refunded, B alone is PAID, one application set", async () => {
    const s = await c.buyer('race-e4');
    const a = await c.placeOrder(s, cart());
    await forceCancelled(a.orderId);
    const b = await c.placeOrder(s, cart()); // allowed: A's holds were released
    await c.pay(b.intentId);
    expect((await c.orderRow(b.orderId)).status).toBe('PAID');
    const events = captureEvents();
    try {
      await c.pay(a.intentId);
      await c.approveRefunds();
    } finally {
      events.restore();
    }
    expect((await c.orderRow(a.orderId)).status).toBe('FAILED');
    expect((await c.orderRow(b.orderId)).status).toBe('PAID');
    expect(
      c.fake().refunds.filter((x) => x.intentId === a.intentId),
      'A is refunded through the existing refund path',
    ).toHaveLength(1);
    expect(c.fake().refunds.filter((x) => x.intentId === b.intentId)).toEqual([]);
    expect(events.named('PAYMENT_HELD_ELSEWHERE')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId: a.orderId }),
    );
    expect(await applications(a.orderId)).toEqual([]);
    expect(await applications(b.orderId)).toHaveLength(2);
    expect(await holdsOf(b.orderId)).toBe(2);
  });

  it('(e2) late success after the credits were spent elsewhere -> FAILED + full refund + P0 PAYMENT_LATE_SUCCESS', async () => {
    const s = await c.buyer('race-e2');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1_500);
    const { orderId, intentId, gross } = await c.placeOrder(s, cart());
    await sql`SELECT commerce.credit_release_for_order(${orderId}::uuid)`.execute(h.runtime.db);
    await h.runtime.db
      .updateTable('commerce.order')
      .set({ status: 'CANCELLED', close_reason: 'OPS' })
      .where('id', '=', orderId)
      .execute();
    // the released credit is gone (expired / used) before the late payment lands
    const [head] = await c.heads(s.applicantId);
    await sql`SELECT commerce.credit_transition(${head?.id ?? ''}::uuid, ${randomUUID()}::uuid, 'EXPIRED', 'EXPIRY')`.execute(
      h.runtime.db,
    );
    const events = captureEvents();
    let r;
    try {
      r = await c.pay(intentId);
      await c.approveRefunds();
    } finally {
      events.restore();
    }
    expect(r.status).toBe(200);
    expect((await c.orderRow(orderId)).status).toBe('FAILED');
    const refund = (await c.obligations(orderId)).find((o) => o.kind === 'FULL_REFUND');
    expect(refund?.status).toBe('SUCCEEDED');
    // a settled obligation records its outcome; the FAIL reason is the P0 event asserted below
    expect(refund?.reason_code).toBe('REFUNDED');
    expect(c.fake().refunds).toContainEqual(
      expect.objectContaining({ intentId, amount: gross, idempotencyKey: `refund:${refund?.id}:a0` }),
    );
    expect(events.named('PAYMENT_LATE_UNFUNDED')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId }),
    );
    expect(await applications(orderId)).toEqual([]);
  });

  it('concurrent close + webhook on succeeded payments: every order ends PAID exactly once, 0 credit drift', async () => {
    const runs = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const s = await c.buyer(`race-par-${i}`);
        await c.earn(s.applicantId, 'SWAP_CREDIT', 700);
        const placed = await c.placeOrder(s, cart());
        return { s, ...placed };
      }),
    );
    for (const r of runs) c.fake().confirm(r.intentId, { outcome: 'succeeded' });
    await Promise.all(
      runs.flatMap((r) => [
        (async () => {
          const id = await h.runtime.commerce.orders.requestClose(r.orderId, 'WINDOW_EXPIRED');
          if (id !== undefined) await h.runtime.commerce.driver.kick(id);
        })(),
        c.webhook(c.fake().signedEvent('payment_intent.succeeded', r.intentId)),
      ]),
    );
    await c.settle();
    for (const r of runs) {
      expect((await c.orderRow(r.orderId)).status).toBe('PAID');
      expect((await c.heads(r.s.applicantId)).map((x) => `${x.status}:${x.amount_eur_cents}`)).toEqual([
        'CONSUMED:700',
      ]);
      expect(await applications(r.orderId)).toHaveLength(2);
    }
  });
});
