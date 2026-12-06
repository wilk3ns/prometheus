import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Lineage from '../src/modules/commerce/infra/lineage.js';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/** Control switch: the swap hold (`lineageDisputed`) answers "no dispute" while this is set. */
const holdRemoved = vi.hoisted(() => ({ on: false }));
vi.mock('../src/modules/commerce/infra/lineage.js', async (importOriginal) => {
  const real = await importOriginal<typeof Lineage>();
  return {
    ...real,
    lineageDisputedIn: (...a: Parameters<typeof real.lineageDisputedIn>) =>
      holdRemoved.on ? Promise.resolve(false) : real.lineageDisputedIn(...a),
  };
});

/**
 * [T4-G7][M-B][R-14][I11] Single-leg dispute handling of SWAP_CREDIT: `warning_*` holds only (no state change, no
 * clawback), an active chargeback claws back at most `dispute.amount` from the lineage, and a `won` dispute restores
 * exactly what was clawed, once. Option C catalog, 2 applications per order, a T3 -> T1 swap mints EUR 46.00.
 */
describe('[T4-G7][M-B][R-14] dispute clawback cap, warning hold and won restore', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    holdRemoved.on = false;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  /** A buyer with a PAID order and EUR 46.00 SWAP_CREDIT minted by swapping its T3 application down to T1. */
  const withSwapCredit = async (tag: string) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('order_id', '=', orderId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await c.eligible(s.applicantId, [cat.t1]);
    const r = await call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t1.program_id, admission_season: cat.t1.admission_season },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { s, orderId, intentId, appId: app.id };
  };

  const ledger = async (applicantId: string) =>
    db()
      .selectFrom('commerce.credit_ledger')
      .select(['id', 'status', 'amount_eur_cents', 'reason_code', 'justification', 'root_id', 'order_id'])
      .where('applicant_id', '=', applicantId)
      .where('credit_type', '=', 'SWAP_CREDIT')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
  const sumHeads = async (applicantId: string, status: string): Promise<bigint> =>
    BigInt(
      (
        await sql<{ n: string }>`SELECT coalesce(sum(amount_eur_cents), 0) AS n FROM commerce.credit_head
          WHERE applicant_id = ${applicantId}::uuid AND credit_type = 'SWAP_CREDIT' AND status = ${status}`.execute(
          db(),
        )
      ).rows[0]?.n ?? '0',
    );
  const dispute = async (
    intentId: string,
    o: Parameters<ReturnType<typeof c.fake>['signedDispute']>[1] = {},
  ) => {
    const r = await c.webhook(c.fake().signedDispute(intentId, o));
    expect(r.status).toBe(200);
    await c.settle();
  };

  it('[R-14] warning_needs_response holds only: order PAID, credit AVAILABLE, no clawback, no review timer; warning_closed releases', async () => {
    const { s, orderId, intentId } = await withSwapCredit('warn');
    const before = await ledger(s.applicantId);
    const signed = c.fake().signedDispute(intentId, { status: 'warning_needs_response', amountCents: 4600n });
    expect((await c.webhook(signed)).status).toBe(200);
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect(await ledger(s.applicantId)).toEqual(before);
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(4600n);
    const timers = await db()
      .selectFrom('apps.due_timer')
      .select('id')
      .where('dedupe_key', '=', `dispute-review:${signed.disputeId}`)
      .execute();
    expect(timers).toEqual([]);
    const ob = await db()
      .selectFrom('commerce.settlement_obligation')
      .select(['status', 'reason_code', 'dispute_status'])
      .where('dedupe_key', '=', `dispute:${signed.disputeId}`)
      .executeTakeFirstOrThrow();
    expect(ob).toMatchObject({
      status: 'SUCCEEDED',
      reason_code: 'HELD',
      dispute_status: 'warning_needs_response',
    });
    // the hold is released by warning_closed (an inquiry that never became a chargeback)
    await dispute(intentId, {
      type: 'charge.dispute.closed',
      status: 'warning_closed',
      disputeId: signed.disputeId,
    });
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect(await ledger(s.applicantId)).toEqual(before);
  });

  it('[R-14][I11] an active chargeback claws back at most dispute.amount (cap < credit): split head, exact cents, idempotent on re-delivery', async () => {
    const { s, orderId, intentId } = await withSwapCredit('cap');
    const signed = c.fake().signedDispute(intentId, { amountCents: 3000n });
    expect((await c.webhook(signed)).status).toBe(200);
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('DISPUTED');
    const rows = await ledger(s.applicantId);
    const clawed = rows.filter((r) => r.status === 'CLAWED_BACK');
    expect(clawed).toHaveLength(1);
    expect(clawed[0]).toMatchObject({
      amount_eur_cents: '3000',
      reason_code: 'OPS_CORRECTION',
      justification: `DISPUTE_CLAWBACK:${signed.disputeId}`,
    });
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(3000n);
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(1600n); // PARTIAL_REMAINDER
    // the status moves on (under_review): the handler runs again and claws nothing more
    await dispute(intentId, {
      type: 'charge.dispute.updated',
      status: 'under_review',
      disputeId: signed.disputeId,
      amountCents: 3000n,
    });
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(3000n);
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(1600n);
    // no new ledger rows beyond the first run's
    expect((await ledger(s.applicantId)).length).toBe(rows.length);
  });

  it('[R-14] cap > credit: only the lineage credit is clawed (never more than minted), other credits of the applicant stay', async () => {
    const { s, intentId } = await withSwapCredit('lineage');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2000); // not minted by the disputed order: outside the lineage
    await dispute(intentId, { amountCents: 100_000n });
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(4600n);
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(2000n);
  });

  it('[R-14][I11] won: the clawed cents come back as ONE AVAILABLE OPS_CORRECTION root, the order returns to PAID; redelivery restores nothing more', async () => {
    const { s, orderId, intentId } = await withSwapCredit('won');
    const signed = c.fake().signedDispute(intentId, { amountCents: 3000n });
    await c.webhook(signed);
    await c.settle();
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(1600n);
    const won = {
      type: 'charge.dispute.closed',
      status: 'won',
      disputeId: signed.disputeId,
      amountCents: 3000n,
    };
    await dispute(intentId, won);
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    const restore = (await ledger(s.applicantId)).filter(
      (r) => r.justification === `DISPUTE_WON_RESTORE:${signed.disputeId}`,
    );
    expect(restore).toHaveLength(1);
    expect(restore[0]).toMatchObject({
      status: 'AVAILABLE',
      amount_eur_cents: '3000',
      reason_code: 'OPS_CORRECTION',
      order_id: orderId,
    });
    expect(restore[0]?.id).toBe(restore[0]?.root_id); // a root, not a continuation of the clawed lineage
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(4600n); // the whole credit is spendable again
    const timer = await db()
      .selectFrom('apps.due_timer')
      .select('kind')
      .where('dedupe_key', '=', `credit-expiry:${restore[0]?.id ?? ''}`)
      .executeTakeFirst();
    expect(timer?.kind).toBe('CREDIT_EXPIRY');
    await dispute(intentId, { ...won }); // a second delivery of the closure
    expect(
      (await ledger(s.applicantId)).filter(
        (r) => r.justification === `DISPUTE_WON_RESTORE:${signed.disputeId}`,
      ),
    ).toHaveLength(1);
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(4600n);
  });

  it('[A5/M-13] a first-seen closed `won` dispute claws nothing and restores nothing', async () => {
    const { s, orderId, intentId } = await withSwapCredit('first-won');
    await dispute(intentId, { type: 'charge.dispute.closed', status: 'won', amountCents: 4600n });
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(0n);
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(4600n);
    expect((await ledger(s.applicantId)).filter((r) => r.reason_code === 'OPS_CORRECTION')).toEqual([]);
  });

  it('[R-14] a lineage credit already consumed by another order is NOT clawed: P0 DISPUTE_SWAP_CREDIT_CONSUMED with the cents', async () => {
    const { s, intentId } = await withSwapCredit('consumed');
    // the 46.00 credit pays part of an add-on order
    const addOn = await c.placeOrder(s, [cat.t3b]);
    expect(await c.payStatus(addOn.intentId)).toBe('PAID');
    expect(await sumHeads(s.applicantId, 'CONSUMED')).toBeGreaterThanOrEqual(4600n);
    const events = captureEvents();
    try {
      await dispute(intentId, { amountCents: 100_000n });
    } finally {
      events.restore();
    }
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(0n);
    expect(events.named('DISPUTE_SWAP_CREDIT_CONSUMED')).toContainEqual(
      expect.objectContaining({ severity: 'P0', unrecoverableCents: 4600 }),
    );
  });

  it('[R-14] control: with the hold removed a swap goes through during an inquiry (the hold is what refuses it)', async () => {
    const s = await c.buyer('hold-control');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('order_id', '=', orderId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await dispute(intentId, { status: 'warning_under_review', amountCents: 9500n });
    await c.eligible(s.applicantId, [cat.t1]);
    const attempt = () =>
      call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
        token: s.accessToken,
        idem: true,
        body: { new_program_id: cat.t1.program_id, admission_season: cat.t1.admission_season },
      });
    const held = await attempt();
    expect([held.status, held.body['code']]).toEqual([409, 'SWAP_LOCKED']);
    holdRemoved.on = true;
    try {
      expect((await attempt()).status).toBe(200);
    } finally {
      holdRemoved.on = false;
    }
  });

  it('[T5-G3][R-14][B7][H3] a `won` AFTER a chargeback keeps the lineage swap-locked (until the T7 Ops unlock); a first-seen `won` and warning_closed do not', async () => {
    const s = await c.buyer('won-locked');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('order_id', '=', orderId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await c.eligible(s.applicantId, [cat.t1]);
    const attempt = () =>
      call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
        token: s.accessToken,
        idem: true,
        body: { new_program_id: cat.t1.program_id, admission_season: cat.t1.admission_season },
      });
    // the chargeback is ACTIVE first (stamps chargeback_activated_at), then it is won: the order returns to PAID, the lock stays
    await dispute(intentId, { status: 'needs_response', amountCents: 9500n });
    expect((await c.orderRow(orderId)).status).toBe('DISPUTED');
    await dispute(intentId, { type: 'charge.dispute.closed', status: 'won', amountCents: 9500n });
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    const locked = await attempt();
    expect([locked.status, locked.body['code']]).toEqual([409, 'SWAP_LOCKED']);
    // control: the same dispute row reduced to warning_closed no longer locks (the status is what decides)
    await db()
      .updateTable('commerce.settlement_obligation')
      .set({ dispute_status: 'warning_closed' })
      .where('kind', '=', 'DISPUTE')
      .where('payment_intent_id', '=', intentId)
      .execute();
    expect((await attempt()).status).toBe(200);
  });

  it('[R-14] no known amount (or a non-EUR one): nothing is clawed and P0 says the clawback is pending; a later event with the EUR amount completes it once', async () => {
    const { s, orderId, intentId } = await withSwapCredit('no-amount');
    const events = captureEvents();
    let disputeId: string;
    try {
      const first = c.fake().signedDispute(intentId, { amountCents: 0n });
      disputeId = first.disputeId;
      await c.webhook(first);
      await c.settle();
      await dispute(intentId, { disputeId, status: 'under_review', amountCents: 3000n, currency: 'usd' });
    } finally {
      events.restore();
    }
    expect(events.named('DISPUTE_AMOUNT_UNKNOWN')).toContainEqual(
      expect.objectContaining({ severity: 'P0', disputeId, orderId, swapCreditClawback: 'PENDING' }),
    );
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(0n);
    expect(await sumHeads(s.applicantId, 'AVAILABLE')).toBe(4600n);
    // the EUR amount arrives on a later event: the row is re-driven and claws exactly the cap, once
    await dispute(intentId, { disputeId, status: 'under_review', amountCents: 3000n });
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(3000n);
    await dispute(intentId, { disputeId, status: 'under_review', amountCents: 3000n });
    expect(await sumHeads(s.applicantId, 'CLAWED_BACK')).toBe(3000n);
  });
});
