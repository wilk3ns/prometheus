import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asMigrator } from './support/migrator-sql.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, ensurePeerCode, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G7] Scenario A gate, 72 h referral vesting and dispute clawback (swaps: swaps-mb.it.ts, dispute credits: dispute-clawback.it.ts) (ENG-T4 §4.1, §4.3), on the
 * Option C catalog (49 / 72 / 95 EUR, AZ 18% inclusive) with Founding Beta off.
 */
describe('[T4-G7] swaps, Scenario A, WF-09 vesting, WF-10 dispute', () => {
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
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  const paidOrder = async (s: Session, items = [cat.t3, cat.t1], promo?: string, card?: string) => {
    const q = await c.quoteOk(s, items, promo);
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    const r = await c.pay(
      row.provider_payment_intent_id ?? '',
      card === undefined ? {} : { cardFingerprint: card },
    );
    expect(r.status).toBe(200);
    expect((await c.orderRow(row.id)).status).toBe('PAID');
    return { orderId: row.id, intentId: row.provider_payment_intent_id ?? '', quote: q };
  };

  it('[T5-G3][S-4] a Scenario A choice on an item with no choice pending is 409 STATE_CONFLICT and changes nothing (the executed flows: scenario-a.it.ts)', async () => {
    const s = await c.buyer('scen-a');
    const { orderId } = await paidOrder(s);
    const [a] = await db()
      .selectFrom('commerce.order_item')
      .select('id')
      .where('order_id', '=', orderId)
      .orderBy('created_at')
      .execute();
    const r = await call(h, 'POST', `/api/v1/orders/${orderId}/items/${a?.id ?? ''}/scenario-a-choice`, {
      token: s.accessToken,
      idem: true,
      body: { choice: 'SWAP_CREDIT' },
    });
    expect(r.status).toBe(409);
    expect(r.body['code']).toBe('STATE_CONFLICT');
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    expect(c.fake().refunds).toEqual([]);
  });

  it('WF-09 (72 h time travel): a distinct referee -> PENDING_PASSPORT_MRZ; a shared card fingerprint -> CLAWED_BACK', async () => {
    const referrer = await c.buyer('referrer');
    await paidOrder(referrer, [cat.t3, cat.t1], undefined, 'fp_referrer_card');
    const codeA = await ensurePeerCode(
      db(),
      referrer.applicantId,
      `REF${randomUUID().slice(0, 8).toUpperCase()}`,
    );

    const referee = await c.buyer('referee');
    const paid = await paidOrder(referee, [cat.t3, cat.t1], codeA, 'fp_referee_card');
    expect(paid.quote['promo_status']).toBe('APPLIED');
    expect(paid.quote['promo_discount_eur_cents']).toBe(2000);
    const reward = await db()
      .selectFrom('commerce.credit_head')
      .select(['root_id', 'status', 'amount_eur_cents'])
      .where('applicant_id', '=', referrer.applicantId)
      .where('credit_type', '=', 'PROMO_CREDIT')
      .executeTakeFirstOrThrow();
    expect(reward).toMatchObject({ status: 'PENDING_VEST', amount_eur_cents: '2000' });
    // CFO guard 2 (T5): the 72 h vest waits while any lineage is unresolved: WF-02 (M-B) resolves them, here the test does
    await c.resolveApplications(referee.applicantId);
    await c.timeTravel(73);
    const vested = await db()
      .selectFrom('commerce.credit_head')
      .select('status')
      .where('root_id', '=', reward.root_id ?? '')
      .executeTakeFirstOrThrow();
    expect(vested.status).toBe('PENDING_PASSPORT_MRZ');

    // self-referral: the "referee" pays with the referrer's card
    const sock = await c.buyer('sockpuppet');
    await paidOrder(sock, [cat.t3, cat.t1], codeA, 'fp_referrer_card');
    const sockReward = await db()
      .selectFrom('commerce.credit_head')
      .select(['root_id', 'status'])
      .where('applicant_id', '=', referrer.applicantId)
      .where('credit_type', '=', 'PROMO_CREDIT')
      .where('status', '=', 'PENDING_VEST')
      .executeTakeFirstOrThrow();
    await c.resolveApplications(sock.applicantId);
    await c.timeTravel(73);
    const clawed = await db()
      .selectFrom('commerce.credit_head')
      .select('status')
      .where('root_id', '=', sockReward.root_id ?? '')
      .executeTakeFirstOrThrow();
    expect(clawed.status).toBe('CLAWED_BACK');
  });

  it('WF-10: charge.dispute.created -> DISPUTED, unvested reward and partner payout clawed back, 20 h review timer', async () => {
    const referrer = await c.buyer('disp-referrer');
    const code = await ensurePeerCode(
      db(),
      referrer.applicantId,
      `REF${randomUUID().slice(0, 8).toUpperCase()}`,
    );
    const referee = await c.buyer('disp-referee');
    const { orderId, intentId } = await paidOrder(referee, [cat.t3, cat.t1], code);
    const signed = c.fake().signedDispute(intentId);
    const r = await c.webhook(signed);
    expect(r.status).toBe(200);
    expect((await c.orderRow(orderId)).status).toBe('DISPUTED');
    const reward = await db()
      .selectFrom('commerce.credit_head')
      .select('status')
      .where('applicant_id', '=', referrer.applicantId)
      .executeTakeFirstOrThrow();
    expect(reward.status).toBe('CLAWED_BACK');
    const timer = await db()
      .selectFrom('apps.due_timer')
      .select(['kind', 'target_id'])
      .where('dedupe_key', '=', `dispute-review:${signed.disputeId}`)
      .executeTakeFirstOrThrow();
    expect(timer).toEqual({ kind: 'DISPUTE_REVIEW_20H', target_id: orderId });

    // partner (IELTS) code: a CAC payout pending vest, clawed back on dispute
    const partner = `IELTS${randomUUID().slice(0, 6).toUpperCase()}`;
    // 0024: a partner code is minted by the step-up definer only; the fixture writes it as the migrator (the definer's owner)
    asMigrator(
      `INSERT INTO commerce.promo_code (code, kind, beneficiary_ref, partner_bounty_cents) VALUES ('${partner}', 'IELTS_PARTNER', 'VOEN-1234567', 3500)`,
    );
    const student = await c.buyer('disp-partner');
    const p = await paidOrder(student, [cat.t3, cat.t1], partner);
    expect(
      (
        await db()
          .selectFrom('commerce.cac_payout')
          .select('status')
          .where('referee_order_id', '=', p.orderId)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('PENDING_VEST');
    await c.webhook(c.fake().signedDispute(p.intentId));
    expect(
      (
        await db()
          .selectFrom('commerce.cac_payout')
          .select('status')
          .where('referee_order_id', '=', p.orderId)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('CLAWED_BACK');
  });
});
