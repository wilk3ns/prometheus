import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/**
 * [T6-M-A4][architect M-A3b C2 L-4] CFO guard 1 never skips silently: an item that carries no `origin_order_id` (a legacy row whose legs are not
 * recorded) cannot have its lineage evaluated, so a card refund of it raises ONE P1 `CFO_GUARD_ORIGIN_MISSING` (ids only). Control: an item with
 * its origin raises none.
 */
describe('[T6-M-A4][L-4] CFO_GUARD_ORIGIN_MISSING', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    await h?.close();
  });
  const db = () => h.runtime.db;
  const choose = (s: Session, orderId: string, itemId: string) =>
    call(h, 'POST', `/api/v1/orders/${orderId}/items/${itemId}/scenario-a-choice`, {
      token: s.accessToken,
      idem: true,
      body: { choice: 'CARD_REFUND' },
    });
  const tickets = (itemId: string) =>
    db()
      .selectFrom('ops.discrepancy_ticket')
      .select(['priority', 'category', 'summary_struct'])
      .where('dedupe_key', '=', `cfo-origin-missing:${itemId}`)
      .execute();
  /** A paid pair, the first application ineligible, the buyer's CARD_REFUND chosen (200): the approval request and its leg obligations exist. */
  const chosen = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select(['id', 'order_item_id'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await c.enterIneligible(app.id);
    const r = await choose(s, placed.orderId, app.order_item_id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { itemId: app.order_item_id };
  };

  it('finalizeItem of a LEGACY item (no recorded legs, so no origin) raises ONE P1 with ids only; the refund itself still completes (the guard is a page, never a veto)', async () => {
    const t = await chosen('g1-legacy');
    adminSql(
      `SET session_replication_role = replica; UPDATE commerce.order_item SET source_payment_legs_json = '[]'::jsonb WHERE id = '${t.itemId}'`,
    );
    expect(adminSql(`SELECT origin_order_id IS NULL FROM commerce.order_item WHERE id = '${t.itemId}'`)).toBe(
      't',
    );
    expect(await tickets(t.itemId)).toEqual([]);
    await c.approveRefunds();
    expect(adminSql(`SELECT item_status FROM commerce.order_item WHERE id = '${t.itemId}'`)).toBe('REFUNDED');
    const found = await tickets(t.itemId);
    expect(found).toMatchObject([
      { priority: 'P1', category: 'CFO_GUARD_ORIGIN_MISSING', summary_struct: { itemId: t.itemId } },
    ]);
    expect(Object.keys(found[0]?.summary_struct as object)).toEqual(['itemId']);
    await c.settle(); // a second pass over the settled item opens no second ticket
    expect(await tickets(t.itemId)).toHaveLength(1);
  });

  it('[scenario-A branch] reviewer M-3: legs blanked BEFORE the choice leave nothing to refund, so the choice is refused (422 REFUND_NOT_ALLOWED) before the guard is reached: the guard cannot see a null origin from this branch and no ticket is raised (the branch is unreachable defensive code)', async () => {
    const s = await c.buyer('g1-scen');
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select(['id', 'order_item_id'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await c.enterIneligible(app.id);
    adminSql(
      `SET session_replication_role = replica; UPDATE commerce.order_item SET source_payment_legs_json = '[]'::jsonb WHERE id = '${app.order_item_id}'`,
    );
    expect(
      adminSql(`SELECT origin_order_id IS NULL FROM commerce.order_item WHERE id = '${app.order_item_id}'`),
    ).toBe('t');
    const r = await choose(s, placed.orderId, app.order_item_id);
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(await tickets(app.order_item_id)).toEqual([]);
    // the item is untouched: the choice is still pending (the 14-day auto-resolve owns the escalation of an unrefundable item)
    expect(
      adminSql(
        `SELECT item_status || ':' || scenario_a_choice_pending FROM commerce.order_item WHERE id = '${app.order_item_id}'`,
      ),
    ).toBe('CREDITED_INELIGIBLE:true');
  });

  it('CONTROL: an item that has its origin completes its refund with no ticket', async () => {
    const t = await chosen('g1-normal');
    expect(
      adminSql(`SELECT origin_order_id IS NOT NULL FROM commerce.order_item WHERE id = '${t.itemId}'`),
    ).toBe('t');
    await c.approveRefunds();
    expect(adminSql(`SELECT item_status FROM commerce.order_item WHERE id = '${t.itemId}'`)).toBe('REFUNDED');
    expect(await tickets(t.itemId)).toEqual([]);
  });
});
