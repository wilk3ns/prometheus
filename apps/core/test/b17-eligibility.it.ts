import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-B17][M-3][A6] The eligibility match is enforced on the quote AND inside T-CREATE in one SQL statement, there is
 * no bypass branch, and the profile version the cart was matched under is frozen in `order.priced_inputs_json`.
 */
describe('[T4-B17] eligibility match gate and matched_profile_version freeze', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  it('a programme without a match row is OUT_OF_CATALOG on the quote (no bypass)', async () => {
    const s = await c.buyer('b17-unmatched');
    await c.eligible(s.applicantId, [cat.t2]); // profile + match for t2 only
    const r = await call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: { items: [cat.t2, cat.t3] },
    });
    expect(r.status).toBe(422);
    expect(r.body['code']).toBe('OUT_OF_CATALOG');
  });

  it('an account without any academic profile cannot buy anything', async () => {
    const s = await c.buyer('b17-noprofile');
    const r = await call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: { items: [cat.t2, cat.t3] },
    });
    expect(r.status).toBe(422);
    expect(r.body['code']).toBe('OUT_OF_CATALOG');
  });

  it('T-CREATE freezes matched_profile_version; a profile bump between quote and order refuses the order', async () => {
    const s = await c.buyer('b17-freeze');
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const ok = await c.order(s, q['quote_id']);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const frozen = await sql<{ v: string | null }>`
      SELECT priced_inputs_json->>'matched_profile_version' AS v FROM commerce."order"
       WHERE id = ${String(ok.body['order_id'])}::uuid`.execute(h.runtime.db);
    expect(frozen.rows[0]?.v).toBe('1');

    const s2 = await c.buyer('b17-bump');
    const q2 = await c.quoteOk(s2, [cat.t2, cat.t3]);
    // the student re-runs intake: the profile version moves on and the old matches no longer count
    await sql`UPDATE intake.academic_profile SET profile_version = profile_version + 1
               WHERE applicant_id = ${s2.applicantId}::uuid`.execute(h.runtime.db);
    const stale = await c.order(s2, q2['quote_id']);
    expect(stale.status).toBe(422);
    expect(stale.body['code']).toBe('OUT_OF_CATALOG');
    const orders = await sql<{ n: string }>`
      SELECT count(*) AS n FROM commerce."order" WHERE applicant_id = ${s2.applicantId}::uuid`.execute(
      h.runtime.db,
    );
    expect(orders.rows[0]?.n).toBe('0');
  });
});
