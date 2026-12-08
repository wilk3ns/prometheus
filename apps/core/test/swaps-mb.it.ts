import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectFrozenBaseline } from './support/baseline-it.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G7][M-B] Pre-submission swaps (ENG-T4 §4.2): equal tier (F4, EUR 0), downgrade (F3, Q5), the typed 503 for an
 * upgrade (L4 / S-3), and every refusal leaving the database untouched. Option C catalog: T1 49, T2 72, T3 95 EUR,
 * 2 applications per order (no bundle discount), Founding Beta off.
 */
describe('[T4-G7][M-B] equal-tier and downgrade swaps', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  const apps = (applicantId: string) =>
    db()
      .selectFrom('apps.application')
      .select(['id', 'status', 'order_item_id', 'program_id', 'admission_season'])
      .where('applicant_id', '=', applicantId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
  const items = (orderId: string) =>
    db()
      .selectFrom('commerce.order_item')
      .selectAll()
      .where('order_id', '=', orderId)
      .orderBy('id')
      .execute();
  const swapCredits = (applicantId: string) =>
    db()
      .selectFrom('commerce.credit_head')
      .select(['id', 'status', 'amount_eur_cents', 'reason_code', 'order_id'])
      .where('applicant_id', '=', applicantId)
      .where('credit_type', '=', 'SWAP_CREDIT')
      .execute();

  const paid = async (s: Session, list = [cat.t3, cat.t2]) => {
    const placed = await c.placeOrder(s, list);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return placed;
  };
  const appFor = async (s: Session, programId: string) => {
    const a = (await apps(s.applicantId)).find((x) => x.program_id === programId);
    if (a === undefined) throw new Error('no application for the programme');
    return a;
  };
  const swap = async (
    s: Session,
    applicationId: string,
    target: { program_id: string; admission_season: string },
    idem: string | true = true,
    match = true,
  ) => {
    if (match) await c.eligible(s.applicantId, [target]);
    return call(h, 'POST', `/api/v1/applications/${applicationId}/swap`, {
      token: s.accessToken,
      idem,
      body: { new_program_id: target.program_id, admission_season: target.admission_season },
    });
  };

  it('[F4][I9] equal tier: EUR 0, E / Pb / legs unchanged, old application closed, new one open, no credit', async () => {
    const s = await c.buyer('eq');
    const { orderId } = await paid(s);
    const old = await appFor(s, cat.t3.program_id);
    const oldItem = (await items(orderId)).find((i) => i.id === old.order_item_id);
    const before = await c.orderRow(orderId);
    const r = await swap(s, old.id, cat.t3b);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      swap_kind: 'EQUAL',
      closed_application_id: old.id,
      swap_credit_eur_cents: 0,
      new_price_eur_cents: Number(oldItem?.entitled_value_eur_cents),
    });
    const all = await items(orderId);
    const fresh = all.find((i) => i.id === r.body['order_item_id']);
    const closed = all.find((i) => i.id === old.order_item_id);
    expectFrozenBaseline(String(r.body['order_item_id'])); // ruling 1: the swap froze the NEW programme's facts
    expect(closed?.item_status).toBe('SWAPPED_PRE_PREFILL');
    expect(fresh).toMatchObject({
      item_status: 'ACTIVE',
      program_id: cat.t3b.program_id,
      entitled_value_eur_cents: oldItem?.entitled_value_eur_cents,
      effective_cash_eur_cents: oldItem?.effective_cash_eur_cents,
      promo_credit_backed_eur_cents: oldItem?.promo_credit_backed_eur_cents,
      unit_price_eur_cents: oldItem?.unit_price_eur_cents,
      refunded_eur_cents: '0',
    });
    expect(fresh?.source_payment_legs_json).toEqual(oldItem?.source_payment_legs_json);
    const after = await apps(s.applicantId);
    expect(after.find((a) => a.id === old.id)?.status).toBe('SWAPPED_CLOSED');
    expect(after.find((a) => a.id === r.body['application_id'])).toMatchObject({
      status: 'PAID_RESOLVING_REQ',
      program_id: cat.t3b.program_id,
      order_item_id: r.body['order_item_id'],
    });
    expect(await swapCredits(s.applicantId)).toEqual([]);
    // the money of the order itself never moves
    const orderAfter = await c.orderRow(orderId);
    expect(orderAfter.gross_eur_cents).toBe(before.gross_eur_cents);
    expect(orderAfter.status).toBe('PAID');
    expect(c.fake().refunds).toEqual([]);
  });

  it("[F3][I10] downgrade T3 -> T1: S = cash - N minted as SWAP_CREDIT, E' = N, legs[0] trimmed, conservation exact", async () => {
    const s = await c.buyer('down');
    const { orderId } = await paid(s);
    const old = await appFor(s, cat.t3.program_id);
    const oldItem = (await items(orderId)).find((i) => i.id === old.order_item_id);
    const r = await swap(s, old.id, cat.t1);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      swap_kind: 'DOWNGRADE',
      new_price_eur_cents: 4900,
      swap_credit_eur_cents: 4600,
    });
    const fresh = (await items(orderId)).find((i) => i.id === r.body['order_item_id']);
    expectFrozenBaseline(String(r.body['order_item_id']));
    expect(fresh).toMatchObject({
      pricing_tier_code: 'T1',
      effective_cash_eur_cents: '4900',
      entitled_value_eur_cents: '4900',
      promo_credit_backed_eur_cents: '0',
      unit_price_eur_cents: '4900',
      discount_eur_cents: '0',
    });
    const legs = fresh?.source_payment_legs_json as Array<{ order_id: string; card_cents: number }>;
    expect(legs[0]).toMatchObject({ order_id: orderId, card_cents: 4900 });
    expect(Number((oldItem?.source_payment_legs_json as Array<{ card_cents: number }>)[0]?.card_cents)).toBe(
      9500,
    );
    const credits = await swapCredits(s.applicantId);
    expect(credits).toEqual([
      expect.objectContaining({
        status: 'AVAILABLE',
        amount_eur_cents: '4600',
        reason_code: 'PRE_PREFILL_SWAP_CREDIT',
        order_id: orderId,
      }),
    ]);
    // F3: cash(old) = S + cash(new); nothing was refunded to the card
    expect(9500n).toBe(4600n + 4900n);
    expect(c.fake().refunds).toEqual([]);
    // the credit expires through the normal timer
    const timer = await db()
      .selectFrom('apps.due_timer')
      .select('kind')
      .where('dedupe_key', '=', `credit-expiry:${credits[0]?.id ?? ''}`)
      .executeTakeFirst();
    expect(timer?.kind).toBe('CREDIT_EXPIRY');
    // the new application is the swap target of a later swap too (chain), the closed one is not
    const again = await swap(s, old.id, cat.t2);
    expect(again.status).toBe(409);
    expect(again.body['code']).toBe('SWAP_LOCKED');
  });

  /** An ADD-ON order (PROMO_CREDIT is only usable there) of one T3 programme, paid with the given credits. */
  const paidAddOn = async (s: Session, credits: { swap?: number; promo?: number }) => {
    await paid(s, [cat.t2, cat.t3b]);
    if (credits.swap !== undefined) await c.earn(s.applicantId, 'SWAP_CREDIT', credits.swap);
    if (credits.promo !== undefined) await c.earn(s.applicantId, 'PROMO_CREDIT', credits.promo);
    const q = await c.quoteOk(s, [cat.t3]);
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    if (row.provider_payment_intent_id !== null)
      expect(await c.payStatus(row.provider_payment_intent_id)).toBe('PAID');
    await c.settle();
    const item = (await items(row.id)).find((i) => i.program_id === cat.t3.program_id);
    if (item === undefined) throw new Error('add-on item');
    const app = (await apps(s.applicantId)).find((a) => a.order_item_id === item.id);
    if (app === undefined) throw new Error('add-on application');
    return { orderId: row.id, item, app };
  };

  it("[F3][Q5] downgrade of a promo-backed item (Pb' = N - cash, S = 0): the swap never creates promo backing", async () => {
    const s = await c.buyer('promo-down');
    const { orderId, item, app } = await paidAddOn(s, { promo: 6000 });
    const E = BigInt(item.entitled_value_eur_cents);
    const Pb = BigInt(item.promo_credit_backed_eur_cents);
    expect([E, Pb]).toEqual([9500n, 4750n]);
    const cash = E - Pb;
    const r = await swap(s, app.id, cat.t1); // N = 4900 > cash 4750, <= E 9500
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const fresh = (await items(orderId)).find((i) => i.id === r.body['order_item_id']);
    const E2 = BigInt(fresh?.entitled_value_eur_cents ?? '-1');
    const Pb2 = BigInt(fresh?.promo_credit_backed_eur_cents ?? '-1');
    const S = BigInt(String(r.body['swap_credit_eur_cents']));
    expect([E2, Pb2, S]).toEqual([4900n, 150n, 0n]);
    expect(Pb2).toBeLessThanOrEqual(Pb);
    expect(S + (E2 - Pb2)).toBe(cash); // the cash part is conserved exactly
    expect(await swapCredits(s.applicantId)).toEqual([]);
  });

  it('[F3] legs[0].card_cents never grows: value funded by SWAP_CREDIT in the origin order is not card-refundable', async () => {
    const s = await c.buyer('clamp');
    // 30.00 EUR of SWAP_CREDIT + promo 32.50: the T3 add-on is funded 3000 swap + 3250 promo + 3250 card
    const { orderId, item, app } = await paidAddOn(s, { swap: 3000, promo: 6000 });
    const oldLegs = item.source_payment_legs_json as Array<{ card_cents: number }>;
    const Pb = BigInt(item.promo_credit_backed_eur_cents);
    const cash = BigInt(item.entitled_value_eur_cents) - Pb;
    expect(Number(oldLegs[0]?.card_cents)).toBeLessThan(Number(cash)); // card paid less than the cash part
    const r = await swap(s, app.id, cat.t1);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const fresh = (await items(orderId)).find((i) => i.id === r.body['order_item_id']);
    const legs = fresh?.source_payment_legs_json as Array<{ order_id: string; card_cents: number }>;
    expect(legs[0]?.order_id).toBe(orderId);
    expect(Number(legs[0]?.card_cents)).toBeLessThanOrEqual(Number(oldLegs[0]?.card_cents));
    const E2 = BigInt(fresh?.entitled_value_eur_cents ?? '-1');
    const Pb2 = BigInt(fresh?.promo_credit_backed_eur_cents ?? '-1');
    expect(BigInt(String(r.body['swap_credit_eur_cents'])) + (E2 - Pb2)).toBe(cash);
  });

  it('[T5-G3][S-3] an upgrade (T1 49.00 -> T3 95.00 = 46.00) answers PAYMENT_REQUIRED with the swap quote inputs and changes NOTHING', async () => {
    const s = await c.buyer('up');
    const { orderId } = await paid(s, [cat.t1, cat.t2]);
    const old = await appFor(s, cat.t1.program_id);
    const snapshot = async () => ({
      apps: await apps(s.applicantId),
      items: await items(orderId),
      credits: await swapCredits(s.applicantId),
      order: await c.orderRow(orderId),
    });
    const before = await snapshot();
    const r = await swap(s, old.id, cat.t3);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body['result']).toBe('PAYMENT_REQUIRED');
    expect(r.body['swap_quote_inputs']).toEqual({
      kind: 'SWAP_DELTA',
      application_id: old.id,
      program_ids: [cat.t3.program_id],
      admission_season: cat.t3.admission_season,
    });
    expect(r.body['delta_eur_cents']).toBe(4600);
    expect(await snapshot()).toEqual(before);
    expect(await h.runtime.commerce.orders.openOrderIds(s.applicantId)).toEqual([]);
  });

  it('[T5-G3][B10][S-3] a delta of 1..49 CENTS (the item is worth 94.70, the new programme 95.00) is WAIVED: instant EUR 0 swap, E / Pb / legs unchanged, waived-delta receipt, no order', async () => {
    const s = await c.buyer('up-waive');
    const { orderId } = await paid(s, [cat.t1, cat.t2]);
    const old = await appFor(s, cat.t1.program_id);
    // a lineage whose entitled value is 30 cents under the new price (e.g. after earlier discounts)
    await sql`UPDATE commerce.order_item SET entitled_value_eur_cents = 9470 WHERE id = ${old.order_item_id}::uuid`.execute(
      db(),
    );
    const oldItem = (await items(orderId)).find((i) => i.id === old.order_item_id);
    const ordersBefore = await db()
      .selectFrom('commerce.order')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    const r = await swap(s, old.id, cat.t3);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      result: 'SWAPPED',
      swap_kind: 'SWAP_DELTA_WAIVED',
      closed_application_id: old.id,
      swap_credit_eur_cents: 0,
      new_price_eur_cents: 9470,
    });
    const all = await items(orderId);
    const fresh = all.find((i) => i.id === r.body['order_item_id']);
    expect(all.find((i) => i.id === old.order_item_id)?.item_status).toBe('SWAPPED_PRE_PREFILL');
    expect(fresh).toMatchObject({
      item_status: 'ACTIVE',
      program_id: cat.t3.program_id,
      pricing_tier_code: 'T3',
      entitled_value_eur_cents: '9470',
      effective_cash_eur_cents: oldItem?.effective_cash_eur_cents,
      promo_credit_backed_eur_cents: oldItem?.promo_credit_backed_eur_cents,
      refunded_eur_cents: '0',
    });
    expect(fresh?.source_payment_legs_json).toEqual(oldItem?.source_payment_legs_json);
    const ordersAfter = await db()
      .selectFrom('commerce.order')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    expect(ordersAfter.n).toBe(ordersBefore.n);
    expect(await swapCredits(s.applicantId)).toEqual([]);
    const receipts = await db()
      .selectFrom('commerce.settlement_obligation')
      .select(['kind', 'reason_code'])
      .where('dedupe_key', '=', `mail:swap-waived:${String(r.body['order_item_id'])}`)
      .execute();
    expect(receipts).toEqual([{ kind: 'SEND_RECEIPT', reason_code: 'SWAP_DELTA_WAIVED' }]);
    expect(c.fake().refunds).toEqual([]);
    // [T6-M-A1 cycle 2][architect F-3 / L-1] the handler (keyed by the obligation's own order_item_id) pins the PUBLIC names in the payload
    // at enqueue; the renderer never reads the wiki at send time
    await c.settle();
    const names = await sql<{ university: string; program: string }>`
      SELECT u.name_en AS university, p.name_en AS program FROM wiki.program p JOIN wiki.university u ON u.id = p.university_id
       WHERE p.id = ${cat.t3.program_id}`.execute(db());
    const queued = await sql<{ payload_json: unknown; order_item_id: string | null }>`
      SELECT o.payload_json, so.order_item_id FROM msg.outbox o
        JOIN commerce.settlement_obligation so ON so.dedupe_key = o.idempotency_key
       WHERE o.idempotency_key = ${`mail:swap-waived:${String(r.body['order_item_id'])}`}`.execute(db());
    expect(queued.rows).toHaveLength(1);
    expect(queued.rows[0]?.payload_json).toEqual({
      university_name: names.rows[0]?.university,
      program_name: names.rows[0]?.program,
    });
    expect(queued.rows[0]?.order_item_id).toBe(r.body['order_item_id']);
  });

  it('refusals change nothing: foreign applicant 404, unmatched 422, same programme 409, locked 409, dispute hold 409', async () => {
    const s = await c.buyer('neg');
    const stranger = await c.buyer('neg-stranger');
    const { orderId, intentId } = await paid(s);
    const old = await appFor(s, cat.t3.program_id);
    const snapshot = async () => ({
      apps: await apps(s.applicantId),
      items: await items(orderId),
      credits: await swapCredits(s.applicantId),
    });
    const before = await snapshot();

    expect((await swap(stranger, old.id, cat.t3b)).status).toBe(404);
    // not in matching.eligibility_match for the current profile: 422 OUT_OF_CATALOG (Q9)
    const unmatched = await swap(s, old.id, cat.t3b, true, false);
    expect(unmatched.status).toBe(422);
    expect(unmatched.body['code']).toBe('OUT_OF_CATALOG');
    expect((await swap(s, old.id, cat.t3)).status).toBe(409); // the programme it already targets
    // the other application of the order is already targeted
    expect((await swap(s, old.id, cat.t2)).status).toBe(409);
    await db()
      .updateTable('apps.application')
      .set({ swap_locked_at: sql`now()` })
      .where('id', '=', old.id)
      .execute();
    const locked = await swap(s, old.id, cat.t1);
    expect([locked.status, locked.body['code']]).toEqual([409, 'SWAP_LOCKED']);
    await db()
      .updateTable('apps.application')
      .set({ swap_locked_at: null })
      .where('id', '=', old.id)
      .execute();
    await db()
      .updateTable('apps.application')
      .set({ status: 'SUBMITTED' })
      .where('id', '=', old.id)
      .execute();
    expect((await swap(s, old.id, cat.t1)).body['code']).toBe('SWAP_LOCKED');
    await db()
      .updateTable('apps.application')
      .set({ status: 'PAID_RESOLVING_REQ' })
      .where('id', '=', old.id)
      .execute();
    expect(await snapshot()).toEqual(before);

    // R-14: a dispute that is not won / warning_closed holds the swap (inquiry-safe warning included)
    const warn = c.fake().signedDispute(intentId, { status: 'warning_needs_response' });
    expect((await c.webhook(warn)).status).toBe(200);
    await c.settle();
    const held = await swap(s, old.id, cat.t1);
    expect([held.status, held.body['code']]).toEqual([409, 'SWAP_LOCKED']);
    expect(await snapshot()).toEqual(before);
    // the inquiry closes: the hold is released and the swap goes through
    await c.webhook(
      c.fake().signedDispute(intentId, {
        type: 'charge.dispute.closed',
        status: 'warning_closed',
        disputeId: warn.disputeId,
      }),
    );
    await c.settle();
    expect((await swap(s, old.id, cat.t1)).status).toBe(200);
  });

  it('a mid-deletion applicant cannot swap (409), and a swap needs a paid order', async () => {
    const s = await c.buyer('del');
    await paid(s);
    const old = await appFor(s, cat.t3.program_id);
    await db()
      .updateTable('identity.applicant')
      .set({ deletion_requested_at: sql`now()` })
      .where('id', '=', s.applicantId)
      .execute();
    const r = await swap(s, old.id, cat.t1);
    expect([r.status, r.body['code']]).toEqual([409, 'STATE_CONFLICT']);
    await db()
      .updateTable('identity.applicant')
      .set({ deletion_requested_at: null })
      .where('id', '=', s.applicantId)
      .execute();
  });

  it('Idempotency-Key: a replay returns the same answer without a second swap or credit; a new key on the swapped application is SWAP_LOCKED', async () => {
    const s = await c.buyer('idem');
    const { orderId } = await paid(s);
    const old = await appFor(s, cat.t3.program_id);
    const key = randomUUID();
    const first = await swap(s, old.id, cat.t1, key);
    const second = await swap(s, old.id, cat.t1, key);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await swapCredits(s.applicantId)).toHaveLength(1);
    expect((await items(orderId)).filter((i) => i.item_status === 'ACTIVE')).toHaveLength(2);
    expect((await swap(s, old.id, cat.t1, randomUUID())).body['code']).toBe('SWAP_LOCKED');
  });

  it('two concurrent swaps of one application (different keys): exactly one wins, one credit, one new application', async () => {
    const s = await c.buyer('race');
    const { orderId } = await paid(s);
    const old = await appFor(s, cat.t3.program_id);
    await c.eligible(s.applicantId, [cat.t1, cat.t3b]);
    const [a, b] = await Promise.all([swap(s, old.id, cat.t1), swap(s, old.id, cat.t3b)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await swapCredits(s.applicantId)).toHaveLength(
      a.status === 200 && a.body['swap_kind'] === 'DOWNGRADE'
        ? 1
        : b.body['swap_kind'] === 'DOWNGRADE'
          ? 1
          : 0,
    );
    expect((await items(orderId)).filter((i) => i.item_status === 'ACTIVE')).toHaveLength(2);
    expect((await apps(s.applicantId)).filter((x) => x.status === 'PAID_RESOLVING_REQ')).toHaveLength(2);
  });
});
