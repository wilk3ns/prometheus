import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CartItem } from '@prometheus/contracts';
import { buildApp } from '../src/http/app.js';
import type * as Middleware from '../src/modules/identity/http/middleware.js';
import { PASS, call, openHarness, type Harness } from './support/core-it.js';
import { FOUNDING_BETA_ID, openSeatHeadroom, seatsTakenNow } from './support/campaign-seats-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Failing control: the credential members of a route are ignored (the hash covers the raw body, as before). */
const off = vi.hoisted(() => ({ credentialFields: false }));
vi.mock('../src/modules/identity/http/middleware.js', async (importOriginal) => {
  const real = await importOriginal<typeof Middleware>();
  return {
    ...real,
    idempotency:
      (store: Parameters<typeof real.idempotency>[0]) =>
      (...a: Parameters<ReturnType<typeof real.idempotency>>) =>
        real.idempotency(store)(a[0], a[1], off.credentialFields ? undefined : a[2]),
  };
});

const REFUSED = 'not-a-passed-token';

/** [T8-P12][ADR-S-T8-11 item 1] a retry of a create under the same Idempotency-Key carries a fresh Turnstile token: it replays, and it never creates. */
describe('[T8-P12][ADR-S-T8-11] the Turnstile token is not part of the idempotent request', () => {
  let h: Harness;
  let cat: Catalog;
  let restoreCap: (() => void) | undefined;
  const buyers: string[] = [];
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', CAMPAIGNS_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    restoreCap = openSeatHeadroom(20);
  });
  afterAll(async () => {
    if (buyers.length > 0)
      adminSql(
        `UPDATE commerce."order" SET status = 'CANCELLED', close_reason = 'OPS'
          WHERE status IN ('PENDING_PAYMENT','PENDING_PARENT') AND applicant_id IN (${buyers.map((id) => `'${id}'`).join(',')})`,
      );
    restoreCap?.();
    await h?.close();
  });
  const c = commerceIt(() => h);
  const items = (): CartItem[] => [cat.t2, cat.t3];
  const db = () => h.runtime.db;

  const ROUTES = [
    { path: '/api/v1/orders', extra: () => ({ attestations: attestations() }) },
    { path: '/api/v1/orders/parent-link', extra: () => ({}) },
  ] as const;

  const start = async (route: (typeof ROUTES)[number]) => {
    const s = await c.buyer(`p12-idem-${randomUUID().slice(0, 6)}`);
    buyers.push(s.applicantId);
    const quoteId = (await c.quoteOk(s, items()))['quote_id'];
    const ip = `198.51.${String(randomInt(0, 255))}.${String(randomInt(1, 254))}`;
    const create = (key: string, token: string, over: Record<string, unknown> = {}, on: Harness = h) =>
      call(on, 'POST', route.path, {
        token: s.accessToken,
        idem: key,
        ip,
        body: { quote_id: quoteId, ...route.extra(), turnstile_token: token, ...over },
        headers: { 'x-test-ip-country': 'AZ' },
      });
    const orderIds = async () =>
      (
        await db()
          .selectFrom('commerce.order')
          .select('id')
          .where('applicant_id', '=', s.applicantId)
          .execute()
      ).map((o) => o.id);
    return { s, create, orderIds };
  };

  for (const route of ROUTES) {
    it(`${route.path}: the same key and body with another token replays the created order; the bot check ran once; one order, one seat, one hold signal`, async () => {
      const { create, orderIds } = await start(route);
      const verify = vi.spyOn(h.runtime.adapters.bot, 'verify');
      try {
        const key = randomUUID();
        const seats = seatsTakenNow();
        const first = await create(key, PASS);
        expect(first.status, JSON.stringify(first.body)).toBe(201);
        const orderId = String(first.body['order_id']);
        expect((await c.orderRow(orderId)).campaign_id).toBe(FOUNDING_BETA_ID);
        const again = await create(key, REFUSED);
        expect(again.status, JSON.stringify(again.body)).toBe(201);
        expect(again.headers.get('idempotent-replayed')).toBe('redacted');
        expect(again.body['order_id']).toBe(orderId);
        expect(verify).toHaveBeenCalledTimes(1);
        expect(await orderIds()).toEqual([orderId]);
        expect(seatsTakenNow()).toBe(seats + 1);
        const signals = await db()
          .selectFrom('commerce.campaign_hold_signal')
          .select('order_id')
          .where('order_id', '=', orderId)
          .execute();
        expect(signals).toHaveLength(1);
      } finally {
        verify.mockRestore();
      }
    });

    it(`${route.path}: another quote under the same key is still 409 IDEMPOTENCY_KEY_REUSED`, async () => {
      const { create, orderIds } = await start(route);
      const key = randomUUID();
      expect((await create(key, PASS)).status).toBe(201);
      const other = await create(key, REFUSED, { quote_id: randomUUID() });
      expect([other.status, other.body['code']]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
      expect(await orderIds()).toHaveLength(1);
    });

    it(`${route.path}: CONTROL (bot check): a new key with a refused token is 403 TURNSTILE_FAILED, with no order and no seat`, async () => {
      const { create, orderIds } = await start(route);
      const seats = seatsTakenNow();
      const refused = await create(randomUUID(), REFUSED);
      expect([refused.status, refused.body['code']]).toEqual([403, 'TURNSTILE_FAILED']);
      expect(await orderIds()).toEqual([]);
      expect(seatsTakenNow()).toBe(seats);
    });

    it(`${route.path}: CONTROL (the option): with the raw body hashed the retry with a fresh token is 409`, async () => {
      const { create } = await start(route);
      const key = randomUUID();
      off.credentialFields = true;
      try {
        const raw: Harness = { ...h, app: buildApp(h.runtime).app };
        expect((await create(key, PASS, {}, raw)).status).toBe(201);
        const again = await create(key, REFUSED, {}, raw);
        expect([again.status, again.body['code']]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
      } finally {
        off.credentialFields = false;
      }
    });
  }
});
