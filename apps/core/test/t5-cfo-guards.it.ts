import { randomUUID } from 'node:crypto';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KyselyPostPaymentStore } from '../src/modules/commerce/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, ensurePeerCode, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T5-G3][TECH_CONSULT-10 Q2, Q3, M-1, M-4] the CFO's WF-09 guards at their edges: the price basis on a downgrade, the bounded
 * alerting of the guard-2 re-arm, `OPS_REVIEW_REQ` as an unresolved lineage, and an owner with no applicant row.
 */
describe('[T5-G3][CFO] guard price basis, bounded re-arm alerts, OPS_REVIEW_REQ, missing owner', () => {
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
    const heads = await c.heads(referrer.applicantId);
    const reward = heads.find((x) => x.credit_type === 'PROMO_CREDIT');
    if (reward === undefined || reward.root_id === null) throw new Error('no reward');
    return { referrer, s, order, rootId: reward.root_id };
  };
  const rewardStatus = async (referrerId: string, rootId: string) =>
    (await c.heads(referrerId)).find((x) => x.root_id === rootId)?.status;
  const appOf = (applicantId: string, programId: string) =>
    db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', applicantId)
      .where('program_id', '=', programId)
      .where('status', '!=', 'SWAPPED_CLOSED')
      .executeTakeFirstOrThrow();
  const setAppStatus = (applicantId: string, status: string) =>
    sql`UPDATE apps.application SET status = ${status} WHERE applicant_id = ${applicantId}::uuid AND status <> 'SWAPPED_CLOSED'`.execute(
      db(),
    );

  describe('Q2: guard 1 counts a head at its tier list price in the ORIGIN catalogue', () => {
    /** Two applications at EXACTLY EUR 115 (shaped through the item list prices: no two catalogue tiers sum to 115). */
    const exactly115 = async (tag: string) => {
      const a = await referredPair(tag);
      const t3 = await appOf(a.s.applicantId, cat.t3.program_id);
      const t2 = await appOf(a.s.applicantId, cat.t2.program_id);
      adminSql(`UPDATE commerce.order_item SET unit_price_eur_cents = 4300 WHERE id = '${t3.order_item_id}'`);
      adminSql(`UPDATE commerce.order_item SET unit_price_eur_cents = 7200 WHERE id = '${t2.order_item_id}'`);
      return a;
    };

    it('control: two applications at exactly EUR 115 stand; the 72 h vest does not claw the reward back', async () => {
      const a = await exactly115('q2-control');
      await c.resolveApplications(a.s.applicantId);
      await c.timeTravel(73);
      const status = await rewardStatus(a.referrer.applicantId, a.rootId);
      expect(status).not.toBe('CLAWED_BACK');
      expect(['PENDING_PASSPORT_MRZ', 'AVAILABLE']).toContain(status);
    });

    it('one of them downgraded to a cheaper tier (child list price = the origin catalogue price of the NEW tier) falls below EUR 115: the vest claws the reward back', async () => {
      const a = await exactly115('q2-downgrade');
      const t2 = await appOf(a.s.applicantId, cat.t2.program_id);
      await c.eligible(a.s.applicantId, [cat.t1]);
      const sw = await call(h, 'POST', `/api/v1/applications/${t2.id}/swap`, {
        token: a.s.accessToken,
        idem: true,
        body: { new_program_id: cat.t1.program_id, admission_season: cat.t1.admission_season },
      });
      expect(sw.status, JSON.stringify(sw.body)).toBe(200);
      expect(sw.body['swap_kind']).toBe('DOWNGRADE');
      const child = await db()
        .selectFrom('commerce.order_item')
        .select(['unit_price_eur_cents', 'pricing_tier_code'])
        .where('id', '=', String(sw.body['order_item_id']))
        .executeTakeFirstOrThrow();
      expect([child.pricing_tier_code, child.unit_price_eur_cents]).toEqual(['T1', '4900']);
      await c.resolveApplications(a.s.applicantId);
      await c.timeTravel(73);
      expect(await rewardStatus(a.referrer.applicantId, a.rootId)).toBe('CLAWED_BACK');
    });
  });

  describe('Q3 + M-4: the guard-2 re-arm is unbounded in time but bounded in alerts', () => {
    it('P2 only at re-arm 1, exactly ONE P1 REWARD_VEST_STUCK_UNRESOLVED at re-arm 7, info otherwise; the reward is never auto-vested or clawed back', async () => {
      const a = await referredPair('q3-stuck');
      const events = captureEvents();
      try {
        for (let k = 0; k < 10; k += 1) await c.timeTravel(73 + 25 * k);
      } finally {
        events.restore();
      }
      const mine = (name: string) => events.named(name).filter((e) => e['targetId'] === a.rootId); // timers are global
      const rearmed = mine('REWARD_VEST_REARMED_UNRESOLVED');
      expect(rearmed.filter((e) => e['severity'] === 'P2').map((e) => e['rearm'])).toEqual([1]);
      expect(rearmed.filter((e) => e['severity'] === 'P1')).toEqual([]);
      expect(rearmed.length).toBeGreaterThanOrEqual(9);
      expect(rearmed.filter((e) => e['severity'] === 'INFO').length).toBe(rearmed.length - 1);
      const stuck = mine('REWARD_VEST_STUCK_UNRESOLVED');
      expect(stuck).toHaveLength(1);
      const t3 = await appOf(a.s.applicantId, cat.t3.program_id);
      const t2 = await appOf(a.s.applicantId, cat.t2.program_id);
      expect(stuck[0]).toMatchObject({ severity: 'P1', orderId: a.order.id, targetId: a.rootId });
      expect([...(stuck[0]?.['unresolvedHeadIds'] as string[])].sort()).toEqual(
        [t3.order_item_id, t2.order_item_id].sort(),
      );
      expect(await rewardStatus(a.referrer.applicantId, a.rootId)).toBe('PENDING_VEST');
      const armed = await db()
        .selectFrom('apps.due_timer')
        .select('payload_json')
        .where('kind', '=', 'REWARD_VEST_72H')
        .where('target_id', '=', a.rootId)
        .where('fired_at', 'is', null)
        .executeTakeFirstOrThrow();
      expect((armed.payload_json as { rearm: number }).rearm).toBeGreaterThanOrEqual(7);
    }, 120_000);

    it('M-4: applications parked in OPS_REVIEW_REQ are unresolved (the vest is re-armed); once resolved the same order vests', async () => {
      const a = await referredPair('m4-ops');
      await setAppStatus(a.s.applicantId, 'OPS_REVIEW_REQ');
      const events = captureEvents();
      try {
        await c.timeTravel(73);
      } finally {
        events.restore();
      }
      expect(
        events.named('REWARD_VEST_REARMED_UNRESOLVED').filter((e) => e['targetId'] === a.rootId),
      ).toHaveLength(1);
      expect(await rewardStatus(a.referrer.applicantId, a.rootId)).toBe('PENDING_VEST');
      await setAppStatus(a.s.applicantId, 'COLLECTING_DOCS'); // control: resolved lineages vest
      await c.timeTravel(73 + 25);
      expect(await rewardStatus(a.referrer.applicantId, a.rootId)).toBe('PENDING_PASSPORT_MRZ');
    });
  });

  describe('M-1: a LIVE reward whose owner has no applicant row never rolls a refund back', () => {
    const drop = (applicantId: string) =>
      adminSql(
        `SET session_replication_role = replica; DELETE FROM identity.applicant WHERE id = '${applicantId}'; SET session_replication_role = origin`,
      );
    const choose = (s: Session, orderId: string, itemId: string) =>
      call(h, 'POST', `/api/v1/orders/${orderId}/items/${itemId}/scenario-a-choice`, {
        token: s.accessToken,
        idem: true,
        body: { choice: 'CARD_REFUND' },
      });

    it('T-SCEN CARD_REFUND -> 200 and the item settles; the reward head is untouched (not clawed back), one P1 per money transaction; the vest answers NOT_PENDING', async () => {
      const a = await referredPair('m1-missing');
      drop(a.referrer.applicantId);
      expect(await rewardStatus(a.referrer.applicantId, a.rootId)).toBe('PENDING_VEST'); // live head, owner row gone
      const app = await appOf(a.s.applicantId, cat.t3.program_id);
      expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
      const events = captureEvents();
      let res;
      try {
        res = await choose(a.s, a.order.id, app.order_item_id);
        await c.approveRefunds();
        await c.makeDue();
        await c.settle();
      } finally {
        events.restore();
      }
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const item = await db()
        .selectFrom('commerce.order_item')
        .select('item_status')
        .where('id', '=', app.order_item_id)
        .executeTakeFirstOrThrow();
      expect(item.item_status).toBe('REFUNDED'); // finalizeItem committed: no CreditOwnerNotLockedError rolled it back
      expect(await rewardStatus(a.referrer.applicantId, a.rootId)).toBe('PENDING_VEST');
      const refundObligations = await db()
        .selectFrom('commerce.settlement_obligation')
        .select('id')
        .where('kind', '=', 'PARTIAL_REFUND')
        .where('order_item_id', '=', app.order_item_id)
        .execute();
      const missing = events.named('CREDIT_OWNER_MISSING');
      expect(missing.every((e) => e['severity'] === 'P1')).toBe(true);
      expect(missing).toHaveLength(1 + refundObligations.length); // T-SCEN once, each refund leg's transaction once

      const post = new KyselyPostPaymentStore(h.runtime.commerce.runner, ids, systemClock, () => undefined);
      expect(await post.vest(a.rootId, 'CREDIT')).toBe('NOT_PENDING');
      expect(await rewardStatus(a.referrer.applicantId, a.rootId)).toBe('PENDING_VEST');
    });
  });
});
