import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode } from '@prometheus/db';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { asMigrator } from './support/migrator-sql.js';

/**
 * [T7 M-0.1][finance U-6, COMM-ARCH-T7-RULINGS section 2][guardrails: CFO Guard 1 of WF-09, docs/09 partner CAC] the partner payout tier: a payout above EUR 15 exists only for an order of at least two ACTIVE items
 * and EUR 115 of list price (the 0025 insert trigger is the backstop of `partnerPayoutCents`), a payout of at most EUR 15 stays earned while ONE lineage is not refunded to the card, and a larger one keeps
 * Guard 1 all-or-nothing. Every behaviour has its failing control (the same order with a EUR 35 bounty, or the trigger's own refusal).
 */
describe('[T7-U6] partner payout tier: insert guard and vest rules', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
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

  /** One partner-coded paid order of two applications (EUR 115+ list: the only kind a promo can apply to). */
  const partnerOrder = async (tag: string, bountyCents: number) => {
    const code = `IELTS${randomUUID().slice(0, 6).toUpperCase()}`;
    // 0024: a partner code is minted by the step-up definer only; the fixture writes it as the migrator (the definer's owner)
    asMigrator(
      `INSERT INTO commerce.promo_code (code, kind, beneficiary_ref, partner_bounty_cents) VALUES ('${code}', 'IELTS_PARTNER', 'VOEN-1234567', ${bountyCents})`,
    );
    const s = await c.buyer(tag);
    const q = await c.quoteOk(s, [cat.t3, cat.t2], code);
    expect(q['promo_status']).toBe('APPLIED');
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const order = await c.orderRow(String(o.body['order_id']));
    expect(await c.payStatus(order.provider_payment_intent_id ?? '')).toBe('PAID');
    const payout = await db()
      .selectFrom('commerce.cac_payout')
      .select(['id', 'amount_eur_cents', 'status'])
      .where('referee_order_id', '=', order.id)
      .executeTakeFirstOrThrow();
    return { s, order, payoutId: payout.id, amount: payout.amount_eur_cents };
  };
  const payoutStatus = async (id: string) =>
    (
      await db()
        .selectFrom('commerce.cac_payout')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).status;
  const appOf = (applicantId: string, programId: string) =>
    db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', applicantId)
      .where('program_id', '=', programId)
      .where('status', '!=', 'SWAPPED_CLOSED')
      .executeTakeFirstOrThrow();
  const cardRefundOf = async (p: { s: Session; order: { id: string } }, programId: string) => {
    const app = await appOf(p.s.applicantId, programId);
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    const res = await call(
      h,
      'POST',
      `/api/v1/orders/${p.order.id}/items/${app.order_item_id}/scenario-a-choice`,
      { token: p.s.accessToken, idem: true, body: { choice: 'CARD_REFUND' } },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  it('the paid path mints the bounty in full for a Guard-1 order (EUR 15 and EUR 35 alike)', async () => {
    const small = await partnerOrder('u6-mint-15', 1_500);
    const big = await partnerOrder('u6-mint-35', 3_500);
    expect([small.amount, big.amount]).toEqual(['1500', '3500']);
  });

  it('a card refund of ONE of two lineages: the EUR 15 payout stays PENDING_VEST (one lineage still stands), the EUR 35 payout is clawed back at once (Guard 1 all-or-nothing)', async () => {
    const small = await partnerOrder('u6-claw-15', 1_500);
    const big = await partnerOrder('u6-claw-35', 3_500);
    await cardRefundOf(small, cat.t3.program_id);
    await cardRefundOf(big, cat.t3.program_id);
    expect(await payoutStatus(small.payoutId)).toBe('PENDING_VEST');
    expect(await payoutStatus(big.payoutId)).toBe('CLAWED_BACK');
    // and it VESTS: 72 h later, with the surviving head resolved, the small payout is approved
    await c.resolveApplications(small.s.applicantId);
    await c.timeTravel(73);
    expect(await payoutStatus(small.payoutId)).toBe('APPROVED');
  });

  it('CONTROL: once EVERY lineage of the order went back to the card, even the EUR 15 payout is clawed back', async () => {
    const small = await partnerOrder('u6-claw-all', 1_500);
    await cardRefundOf(small, cat.t3.program_id);
    expect(await payoutStatus(small.payoutId)).toBe('PENDING_VEST');
    await cardRefundOf(small, cat.t2.program_id);
    expect(await payoutStatus(small.payoutId)).toBe('CLAWED_BACK');
  });

  describe('the 0025 insert trigger (the database backstop of partnerPayoutCents)', () => {
    const insert = (orderId: string, cents: number) =>
      adminSql(
        `INSERT INTO commerce.cac_payout (id, referee_order_id, beneficiary_kind, beneficiary_ref, amount_eur_cents)
         VALUES ('${randomUUID()}', '${orderId}', 'IELTS_PARTNER', 'VOEN-1234567', ${cents})`,
      );

    it('one ACTIVE item: EUR 15 is accepted, EUR 15.01 is CAC_PAYOUT_ABOVE_SINGLE_ITEM_TIER (23514)', async () => {
      const s = await c.buyer('u6-trg-1');
      const { orderId } = await c.placeOrder(s, [cat.t3, cat.t2]);
      // an initial order always has two items (MIN_CART_2_APPS_115_EUR): leave ONE of them ACTIVE, as a swap or a refund would
      adminSql(
        `UPDATE commerce.order_item SET item_status = 'REFUNDED' WHERE id = (SELECT id FROM commerce.order_item WHERE order_id = '${orderId}' ORDER BY id LIMIT 1)`,
      );
      expect(() => insert(orderId, 1_501)).toThrow(/CAC_PAYOUT_ABOVE_SINGLE_ITEM_TIER/);
      insert(orderId, 1_500);
    });

    it('two ACTIVE items need EUR 115.00 of list price exactly: EUR 114.99 refuses a EUR 35 payout, EUR 115.00 accepts it', async () => {
      const mk = async (tag: string) => {
        const s = await c.buyer(tag);
        return (await c.placeOrder(s, [cat.t3, cat.t2])).orderId;
      };
      const below = await mk('u6-trg-below');
      adminSql(`UPDATE commerce."order" SET list_subtotal_eur_cents = 11499 WHERE id = '${below}'`);
      expect(() => insert(below, 3_500)).toThrow(/CAC_PAYOUT_ABOVE_SINGLE_ITEM_TIER/);
      const exact = await mk('u6-trg-exact');
      adminSql(`UPDATE commerce."order" SET list_subtotal_eur_cents = 11500 WHERE id = '${exact}'`);
      insert(exact, 3_500);
    });

    it('a refused insert is a 23514 check violation, not a silent clamp', async () => {
      const s = await c.buyer('u6-trg-code');
      const { orderId } = await c.placeOrder(s, [cat.t3, cat.t2]);
      adminSql(
        `UPDATE commerce.order_item SET item_status = 'REFUNDED' WHERE id = (SELECT id FROM commerce.order_item WHERE order_id = '${orderId}' ORDER BY id LIMIT 1)`,
      );
      const code = await db()
        .insertInto('commerce.cac_payout')
        .values({
          id: randomUUID(),
          referee_order_id: orderId,
          beneficiary_kind: 'IELTS_PARTNER',
          beneficiary_ref: 'VOEN-1234567',
          amount_eur_cents: '3500',
        })
        .execute()
        .then(() => 'inserted')
        .catch((error: unknown) => pgErrorCode(error));
      expect(code).toBe('23514');
    });
  });
});
