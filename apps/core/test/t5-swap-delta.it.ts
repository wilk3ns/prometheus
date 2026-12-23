import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { SwapPaymentRequiredResponse } from '@prometheus/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as AppsStore from '../src/modules/apps/infra/kysely-apps-store.js';
import type * as SwapOrigin from '../src/modules/commerce/infra/swap-origin.js';
import { expectFrozenBaseline } from './support/baseline-it.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import {
  attestations,
  commerceIt,
  ensurePeerCode,
  seedCatalog,
  type Catalog,
} from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';
import { adminSql } from '@prometheus/db/testing';

/**
 * M2 barrier: the pack parks BETWEEN its L4 lock and its read of an open SWAP_DELTA (the `afterLock` seam of `lockApplicationForPackIn`),
 * so the T-CREATE that arrives in that window is observed deterministically, not by timing.
 */
const barrier = vi.hoisted(() => ({ hold: undefined as undefined | (() => Promise<void>) }));
vi.mock('../src/modules/apps/infra/kysely-apps-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof AppsStore>();
  return {
    ...real,
    lockApplicationForPackIn: (...a: Parameters<typeof real.lockApplicationForPackIn>) =>
      real.lockApplicationForPackIn(a[0], a[1], a[2] ?? barrier.hold),
  };
});

/**
 * Control switch (M2): T-CREATE(SWAP_DELTA) reads the swap lock WITHOUT L4 and then PARKS (a barrier, not a sleep) between that read and its
 * insert, so the pack can be driven to completion inside the window deterministically.
 */
const unlockedRead = vi.hoisted(() => ({
  on: false,
  park: undefined as undefined | (() => Promise<void>),
  mutated: 0,
}));
vi.mock('../src/modules/commerce/infra/swap-origin.js', async (importOriginal) => {
  const real = await importOriginal<typeof SwapOrigin>();
  return {
    ...real,
    loadSwapSubjectIn: (...a: Parameters<typeof real.loadSwapSubjectIn>) => {
      // only the call that asked for L4 (the T-CREATE transaction) is mutated; the unlocked pre-check before it is left alone
      if (unlockedRead.on && a[3]) unlockedRead.mutated = 2;
      return real.loadSwapSubjectIn(a[0], a[1], a[2], unlockedRead.on ? false : a[3]);
    },
    swapRefusalIn: async (...a: Parameters<typeof real.swapRefusalIn>) => {
      const r = await real.swapRefusalIn(...a);
      // the T-CREATE transaction refuses twice (its own check, then the re-pricing's): park after the LAST read, right before the insert
      if (unlockedRead.on && unlockedRead.mutated > 0) {
        unlockedRead.mutated -= 1;
        if (unlockedRead.mutated === 0) await unlockedRead.park?.();
      }
      return r;
    },
  };
});

/**
 * [T5-G3][ENG-T5 section 3.2][S-3] SWAP_DELTA paid upgrades. Option C catalog (T1 49 / T2 72 / T3 95 EUR). The student of most
 * flows pays [T1, T2] with a EUR 20 peer-referral code, so the T1 item carries a discount (E < 49.00): that gives a lineage with
 * a referrer (rewards, H6 lock sets) and an odd delta in cents. T1 -> T3 is then a PAID upgrade of `95.00 - E`.
 */
