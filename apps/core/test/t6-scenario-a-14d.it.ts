import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { approvePendingRefunds } from './support/refund-approval.js';

/**
 * [T6-M-A3b][TC-20 2.10 t10, 1.R6][MA3A-C1 ruling 5][FO-T6-1] Scenario A: the 14-day auto-resolve, the promo restoration and the lineage
 * dispute re-arm, on the Option C catalogue. The founder override holds throughout: the auto path OPENS a PENDING_APPROVAL request and the
 * Stripe fake sees 0 refund calls until a staff approval releases it; credit and promo restores stay automatic.
 */
describe('[T6-M-A3b] Scenario A: 14-day auto-resolve, promo restoration', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt); // this file's tickets, timers and queued blob erasures must not reach the next file
    await h?.close();
  });
  const db = () => h.runtime.db;
  const DAY_H = 24;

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
  const paidPair = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, ...placed };
  };
  /** An add-on order of one T3 programme paid with `promo` cents of PROMO_CREDIT: the item is promo-backed (Pb = half of E). */
  const paidAddOn = async (s: Session, promo: number) => {
    const first = await c.placeOrder(s, [cat.t2, cat.t3b]);
    expect(await c.payStatus(first.intentId)).toBe('PAID');
    const root = await c.earn(s.applicantId, 'PROMO_CREDIT', promo);
    const q = await c.quoteOk(s, [cat.t3]);
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    if (row.provider_payment_intent_id !== null)
      expect(await c.payStatus(row.provider_payment_intent_id)).toBe('PAID');
    await c.settle();
    const app = await appOf(s.applicantId, cat.t3.program_id);
    return { orderId: row.id, app, item: await itemOf(app.order_item_id), root };
  };
  const requests = (itemId: string) =>
    db()
      .selectFrom('commerce.refund_approval_request')
      .select(['id', 'category', 'status', 'amount_eur_cents'])
      .where('order_item_id', '=', itemId)
      .execute();
  const autoTimer = (itemId: string) =>
    db()
      .selectFrom('apps.due_timer')
      .select(['dedupe_key', 'run_at', 'fired_at', 'cancelled_at'])
      .where('kind', '=', 'SCENARIO_A_AUTO_RESOLVE_14D')
      .where('target_id', '=', itemId)
      .orderBy('created_at')
      .execute();
  const disputeLineage = async (orderId: string): Promise<void> => {
    const id = randomUUID();
    await sql`INSERT INTO commerce.settlement_obligation
        (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at)
      VALUES (${id}::uuid, ${`dispute:${id}`}, 'DISPUTE', ${orderId}::uuid, 'T6_14D', 'SUCCEEDED', 'needs_response', NULL)`.execute(
      db(),
    );
  };

  it('[t10] entering Scenario A arms ONE 14-day timer (target = the item); a CARD item is auto-resolved to a PENDING_APPROVAL request, never a refund', async () => {
    const stripe0 = c.fake().refunds.length;
    const { s } = await paidPair('14d-card');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    const [timer, ...rest] = await autoTimer(app.order_item_id);
    expect(rest).toEqual([]);
    const ms = (timer?.run_at.getTime() ?? 0) - Date.now();
    expect(ms).toBeGreaterThan(13.9 * DAY_H * 3_600_000);
    expect(ms).toBeLessThan(14.1 * DAY_H * 3_600_000);
    // before the 14 days: nothing happens
    await c.timeTravel(13 * DAY_H);
    expect(await requests(app.order_item_id)).toEqual([]);
    // after: the request is opened by the AUTO_14D origin and waits for a human
    await c.timeTravel(14 * DAY_H + 1);
    const [req] = await requests(app.order_item_id);
    expect(req).toMatchObject({ category: 'SCENARIO_A_AUTO_14D', status: 'PENDING_APPROVAL' });
    expect(await itemOf(app.order_item_id)).toMatchObject({
      item_status: 'REFUND_PENDING',
      scenario_a_choice_pending: false,
    });
    expect((await appOf(s.applicantId, cat.t3.program_id)).status).toBe('CANCELLED_INELIGIBLE');
    const legs = await db()
      .selectFrom('commerce.settlement_obligation')
      .select(['status', 'released_at'])
      .where('refund_approval_request_id', '=', req?.id ?? randomUUID())
      .execute();
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every((l) => l.status === 'AWAITING_APPROVAL' && l.released_at === null)).toBe(true);
    expect(c.fake().refunds.length).toBe(stripe0); // 0 Stripe calls: the system never releases cash
    // CONTROL: only a staff approval moves the money
    approvePendingRefunds();
    await c.settle();
    expect(c.fake().refunds.length).toBeGreaterThan(stripe0);
  });

  it('[t10] the timer fires once and a buyer who chose in time keeps the choice (control: the timer found nothing to do)', async () => {
    const { s, orderId } = await paidPair('14d-chose');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await c.enterIneligible(app.id);
    const r = await call(
      h,
      'POST',
      `/api/v1/orders/${orderId}/items/${app.order_item_id}/scenario-a-choice`,
      {
        token: s.accessToken,
        idem: true,
        body: { choice: 'SWAP_CREDIT' },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await autoTimer(app.order_item_id)).every((t) => t.cancelled_at !== null)).toBe(true);
    await c.timeTravel(15 * DAY_H);
    expect(await requests(app.order_item_id)).toEqual([]);
    expect((await itemOf(app.order_item_id)).item_status).toBe('REFUNDED');
  });

  it('[t10][finance 1(d)] a disputed lineage re-arms +24 h and creates NO request; once the dispute is gone the timer resolves', async () => {
    const { s, orderId } = await paidPair('14d-dispute');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await c.enterIneligible(app.id);
    await disputeLineage(orderId);
    await c.timeTravel(14 * DAY_H + 1);
    expect(await requests(app.order_item_id)).toEqual([]);
    const timers = await autoTimer(app.order_item_id);
    expect(timers.map((t) => t.dedupe_key)).toEqual([
      `scenario-a-auto:${app.order_item_id}:r0`,
      `scenario-a-auto:${app.order_item_id}:r1`,
    ]);
    const rearmed = timers[1];
    expect((rearmed?.run_at.getTime() ?? 0) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(rearmed?.fired_at).toBeNull();
    // CONTROL: the dispute lifted (warning_closed) -> the re-armed timer opens the request
    adminSql(
      `UPDATE commerce.settlement_obligation SET dispute_status = 'warning_closed' WHERE kind = 'DISPUTE' AND order_id = '${orderId}'`,
    );
    await c.timeTravel(14 * DAY_H + 26);
    expect(await requests(app.order_item_id)).toMatchObject([{ category: 'SCENARIO_A_AUTO_14D' }]);
  });

  it('[t10] zero card legs (no cash went to the card) -> SWAP_CREDIT and NO request', async () => {
    const { s } = await paidPair('14d-nocard');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await c.enterIneligible(app.id);
    adminSql(
      `UPDATE commerce.order_item SET source_payment_legs_json = '[]'::jsonb WHERE id = '${app.order_item_id}'`,
    );
    await c.timeTravel(14 * DAY_H + 1);
    expect(await requests(app.order_item_id)).toEqual([]);
    expect((await itemOf(app.order_item_id)).item_status).toBe('REFUNDED');
    const swap = (await c.heads(s.applicantId)).filter((x) => x.credit_type === 'SWAP_CREDIT');
    expect(swap.map((x) => x.reason_code)).toEqual(['SCENARIO_A']);
  });

  it('[1.R6] the promo the item consumed comes back as a SCENARIO_A root bound to its origin, automatically, with its expiry timer; the €150 cap is not touched', async () => {
    const s = await c.buyer('promo-restore');
    const { orderId, item, root } = await paidAddOn(s, 6000);
    const pb = BigInt(item.promo_credit_backed_eur_cents);
    expect(pb).toBeGreaterThan(0n);
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await c.enterIneligible(app.id);
    const r = await call(h, 'POST', `/api/v1/orders/${orderId}/items/${item.id}/scenario-a-choice`, {
      token: s.accessToken,
      idem: true,
      body: { choice: 'SWAP_CREDIT' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const restored = (await c.heads(s.applicantId)).filter(
      (x) => x.credit_type === 'PROMO_CREDIT' && x.reason_code === 'SCENARIO_A',
    );
    expect(restored.map((x) => [x.status, BigInt(x.amount_eur_cents ?? '0')])).toEqual([['AVAILABLE', pb]]);
    const row = await db()
      .selectFrom('commerce.credit_ledger')
      .select(['origin_root_id', 'expires_at', 'created_at'])
      .where('id', '=', restored[0]?.root_id ?? randomUUID())
      .executeTakeFirstOrThrow();
    expect(row.origin_root_id).toBe(root);
    const timer = await db()
      .selectFrom('apps.due_timer')
      .select('kind')
      .where('dedupe_key', '=', `credit-expiry:${restored[0]?.root_id ?? ''}`)
      .executeTakeFirst();
    expect(timer?.kind).toBe('CREDIT_EXPIRY');
    // the restoration is excluded from the season cap: a fresh promo root up to the cap is still accepted
    await c.earn(s.applicantId, 'PROMO_CREDIT', 9000);
    // CONTROL: restoring again is refused by the ledger (Σ <= Pb)
    await expect(
      sql`SELECT commerce.credit_restore_promo(${randomUUID()}::uuid, ${item.id}::uuid, ${root}::uuid, 1::bigint, 'SCENARIO_A')`.execute(
        db(),
      ),
    ).rejects.toThrow(/PROMO_RESTORATION_EXCEEDS_CONSUMED/);
  });

  it('[1.R6][human 2026-12-08] a restoration whose cap (origin expiry + 45 d) is already past is inserted EXPIRED and its timer fires at once', async () => {
    const s = await c.buyer('promo-restore-past');
    const { orderId, item, root } = await paidAddOn(s, 6000);
    const app = await appOf(s.applicantId, cat.t3.program_id);
    await c.enterIneligible(app.id);
    adminSql(
      `SET session_replication_role = replica; UPDATE commerce.credit_ledger SET expires_at = now() - interval '60 days' WHERE root_id = '${root}'`,
    );
    const r = await call(h, 'POST', `/api/v1/orders/${orderId}/items/${item.id}/scenario-a-choice`, {
      token: s.accessToken,
      idem: true,
      body: { choice: 'SWAP_CREDIT' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const restoredRoot = (await c.heads(s.applicantId)).find(
      (x) => x.credit_type === 'PROMO_CREDIT' && x.reason_code === 'SCENARIO_A',
    )?.root_id;
    const ledger = await db()
      .selectFrom('commerce.credit_ledger')
      .select('expires_at')
      .where('id', '=', restoredRoot ?? randomUUID())
      .executeTakeFirstOrThrow();
    expect(ledger.expires_at.getTime()).toBeLessThan(Date.now()); // already past: origin expiry + 45 d is 15 days ago
    await c.timeTravel(1);
    const head = (await c.heads(s.applicantId)).find((x) => x.root_id === restoredRoot);
    expect(head?.status).toBe('EXPIRED');
  });

  it('[M11 + 1.R6] ZERO_CASH: the whole entitlement was promo credit: it is restored at once and the item auto-resolves to REFUNDED (control: a short restoration leaves it for a human and pages P1)', async () => {
    const s = await c.buyer('zero-restore');
    const { item } = await paidAddOn(s, 6000);
    const app = await appOf(s.applicantId, cat.t3.program_id);
    // entitlement == what was consumed: nothing but promo credit backs the item
    adminSql(
      `SET session_replication_role = replica; UPDATE commerce.order_item SET entitled_value_eur_cents = promo_credit_backed_eur_cents WHERE id = '${item.id}'`,
    );
    expect((await c.enterIneligible(app.id)).kind).toBe('ZERO_CASH');
    expect((await itemOf(item.id)).item_status).toBe('REFUNDED');
    const restored = (await c.heads(s.applicantId)).filter(
      (x) => x.credit_type === 'PROMO_CREDIT' && x.reason_code === 'SCENARIO_A',
    );
    expect(restored.map((x) => BigInt(x.amount_eur_cents ?? '0'))).toEqual([
      BigInt(item.promo_credit_backed_eur_cents),
    ]);
    expect(await autoTimer(item.id)).toEqual([]); // no choice, no timer
  });

  const tickets = (key: string) =>
    db()
      .selectFrom('ops.discrepancy_ticket')
      .select(['priority', 'category', 'status', 'summary_struct'])
      .where('dedupe_key', '=', key)
      .execute();

  it('[M11 + 1.R6] a SHORT restoration (nothing consumed on the lineage to give back) leaves the item CREDITED_INELIGIBLE and raises a P1 ticket with ids and cents only; the full restoration above raises none (control)', async () => {
    const { s } = await paidPair('zero-short');
    const app = await appOf(s.applicantId, cat.t3.program_id);
    // the item claims to be fully promo-backed, but no consumed promo exists on its lineage (inconsistent data)
    adminSql(
      `SET session_replication_role = replica; UPDATE commerce.order_item SET promo_credit_backed_eur_cents = entitled_value_eur_cents WHERE id = '${app.order_item_id}'`,
    );
    expect((await c.enterIneligible(app.id)).kind).toBe('ZERO_CASH');
    expect((await itemOf(app.order_item_id)).item_status).toBe('CREDITED_INELIGIBLE'); // left for a human
    const [t, ...rest] = await tickets(`scenario-a-promo-short:${app.order_item_id}`);
    expect(rest).toEqual([]);
    expect(t).toMatchObject({
      priority: 'P1',
      category: 'SCENARIO_A_PROMO_RESTORATION_SHORT',
      status: 'OPEN',
    });
    expect(Object.keys(t?.summary_struct as object).sort()).toEqual([
      'orderItemId',
      'promoBackedCents',
      'restoredCents',
    ]);
    expect(Number((t?.summary_struct as { restoredCents: number }).restoredCents)).toBe(0);
    // CONTROL: the full restoration of the test above raised no ticket
    const full = await c.buyer('zero-full');
    const { item } = await paidAddOn(full, 6000);
    const fullApp = await appOf(full.applicantId, cat.t3.program_id);
    adminSql(
      `SET session_replication_role = replica; UPDATE commerce.order_item SET entitled_value_eur_cents = promo_credit_backed_eur_cents WHERE id = '${item.id}'`,
    );
    expect((await c.enterIneligible(fullApp.id)).kind).toBe('ZERO_CASH');
    expect(await tickets(`scenario-a-promo-short:${item.id}`)).toEqual([]);
  });

  describe('[t10] the 14-day timer never swallows a refusal (architect L-1 / reviewer MEDIUM)', () => {
    const stuck = async (tag: string, break_: (itemId: string, applicantId: string) => void) => {
      const { s } = await paidPair(tag);
      const app = await appOf(s.applicantId, cat.t3.program_id);
      expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
      break_(app.order_item_id, s.applicantId);
      await c.timeTravel(14 * DAY_H + 1);
      const timers = await autoTimer(app.order_item_id);
      return {
        itemId: app.order_item_id,
        timers,
        ticket: await tickets(`scenario-a-auto-stuck:${app.order_item_id}`),
      };
    };

    it('an unreadable lineage, a deleting account and "nothing refundable" each raise ONE P1 SCENARIO_A_AUTO_RESOLVE_STUCK (the timer is spent, the ticket is the record)', async () => {
      const lineage = await stuck('stuck-lineage', (itemId) =>
        adminSql(
          `UPDATE commerce.order_item SET source_payment_legs_json = '"junk"'::jsonb WHERE id = '${itemId}'`,
        ),
      );
      expect(lineage.ticket).toMatchObject([
        {
          priority: 'P1',
          category: 'SCENARIO_A_AUTO_RESOLVE_STUCK',
          status: 'OPEN',
          summary_struct: { outcome: 'LINEAGE_UNREADABLE' },
        },
      ]);
      expect(lineage.timers[0]?.fired_at).not.toBeNull();
      const deleting = await stuck('stuck-deleting', (_i, applicantId) =>
        adminSql(`UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = '${applicantId}'`),
      );
      expect(deleting.ticket).toMatchObject([{ summary_struct: { outcome: 'ACCOUNT_DELETING' } }]);
      const nothing = await stuck('stuck-nothing', (itemId) =>
        adminSql(
          `SET session_replication_role = replica; UPDATE commerce.order_item SET source_payment_legs_json = '[]'::jsonb, promo_credit_backed_eur_cents = entitled_value_eur_cents WHERE id = '${itemId}'`,
        ),
      );
      expect(nothing.ticket).toMatchObject([{ summary_struct: { outcome: 'REFUND_NOT_ALLOWED' } }]);
      for (const r of [lineage, deleting, nothing]) {
        const row = await itemOf(r.itemId);
        expect(row).toMatchObject({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: true }); // nothing moved
        expect(Object.keys(r.ticket[0]?.summary_struct as object).sort()).toEqual(['orderItemId', 'outcome']);
      }
    });

    it('CONTROL: a buyer who already chose another way (choice no longer pending) is a benign no-op: no ticket', async () => {
      const r = await stuck('stuck-benign', (itemId) =>
        adminSql(`UPDATE commerce.order_item SET scenario_a_choice_pending = false WHERE id = '${itemId}'`),
      );
      expect(r.ticket).toEqual([]);
      expect(r.timers[0]?.fired_at).not.toBeNull();
    });
  });
});
