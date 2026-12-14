import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { call, openHarness, type Harness } from './support/core-it.js';

/**
 * [T7 M-P][ADR-S-T7-23 (e)][guardrails: finance/02 section 3 (the price in force is the one a quote shows and an order is charged), ENG-T4 section 3 (a stale quote is a 409, never a silent re-price)] how the checkout and the
 * anonymous quote consume a price list: the figures come from the list in force, every order is pinned to the list it was priced from, a quote from before a flip is refused with PRICE_CHANGED, and the public quote's cache never outlives the
 * next scheduled list.
 */
describe('[T7-M-P][ADR-23] the quote, the order and the cache follow the price list in force', () => {
  let h: Harness;
  let cat: Catalog;
  const q = (text: string): string => adminSql(text);
  const created: string[] = [];
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    // a list this file put in force or scheduled must not leak into the next file: SCHEDULED -> CANCELLED is the one transition the trigger allows
    for (const id of created)
      q(`UPDATE commerce.price_set SET status = 'CANCELLED' WHERE id = '${id}' AND status = 'SCHEDULED'`);
    await h?.close();
  });
  const c = commerceIt(() => h);
  const activeId = (): string => q(`SELECT id FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE')`);
  /** A list as the migration seeds one (no proposer): the way a test schedules without the back-office route, whose own ITs are t7-mp-price-sets. */
  const schedule = (t1: number, t2: number, t3: number, effectiveFrom: string): string => {
    const id = randomUUID();
    q(`INSERT INTO commerce.price_set (id, catalog, t1_eur_cents, t2_eur_cents, t3_eur_cents, effective_from, status, source, reason_code, payload_sha256)
       VALUES ('${id}', 'OPTION_C_VAT_INCLUSIVE', ${t1}, ${t2}, ${t3}, ${effectiveFrom}, 'SCHEDULED', 'SEED', 'SEED_CATALOG', repeat('0', 64))`);
    created.push(id);
    return id;
  };
  const retire = (id: string): void =>
    void q(`UPDATE commerce.price_set SET status = 'CANCELLED' WHERE id = '${id}'`);

  it('the public quote names its price list and gives every line its own AZN figure (ceil of cash x 1.88, from the server)', async () => {
    const res = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T2,T2,T2,T1');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body['price_set_id']).toBe(activeId());
    for (const l of res.body['lines'] as { effective_cash_eur_cents: number; approx_azn: number }[])
      expect(l.approx_azn).toBe(Math.ceil((l.effective_cash_eur_cents * 1.88) / 100));
  });

  it('the public quote cache is a minute, but never past the instant the next scheduled list takes effect (control: with none scheduled it is the full minute)', async () => {
    const plain = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T2,T2,T2,T1');
    expect(plain.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=60');
    const next = schedule(5_000, 7_300, 9_600, `now() + interval '30 seconds'`);
    const soon = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T2,T2,T2,T1');
    const age = Number(/max-age=(\d+)/.exec(soon.headers.get('cache-control') ?? '')?.[1]);
    expect(age).toBeGreaterThan(0);
    expect(age).toBeLessThanOrEqual(30);
    expect(soon.body['price_set_id'], 'not in force yet').toBe(activeId());
    retire(next);
  });

  it('a quote from before a list flip is a 409 PRICE_CHANGED (never a silent re-price); a fresh quote prices from the new list and its order is pinned to it; the earlier order keeps its own', async () => {
    const before = activeId();
    const s = await c.buyer('mp-flip');
    const stale = await c.quoteOk(s, [cat.t2, cat.t3]);
    // CONTROL: with the list unchanged the same quote becomes an order
    const control = await c.order(s, stale['quote_id']);
    expect(control.status, JSON.stringify(control.body)).toBe(201);
    expect(
      q(`SELECT price_set_id FROM commerce."order" WHERE id = '${String(control.body['order_id'])}'`),
    ).toBe(before);
    const s2 = await c.buyer('mp-flip-2');
    const stale2 = await c.quoteOk(s2, [cat.t2, cat.t3]);
    const flipped = schedule(5_000, 7_300, 9_600, `now() - interval '1 second'`);
    expect(activeId()).toBe(flipped);
    const refused = await c.order(s2, stale2['quote_id']);
    expect([refused.status, refused.body['code']], JSON.stringify(refused.body)).toEqual([
      409,
      'PRICE_CHANGED',
    ]);
    const fresh = await c.quoteOk(s2, [cat.t2, cat.t3]);
    expect(fresh['list_subtotal_eur_cents']).toBe(7_300 + 9_600);
    const placed = await c.order(s2, fresh['quote_id']);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(
      q(`SELECT price_set_id FROM commerce."order" WHERE id = '${String(placed.body['order_id'])}'`),
    ).toBe(flipped);
    // the first order is not re-priced by the flip
    expect(
      q(
        `SELECT price_set_id || '|' || list_subtotal_eur_cents FROM commerce."order" WHERE id = '${String(control.body['order_id'])}'`,
      ),
    ).toBe(`${before}|${7_200 + 9_500}`);
    retire(flipped);
    expect(activeId()).toBe(before);
  });
});
