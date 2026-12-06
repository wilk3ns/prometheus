import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enterScenarioAIn } from '../src/modules/commerce/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, ensurePeerCode, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T5-G3][ENG-T5 section 3.3][S-4] Scenario A execution (`T-SCEN`), `finalizeItem`, `NEW-10` and the CFO's two WF-09
 * guards, on the Option C catalogue with AZ 18% inclusive VAT (so every refund has a VAT credit note to compute).
 */
const vatOn = (gross: bigint): bigint => (gross * 1800n + 5900n) / 11800n; // inclusive 18%, half-up

describe('[T5-G3][S-4] Scenario A, finalizeItem, NEW-10, CFO guards', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  const ids = createUuidV7Generator(systemClock);
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const db = () => h.runtime.db;
  const log = (): void => undefined;

  const appOf = (applicantId: string, programId: string) =>
    db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', applicantId)
      .where('program_id', '=', programId)
      .where('status', '!=', 'SWAPPED_CLOSED')
      .executeTakeFirstOrThrow();
  const itemOf = (id: string) =>
    db().selectFrom('commerce.order_item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const enter = (applicationId: string, logger: (e: Record<string, unknown>) => void = log) =>
    h.runtime.commerce.runner.ops((trx) => enterScenarioAIn(trx, ids, applicationId, new Date(), logger));
  /** The fake Stripe is shared by every test of the file: assertions look at what happened SINCE a mark. */
  const mark = () => c.fake().refunds.length;
  const refundsSince = (n: number) => c.fake().refunds.slice(n);
  const choose = (s: Session, orderId: string, itemId: string, choice: 'SWAP_CREDIT' | 'CARD_REFUND') =>
    call(h, 'POST', `/api/v1/orders/${orderId}/items/${itemId}/scenario-a-choice`, {
      token: s.accessToken,
      idem: true,
      body: { choice },
    });
  const paidPair = async (tag: string, items = [cat.t3, cat.t2]) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, items);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, ...placed };
  };

  it('enterScenarioAIn: application CANCELLED_INELIGIBLE, item CREDITED_INELIGIBLE with the choice pending, one 48 h reminder timer (target = the item)', async () => {
    const { s, orderId } = await paidPair('sa-enter');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    const out = await enter(app.id);
    expect(out.kind).toBe('CHOICE_PENDING');
    const item = await itemOf(app.order_item_id);
    expect(item).toMatchObject({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: true });
    const fresh = await appOf(s.applicantId, cat.t3.program_id);
    expect(fresh).toMatchObject({ status: 'CANCELLED_INELIGIBLE', eligibility_verdict: 'INELIGIBLE' });
    const timers = await db()
      .selectFrom('apps.due_timer')
      .select(['kind', 'target_id', 'run_at'])
      .where('kind', '=', 'SCENARIO_A_REMINDER_48H')
      .where('target_id', '=', item.id)
      .execute();
    expect(timers).toHaveLength(1);
    const ms = (timers[0]?.run_at.getTime() ?? 0) - Date.now();
    expect(ms).toBeGreaterThan(47 * 3_600_000);
    expect(ms).toBeLessThan(49 * 3_600_000);
    expect((await c.orderRow(orderId)).status).toBe('PAID'); // no money moved by entering
  });

  it('SWAP_CREDIT: the cash A = E - Pb becomes SWAP_CREDIT (refunded stays 0), reminder cancelled, mail enqueued, repeat is 409 and mints nothing twice', async () => {
    const m0 = mark();
    const { s, orderId } = await paidPair('sa-credit');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await enter(app.id);
    const item = await itemOf(app.order_item_id);
    const r = await choose(s, orderId, item.id, 'SWAP_CREDIT');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      choice: 'SWAP_CREDIT',
      item_status: 'REFUNDED',
      swap_credit_eur_cents: 9500,
      card_refund_eur_cents: 0,
    });
    expect(await itemOf(item.id)).toMatchObject({
      item_status: 'REFUNDED',
      refunded_eur_cents: '0',
      scenario_a_choice_pending: false,
    });
    const heads = (await c.heads(s.applicantId)).filter((x) => x.credit_type === 'SWAP_CREDIT');
    expect(heads).toMatchObject([
      { status: 'AVAILABLE', amount_eur_cents: '9500', reason_code: 'SCENARIO_A' },
    ]);
    const timer = await db()
      .selectFrom('apps.due_timer')
      .select('cancelled_at')
      .where('kind', '=', 'SCENARIO_A_REMINDER_48H')
      .where('target_id', '=', item.id)
      .executeTakeFirstOrThrow();
    expect(timer.cancelled_at).not.toBeNull();
    const mail = await db()
      .selectFrom('commerce.settlement_obligation')
      .select(['kind', 'reason_code'])
      .where('dedupe_key', '=', `mail:credit:${item.id}`)
      .execute();
    expect(mail).toEqual([{ kind: 'SEND_RECEIPT', reason_code: 'OUTCOME_SWAP_CREDIT' }]);
    expect(refundsSince(m0)).toEqual([]);
    const again = await choose(s, orderId, item.id, 'SWAP_CREDIT');
    expect(again.status).toBe(409);
    expect((await c.heads(s.applicantId)).filter((x) => x.credit_type === 'SWAP_CREDIT')).toHaveLength(1);
  });

  it('CARD_REFUND (single leg): one PARTIAL_REFUND of the card cents, finalizeItem -> REFUNDED + order PARTIALLY_REFUNDED + exact NEW-10 VAT credit note', async () => {
    const m1 = mark();
    const { s, orderId, intentId } = await paidPair('sa-card');
    const gross = BigInt((await c.orderRow(orderId)).gross_eur_cents);
    const vat = BigInt((await c.orderRow(orderId)).vat_eur_cents);
    expect(vat).toBeGreaterThan(0n);
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await enter(app.id);
    const item = await itemOf(app.order_item_id);
    const r = await choose(s, orderId, item.id, 'CARD_REFUND');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      item_status: 'REFUND_PENDING',
      card_refund_eur_cents: 9500,
      swap_credit_eur_cents: 0,
    });
    const obs = (await c.obligations(orderId)).filter((o) => o.kind === 'PARTIAL_REFUND');
    expect(obs.map((o) => [o.dedupe_key, o.amount_eur_cents, o.payment_intent_id])).toEqual([
      [`refund:item:${item.id}:0`, '9500', intentId],
    ]);
    await c.settle();
    expect(refundsSince(m1).map((x) => x.amount)).toEqual([9500n]);
    expect(await itemOf(item.id)).toMatchObject({ item_status: 'REFUNDED', refunded_eur_cents: '9500' });
    const order = await c.orderRow(orderId);
    expect(order.status).toBe('PARTIALLY_REFUNDED');
    expect(BigInt(order.vat_credit_note_eur_cents)).toBe(vat - vatOn(gross - 9500n));
    const mail = await db()
      .selectFrom('commerce.settlement_obligation')
      .select('reason_code')
      .where('dedupe_key', '=', `mail:refund:${item.id}`)
      .execute();
    expect(mail).toHaveLength(1); // enqueued once, when the last leg succeeded (the settled reason is DELIVERED)
  });

  it('the 22h55m first-send cutoff (R-15) applies to a Scenario A partial refund: past it the machine stops at MANUAL_PAYOUT_REQUIRED and the item stays REFUND_PENDING', async () => {
    const { s, orderId } = await paidPair('sa-cutoff');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await enter(app.id);
    const item = await itemOf(app.order_item_id);
    const m2 = mark();
    c.fake().failNextRefunds(['error']); // the first create attempt stamps first_create_sent_at, then the vendor is down
    expect((await choose(s, orderId, item.id, 'CARD_REFUND')).status).toBe(200);
    await sql`UPDATE commerce.settlement_obligation SET first_create_sent_at = now() - interval '23 hours'
               WHERE kind = 'PARTIAL_REFUND' AND order_item_id = ${item.id}::uuid`.execute(db());
    await c.makeDue();
    await c.settle();
    const ob = (await c.obligations(orderId)).find((o) => o.kind === 'PARTIAL_REFUND');
    expect(ob).toMatchObject({ status: 'MANUAL_PAYOUT_REQUIRED', reason_code: 'UNKNOWN_OUTCOME' });
    expect(refundsSince(m2)).toEqual([]);
    expect(await itemOf(item.id)).toMatchObject({ item_status: 'REFUND_PENDING', refunded_eur_cents: '0' });
  });

  /** A referred buyer (EUR 20 code): items [T1, T2], then the T1 -> T3 paid upgrade: a two-leg lineage. */
  const upgraded = async (tag: string) => {
    const referrer = await c.buyer(`${tag}-ref`);
    const first = await c.placeOrder(referrer, [cat.t3, cat.t2]);
    expect(await c.payStatus(first.intentId)).toBe('PAID');
    const code = await ensurePeerCode(
      db(),
      referrer.applicantId,
      `REF${randomUUID().slice(0, 8).toUpperCase()}`,
    );
    const s = await c.buyer(tag);
    const q = await c.quoteOk(s, [cat.t1, cat.t2], code);
    const o = await c.order(s, q['quote_id']);
    const origin = await c.orderRow(String(o.body['order_id']));
    expect(await c.payStatus(origin.provider_payment_intent_id ?? '')).toBe('PAID');
    const app = await appOf(s.applicantId, cat.t1.program_id);
    await c.eligible(s.applicantId, [cat.t3]);
    const sw = await call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3.program_id, admission_season: cat.t3.admission_season },
    });
    expect(sw.body['result']).toBe('PAYMENT_REQUIRED');
    const dq = await call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: sw.body['swap_quote_inputs'],
    });
    const d = await c.order(s, dq.body['quote_id']);
    const delta = await c.orderRow(String(d.body['order_id']));
    expect(await c.payStatus(delta.provider_payment_intent_id ?? '')).toBe('PAID');
    const upgradedApp = await appOf(s.applicantId, cat.t3.program_id);
    return {
      s,
      referrer,
      origin: await c.orderRow(origin.id),
      delta: await c.orderRow(delta.id),
      upgradedApp,
    };
  };

  it('CARD_REFUND over TWO legs: one PARTIAL_REFUND per leg, each leg order recomputed from ITS refunds, exact VAT credit notes, eager CFO guard 1 claws the unvested referral back', async () => {
    const { s, referrer, origin, delta, upgradedApp } = await upgraded('sa-multi');
    const item = await itemOf(upgradedApp.order_item_id);
    expect((item.source_payment_legs_json as unknown[]).length).toBe(2);
    const reward = (await c.heads(referrer.applicantId)).find((x) => x.credit_type === 'PROMO_CREDIT');
    expect(reward?.status).toBe('PENDING_VEST');
    await enter(upgradedApp.id);
    const m3 = mark();
    c.fake().failNextRefunds(['error', 'error']); // the vendor is down: nothing settles during the choice
    const r = await choose(s, delta.id, item.id, 'CARD_REFUND');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body['card_refund_eur_cents']).toBe(9500);
    // guard 1 ran INSIDE T-SCEN: below 2 retained applications the unvested reward is already clawed back, before any refund settled
    const afterChoice = (await c.heads(referrer.applicantId)).find((x) => x.root_id === reward?.root_id);
    expect(afterChoice?.status).toBe('CLAWED_BACK');
    expect(refundsSince(m3)).toEqual([]);
    await c.makeDue();
    await c.settle();
    expect(await itemOf(item.id)).toMatchObject({ item_status: 'REFUNDED', refunded_eur_cents: '9500' });
    const legs = item.source_payment_legs_json as Array<{ order_id: string; card_cents: number }>;
    const refundedOn = (orderId: string) => BigInt(legs.find((l) => l.order_id === orderId)?.card_cents ?? 0);
    const o1 = await c.orderRow(origin.id);
    const o2 = await c.orderRow(delta.id);
    expect(o1.status).toBe('PARTIALLY_REFUNDED');
    expect(o2.status).toBe('REFUNDED'); // the delta order was refunded in full
    expect(BigInt(o1.vat_credit_note_eur_cents)).toBe(
      BigInt(o1.vat_eur_cents) - vatOn(BigInt(o1.gross_eur_cents) - refundedOn(origin.id)),
    );
    expect(BigInt(o2.vat_credit_note_eur_cents)).toBe(BigInt(o2.vat_eur_cents)); // nothing retained: the whole VAT is credited
    const mine = new Set([origin.provider_payment_intent_id, delta.provider_payment_intent_id]);
    expect(
      refundsSince(m3)
        .filter((x) => mine.has(x.intentId))
        .map((x) => x.amount)
        .sort(),
    ).toEqual(legs.map((l) => BigInt(l.card_cents)).sort());
  });

  it('FAILED_AFTER_SUCCESS: a refund that succeeded and later FAILS moves refunded, the item, the order status and the VAT credit note back DOWN', async () => {
    const { s, origin, delta, upgradedApp } = await upgraded('sa-fas');
    const item = await itemOf(upgradedApp.order_item_id);
    await enter(upgradedApp.id);
    expect((await choose(s, delta.id, item.id, 'CARD_REFUND')).status).toBe(200);
    await c.settle();
    expect(await itemOf(item.id)).toMatchObject({ item_status: 'REFUNDED' });
    expect((await c.orderRow(delta.id)).status).toBe('REFUNDED');
    expect(BigInt((await c.orderRow(delta.id)).vat_credit_note_eur_cents)).toBeGreaterThan(0n);
    // the vendor reports the delta leg's refund failed 36 days later: the +35 d re-check re-opens it
    const deltaOb = (await c.obligations(delta.id)).find((o) => o.kind === 'PARTIAL_REFUND');
    const vendorRefund = c
      .fake()
      .refunds.find((x) => x.intentId === (delta.provider_payment_intent_id ?? ''));
    if (deltaOb === undefined || vendorRefund === undefined) throw new Error('no delta refund');
    c.fake().setRefundStatus(vendorRefund.refundId, 'failed');
    await c.makeDue(deltaOb.id);
    await h.runtime.commerce.audit.run(new Date(Date.now() + 36 * 86_400_000));
    await c.settle();
    const failed = (await c.obligations(delta.id)).find((o) => o.id === deltaOb.id);
    expect(failed).toMatchObject({ status: 'MANUAL_PAYOUT_REQUIRED', reason_code: 'FAILED_AFTER_SUCCESS' });
    const after = await itemOf(item.id);
    expect(after.item_status).toBe('REFUND_PENDING');
    expect(BigInt(after.refunded_eur_cents)).toBe(
      BigInt(item.entitled_value_eur_cents) - BigInt(delta.gross_eur_cents),
    ); // only the origin leg is still refunded
    const d2 = await c.orderRow(delta.id);
    expect(d2.status).toBe('PAID');
    expect(BigInt(d2.vat_credit_note_eur_cents)).toBe(0n);
    expect((await c.orderRow(origin.id)).status).toBe('PARTIALLY_REFUNDED');
  });

  it('M11 zero cash (E - Pb <= 0): no choice, the item stays CREDITED_INELIGIBLE, no money, no timer, a P2; a choice is refused', async () => {
    const { s, orderId } = await paidPair('sa-zero');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await sql`UPDATE commerce.order_item SET promo_credit_backed_eur_cents = entitled_value_eur_cents
               WHERE id = ${app.order_item_id}::uuid`.execute(db());
    const events = captureEvents();
    try {
      expect((await enter(app.id, (e) => console.warn(JSON.stringify(e)))).kind).toBe('ZERO_CASH');
    } finally {
      events.restore();
    }
    expect(events.named('SCENARIO_A_ZERO_CASH')).toHaveLength(1);
    expect(events.named('SCENARIO_A_ZERO_CASH')[0]).toMatchObject({ severity: 'P2' });
    const item = await itemOf(app.order_item_id);
    expect(item).toMatchObject({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: false });
    expect((await appOf(s.applicantId, cat.t3.program_id)).status).toBe('CANCELLED_INELIGIBLE');
    expect(
      await db()
        .selectFrom('apps.due_timer')
        .select('id')
        .where('kind', '=', 'SCENARIO_A_REMINDER_48H')
        .where('target_id', '=', item.id)
        .execute(),
    ).toEqual([]);
    expect((await choose(s, orderId, item.id, 'SWAP_CREDIT')).status).toBe(409);
  });

  it('refusals change nothing: 404 foreign, 422 REFUND_NOT_ALLOWED (no card cents / no cash), 409 SWAP_LOCKED (disputed lineage), 409 while deleting', async () => {
    const { s, orderId, intentId } = await paidPair('sa-neg');
    const stranger = await c.buyer('sa-neg-stranger');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await enter(app.id);
    const item = await itemOf(app.order_item_id);
    expect((await choose(stranger, orderId, item.id, 'SWAP_CREDIT')).status).toBe(404);
    // no card cents: legs all 0 (value paid with credit only)
    const legs = item.source_payment_legs_json as Array<Record<string, unknown>>;
    await sql`UPDATE commerce.order_item SET source_payment_legs_json = ${JSON.stringify(legs.map((l) => ({ ...l, card_cents: 0 })))}::jsonb
               WHERE id = ${item.id}::uuid`.execute(db());
    const noCard = await choose(s, orderId, item.id, 'CARD_REFUND');
    expect([noCard.status, noCard.body['code']]).toEqual([422, 'REFUND_NOT_ALLOWED']);
    await sql`UPDATE commerce.order_item SET source_payment_legs_json = ${JSON.stringify(legs)}::jsonb WHERE id = ${item.id}::uuid`.execute(
      db(),
    );
    // disputed lineage
    await c.webhook(c.fake().signedDispute(intentId, { status: 'needs_response', amountCents: 9500n }));
    await c.settle();
    const locked = await choose(s, orderId, item.id, 'SWAP_CREDIT');
    expect([locked.status, locked.body['code']]).toEqual([409, 'SWAP_LOCKED']);
    expect(await itemOf(item.id)).toMatchObject({
      item_status: 'CREDITED_INELIGIBLE',
      scenario_a_choice_pending: true,
    });
    expect((await c.heads(s.applicantId)).filter((x) => x.credit_type === 'SWAP_CREDIT')).toEqual([]);
    // deleting account
    await sql`UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    expect((await choose(s, orderId, item.id, 'SWAP_CREDIT')).status).toBe(409);
  });

  describe('CFO WF-09 guards', () => {
    const rewardOf = async (referrerId: string) => {
      const heads = await c.heads(referrerId);
      const h0 = heads.find((x) => x.credit_type === 'PROMO_CREDIT');
      if (h0 === undefined) throw new Error('no reward');
      return h0;
    };
    const referredPair = async (tag: string) => {
      const referrer = await c.buyer(`${tag}-ref`);
      const first = await c.placeOrder(referrer, [cat.t3, cat.t2]);
      expect(await c.payStatus(first.intentId)).toBe('PAID');
      const code = await ensurePeerCode(
        db(),
        referrer.applicantId,
        `REF${randomUUID().slice(0, 8).toUpperCase()}`,
      );
      const s = await c.buyer(tag);
      const q = await c.quoteOk(s, [cat.t3, cat.t2], code);
      const o = await c.order(s, q['quote_id']);
      const order = await c.orderRow(String(o.body['order_id']));
      expect(await c.payStatus(order.provider_payment_intent_id ?? '')).toBe('PAID');
      return { referrer, s, order };
    };

    it('guard 1: SWAP_CREDIT choices keep the reward (the cash stayed), a CARD_REFUND below 2 apps claws it back at once', async () => {
      const a = await referredPair('cfo1a');
      await c.resolveApplications(a.s.applicantId);
      const reward = await rewardOf(a.referrer.applicantId);
      const appA = await appOf(a.s.applicantId, cat.t3.program_id);
      await enter(appA.id);
      const itemA = await itemOf(appA.order_item_id);
      expect((await choose(a.s, a.order.id, itemA.id, 'SWAP_CREDIT')).status).toBe(200);
      const appB = await appOf(a.s.applicantId, cat.t2.program_id);
      await enter(appB.id);
      const itemB = await itemOf(appB.order_item_id);
      expect((await choose(a.s, a.order.id, itemB.id, 'SWAP_CREDIT')).status).toBe(200);
      // both items went back as SWAP_CREDIT (refunded 0): the order still "stands" for the guard
      expect((await rewardOf(a.referrer.applicantId)).status).toBe(reward.status);
      expect(reward.status).toBe('PENDING_VEST');

      const b = await referredPair('cfo1b');
      const rb = await rewardOf(b.referrer.applicantId);
      const bApp = await appOf(b.s.applicantId, cat.t3.program_id);
      await enter(bApp.id);
      expect(
        (await choose(b.s, b.order.id, (await itemOf(bApp.order_item_id)).id, 'CARD_REFUND')).status,
      ).toBe(200);
      expect((await c.heads(b.referrer.applicantId)).find((x) => x.root_id === rb.root_id)?.status).toBe(
        'CLAWED_BACK',
      );
    });

    it('guard 2: the 72 h vest is RE-ARMED (+24 h) while a lineage is unresolved (WF-02 not done, or a Scenario A choice pending); it vests once everything is resolved', async () => {
      const a = await referredPair('cfo2');
      const reward = await rewardOf(a.referrer.applicantId);
      const events = captureEvents();
      try {
        await c.timeTravel(73); // both applications are still PAID_RESOLVING_REQ
      } finally {
        events.restore();
      }
      expect((await c.heads(a.referrer.applicantId)).find((x) => x.root_id === reward.root_id)?.status).toBe(
        'PENDING_VEST',
      );
      expect(events.named('REWARD_VEST_REARMED_UNRESOLVED').length).toBeGreaterThanOrEqual(1);
      const rearm = await db()
        .selectFrom('apps.due_timer')
        .select(['run_at', 'fired_at', 'payload_json'])
        .where('kind', '=', 'REWARD_VEST_72H')
        .where('target_id', '=', reward.root_id ?? '')
        .where('fired_at', 'is', null)
        .executeTakeFirstOrThrow();
      expect(rearm.run_at.getTime() - Date.now()).toBeGreaterThan(22 * 3_600_000);
      expect(rearm.payload_json).toMatchObject({ rearm: 1 });
      // one application resolved, the other waits in a pending Scenario A choice: still re-armed
      const appA = await appOf(a.s.applicantId, cat.t3.program_id);
      const appB = await appOf(a.s.applicantId, cat.t2.program_id);
      await sql`UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE id = ${appA.id}::uuid`.execute(
        db(),
      );
      await enter(appB.id);
      await c.timeTravel(25 + 73);
      expect((await c.heads(a.referrer.applicantId)).find((x) => x.root_id === reward.root_id)?.status).toBe(
        'PENDING_VEST',
      );
      // the student chooses SWAP_CREDIT: the lineage is resolved and counts as retained
      const itemB = await itemOf(appB.order_item_id);
      expect((await choose(a.s, a.order.id, itemB.id, 'SWAP_CREDIT')).status).toBe(200);
      await c.timeTravel(25 + 25 + 73);
      expect((await c.heads(a.referrer.applicantId)).find((x) => x.root_id === reward.root_id)?.status).toBe(
        'PENDING_PASSPORT_MRZ',
      );
    });
  });
});
