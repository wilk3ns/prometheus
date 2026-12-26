import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PASS,
  call,
  completedAccount,
  openHarness,
  randomIp,
  type Harness,
  type Session,
} from './support/core-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T7-M-0.2][M-A3 gaps a, b, c; ENG-T4 section 4.2][guardrails: capability token, zero PII, tarpit on a token that names nothing] the three contracts the pay. screen needed: named lines on `/pay/resolve`, a
 * PII-free PAID vs EXPIRED answer on the 410, and the parent's own `/pay/status` read.
 */
describe('[T7-M-0.2] pay. contracts: named lines, 410 PAID vs EXPIRED, /pay/status', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ STRIPE_WEBHOOK_AWAIT_MS: '15000' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  const parentLink = async (s: Session) => {
    const q = await c.quoteOk(s, [cat.t1, cat.t3]);
    const r = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      // while FOUNDING_BETA has seats the quote is campaign-priced and needs a passed Turnstile check; harmless on any other
      body: { quote_id: q['quote_id'], turnstile_token: PASS },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return {
      orderId: String(r.body['order_id']),
      token: String(r.body['share_url']).split('#')[1] ?? '',
      pricedSha256: q['priced_sha256'],
    };
  };
  const post = (path: string, token: string, ip = randomIp()) =>
    call(h, 'POST', `/api/v1/pay/${path}`, { body: { token }, ip });
  const PII = /Aysel|Mammadova|@|\+994/;

  it('(a) every line names its university and programme and carries the programme page; the names are the Wiki rows, never empty', async () => {
    const s = await completedAccount(h, 'pay-lines');
    const link = await parentLink(s);
    const res = await post('resolve', link.token);
    expect(res.status).toBe(200);
    const lines = res.body['lines'] as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(String(line['university_name']).length, JSON.stringify(line)).toBeGreaterThan(0);
      expect(String(line['program_name']).length).toBeGreaterThan(0);
      expect(String(line['source_url'])).toMatch(/^https:\/\//);
      expect(typeof line['unit_price_eur_cents']).toBe('number');
    }
    const row = lines.find((l) => l['program_id'] === cat.t1.program_id);
    expect(row?.['program_name']).toBe(
      adminSql(`SELECT name_en FROM wiki.program WHERE id = '${cat.t1.program_id}'`),
    );
    expect(row?.['university_name']).toBe(
      adminSql(
        `SELECT u.name_en FROM wiki.program p JOIN wiki.university u ON u.id = p.university_id WHERE p.id = '${cat.t1.program_id}'`,
      ),
    );
  });

  it('(b) 410 says PAID for a settled order and EXPIRED for a revoked link or an unknown token; neither carries a person', async () => {
    const s = await completedAccount(h, 'pay-gone');
    const link = await parentLink(s);
    const regen = await call(h, 'POST', `/api/v1/orders/${link.orderId}/share-link/regenerate`, {
      token: s.accessToken,
      idem: true,
    });
    const revoked = await post('resolve', link.token);
    expect([revoked.status, revoked.body['code'], revoked.body['detail']]).toEqual([
      410,
      'LINK_GONE',
      'EXPIRED',
    ]);
    const unknown = await post('resolve', 'Z'.repeat(43));
    expect([unknown.status, unknown.body['detail']]).toEqual([410, 'EXPIRED']);
    const fresh = String(regen.body['share_url']).split('#')[1] ?? '';
    const ready = await call(h, 'POST', '/api/v1/pay/checkout', {
      body: {
        token: fresh,
        locale: 'en',
        priced_sha256: link.pricedSha256,
        attestations: attestations('en'),
        idempotency_key: randomUUID(),
      },
      headers: { 'x-test-ip-country': 'AZ' },
    });
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    // CONTROL: before the payment lands the link still resolves
    expect((await post('resolve', fresh)).status).toBe(200);
    await c.pay((await c.orderRow(link.orderId)).provider_payment_intent_id ?? '');
    const paid = await post('resolve', fresh);
    expect([paid.status, paid.body['code'], paid.body['detail']]).toEqual([410, 'LINK_GONE', 'PAID']);
    // a settled order is no probe: the payer reopening the email 6 times from one address is never tarpitted
    const ip = randomIp();
    for (let i = 0; i < 6; i += 1) expect((await post('resolve', fresh, ip)).status).toBe(410);
    expect((await post('status', fresh, ip)).status).toBe(200);
    expect(JSON.stringify([revoked.body, unknown.body, paid.body])).not.toMatch(PII);
  });

  it('(c) /pay/status: OPEN with the order reference, then PAID once the webhook has landed, EXPIRED for a revoked link or an unknown token; never a name', async () => {
    const s = await completedAccount(h, 'pay-status');
    const link = await parentLink(s);
    const open = await post('status', link.token);
    expect(open.status).toBe(200);
    expect(open.headers.get('cache-control')).toBe('no-store');
    expect(open.body).toMatchObject({ state: 'OPEN' });
    expect(String(open.body['order_ref'])).toMatch(/^PRM-/);
    expect(Object.keys(open.body).sort()).toEqual(['order_ref', 'state']);
    const ready = await call(h, 'POST', '/api/v1/pay/checkout', {
      body: {
        token: link.token,
        locale: 'en',
        priced_sha256: link.pricedSha256,
        attestations: attestations('en'),
        idempotency_key: randomUUID(),
      },
      headers: { 'x-test-ip-country': 'AZ' },
    });
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect((await post('status', link.token)).body['state']).toBe('OPEN'); // CONTROL: a started checkout is not a paid order
    await c.pay((await c.orderRow(link.orderId)).provider_payment_intent_id ?? '');
    const paid = await post('status', link.token);
    expect(paid.body).toMatchObject({ state: 'PAID', order_ref: open.body['order_ref'] });
    expect(JSON.stringify(paid.body)).not.toMatch(PII);

    const t = await completedAccount(h, 'pay-status-revoked');
    const other = await parentLink(t);
    await call(h, 'POST', `/api/v1/orders/${other.orderId}/share-link/regenerate`, {
      token: t.accessToken,
      idem: true,
    });
    expect((await post('status', other.token)).body).toEqual({ state: 'EXPIRED', order_ref: null });
    expect((await post('status', 'Y'.repeat(43))).body).toEqual({ state: 'EXPIRED', order_ref: null });
  });

  it('a token that names nothing feeds the per-IP tarpit on /pay/status (5 misses -> 429)', async () => {
    const ip = randomIp();
    for (let i = 0; i < 5; i += 1)
      expect((await post('status', `${'A'.repeat(42)}${i}`, ip)).status).toBe(200);
    expect((await post('status', 'B'.repeat(43), ip)).status).toBe(429);
  });

  it('the request is strict: a missing token, a short token and an extra key are 400', async () => {
    for (const body of [{}, { token: 'short' }, { token: 'A'.repeat(43), extra: 1 }])
      expect((await call(h, 'POST', '/api/v1/pay/status', { body, ip: randomIp() })).status).toBe(400);
  });
});
