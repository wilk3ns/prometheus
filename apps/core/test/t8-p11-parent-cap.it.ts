import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

const HOUR = 3_600_000;

describe('[T8-P11][A1 S-2] a parent order: 24 h per link, nothing extends past 48 h from its creation', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  const parentOrder = async (tag: string) => {
    const s = await c.buyer(`cap-${tag}-${randomUUID().slice(0, 4)}`);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const r = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return {
      s,
      orderId: String(r.body['order_id']),
      token: String(r.body['share_url']).split('#')[1] ?? '',
      priced: q['priced_sha256'],
    };
  };
  const age = (orderId: string, hours: number) =>
    adminSql(
      `UPDATE commerce."order" SET created_at = now() - interval '${String(hours)} hours' WHERE id = '${orderId}'`,
    );
  const regenerate = (s: Session, orderId: string) =>
    call(h, 'POST', `/api/v1/orders/${orderId}/share-link/regenerate`, { token: s.accessToken, idem: true });

  it('a new link lasts 24 h, is cut at the 48 h mark, and past it none is issued', async () => {
    const { s, orderId } = await parentOrder('link');
    age(orderId, 1);
    const early = await regenerate(s, orderId);
    expect(early.status, JSON.stringify(early.body)).toBe(201);
    const left = (body: Record<string, unknown>) => Date.parse(String(body['expires_at'])) - Date.now();
    expect(left(early.body)).toBeGreaterThan(23.9 * HOUR);
    expect(left(early.body)).toBeLessThanOrEqual(24 * HOUR + 60_000);

    age(orderId, 47);
    const late = await regenerate(s, orderId);
    expect(late.status, JSON.stringify(late.body)).toBe(201);
    const created = (await c.orderRow(orderId)).created_at.getTime();
    expect(Date.parse(String(late.body['expires_at']))).toBe(created + 48 * HOUR);

    age(orderId, 49);
    const refused = await regenerate(s, orderId);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body['code']).toBe('STATE_CONFLICT');
  });

  it('a payment already processing when the cap passes is not cut off: it settles', async () => {
    const { orderId, token, priced } = await parentOrder('processing');
    const ready = await call(h, 'POST', '/api/v1/pay/checkout', {
      body: {
        token,
        locale: 'en',
        priced_sha256: priced,
        attestations: attestations('en'),
        idempotency_key: randomUUID(),
      },
      headers: { 'x-test-ip-country': 'AZ' },
    });
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    const intentId = (await c.orderRow(orderId)).provider_payment_intent_id ?? '';
    c.fake().confirm(intentId, { outcome: 'processing' });
    age(orderId, 49);
    await c.timeTravel(49);
    expect((await c.orderRow(orderId)).status).toBe('PENDING_PARENT');
    await c.pay(intentId);
    expect((await c.orderRow(orderId)).status).toBe('PAID');
  });
});
