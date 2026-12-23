import { randomUUID } from 'node:crypto';
import { AdminApplicantOrder } from '@prometheus/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_ROUTES } from '../src/modules/admin/domain/permissions.js';
import { auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { openHarness, type Harness } from './support/core-it.js';

/** What a support agent must never read off an order (H-11). */
const FORBIDDEN = /bin|card|vat|promo|margin|campaign|payer|guardian|email|discount|net_|intent/i;

/** Every global order and money read of M6, from the route table itself: a new one is covered the day it is added. */
const MONEY_READS = ADMIN_ROUTES.flatMap((r) =>
  'capability' in r && r.capability === 'REFUND_LEDGER_READ' && r.method === 'GET' ? [r.path] : [],
);

/** Every key of a JSON value, at any depth. */
const keysOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap(keysOf)
    : typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)])
      : [];

/** [ENG-T8 H-11][ADR-13] `GET /admin/applicants/:applicantId/orders`: one student's orders for support, over the real routes, the real login and a real paid order. */
describe('[T8-P13][H-11] the orders of one student for STUDENT_SUPPORT', () => {
  let h: Harness;
  let ops: RouteHarness;
  let cat: Catalog;
  const c = commerceIt(() => h);
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    ops = await openRouteHarness();
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await ops?.close();
    await h?.close();
  });
  const read = (role: Parameters<RouteHarness['get']>[0], applicantId: string) =>
    ops.get(role, `/api/v1/admin/applicants/${applicantId}/orders`);

  it('answers ref, state, money, programme and university names and refunds, and exactly those keys; the read is audited without the order', async () => {
    const s = await c.buyer(`p13o-${randomUUID().slice(0, 6)}`);
    const paid = await c.placeOrder(s, [cat.t1, cat.t3]);
    expect(await c.payStatus(paid.intentId)).toBe('PAID');
    const open = await c.placeOrder(s, [cat.t2]);

    const res = await read('STUDENT_SUPPORT', s.applicantId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const orders = res.body['orders'] as Array<Record<string, unknown>>;
    expect(orders.map((o) => o['id'])).toEqual([open.orderId, paid.orderId]);
    const gross = Number(paid.gross);
    expect(orders[1]).toMatchObject({
      status: 'PAID',
      gross_cents: gross,
      paid_cents: gross,
      refundable_cents: gross,
      refunds: [],
    });
    expect(orders[0]).toMatchObject({ paid_at: null, paid_cents: 0, refundable_cents: 0 });
    const items = orders[1]?.['items'] as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    for (const i of items) {
      expect(String(i['programme_name'])).not.toBe('');
      expect(String(i['university_name'])).not.toBe('');
    }

    const keys = [...new Set(keysOf(res.body))].sort();
    expect(keys.filter((k) => FORBIDDEN.test(k))).toEqual([]);
    expect(Object.keys(orders[0] ?? {}).sort()).toEqual(Object.keys(AdminApplicantOrder.shape).sort());
    const audit = auditText('APPLICANT_ORDERS_READ', s.applicantId);
    expect(audit).toContain('"result_count": 2');
    expect(audit).not.toContain(paid.orderId);
  });

  it('FAILING CONTROL: the global order row (the M6 read) carries keys the key-set rule forbids', async () => {
    const s = await c.buyer(`p13k-${randomUUID().slice(0, 6)}`);
    await c.placeOrder(s, [cat.t1, cat.t3]);
    const global = await ops.get('OPS_MANAGER', `/api/v1/admin/orders?applicant_id=${s.applicantId}`);
    expect(global.status).toBe(200);
    expect(keysOf(global.body).filter((k) => FORBIDDEN.test(k))).toEqual(
      expect.arrayContaining(['promo_code', 'vat_eur_cents', 'net_eur_cents']),
    );
  });

  it('refundable_cents is the ceiling the staff refund applies: after a refund request it is lower by it, one cent more is refused, and the refund is listed', async () => {
    const s = await c.buyer(`p13r-${randomUUID().slice(0, 6)}`);
    const paid = await c.placeOrder(s, [cat.t1, cat.t3]);
    expect(await c.payStatus(paid.intentId)).toBe('PAID');
    const refund = (amount: number) =>
      ops.signed(
        'OPS_MANAGER',
        'POST',
        `/api/v1/admin/orders/${paid.orderId}/refund`,
        'MANUAL_REFUND_REQUEST',
        {
          request_id: randomUUID(),
          order_id: paid.orderId,
          amount_eur_cents: amount,
          reason_code: 'TECH_FAILURE_VOICE_OR_VAULT',
        },
      );
    const first = await refund(1_000);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const order = async () =>
      ((await read('STUDENT_SUPPORT', s.applicantId)).body['orders'] as Array<Record<string, unknown>>)[0];
    const left = Number((await order())?.['refundable_cents']);
    expect(left).toBe(Number(paid.gross) - 1_000);
    expect((await order())?.['refunds']).toMatchObject([
      { kind: 'PARTIAL_REFUND', amount_cents: 1_000, settled_at: null },
    ]);
    const over = await refund(left + 1);
    expect([over.status, over.body['detail']]).toEqual([409, 'AMOUNT_EXCEEDS_REFUNDABLE']);
  });

  it('OPS_MANAGER and SUPER_ADMIN read it too; FINANCE_ANALYST and WIKI_EDITOR do not; STUDENT_SUPPORT is 403 on every global order and money read', async () => {
    const id = randomUUID();
    for (const role of ['STUDENT_SUPPORT', 'OPS_MANAGER', 'SUPER_ADMIN'] as const)
      expect((await read(role, id)).status, role).toBe(200);
    for (const role of ['FINANCE_ANALYST', 'WIKI_EDITOR'] as const)
      expect((await read(role, id)).status, role).toBe(403);
    expect(MONEY_READS).toEqual(
      expect.arrayContaining(['/api/v1/admin/orders', '/api/v1/admin/refund-requests']),
    );
    for (const path of MONEY_READS) expect((await ops.get('STUDENT_SUPPORT', path)).status, path).toBe(403);
  });
});