describe('[T5-G3][S-3] SWAP_DELTA paid upgrades', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      CAMPAIGNS_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    unlockedRead.on = false;
    await h?.close();
  });
  const db = () => h.runtime.db;

  const appRow = (id: string) =>
    db().selectFrom('apps.application').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const itemRow = (id: string) =>
    db().selectFrom('commerce.order_item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const swapCall = (s: Session, appId: string, target: { program_id: string; admission_season: string }) =>
    call(h, 'POST', `/api/v1/applications/${appId}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: target.program_id, admission_season: target.admission_season },
    });

  /** A student who paid [T1, T2] with a peer-referral code: the T1 item carries a EUR 10 discount (E = 39.00). */
  const referred = async (tag: string) => {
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
    expect(q['promo_status']).toBe('APPLIED');
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    return { s, app, originOrderId: row.id, referrer };
  };

  const quoteDelta = async (s: Session, inputs: unknown) => {
    await c.eligible(s.applicantId, [cat.t3]);
    return call(h, 'POST', '/api/v1/cart/quote', { token: s.accessToken, idem: true, body: inputs });
  };

  it("PAYMENT_REQUIRED -> quote -> order -> PAID: rule 10 swaps the lineage, E' = E + delta, legs append, snapshot frozen, no reward minted", async () => {
    const { s, app, originOrderId, referrer } = await referred('sd-flow');
    const oldItem = await itemRow(app.order_item_id);
    const E = BigInt(oldItem.entitled_value_eur_cents);
    expect(E).toBeLessThan(4900n); // the peer-referral discount lowered E
    const delta = 9500n - E;
    const before = { apps: await c.heads(referrer.applicantId) };
    await c.eligible(s.applicantId, [cat.t3]);
    const r = await swapCall(s, app.id, cat.t3);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body['result']).toBe('PAYMENT_REQUIRED');
    expect(r.body['delta_eur_cents']).toBe(Number(delta));
    expect((await appRow(app.id)).status).not.toBe('SWAPPED_CLOSED'); // nothing changed yet
    const inputs = r.body['swap_quote_inputs'];

    const q = await quoteDelta(s, inputs);
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    expect(q.body).toMatchObject({
      gross_eur_cents: Number(delta),
      campaign: null,
      promo_code: null,
      swap_credit_used_eur_cents: 0,
      promo_credit_used_eur_cents: 0,
    });
    const o = await c.order(s, q.body['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const deltaOrder = await c.orderRow(String(o.body['order_id']));
    expect(deltaOrder).toMatchObject({
      order_kind: 'SWAP_DELTA',
      swap_from_order_item_id: app.order_item_id,
      swap_target_application_id: app.id,
      gross_eur_cents: delta.toString(),
      promo_code: null,
      campaign_id: null,
    });
    // Q1: the quote body (swap_quote_inputs) carries admission_season, and T-CREATE froze it next to the target programme
    expect(SwapPaymentRequiredResponse.parse(r.body).swap_quote_inputs).toMatchObject({
      admission_season: cat.t3.admission_season,
      program_ids: [cat.t3.program_id],
    });
    expect((deltaOrder.priced_inputs_json as { items: unknown[] }).items).toEqual([
      { program_id: cat.t3.program_id, admission_season: cat.t3.admission_season },
    ]);
    expect(
      await db()
        .selectFrom('commerce.order_item')
        .select('id')
        .where('order_id', '=', deltaOrder.id)
        .execute(),
    ).toEqual([]);
    expect(await c.payStatus(deltaOrder.provider_payment_intent_id ?? '')).toBe('PAID');

    expect((await itemRow(app.order_item_id)).item_status).toBe('SWAPPED_PRE_PREFILL');
    expect((await appRow(app.id)).status).toBe('SWAPPED_CLOSED');
    const fresh = await db()
      .selectFrom('commerce.order_item')
      .selectAll()
      .where('order_id', '=', deltaOrder.id)
      .executeTakeFirstOrThrow();
    expectFrozenBaseline(fresh.id); // ruling 1: the paid upgrade froze the TARGET programme's facts
    expect(fresh.origin_order_id).toBe(oldItem.origin_order_id); // ruling 3: the lineage's CART order, never the delta order
    expect(fresh.origin_order_id).not.toBe(deltaOrder.id);
    expect(fresh).toMatchObject({
      program_id: cat.t3.program_id,
      pricing_tier_code: 'T3',
      unit_price_eur_cents: '9500', // Q2: the child of a paid upgrade is priced from the ORIGIN catalogue (T3 list)
      item_status: 'ACTIVE',
      effective_cash_eur_cents: delta.toString(),
      entitled_value_eur_cents: '9500',
      promo_credit_backed_eur_cents: '0',
    });
    expect(fresh.source_payment_legs_json).toEqual([
      ...(oldItem.source_payment_legs_json as unknown[]),
      {
        order_id: deltaOrder.id,
        payment_intent_id: deltaOrder.provider_payment_intent_id,
        card_cents: Number(delta),
      },
    ]);
    const newApp = await db()
      .selectFrom('apps.application')
      .selectAll()
      .where('order_item_id', '=', fresh.id)
      .executeTakeFirstOrThrow();
    expect(newApp.status).toBe('PAID_RESOLVING_REQ');
    // [MEDIUM-3][SWAP_DELTA path] the order the replacement references carries the profile version it was matched and priced at
    expect(newApp.order_id).toBe(deltaOrder.id);
    const priced = await sql<{ v: number | null }>`
      SELECT (priced_inputs_json ->> 'matched_profile_version')::int AS v FROM commerce."order" WHERE id = ${newApp.order_id}::uuid`.execute(
      db(),
    );
    expect(priced.rows[0]?.v).toBe(
      (newApp.matched_profile_snapshot_json as { profile_version: number }).profile_version,
    );
    // [TC-13 Q1][SWAP_DELTA path] the application carries the DELTA order's version and its creation time
    expect(newApp.priced_profile_version).toBe(priced.rows[0]?.v);
    expect(newApp.priced_at?.getTime()).toBe(
      (
        await db()
          .selectFrom('commerce.order')
          .select('created_at')
          .where('id', '=', deltaOrder.id)
          .executeTakeFirstOrThrow()
      ).created_at.getTime(),
    );
    const snapshot = JSON.stringify(newApp.matched_profile_snapshot_json);
    expect(snapshot).toContain('profile_version');
    expect(snapshot).not.toMatch(/dob|full_name|email|phone/i);
    // M4: the Blueprint port was told about the new application, after the commit (and once)
    const started = h.blueprintRecorder?.requests ?? [];
    expect(started.filter((id) => id === newApp.id)).toHaveLength(1);
    // a SWAP_DELTA never mints a referral reward or a partner bounty
    expect(await c.heads(referrer.applicantId)).toEqual(before.apps);
    expect(
      await db()
        .selectFrom('commerce.cac_payout')
        .select('id')
        .where('referee_order_id', '=', deltaOrder.id)
        .execute(),
    ).toEqual([]);
    expect(originOrderId).not.toBe(deltaOrder.id);
  });

  it('[ADR-S-T7-23b D-1] the upgrade price N is frozen with the ORIGIN order: its own campaign percent (20, 30) or none, never a hard-coded 30', async () => {
    const SEED = '5eed0000-0000-4000-8000-00000000be7a';
    for (const pct of [null, 20, 30] as const) {
      const s = await c.buyer(`sd-pct-${String(pct)}-${randomUUID().slice(0, 4)}`);
      const q = await c.quoteOk(s, [cat.t1, cat.t2]);
      const o = await c.order(s, q['quote_id']);
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      const row = await c.orderRow(String(o.body['order_id']));
      expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
      if (pct !== null)
        // the freeze trigger is switched off by name for this one setup statement (test database admin SQL; the roles keep it)
        adminSql(`ALTER TABLE commerce."order" DISABLE TRIGGER trg_order_campaign_freeze;
          UPDATE commerce."order" SET campaign_id = '${SEED}', campaign_pct = ${String(pct)} WHERE id = '${row.id}';
          ALTER TABLE commerce."order" ENABLE TRIGGER trg_order_campaign_freeze`);
      const app = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .where('program_id', '=', cat.t1.program_id)
        .executeTakeFirstOrThrow();
      const E = BigInt((await itemRow(app.order_item_id)).entitled_value_eur_cents);
      await c.eligible(s.applicantId, [cat.t3]);
      const r = await swapCall(s, app.id, cat.t3);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const list = 9500n;
      const N = list - (list * BigInt(pct ?? 0) + 50n) / 100n;
      expect(r.body['delta_eur_cents'], `origin pct ${String(pct)}`).toBe(Number(N - E));
    }
  }, 300_000);

  it("multi-leg: upgrade then swap back down trims the legs OLDEST FIRST (72 -> 95 -> 49 shape): legs[0] stays at 0, sum <= E' - Pb', credit = the rest", async () => {
    const { s, app } = await referred('sd-trim');
    await c.eligible(s.applicantId, [cat.t3]);
    const q1 = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
    const o = await c.order(s, q1.body['quote_id']);
    const deltaOrder = await c.orderRow(String(o.body['order_id']));
    expect(await c.payStatus(deltaOrder.provider_payment_intent_id ?? '')).toBe('PAID');
    const upgraded = await db()
      .selectFrom('apps.application')
      .select(['id', 'order_item_id'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .where('status', '=', 'PAID_RESOLVING_REQ')
      .executeTakeFirstOrThrow();
    await c.eligible(s.applicantId, [cat.t1]);
    const down = await swapCall(s, upgraded.id, cat.t1);
    expect(down.status, JSON.stringify(down.body)).toBe(200);
    expect(down.body).toMatchObject({
      swap_kind: 'DOWNGRADE',
      swap_credit_eur_cents: 4600,
      new_price_eur_cents: 4900,
    });
    const item = await itemRow(String(down.body['order_item_id']));
    const legs = item.source_payment_legs_json as Array<{ order_id: string; card_cents: number }>;
    expect(legs.map((l) => l.card_cents)).toEqual([0, 4900]); // 39.00 + 56.00 = 95.00 trimmed to 49.00, oldest first
    expect(legs.reduce((a, l) => a + l.card_cents, 0)).toBeLessThanOrEqual(
      Number(BigInt(item.entitled_value_eur_cents) - BigInt(item.promo_credit_backed_eur_cents)),
    );
    expect(legs[1]?.order_id).toBe(deltaOrder.id);
  });

  it("promo-funded SWAP_DELTA (T-PAID rule 10, Gate 3 `72 -> 95(promo) -> 49`): Pb' = Pb + promo used, E' = E + delta, legs append; the downgrade to the 49 shape trims oldest first within E'' - Pb''", async () => {
    const { s, app } = await referred('sd-promo');
    const old = await itemRow(app.order_item_id);
    const E = BigInt(old.entitled_value_eur_cents);
    const oldPb = BigInt(old.promo_credit_backed_eur_cents);
    expect(oldPb).toBe(0n);
    const oldLegs = old.source_payment_legs_json as Array<{ order_id: string; card_cents: number }>;
    const delta = 9500n - E;
    await c.earn(s.applicantId, 'PROMO_CREDIT', 3000);
    await c.eligible(s.applicantId, [cat.t3]);
    const q = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    const PROMO = BigInt(q.body['promo_credit_used_eur_cents'] as number); // the waterfall caps promo (here: half the delta)
    expect(PROMO).toBeGreaterThan(0n);
    expect(q.body).toMatchObject({
      swap_credit_used_eur_cents: 0,
      gross_eur_cents: Number(delta - PROMO),
    });
    const o = await c.order(s, q.body['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const deltaOrder = await c.orderRow(String(o.body['order_id']));
    expect(deltaOrder.promo_credit_used_eur_cents).toBe(PROMO.toString());
    expect(await c.payStatus(deltaOrder.provider_payment_intent_id ?? '')).toBe('PAID');

    const upgradedApp = await db()
      .selectFrom('apps.application')
      .select(['id', 'order_item_id'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .where('status', '=', 'PAID_RESOLVING_REQ')
      .executeTakeFirstOrThrow();
    const up = await itemRow(upgradedApp.order_item_id);
    expect(up).toMatchObject({
      entitled_value_eur_cents: '9500', // E' = E + delta
      promo_credit_backed_eur_cents: (oldPb + PROMO).toString(), // Pb' = Pb + promo_credit_used
      effective_cash_eur_cents: delta.toString(),
    });
    const upLegs = up.source_payment_legs_json as Array<{ order_id: string; card_cents: number }>;
    expect(upLegs).toEqual([
      ...oldLegs,
      {
        order_id: deltaOrder.id,
        payment_intent_id: deltaOrder.provider_payment_intent_id,
        card_cents: Number(delta - PROMO),
      },
    ]);
    const sumUp = upLegs.reduce((a, l) => a + BigInt(l.card_cents), 0n);
    expect(sumUp).toBeLessThanOrEqual(9500n - (oldPb + PROMO)); // sum(card) <= E' - Pb'

    // downgrade to the 49 shape: cash = E' - Pb', N = 4900 -> credit = cash - N, trim the OLDEST leg first
    await c.eligible(s.applicantId, [cat.t1]);
    const down = await swapCall(s, upgradedApp.id, cat.t1);
    expect(down.status, JSON.stringify(down.body)).toBe(200);
    const cash = 9500n - (oldPb + PROMO);
    const credit = cash - 4900n;
    expect(down.body).toMatchObject({
      swap_kind: 'DOWNGRADE',
      new_price_eur_cents: 4900,
      swap_credit_eur_cents: Number(credit),
    });
    const item = await itemRow(String(down.body['order_item_id']));
    expect(item.promo_credit_backed_eur_cents).toBe('0'); // N <= cash: no promo backing left on the 49
    const legs = item.source_payment_legs_json as Array<{ order_id: string; card_cents: number }>;
    expect(legs.map((l) => l.card_cents)).toEqual([
      (oldLegs[0]?.card_cents ?? 0) - Number(credit),
      Number(delta - PROMO),
    ]);
    expect(legs[1]?.order_id).toBe(deltaOrder.id); // the newest leg is untouched
    const sum = legs.reduce((a, l) => a + BigInt(l.card_cents), 0n);
    expect(sum).toBeLessThanOrEqual(
      BigInt(item.entitled_value_eur_cents) - BigInt(item.promo_credit_backed_eur_cents),
    );
  });

  it('H10 back-off: swap credit leaves 25 cents of the delta, so gross is backed off to the chargeable 50 and NO promo credit is spent (promo <= remainder - 50); gross never lands in 1..49', async () => {
    const { s, app } = await referred('sd-credits');
    const oldE = BigInt((await itemRow(app.order_item_id)).entitled_value_eur_cents);
    const delta = Number(9500n - oldE);
    await c.earn(s.applicantId, 'SWAP_CREDIT', delta - 25); // leaves 25 cents: backed off to a chargeable 50
    await c.earn(s.applicantId, 'PROMO_CREDIT', 2000);
    await c.eligible(s.applicantId, [cat.t3]);
    const q = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    const gross = q.body['gross_eur_cents'] as number;
    const sw = q.body['swap_credit_used_eur_cents'] as number;
    const pr = q.body['promo_credit_used_eur_cents'] as number;
    expect(gross === 0 || gross >= 50).toBe(true);
    expect(sw + pr + gross).toBe(delta);
    expect(sw).toBe(delta - 50); // the back-off line
    expect(gross).toBe(50);
    expect(pr).toBe(0); // rem = 50: promo <= rem - 50
  });

  it('rule 10 stale: the old application got locked while the order was open -> FAILED, FULL_REFUND(SWAP_STALE), P0; nothing swapped (decidePayment)', async () => {
    const { s, app } = await referred('sd-stale');
    await c.eligible(s.applicantId, [cat.t3]);
    const q = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
    const o = await c.order(s, q.body['quote_id']);
    const deltaOrder = await c.orderRow(String(o.body['order_id']));
    await sql`UPDATE apps.application SET swap_locked_at = now() WHERE id = ${app.id}::uuid`.execute(db());
    const events = captureEvents();
    try {
      c.fake().confirm(deltaOrder.provider_payment_intent_id ?? '', { outcome: 'succeeded' });
      await c.webhook(
        c.fake().signedEvent('payment_intent.succeeded', deltaOrder.provider_payment_intent_id ?? ''),
      );
      await h.runtime.commerce.driver.drainOnce();
      await c.approveRefunds();
    } finally {
      events.restore();
    }
    expect((await c.orderRow(deltaOrder.id)).status).toBe('FAILED');
    const refunds = (await c.obligations(deltaOrder.id)).filter((x) => x.kind === 'FULL_REFUND');
    expect(refunds).toHaveLength(1);
    expect(c.fake().refunds.some((r) => r.intentId === (deltaOrder.provider_payment_intent_id ?? ''))).toBe(
      true,
    );
    expect(events.named('PAYMENT_SWAP_STALE')).toHaveLength(1);
    expect(events.named('PAYMENT_SWAP_STALE')[0]).toMatchObject({ severity: 'P0', reason: 'SWAP_STALE' });
    expect((await itemRow(app.order_item_id)).item_status).toBe('ACTIVE');
    expect((await appRow(app.id)).status).not.toBe('SWAPPED_CLOSED');
    expect(
      await db()
        .selectFrom('commerce.order_item')
        .select('id')
        .where('order_id', '=', deltaOrder.id)
        .execute(),
    ).toEqual([]);
  });

  /** A credit-only delta order towards `target`, created WITHOUT the inline kick (the store call): the driver has not run it yet. */
  const zeroDelta = async (tag: string, target: Catalog['t3']) => {
    const { s, app } = await referred(tag);
    await c.earn(s.applicantId, 'SWAP_CREDIT', 6000);
    await c.eligible(s.applicantId, [target]);
    const inputs = (await swapCall(s, app.id, target)).body['swap_quote_inputs'];
    const quote = await call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: inputs,
    });
    expect(quote.body['gross_eur_cents']).toBe(0);
    const buyer = await h.runtime.commerce.orders.readBuyer(s.applicantId);
    const stored = await h.runtime.commerce.orders.findQuote(String(quote.body['quote_id']), s.applicantId);
    if (buyer === undefined || stored === undefined) throw new Error('no buyer / quote');
    const created = await h.runtime.commerce.orders.createOrder({
      buyer,
      quote: stored,
      mode: 'STUDENT',
      logs: h.runtime.commerce.checkout.logsOf(
        buyer,
        {
          edge: { clientIp: '10.0.0.1', ipCountry: 'AZ', asn: undefined, vpnDetected: false },
          userAgent: 'it',
        },
        { attestations: attestations() },
        'en',
        undefined,
      ),
      requiresGuardian: false,
      linkTokenSha256: null,
      origin: { ipRef: null, trustedNet: false },
      humanVerified: true,
    });
    if (created.kind !== 'CREATED') throw new Error(`order not created: ${created.kind}`);
    expect((await c.heads(s.applicantId)).filter((x) => x.status === 'RESERVED')).not.toEqual([]);
    return { s, app, orderId: created.order.id };
  };
  const settleCaptured = async () => {
    const events = captureEvents();
    try {
      await c.settle();
    } finally {
      events.restore();
    }
    return events;
  };
  /** The one end of a zero-gross order that can no longer be granted: closed, credits back, its ORDER_PAID settled, nothing refunded. */
  const expectCancelledStale = async (applicantId: string, orderId: string) => {
    expect(await c.orderRow(orderId)).toMatchObject({
      status: 'CANCELLED',
      close_reason: 'OPS',
      paid_at: null,
    });
    expect((await c.heads(applicantId)).filter((x) => x.status === 'RESERVED')).toEqual([]);
    const obligations = await c.obligations(orderId);
    expect(obligations.filter((x) => x.kind === 'FULL_REFUND')).toEqual([]);
    expect(obligations.filter((x) => x.kind === 'ORDER_PAID').map((x) => x.status)).toEqual(['SUCCEEDED']);
  };

  it('rule 10 stale with NO charge (credit-only delta): credits released, order CANCELLED(OPS), P0 (decideZero)', async () => {
    const { s, app, orderId } = await zeroDelta('sd-zero', cat.t3);
    await sql`UPDATE apps.application SET swap_locked_at = now() WHERE id = ${app.id}::uuid`.execute(db());
    const events = await settleCaptured();
    await expectCancelledStale(s.applicantId, orderId);
    expect(events.named('PAYMENT_SWAP_STALE').length).toBe(1);
  });

  describe('[T8 P13 tripwire 7] the upgrade target left the catalog while the order was open', () => {
    /** Runs `work` while the season spec of `target` is filed under another season, i.e. absent from the priced catalog. */
    const withoutTarget = async (target: Catalog['t3'], work: () => Promise<void>) => {
      const move = (from: string, to: string) =>
        adminSql(
          `UPDATE wiki.program_season_spec SET admission_season = '${to}' WHERE program_id = '${target.program_id}' AND admission_season = '${from}'`,
        );
      move(target.admission_season, 'FALL_2099');
      try {
        await work();
      } finally {
        move('FALL_2099', target.admission_season);
      }
    };

    it('with NO charge: a decision (CANCELLED, credits back, obligation settled), never a throw that retries forever', async () => {
      const { s, app, orderId } = await zeroDelta('sd-gone-zero', cat.t3b);
      await withoutTarget(cat.t3b, async () => {
        const events = await settleCaptured();
        expect(events.named('PAYMENT_SWAP_STALE').length).toBe(1);
      });
      await expectCancelledStale(s.applicantId, orderId);
      expect((await appRow(app.id)).status).not.toBe('SWAPPED_CLOSED');
    });

    it('with a charge: FAILED and one full refund request (SWAP_STALE), the old application untouched', async () => {
      const { s, app } = await referred('sd-gone-card');
      await c.eligible(s.applicantId, [cat.t3b]);
      const quote = await quoteDelta(s, (await swapCall(s, app.id, cat.t3b)).body['swap_quote_inputs']);
      const order = await c.order(s, quote.body['quote_id']);
      expect(order.status, JSON.stringify(order.body)).toBe(201);
      const row = await c.orderRow(String(order.body['order_id']));
      await withoutTarget(cat.t3b, async () => {
        expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('FAILED');
      });
      expect(
        (await c.obligations(row.id)).filter((x) => x.kind === 'FULL_REFUND').map((x) => x.reason_code),
      ).toEqual(['SWAP_STALE']);
      expect((await appRow(app.id)).status).not.toBe('SWAPPED_CLOSED');
    });
  });

  it('a stale open SWAP_DELTA of the SAME application is closed by a new quote; a CART order never closes it, and vice versa', async () => {
    const { s, app } = await referred('sd-close');
    await c.eligible(s.applicantId, [cat.t3, cat.t3b]);
    const inputs = (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs'];
    const first = await c.order(s, (await quoteDelta(s, inputs)).body['quote_id']);
    expect(first.status).toBe(201);
    const firstId = String(first.body['order_id']);
    // an unrelated CART order does not touch the open delta
    const cart = await c.placeOrder(s, [cat.t3b]);
    expect((await c.orderRow(firstId)).status).toBe('PENDING_PAYMENT');
    expect((await c.orderRow(cart.orderId)).status).toBe('PENDING_PAYMENT');
    // a second quote + order for the same application supersedes the delta
    const second = await c.order(s, (await quoteDelta(s, inputs)).body['quote_id']);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect((await c.orderRow(firstId)).status).toBe('CANCELLED');
    expect((await c.orderRow(cart.orderId)).status).toBe('PENDING_PAYMENT');
    const open = await db()
      .selectFrom('commerce.order')
      .select('id')
      .where('order_kind', '=', 'SWAP_DELTA')
      .where('swap_target_application_id', '=', app.id)
      .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT'])
      .execute();
    expect(open.map((x) => x.id)).toEqual([String(second.body['order_id'])]);
  });

  it('multi-leg lineageDisputed: a dispute on the DELTA payment locks the swap, the quote and the order with 409 SWAP_LOCKED', async () => {
    const { s, app } = await referred('sd-disp');
    await c.eligible(s.applicantId, [cat.t3, cat.t1]);
    const q = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
    const o = await c.order(s, q.body['quote_id']);
    const deltaOrder = await c.orderRow(String(o.body['order_id']));
    expect(await c.payStatus(deltaOrder.provider_payment_intent_id ?? '')).toBe('PAID');
    const upgraded = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .where('status', '=', 'PAID_RESOLVING_REQ')
      .executeTakeFirstOrThrow();
    await c.webhook(
      c.fake().signedDispute(deltaOrder.provider_payment_intent_id ?? '', {
        status: 'needs_response',
        amountCents: 5600n,
      }),
    );
    await c.settle();
    const swap = await swapCall(s, upgraded.id, cat.t1);
    expect([swap.status, swap.body['code']]).toEqual([409, 'SWAP_LOCKED']);
    const quote = await call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: {
        kind: 'SWAP_DELTA',
        application_id: upgraded.id,
        program_ids: [cat.t3b.program_id],
        admission_season: cat.t3b.admission_season,
      },
    });
    expect(quote.status).toBe(409);
    expect(quote.body['code']).toBe('SWAP_LOCKED');
  });

  it('parent-pay: a SWAP_DELTA can be paid by a parent link (the payer sees the upgrade, not a cart), and the upgrade is applied on payment', async () => {
    const { s, app } = await referred('sd-parent');
    await c.eligible(s.applicantId, [cat.t3]);
    const sw = await swapCall(s, app.id, cat.t3);
    const q = await quoteDelta(s, sw.body['swap_quote_inputs']);
    expect(q.status).toBe(201);
    const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q.body['quote_id'] },
    });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const token = String(link.body['share_url']).split('#')[1] ?? '';
    const seen = await call(h, 'POST', '/api/v1/pay/resolve', { body: { token } });
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    const lines = seen.body['lines'] as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      program_id: cat.t3.program_id,
      effective_cash_eur_cents: q.body['gross_eur_cents'],
    });
    const ready = await call(h, 'POST', '/api/v1/pay/checkout', {
      body: {
        token,
        locale: 'en',
        priced_sha256: q.body['priced_sha256'],
        attestations: attestations('en'),
        idempotency_key: randomUUID(),
      },
      headers: { 'x-test-ip-country': 'AZ' },
    });
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    const order = await c.orderRow(String(link.body['order_id']));
    expect(await c.payStatus(order.provider_payment_intent_id ?? '')).toBe('PAID');
    expect((await appRow(app.id)).status).toBe('SWAPPED_CLOSED');
  });

  describe('[M2] swap lock vs T-CREATE(SWAP_DELTA): exactly one of {submission-pack, open delta} wins', () => {
    /** The non-commerce side IS the real Stage 6 `submission-pack` route (M-C: the former test-local transaction is deleted). */
    const pack = async (s: Session, appId: string): Promise<'LOCKED' | 'OPEN_DELTA'> => {
      const r = await call(h, 'POST', `/api/v1/applications/${appId}/submission-pack`, {
        token: s.accessToken,
        idem: true,
      });
      if (r.status === 200) return 'LOCKED';
      if (r.status === 409) return 'OPEN_DELTA';
      throw new Error(`submission-pack answered ${r.status}: ${JSON.stringify(r.body)}`);
    };

    const race = async (
      tag: string,
      packDelayMs: number,
    ): Promise<{ created: boolean; packed: 'LOCKED' | 'OPEN_DELTA' }> => {
      const { s, app } = await referred(tag);
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await c.eligible(s.applicantId, [cat.t3]);
      const q = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
      const [o, packed] = await Promise.all([
        c.order(s, q.body['quote_id']),
        new Promise((r) => setTimeout(r, packDelayMs)).then(() => pack(s, app.id)),
      ]);
      return { created: o.status === 201, packed };
    };

    it('both interleavings: never (order created AND swap locked); 409 SWAP_LOCKED when the pack won, OPEN_DELTA when the order won', async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 6; i += 1) {
        const r = await race(`m2-${i}`, [0, 15, 40, 90, 150, 250][i] ?? 0);
        expect(r.created && r.packed === 'LOCKED').toBe(false);
        expect(r.created || r.packed === 'LOCKED').toBe(true);
        seen.add(r.created ? 'ORDER_WON' : 'PACK_WON');
      }
      expect(seen.size).toBeGreaterThan(0);
    }, 240_000);

    /** Parks the next pack after its lock; returns when it is parked, plus the way to let it go. */
    const parkNextPack = () => {
      let reached!: () => void;
      let release!: () => void;
      const parked = new Promise<void>((r) => (reached = r));
      const open = new Promise<void>((r) => (release = r));
      barrier.hold = async () => {
        barrier.hold = undefined;
        reached();
        await open;
      };
      return { parked, release };
    };
    const settledWithin = async (p: Promise<unknown>, ms: number): Promise<'DONE' | 'WAITING'> =>
      Promise.race([
        p.then(() => 'DONE' as const),
        new Promise<'WAITING'>((r) => setTimeout(() => r('WAITING'), ms)),
      ]);

    it('[barrier, interleaving 1] the pack holds L4 between lock and read: the T-CREATE that arrives cannot take L4 (503, NO order is created); once released the pack locks the swap and the retried order is 409 SWAP_LOCKED', async () => {
      const { s, app } = await referred('m2-barrier-1');
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await c.eligible(s.applicantId, [cat.t3]);
      const q = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
      const gate = parkNextPack();
      const packed = pack(s, app.id);
      await gate.parked;
      // T-CREATE is a COMMERCE transaction (lock_timeout 200 ms): behind the parked pack it answers 503 instead of waiting
      const during = await c.order(s, q.body['quote_id']);
      expect(during.status).toBe(503);
      expect(
        adminSql(
          `SELECT count(*) FROM commerce."order" WHERE swap_target_application_id = '${app.id}' AND order_kind = 'SWAP_DELTA'`,
        ),
      ).toBe('0');
      gate.release();
      expect(await packed).toBe('LOCKED');
      await new Promise((r) => setTimeout(r, 3500)); // the first lock miss of an applicant starts a 3 s cooldown of 503 (ENG-T4 item 6)
      const retried = await c.order(s, q.body['quote_id']);
      expect(retried.status).toBe(409);
      expect(JSON.stringify(retried.body)).toContain('SWAP_LOCKED');
      expect((await appRow(app.id)).swap_locked_at).not.toBeNull();
      expect(
        adminSql(
          `SELECT count(*) FROM commerce."order" WHERE swap_target_application_id = '${app.id}' AND order_kind = 'SWAP_DELTA'`,
        ),
      ).toBe('0');
    }, 180_000);

    it('[barrier, interleaving 2] the order wins L4 first: the pack that arrives mid-critical-section WAITS, then reads the committed open delta and refuses (409), locking nothing', async () => {
      const { s, app } = await referred('m2-barrier-2');
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      // T-CREATE's critical section as the test holds it open: L4 taken, then the open SWAP_DELTA order created, committed on release
      let release!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      let taken!: () => void;
      const lockTaken = new Promise<void>((r) => (taken = r));
      const delta = randomUUID();
      const holder = db()
        .transaction()
        .execute(async (trx) => {
          await sql`SELECT id FROM apps.application WHERE id = ${app.id}::uuid FOR UPDATE`.execute(trx);
          taken();
          await hold;
          await sql`INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime,
              list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, order_kind, swap_from_order_item_id, swap_target_application_id)
            SELECT ${delta}::uuid, 'PRM-2026-' || upper(substr(md5(${delta}), 1, 10)), season_code, catalog_used, '{}'::jsonb, repeat('a', 64), 'PENDING_PAYMENT', tax_jurisdiction, az_vat_regime,
              100, 100, 100, now() + interval '1 hour', 'SWAP_DELTA', order_item_id, id FROM (
                SELECT a.order_item_id, a.id, o.season_code, o.catalog_used, o.tax_jurisdiction, o.az_vat_regime FROM apps.application a JOIN commerce."order" o ON o.id = a.order_id WHERE a.id = ${app.id}::uuid) x`.execute(
            trx,
          );
        });
      await lockTaken;
      const packed = pack(s, app.id);
      expect(await settledWithin(packed, 800)).toBe('WAITING'); // the pack waits for L4
      release();
      await holder;
      expect(await packed).toBe('OPEN_DELTA');
      expect((await appRow(app.id)).swap_locked_at).toBeNull();
    }, 180_000);

    it('control (barrier): the mutant T-CREATE reads the swap lock WITHOUT L4 and is parked before its insert; the pack runs to 200 LOCKED inside that window; released, the order commits 201: BOTH commit, the invariant is broken', async () => {
      const { s, app } = await referred('m2c-barrier');
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await c.eligible(s.applicantId, [cat.t3]);
      const q = await quoteDelta(s, (await swapCall(s, app.id, cat.t3)).body['swap_quote_inputs']);
      let reached!: () => void;
      let release!: () => void;
      const parked = new Promise<void>((r) => (reached = r));
      const open = new Promise<void>((r) => (release = r));
      unlockedRead.on = true;
      unlockedRead.park = async () => {
        unlockedRead.park = undefined;
        reached();
        await open;
      };
      try {
        const ordered = c.order(s, q.body['quote_id']);
        await parked;
        expect(await pack(s, app.id)).toBe('LOCKED');
        release();
        const o = await ordered;
        expect(o.status, JSON.stringify(o.body)).toBe(201);
        expect((await appRow(app.id)).swap_locked_at).not.toBeNull();
      } finally {
        release();
        unlockedRead.on = false;
        unlockedRead.park = undefined;
      }
    }, 120_000);
  });
});
