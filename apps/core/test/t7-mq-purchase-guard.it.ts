import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CartQuoteResponse,
  CreateOrderResponse,
  ParentLinkResponse,
  PersistedMatchesResponse,
  ProblemDetails,
} from '@prometheus/contracts';
import { adminSql, withSuperuserSessions } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import {
  attestations,
  commerceIt,
  ensurePeerCode,
  seedCatalog,
  type Catalog,
} from './support/commerce-it.js';

/**
 * [T7-M-Q][R4c H-1][guardrails: money integrity, idempotent external side effects (CLAUDE.md), GR-LEG-005 evidence is written once per order] one programme and season is bought once: the quote, the order and the
 * parent link refuse a programme the applicant already has in a paid order or in another open order (409 PROGRAM_ALREADY_PURCHASED / PROGRAM_IN_OPEN_ORDER, with the ids), the database refuses it for two
 * concurrent writers, and GET /matches says which programmes are bought and never shows one as shortlisted after the payment.
 */
describe('[T7-M-Q][H-1] no double purchase', () => {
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
    await h?.close();
  });
  const db = () => h.runtime.db;
  const orderCount = async (applicantId: string): Promise<number> =>
    Number(
      (
        await db()
          .selectFrom('commerce.order')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('applicant_id', '=', applicantId)
          .executeTakeFirstOrThrow()
      ).n,
    );
  const holdRows = (applicantId: string): string[] =>
    adminSql(
      `SELECT coalesce(string_agg(h.program_id || '@' || o.status, ',' ORDER BY h.program_id), '') FROM commerce.order_hold h JOIN commerce."order" o ON o.id = h.order_id WHERE h.applicant_id = '${applicantId}'`,
    )
      .split(',')
      .filter((x) => x !== '');

  /** A buyer who paid [t1, t2]. */
  const paidBuyer = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, placed };
  };
  const parentLink = (s: Session, quoteId: unknown, extra: Record<string, unknown> = {}) =>
    call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: quoteId, ...extra },
    });

  it('POST /cart/quote refuses a programme the applicant already paid for (409 PROGRAM_ALREADY_PURCHASED, with the program ids); the same cart minus it, and another applicant, quote fine', async () => {
    const { s, placed } = await paidBuyer('mq-quote');
    const quotesBefore = adminSql(
      `SELECT count(*) FROM commerce.quote WHERE applicant_id = '${s.applicantId}'`,
    );
    const refused = await c.quote(s, [cat.t1, cat.t3]);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body['code']).toBe('PROGRAM_ALREADY_PURCHASED');
    expect(ProblemDetails.parse(refused.body)).toMatchObject({
      program_ids: [cat.t1.program_id],
      conflicts: [
        {
          program_id: cat.t1.program_id,
          admission_season: cat.t1.admission_season,
          state: 'PURCHASED',
          order_id: placed.orderId,
        },
      ],
    });
    expect(adminSql(`SELECT count(*) FROM commerce.quote WHERE applicant_id = '${s.applicantId}'`)).toBe(
      quotesBefore,
    );
    // controls: the refusal is about the programme, not the applicant or the route
    const other = await c.quote(s, [cat.t3, cat.t3b]);
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    CartQuoteResponse.parse(other.body);
    const stranger = await c.buyer('mq-quote-other');
    const q = await c.quote(stranger, [cat.t1, cat.t2]);
    expect(q.status, JSON.stringify(q.body)).toBe(201);
  });

  it('both programmes of a paid order are named when both are asked for again; a programme of ANOTHER season is a different programme', async () => {
    const { s } = await paidBuyer('mq-both');
    const r = await c.quote(s, [cat.t1, cat.t2]);
    expect(r.status).toBe(409);
    expect((r.body['program_ids'] as string[]).sort()).toEqual([cat.t1.program_id, cat.t2.program_id].sort());
    // the season is part of the key: the same programme for another season is not held (it is simply not in the catalog here)
    const otherSeason = await c.quote(s, [
      { program_id: cat.t1.program_id, admission_season: '2028-FALL' },
      cat.t3,
    ]);
    expect(otherSeason.body['code']).not.toBe('PROGRAM_ALREADY_PURCHASED');
  });

  it('POST /orders and POST /orders/parent-link refuse a quote taken BEFORE the payment, create nothing and close nothing; a quote of other programmes (control) still places an order', async () => {
    const s = await c.buyer('mq-stale');
    const stale = await c.quoteOk(s, [cat.t1, cat.t2]);
    const staleParent = await c.quoteOk(s, [cat.t1, cat.t2]);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const ordersBefore = await orderCount(s.applicantId);
    const appsBefore = adminSql(
      `SELECT count(*) FROM apps.application WHERE applicant_id = '${s.applicantId}'`,
    );

    const self = await c.order(s, stale['quote_id']);
    expect(self.status, JSON.stringify(self.body)).toBe(409);
    expect(self.body['code']).toBe('PROGRAM_ALREADY_PURCHASED');
    expect(self.body['program_ids']).toEqual(expect.arrayContaining([cat.t1.program_id, cat.t2.program_id]));
    const parent = await parentLink(s, staleParent['quote_id']);
    expect(parent.status, JSON.stringify(parent.body)).toBe(409);
    expect(parent.body['code']).toBe('PROGRAM_ALREADY_PURCHASED');

    expect(await orderCount(s.applicantId)).toBe(ordersBefore);
    expect(adminSql(`SELECT count(*) FROM apps.application WHERE applicant_id = '${s.applicantId}'`)).toBe(
      appsBefore,
    );
    expect(holdRows(s.applicantId)).toEqual(
      [`${cat.t1.program_id}@PAID`, `${cat.t2.program_id}@PAID`].sort(),
    );

    const ok = await c.quoteOk(s, [cat.t3, cat.t3b]);
    const control = await c.order(s, ok['quote_id']);
    expect(control.status, JSON.stringify(control.body)).toBe(201);
    CreateOrderResponse.parse(control.body);
  });

  it('[the reviewer scenario] the confirm answered "unconfirmed" but Stripe took the money: the next order for the same cart is refused, never charged twice (control: after a DECLINE the same flow places the replacement order)', async () => {
    const s = await c.buyer('mq-unconfirmed');
    const q1 = await c.quoteOk(s, [cat.t1, cat.t2]);
    const o1 = await c.order(s, q1['quote_id']);
    expect(o1.status, JSON.stringify(o1.body)).toBe(201);
    const first = await c.orderRow(String(o1.body['order_id']));
    // the payer's confirm call dropped AFTER Stripe charged: the intent succeeded at the vendor, our webhook has not arrived
    h.runtime.adapters.stripeFake.confirm(first.provider_payment_intent_id ?? '', { outcome: 'succeeded' });
    const q2 = await c.quoteOk(s, [cat.t1, cat.t2]);
    const o2 = await c.order(s, q2['quote_id']);
    expect(o2.status, JSON.stringify(o2.body)).toBe(409);
    // the old order cannot be closed while the vendor's charge is not settled here: a stable PAYMENT_IN_PROGRESS, never a second order
    expect(o2.body['code']).toBe('PAYMENT_IN_PROGRESS');
    await c.settle();
    expect((await c.orderRow(first.id)).status).toBe('PAID');
    expect(await orderCount(s.applicantId)).toBe(1);
    expect(adminSql(`SELECT count(*) FROM apps.application WHERE applicant_id = '${s.applicantId}'`)).toBe(
      '2',
    );
    // a third try after the settlement is the clean refusal
    const q3 = await c.quote(s, [cat.t1, cat.t2]);
    expect(q3.status).toBe(409);
    expect(q3.body['code']).toBe('PROGRAM_ALREADY_PURCHASED');

    // control: a DECLINED confirmation leaves the order unpaid; the same cart then replaces it (cart edit) and is placed
    const t = await c.buyer('mq-declined');
    const d1 = await c.order(t, (await c.quoteOk(t, [cat.t1, cat.t2]))['quote_id']);
    const declined = await c.orderRow(String(d1.body['order_id']));
    h.runtime.adapters.stripeFake.confirm(declined.provider_payment_intent_id ?? '', {
      outcome: 'declined',
      declineCode: 'insufficient_funds',
    });
    const d2 = await c.order(t, (await c.quoteOk(t, [cat.t1, cat.t2]))['quote_id']);
    expect(d2.status, JSON.stringify(d2.body)).toBe(201);
    expect(CreateOrderResponse.parse(d2.body).replaced_order_ids).toEqual([declined.id]);
    expect((await c.orderRow(declined.id)).status).toBe('CANCELLED');
    expect(holdRows(t.applicantId)).toEqual(
      [`${cat.t1.program_id}@PENDING_PAYMENT`, `${cat.t2.program_id}@PENDING_PAYMENT`].sort(),
    );
  });

  it('a cart that replaces the applicant\'s own open order is not "in another order"; a cancelled or expired order frees its programmes', async () => {
    const s = await c.buyer('mq-replace');
    const o1 = await c.order(s, (await c.quoteOk(s, [cat.t1, cat.t2]))['quote_id']);
    expect(o1.status).toBe(201);
    // the edited cart keeps t1 and swaps t2 for t3: quote and order both succeed, the first order is closed, its t2 is free
    const edited = await c.quote(s, [cat.t1, cat.t3]);
    expect(edited.status, JSON.stringify(edited.body)).toBe(201);
    const o2 = await c.order(s, edited.body['quote_id']);
    expect(o2.status, JSON.stringify(o2.body)).toBe(201);
    expect(holdRows(s.applicantId)).toEqual(
      [`${cat.t1.program_id}@PENDING_PAYMENT`, `${cat.t3.program_id}@PENDING_PAYMENT`].sort(),
    );
    const t2again = await c.quote(s, [cat.t2, cat.t3b]);
    expect(t2again.status, JSON.stringify(t2again.body)).toBe(201);
  });

  it('IN_OPEN_ORDER: a cart naming the programme an open paid-upgrade (SWAP_DELTA) order is buying is refused with that code; the upgrade quote itself is refused for a programme a cart holds', async () => {
    const referrer = await c.buyer('mq-sw-ref');
    const first = await c.placeOrder(referrer, [cat.t3, cat.t2]);
    expect(await c.payStatus(first.intentId)).toBe('PAID');
    const code = await ensurePeerCode(
      db(),
      referrer.applicantId,
      `REF${randomUUID().slice(0, 8).toUpperCase()}`,
    );
    const s = await c.buyer('mq-sw');
    const q = await c.quoteOk(s, [cat.t1, cat.t2], code);
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const base = await c.orderRow(String(o.body['order_id']));
    expect(await c.payStatus(base.provider_payment_intent_id ?? '')).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    await c.eligible(s.applicantId, [cat.t3]);
    const need = await call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3.program_id, admission_season: cat.t3.admission_season },
    });
    expect(need.body['result']).toBe('PAYMENT_REQUIRED');
    const dq = await call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: need.body['swap_quote_inputs'],
    });
    expect(dq.status, JSON.stringify(dq.body)).toBe(201);
    const delta = await c.order(s, dq.body['quote_id']);
    expect(delta.status, JSON.stringify(delta.body)).toBe(201);
    expect(holdRows(s.applicantId)).toContain(`${cat.t3.program_id}@PENDING_PAYMENT`);

    // an add-on cart that names the programme being upgraded to: refused as IN_OPEN_ORDER, naming the order
    const clash = await c.quote(s, [cat.t3, cat.t3b]);
    expect(clash.status, JSON.stringify(clash.body)).toBe(409);
    expect(clash.body['code']).toBe('PROGRAM_IN_OPEN_ORDER');
    expect(ProblemDetails.parse(clash.body)).toMatchObject({
      program_ids: [cat.t3.program_id],
      conflicts: [{ state: 'IN_OPEN_ORDER', order_id: String(delta.body['order_id']) }],
    });
    // control: the same applicant's cart without that programme quotes, and a second quote of the SAME upgrade replaces its own open order
    expect((await c.quote(s, [cat.t3b])).status).toBe(201);
    const again = await call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: need.body['swap_quote_inputs'],
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);

    // once the upgrade is paid its programme is PURCHASED and the swapped-away one is free again (the old item is released)
    const paidDelta = await c.orderRow(String(delta.body['order_id']));
    expect(await c.payStatus(paidDelta.provider_payment_intent_id ?? '')).toBe('PAID');
    expect(holdRows(s.applicantId)).toEqual(
      [`${cat.t2.program_id}@PAID`, `${cat.t3.program_id}@PAID`].sort(),
    );
    const bought = await c.quote(s, [cat.t3, cat.t3b]);
    expect(bought.body['code']).toBe('PROGRAM_ALREADY_PURCHASED');
    expect((await c.quote(s, [cat.t1, cat.t3b])).status).toBe(201);
  });

  it('the DATABASE refuses it: two concurrent sessions that hold the same programme for one applicant cannot both commit (the second waits for the first, then fails on uq_order_hold_applicant_program); another programme, another applicant and a released hold all insert', async () => {
    const s = await c.buyer('mq-db');
    const s2 = await c.buyer('mq-db-2');
    const seed = adminSql(
      `SELECT id FROM commerce.price_set WHERE catalog = 'OPTION_C_VAT_INCLUSIVE' AND source = 'SEED'`,
    );
    const orders = [randomUUID(), randomUUID(), randomUUID()];
    // one open cart order per applicant: the second order of the first applicant is a paid one (a hold outlives the payment)
    const insertOrder = (id: string, applicantId: string, status = 'PENDING_PAYMENT') =>
      `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at)
       VALUES ('${id}', 'PRM-2027-${id
         .replace(/-/g, '')
         .slice(0, 10)
         .toUpperCase()
         .replace(
           /[01IO]/g,
           'X',
         )}', '${applicantId}', 's', 'OPTION_C_VAT_INCLUSIVE', '${seed}', '{}', '${'a'.repeat(64)}', '${status}', 'AZ', 'POST_STS_INCLUSIVE', 100, 100, 100, now() + interval '1 hour')`;
    const hold = (orderId: string, applicantId: string, program: string) =>
      `INSERT INTO commerce.order_hold (order_id, applicant_id, program_id, admission_season) VALUES ('${orderId}', '${applicantId}', '${program}', '2027-FALL')`;
    adminSql(
      [
        insertOrder(orders[0] ?? '', s.applicantId),
        insertOrder(orders[1] ?? '', s.applicantId, 'PAID'),
        insertOrder(orders[2] ?? '', s2.applicantId),
      ].join('; '),
    );
    try {
      await withSuperuserSessions(2, async ([a, b]) => {
        if (a === undefined || b === undefined) throw new Error('two sessions expected');
        await a.query('BEGIN');
        await a.query(hold(orders[0] ?? '', s.applicantId, 'prog-x'));
        // control 1: a different programme of the same applicant is no conflict, even while the first is uncommitted
        await b.query(hold(orders[1] ?? '', s.applicantId, 'prog-y'));
        // the conflicting insert: B waits on A's uncommitted unique entry
        const clash = b.query(hold(orders[1] ?? '', s.applicantId, 'prog-x'));
        const settled = clash.then(
          () => 'COMMITTED',
          (e: unknown) => e as { code?: string; constraint?: string },
        );
        for (let i = 0; i < 100; i += 1) {
          const waiting = await a.query<{ n: string }>(
            `SELECT count(*) AS n FROM pg_stat_activity WHERE pid = ${String(b.pid)} AND wait_event_type = 'Lock'`,
          );
          if (waiting[0]?.n === '1') break;
          await new Promise((r) => setTimeout(r, 25));
        }
        await a.query('COMMIT');
        const outcome = await settled;
        expect(outcome).toMatchObject({ code: '23505', constraint: 'uq_order_hold_applicant_program' });
        // control 2: another APPLICANT may hold the same programme
        await b.query(hold(orders[2] ?? '', s2.applicantId, 'prog-x'));
      });
      // control 3: closing the holder releases the programme (the trigger), and the same applicant can hold it again
      expect(
        adminSql(
          `SELECT count(*) FROM commerce.order_hold WHERE applicant_id = '${s.applicantId}' AND program_id = 'prog-x'`,
        ),
      ).toBe('1');
      adminSql(
        `UPDATE commerce."order" SET status = 'CANCELLED', close_reason = 'OPS', closed_at = now() WHERE id = '${orders[0]}'`,
      );
      expect(
        adminSql(
          `SELECT count(*) FROM commerce.order_hold WHERE applicant_id = '${s.applicantId}' AND program_id = 'prog-x'`,
        ),
      ).toBe('0');
      adminSql(hold(orders[1] ?? '', s.applicantId, 'prog-x'));
    } finally {
      adminSql(`DELETE FROM commerce."order" WHERE id IN ('${orders.join("','")}')`);
    }
  });

  it('a hold is released with its item: a refunded item, a swapped-away item and an ineligibility credit free the programme; a disputed or partly refunded order keeps it', async () => {
    const s = await c.buyer('mq-release');
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    expect(holdRows(s.applicantId)).toHaveLength(2);
    const items = await db()
      .selectFrom('commerce.order_item')
      .select(['id', 'program_id'])
      .where('order_id', '=', placed.orderId)
      .execute();
    const t1Item = items.find((i) => i.program_id === cat.t1.program_id)?.id ?? '';
    adminSql(`UPDATE commerce.order_item SET item_status = 'REFUND_PENDING' WHERE id = '${t1Item}'`);
    expect(holdRows(s.applicantId)).toHaveLength(2); // a refund in flight still holds
    adminSql(`UPDATE commerce.order_item SET item_status = 'CREDITED_INELIGIBLE' WHERE id = '${t1Item}'`);
    expect(holdRows(s.applicantId)).toEqual([`${cat.t2.program_id}@PAID`]);
    adminSql(`UPDATE commerce."order" SET status = 'DISPUTED' WHERE id = '${placed.orderId}'`);
    expect(holdRows(s.applicantId)).toEqual([`${cat.t2.program_id}@DISPUTED`]);
    adminSql(`UPDATE commerce."order" SET status = 'REFUNDED' WHERE id = '${placed.orderId}'`);
    expect(holdRows(s.applicantId)).toEqual([]);
  });
});

