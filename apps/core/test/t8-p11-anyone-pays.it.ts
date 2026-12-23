import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  completionBody,
  openHarness,
  signInOidc,
  uniqueEmail,
  type Harness,
} from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [founder directive 2026-12-17] "Anyone anywhere can pay": neither the checkout nor the settlement looks at where the
 * payer is. The location facts are still written as evidence, always ACCEPTED. The student's own sign-up confirmation
 * (no EU-27 citizenship or residence) is a different rule and stays.
 */
describe('[T8-P11][GR-TAX-023] anyone anywhere can pay; the location is recorded, never judged', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      CAMPAIGNS_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  const PAYERS = [
    {
      name: 'a German IP and a German card',
      headers: { 'x-test-ip-country': 'DE' },
      card: 'DE',
      ip: 'DE',
      vpn: false,
    },
    {
      name: 'Tor',
      headers: { 'x-test-ip-country': 'T1', 'x-test-vpn': '1' },
      card: 'DE',
      // `T1` is not a letter pair: the local edge reports no country, and the VPN flag
      ip: null,
      vpn: true,
    },
    {
      name: 'an unknown country',
      headers: { 'x-test-ip-country': '' },
      card: 'AZ',
      ip: null,
      vpn: false,
    },
  ];

  it.each(PAYERS)(
    '$name: the order is created, paid, and the evidence is written ACCEPTED',
    async (payer) => {
      const s = await c.buyer(`anyone-${randomUUID().slice(0, 6)}`);
      const q = await c.quoteOk(s, [cat.t2, cat.t3]);
      const o = await c.order(s, q['quote_id'], {}, payer.headers);
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      const row = await c.orderRow(String(o.body['order_id']));
      expect(await c.payStatus(row.provider_payment_intent_id ?? '', { cardCountry: payer.card })).toBe(
        'PAID',
      );
      await c.settle();

      const evidence = await h.runtime.db
        .selectFrom('compliance.non_eu_vat_evidence')
        .select(['evidence_phase', 'outcome', 'ip_country', 'card_bin_country', 'vpn_detected'])
        .where('order_id', '=', row.id)
        .execute();
      expect(evidence.map((e) => e.outcome)).toEqual(evidence.map(() => 'ACCEPTED'));
      expect(evidence).toContainEqual(
        expect.objectContaining({
          evidence_phase: 'CHECKOUT',
          ip_country: payer.ip,
          vpn_detected: payer.vpn,
        }),
      );
      expect(evidence).toContainEqual(expect.objectContaining({ card_bin_country: payer.card }));
    },
  );

  it('CONTROL: an EU-resident sign-up is still refused', async () => {
    const s = await signInOidc(h, 'GOOGLE', `eu-${randomUUID()}`, uniqueEmail('eu'));
    const r = await call(h, 'PUT', '/api/v1/profile/completion', {
      token: s.accessToken,
      body: completionBody({ residence_country: 'DE' }),
    });
    expect(r.status).toBe(403);
    expect(r.body['code']).toBe('EU_RESIDENCY_NOT_SUPPORTED');
  });
});
