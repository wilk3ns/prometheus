import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PaymentProviderError } from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { DueTimerRunner, KyselyDueTimerStore, scheduleTimerIn } from '../src/modules/apps/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T4-REVIEW-C1] Fixes of T4 review cycle 1 (04-review-log 2026-11-30T19:45Z) and the architect's pre-merge ruling:
 *  H-1 swap-delta multiplication, H-2 credits released on a refunded EU_RESIDENCY failure, U-2 409 while a payment
 *  is in flight, M-4 foreign / duplicate intents refunded, M-6 timer sweep liveness.
 */
describe('[T4-REVIEW-C1] review cycle 1 fixes', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  const applications = (applicantId: string) =>
    db()
      .selectFrom('apps.application')
      .select(['id', 'program_id', 'status', 'order_item_id'])
      .where('applicant_id', '=', applicantId)
      .execute();

  /** A student with a PAID order [T2 72 EUR, T3 95 EUR]; returns the T2 application. */
  const paidStudent = async (tag: string) => {
    const s = await c.buyer(tag);
    const { intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect((await c.pay(intentId)).body['outcome']).toBe('PAID');
    const app = (await applications(s.applicantId)).find((a) => a.program_id === cat.t2.program_id);
    if (app === undefined) throw new Error('no T2 application');
    return { s, appId: app.id };
  };

  /** A delta quote T2 -> T3b (dearer, +23 EUR). */
  const deltaQuote = async (s: Session, appId: string) => {
    const r = await call(h, 'POST', `/api/v1/applications/${appId}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3b.program_id, admission_season: cat.t3b.admission_season },
    });
    expect(r.body).toMatchObject({ result: 'PAYMENT_REQUIRED', delta_eur_cents: 2300 });
    return String(r.body['delta_quote_id']);
  };

  const deltaOrder = async (s: Session, quoteId: string) => {
    const o = await c.order(s, quoteId);
    if (o.status !== 201) return { status: o.status, body: o.body, orderId: '', intentId: '' };
    const row = await c.orderRow(String(o.body['order_id']));
    return {
      status: o.status,
      body: o.body,
      orderId: row.id,
      intentId: row.provider_payment_intent_id ?? '',
    };
  };

  const t3bApps = async (applicantId: string) =>
    (await applications(applicantId)).filter((a) => a.program_id === cat.t3b.program_id);

  it('[H-1] double delta: two quotes for one application -> exactly one swap; the second order is refused (409)', async () => {
    const { s, appId } = await paidStudent('h1-double');
    const q1 = await deltaQuote(s, appId);
    const q2 = await deltaQuote(s, appId);
    const first = await deltaOrder(s, q1);
    expect(first.status).toBe(201);
    expect((await c.pay(first.intentId)).body['outcome']).toBe('PAID');
    expect((await applications(s.applicantId)).find((a) => a.id === appId)?.status).toBe('SWAPPED_CLOSED');
    const second = await deltaOrder(s, q2);
    expect(second.status).toBe(409);
    expect(String(second.body['detail'])).toContain('SWAP_STALE');
    expect(await t3bApps(s.applicantId)).toHaveLength(1);
  });

  it('[H-1] downgrade then an old delta: the open delta order is FAILED + fully refunded at payment, P0, no swap', async () => {
    const { s, appId } = await paidStudent('h1-downgrade');
    const q = await deltaQuote(s, appId);
    const delta = await deltaOrder(s, q);
    expect(delta.status).toBe(201);
    const down = await call(h, 'POST', `/api/v1/applications/${appId}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t1.program_id, admission_season: cat.t1.admission_season },
    });
    expect(down.body).toMatchObject({ result: 'SWAPPED', swap_credit_eur_cents: 2300 });
    const events = captureEvents();
    let r;
    try {
      r = await c.pay(delta.intentId);
    } finally {
      events.restore();
    }
    expect(r.body['outcome']).toBe('FAILED');
    expect((await c.orderRow(delta.orderId)).status).toBe('FAILED');
    const gross = BigInt((await c.orderRow(delta.orderId)).gross_eur_cents);
    expect(c.fake().refunds).toContainEqual({
      intentId: delta.intentId,
      amount: gross,
      idempotencyKey: `swap-stale-refund:${delta.intentId}`,
    });
    expect(events.named('PAYMENT_SWAP_STALE')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId: delta.orderId }),
    );
    expect(await t3bApps(s.applicantId)).toHaveLength(0);
    // the old quote can no longer become an order either
    expect((await deltaOrder(s, q)).status).toBe(409);
  });

  it('[H-1] a delta after the application is locked: FAILED + full refund + P0 at payment; a new delta order is 409', async () => {
    const { s, appId } = await paidStudent('h1-locked');
    const q = await deltaQuote(s, appId);
    const delta = await deltaOrder(s, q);
    expect(delta.status).toBe(201);
    await db()
      .updateTable('apps.application')
      .set({ swap_locked_at: new Date() })
      .where('id', '=', appId)
      .execute();
    const r = await c.pay(delta.intentId);
    expect(r.body['outcome']).toBe('FAILED');
    expect(c.fake().refunds.some((x) => x.intentId === delta.intentId)).toBe(true);
    expect(await t3bApps(s.applicantId)).toHaveLength(0);
    expect((await applications(s.applicantId)).find((a) => a.id === appId)?.status).toBe(
      'PAID_RESOLVING_REQ',
    );
    const swapAgain = await call(h, 'POST', `/api/v1/applications/${appId}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3b.program_id, admission_season: cat.t3b.admission_season },
    });
    expect(swapAgain.status).toBe(409);
    expect(swapAgain.body['code']).toBe('SWAP_LOCKED');
    const again = await deltaOrder(s, q);
    expect(again.status).toBe(409);
    expect(again.body['code']).toBe('SWAP_LOCKED');
  });

  it('[H-2] EU card on an EU checkout IP with a 23 EUR swap credit: full refund, FAILED, credit AVAILABLE again', async () => {
    const s = await c.buyer('h2-eu');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2300);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const o = await c.order(s, q['quote_id'], {}, { 'x-test-ip-country': 'DE' });
    expect(o.status).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);
    const events = captureEvents();
    let r;
    try {
      r = await c.pay(row.provider_payment_intent_id ?? '', { cardCountry: 'DE' });
    } finally {
      events.restore();
    }
    expect(r.body['outcome']).toBe('FAILED');
    expect((await c.orderRow(row.id)).status).toBe('FAILED');
    expect(c.fake().refunds).toContainEqual({
      intentId: row.provider_payment_intent_id,
      amount: BigInt(row.gross_eur_cents),
      idempotencyKey: `eu-residency-refund:${row.provider_payment_intent_id ?? ''}`,
    });
    expect((await c.heads(s.applicantId)).map((x) => `${x.status}:${x.amount_eur_cents}`)).toEqual([
      'AVAILABLE:2300',
    ]);
    expect(events.named('EU_RESIDENCY_NOT_SUPPORTED')).toContainEqual(
      expect.objectContaining({ refunded: true, creditsReleased: 1 }),
    );
  });

  it('[U-2 ruling][M-10] a processing payment: DELETE /account is 409 and nothing is touched', async () => {
    const s = await c.buyer('u2-inflight');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1000);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    c.fake().confirm(intentId, { outcome: 'processing' });
    const del = await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
    expect(del.status).toBe(409);
    expect(del.body['code']).toBe('ACCOUNT_DELETE_PAYMENT_IN_FLIGHT');
    expect(del.headers.get('retry-after')).toBe('900');
    expect(
      await db()
        .selectFrom('identity.applicant')
        .select('id')
        .where('id', '=', s.applicantId)
        .executeTakeFirst(),
    ).toBeDefined();
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PAYMENT');
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);
    const logs = await db()
      .selectFrom('compliance.checkout_attestation_log')
      .select(['redacted_at', 'client_ip'])
      .where('order_id', '=', orderId)
      .execute();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every((l) => l.redacted_at === null)).toBe(true);
    expect((await call(h, 'GET', '/api/v1/profile', { token: s.accessToken })).status).toBe(200);
  });

  it('[M-4] a second successful intent on an already-PAID order is refunded in full with a P0; the order is untouched', async () => {
    const s = await c.buyer('m4-dup');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    await c.pay(intentId);
    const order = await c.orderRow(orderId);
    const dup = await c.fake().createOrUpdatePaymentIntent({
      orderId,
      amountCents: BigInt(order.gross_eur_cents),
      pricedSha256: order.priced_sha256,
      existingIntentId: undefined,
      idempotencyKey: `dup:${orderId}`,
    });
    const events = captureEvents();
    let r;
    try {
      r = await c.pay(dup.intentId);
    } finally {
      events.restore();
    }
    expect(r.body['outcome']).toBe('FOREIGN_INTENT_REFUNDED');
    expect(c.fake().refunds).toContainEqual({
      intentId: dup.intentId,
      amount: BigInt(order.gross_eur_cents),
      idempotencyKey: `foreign-intent-refund:${dup.intentId}`,
    });
    expect(events.named('PAYMENT_FOREIGN_INTENT_REFUNDED')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId }),
    );
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect((await applications(s.applicantId)).length).toBe(2);
  });

  it('[M-6] 100 always-failing timers never block a good one; failures back off and dead-letter after N attempts (P1)', async () => {
    const ids = createUuidV7Generator(systemClock);
    const tag = randomUUID();
    const base = Date.now();
    for (let i = 0; i < 100; i += 1) {
      await scheduleTimerIn(db(), ids, {
        kind: 'PORTAL_CHECK_7D',
        dedupeKey: `m6-bad:${tag}:${i}`,
        targetId: randomUUID(),
        runAt: new Date(base - 3_600_000 + i),
      });
    }
    const goodTarget = randomUUID();
    await scheduleTimerIn(db(), ids, {
      kind: 'DEADLINE_14D',
      dedupeKey: `m6-good:${tag}`,
      targetId: goodTarget,
      runAt: new Date(base - 60_000),
    });
    const fired: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    const runner = new DueTimerRunner(
      new KyselyDueTimerStore(db()),
      {
        PORTAL_CHECK_7D: () => Promise.reject(new Error('always fails')),
        DEADLINE_14D: (t) => {
          fired.push(t.targetId);
          return Promise.resolve();
        },
      },
      (e) => events.push(e),
      {
        batchSize: 100,
        maxAttempts: 3,
        baseBackoffMs: 60_000,
        maxBackoffMs: 3_600_000,
        concurrency: 8,
        dispatchDeadlineMs: 200,
      },
    );
    const first = await runner.runDueTimersNow(new Date(base));
    expect(first).toMatchObject({ claimed: 100, failed: 100, fired: 0 });
    const second = await runner.runDueTimersNow(new Date(base));
    expect(second.fired).toBe(1);
    expect(fired).toEqual([goodTarget]);
    // the failing timers back off (run_at moved forward) and dead-letter after 3 attempts
    for (let i = 0; i < 3; i += 1) await runner.runDueTimersNow(new Date(base + (i + 1) * 4 * 3_600_000));
    const bad = await db()
      .selectFrom('apps.due_timer')
      .select(['cancelled_at', 'payload_json'])
      .where('dedupe_key', 'like', `m6-bad:${tag}:%`)
      .execute();
    expect(bad).toHaveLength(100);
    expect(
      bad.every(
        (b) => b.cancelled_at !== null && (b.payload_json as Record<string, unknown>)['_attempts'] === 3,
      ),
    ).toBe(true);
    expect(events.filter((e) => e['event'] === 'DUE_TIMER_DEAD_LETTER')).toHaveLength(100);
    expect(events.find((e) => e['event'] === 'DUE_TIMER_DEAD_LETTER')).toMatchObject({
      severity: 'P1',
      attempts: 3,
    });
  });

  it('[H-1] concurrent delta orders for one application: at most one stays open / paid', async () => {
    const { s, appId } = await paidStudent('h1-race');
    const q1 = await deltaQuote(s, appId);
    const q2 = await deltaQuote(s, appId);
    await Promise.all([c.order(s, q1), c.order(s, q2)]);
    const open = await h.runtime.commerce.orders.openOrderIds(s.applicantId);
    expect(open.length).toBeLessThanOrEqual(1);
  });

  it('[H-2] a refund that keeps failing: FAILED, credits stay RESERVED, P0 PAYMENT_REFUND_FAILED', async () => {
    const s = await c.buyer('h2-refund-fails');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2300);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const o = await c.order(s, q['quote_id'], {}, { 'x-test-ip-country': 'DE' });
    const row = await c.orderRow(String(o.body['order_id']));
    const refund = vi
      .spyOn(c.fake(), 'refundPaymentIntent')
      .mockRejectedValue(new PaymentProviderError('down'));
    const events = captureEvents();
    try {
      const r = await c.pay(row.provider_payment_intent_id ?? '', { cardCountry: 'DE' });
      expect(r.body['outcome']).toBe('FAILED');
    } finally {
      events.restore();
      refund.mockRestore();
    }
    expect((await c.orderRow(row.id)).status).toBe('FAILED');
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);
    expect(events.named('PAYMENT_REFUND_FAILED')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId: row.id }),
    );
  });

  it('[H-2] PAYMENT_MISMATCH keeps the credits reserved and raises a P0 with the order id', async () => {
    const s = await c.buyer('h2-mismatch');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2300);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    await c.fake().createOrUpdatePaymentIntent({
      orderId,
      amountCents: 100n,
      pricedSha256: '0'.repeat(64),
      existingIntentId: intentId,
      idempotencyKey: randomUUID(),
    });
    const events = captureEvents();
    try {
      expect((await c.pay(intentId)).body['outcome']).toBe('FAILED');
    } finally {
      events.restore();
    }
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);
    expect(events.named('PAYMENT_MISMATCH')).toContainEqual(
      expect.objectContaining({ severity: 'P0', orderId }),
    );
  });

  it('[M-6][U-2 ruling] a failing receipt mail holds up neither the sweep nor WF-01, and blocks deletion while pending', async () => {
    const s = await c.buyer('m6-mail');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    c.fake().confirm(intentId, { outcome: 'succeeded' });
    const mail = vi.spyOn(h.runtime.adapters.mail, 'send').mockRejectedValue(new Error('mail down'));
    let del;
    const started = performance.now();
    try {
      await c.timeTravel(1.1);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect((await c.orderRow(orderId)).status).toBe('PAID');
      expect((await c.orderRow(orderId)).vos_55_email_delivered_at).toBeNull();
      del = await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
    } finally {
      mail.mockRestore();
    }
    expect(del.status).toBe(409);
    expect(del.body['code']).toBe('ACCOUNT_DELETE_PAYMENT_IN_FLIGHT');
    // the durable run delivers once the mail is back; the deletion then succeeds
    for (let i = 0; i < 200 && (await h.runtime.commerce.workflows.receiptPending(orderId)); i += 1)
      await new Promise((r) => setTimeout(r, 100));
    expect((await c.orderRow(orderId)).vos_55_email_delivered_at).not.toBeNull();
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } })).status,
    ).toBe(204);
  });

  it('[M-6] a close whose run ended in ERROR is really retried (not replayed) by the next timer attempt', async () => {
    const s = await c.buyer('m6-error');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1000);
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const facts = vi
      .spyOn(c.fake(), 'retrievePaymentFacts')
      .mockRejectedValue(new PaymentProviderError('down'));
    await expect(h.runtime.commerce.workflows.closeUnpaidOrder(orderId, 'WINDOW_EXPIRED')).rejects.toThrow();
    facts.mockRestore();
    expect(await h.runtime.commerce.workflows.closeUnpaidOrder(orderId, 'WINDOW_EXPIRED')).toBe('CLOSED');
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['AVAILABLE']);
  });

  it('[M-6] a hanging dispatch is cut at the deadline and the sweep goes on', async () => {
    const ids = createUuidV7Generator(systemClock);
    const tag = randomUUID();
    for (const kind of ['PORTAL_CHECK_7D', 'DEADLINE_14D'] as const)
      await scheduleTimerIn(db(), ids, {
        kind,
        dedupeKey: `hang:${tag}:${kind}`,
        targetId: randomUUID(),
        runAt: new Date(Date.now() - 1000),
      });
    const runner = new DueTimerRunner(
      new KyselyDueTimerStore(db()),
      { PORTAL_CHECK_7D: () => new Promise<void>(() => undefined), DEADLINE_14D: () => Promise.resolve() },
      () => undefined,
      {
        batchSize: 10,
        maxAttempts: 3,
        baseBackoffMs: 60_000,
        maxBackoffMs: 60_000,
        concurrency: 1,
        dispatchDeadlineMs: 100,
      },
    );
    expect(await runner.runDueTimersNow(new Date())).toMatchObject({ fired: 1, failed: 1 });
  });

  it('[M-3] an intent minted for superseded totals can never be attached', async () => {
    const s = await c.buyer('m3-stale');
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    await db()
      .updateTable('commerce.order')
      .set({ provider_payment_intent_id: null })
      .where('id', '=', orderId)
      .execute();
    const sha = (await c.orderRow(orderId)).priced_sha256;
    expect(await h.runtime.commerce.orders.attachIntent(orderId, 'pi_stale', '0'.repeat(64))).toBe(false);
    expect(await h.runtime.commerce.orders.attachIntent(orderId, 'pi_current_' + orderId, sha)).toBe(true);
  });

  it('[M-3][M-4] re-price loses the cancel race: the detached intent that succeeded is refunded in full, P0', async () => {
    const s = await c.buyer('m3-race');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2000);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const linkR = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    const token = String(linkR.body['share_url']).split('#')[1] ?? '';
    const orderId = String(linkR.body['order_id']);
    const checkout = () =>
      call(h, 'POST', '/api/v1/pay/checkout', {
        body: {
          token,
          locale: 'en',
          priced_sha256: q['priced_sha256'],
          attestations: attestations('en'),
          idempotency_key: randomUUID(),
        },
        headers: { 'x-test-ip-country': 'AZ' },
      });
    expect((await checkout()).status).toBe(200);
    const old = (await c.orderRow(orderId)).provider_payment_intent_id ?? '';
    const gross = BigInt((await c.orderRow(orderId)).gross_eur_cents);
    // any price drift triggers the re-price: the stored hash no longer equals the live price
    await db()
      .updateTable('commerce.order')
      .set({ priced_sha256: '1'.repeat(64) })
      .where('id', '=', orderId)
      .execute();
    c.fake().raceSucceedOnCancel(old);
    const events = captureEvents();
    try {
      expect((await checkout()).status).toBe(409);
      const r = await c.webhook(c.fake().signedEvent('payment_intent.succeeded', old));
      expect(r.body['outcome']).toBe('FOREIGN_INTENT_REFUNDED');
    } finally {
      events.restore();
    }
    // a still-valid credit is re-reserved by the re-price, not lost and not a 500
    expect((await c.heads(s.applicantId)).map((x) => `${x.status}:${x.amount_eur_cents}`)).toEqual([
      'RESERVED:2000',
    ]);
    expect(events.named('REPRICE_CANCEL_LOST_RACE')).toHaveLength(1);
    expect(c.fake().refunds).toContainEqual({
      intentId: old,
      amount: gross,
      idempotencyKey: `foreign-intent-refund:${old}`,
    });
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PARENT');
  });
});