describe('[T7-M-Q][H-1] GET /matches: purchase_state, cart_eligible, shortlist cleared on payment', () => {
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
    await h?.close();
  });
  const list = async (s: Session) => {
    const r = await call(h, 'GET', '/api/v1/matches', { token: s.accessToken });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return PersistedMatchesResponse.parse(r.body).matches;
  };
  const shortlist = (s: Session, matchId: string, on: boolean) =>
    call(h, 'POST', `/api/v1/matches/${matchId}/shortlist`, {
      token: s.accessToken,
      idem: true,
      body: { on },
    });
  const stateOf = (matches: Awaited<ReturnType<typeof list>>, programId: string) => {
    const m = matches.find((x) => x.program_id === programId);
    if (m === undefined) throw new Error(`no match for ${programId}`);
    return m;
  };

  it("NONE -> IN_OPEN_ORDER -> PURCHASED per programme, with the order id; purchased programmes are not cart-eligible; the payment clears is_shortlisted (all of the order's programmes, nothing else) and a later shortlist-on is refused", async () => {
    const s = await c.buyer('mq-matches');
    await c.eligible(s.applicantId, [cat.t1, cat.t2, cat.t3]);
    let ms = await list(s);
    for (const p of [cat.t1, cat.t2, cat.t3]) {
      expect(stateOf(ms, p.program_id)).toMatchObject({
        purchase_state: 'NONE',
        purchase_order_id: null,
        cart_eligible: true,
      });
    }
    for (const p of [cat.t1, cat.t2, cat.t3])
      expect((await shortlist(s, stateOf(ms, p.program_id).match_id, true)).status).toBe(200);
    ms = await list(s);
    expect(ms.filter((m) => m.is_shortlisted)).toHaveLength(3);

    const q = await c.quoteOk(s, [cat.t1, cat.t2]);
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const orderId = String(o.body['order_id']);
    ms = await list(s);
    expect(stateOf(ms, cat.t1.program_id)).toMatchObject({
      purchase_state: 'IN_OPEN_ORDER',
      purchase_order_id: orderId,
      cart_eligible: true,
      is_shortlisted: true,
    });
    expect(stateOf(ms, cat.t3.program_id)).toMatchObject({ purchase_state: 'NONE', purchase_order_id: null });

    const row = await c.orderRow(orderId);
    expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
    ms = await list(s);
    for (const p of [cat.t1, cat.t2]) {
      expect(stateOf(ms, p.program_id)).toMatchObject({
        purchase_state: 'PURCHASED',
        purchase_order_id: orderId,
        cart_eligible: false,
        is_shortlisted: false,
      });
    }
    // only what was paid is cleared: the third programme the student shortlisted stays shortlisted
    expect(stateOf(ms, cat.t3.program_id)).toMatchObject({
      purchase_state: 'NONE',
      is_shortlisted: true,
      cart_eligible: true,
    });
    expect(ms.filter((m) => m.is_shortlisted).map((m) => m.program_id)).toEqual([cat.t3.program_id]);
    // and the list the cart is built from (shortlisted_only) no longer offers a paid programme
    const only = await call(h, 'GET', '/api/v1/matches?shortlisted_only=true', { token: s.accessToken });
    expect(PersistedMatchesResponse.parse(only.body).matches.map((m) => m.program_id)).toEqual([
      cat.t3.program_id,
    ]);
    // a stale client tapping the star of a bought programme is refused, and turning a star OFF stays allowed
    const again = await shortlist(s, stateOf(ms, cat.t1.program_id).match_id, true);
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body['code']).toBe('PROGRAM_ALREADY_PURCHASED');
    expect((await shortlist(s, stateOf(ms, cat.t1.program_id).match_id, false)).status).toBe(200);
    // another applicant's identical programmes are untouched
    const other = await c.buyer('mq-matches-2');
    await c.eligible(other.applicantId, [cat.t1]);
    expect(stateOf(await list(other), cat.t1.program_id)).toMatchObject({
      purchase_state: 'NONE',
      cart_eligible: true,
    });
  });

  it('the shortlist is cleared for EVERY profile version of the match (history rows too), and a parent-paid order clears it as well', async () => {
    const s = await c.buyer('mq-matches-parent');
    const v = await c.eligible(s.applicantId, [cat.t1, cat.t2]);
    // an older profile version of the same programme, shortlisted at the time
    adminSql(
      `INSERT INTO matching.eligibility_match (id, applicant_id, program_season_spec_id, profile_version, fit_tier, match_score, is_shortlisted)
       SELECT gen_random_uuid(), applicant_id, program_season_spec_id, ${String(v + 1)}, fit_tier, match_score, true FROM matching.eligibility_match WHERE applicant_id = '${s.applicantId}' AND profile_version = ${String(v)}`,
    );
    adminSql(
      `UPDATE matching.eligibility_match SET is_shortlisted = true WHERE applicant_id = '${s.applicantId}'`,
    );
    const q = await c.quoteOk(s, [cat.t1, cat.t2]);
    const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    ParentLinkResponse.parse(link.body);
    // before the payment nothing is cleared (the parent may not pay)
    expect(
      adminSql(
        `SELECT count(*) FROM matching.eligibility_match WHERE applicant_id = '${s.applicantId}' AND is_shortlisted`,
      ),
    ).toBe('4');
    const token = String(link.body['share_url']).split('#')[1] ?? '';
    const resolved = await call(h, 'POST', '/api/v1/pay/resolve', { body: { token } });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    const checkout = await call(h, 'POST', '/api/v1/pay/checkout', {
      headers: { 'x-test-ip-country': 'AZ' },
      body: {
        token,
        locale: 'en',
        priced_sha256: resolved.body['priced_sha256'],
        attestations: attestations('en'),
        idempotency_key: randomUUID(),
      },
    });
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
    const row = await c.orderRow(String(link.body['order_id']));
    expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
    expect(
      adminSql(
        `SELECT count(*) FROM matching.eligibility_match WHERE applicant_id = '${s.applicantId}' AND is_shortlisted`,
      ),
    ).toBe('0');
  });
});
