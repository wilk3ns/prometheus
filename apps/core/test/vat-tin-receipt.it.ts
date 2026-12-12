import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { openHarness, type Harness } from './support/core-it.js';
import { captureEvents } from './support/voice-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** [T4-G6][consult-2 Q1][R-12] the AZ inclusive receipt carries the configured Tax ID verbatim inside the COPY-U1 footer. */
describe('[T4-G6] AZ inclusive receipt: vat_tin_used and footer', () => {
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

  it('stores vat_tin_used in the PII-free snapshot and prints the TIN in the receipt mail', async () => {
    const send = vi.spyOn(h.runtime.adapters.mail, 'send');
    try {
      const s = await c.buyer('q1-az');
      const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
      expect(await c.payStatus(intentId)).toBe('PAID');
      await c.settle();
      await c.flushMail();
      const snap = await sql<{ tin: string | null; footer: string | null }>`
        SELECT receipt_snapshot_json->>'vat_tin_used' AS tin, receipt_snapshot_json->>'tax_footer' AS footer
          FROM commerce."order" WHERE id = ${orderId}::uuid`.execute(h.runtime.db);
      expect(snap.rows[0]?.tin).toBe('AZ1234567890');
      expect(snap.rows[0]?.footer).toContain('AZ1234567890');
      const html = send.mock.calls.map((x) => x[0].html).find((x) => x.includes('AZ1234567890'));
      expect(html).toBeDefined();
    } finally {
      send.mockRestore();
    }
  });

  it('[consult-2 Q1] a VAT-bearing order whose jurisdiction has no configured TIN at PAID still commits (money is taken): null TIN, P0 VAT_TIN_MISSING_AT_PAID', async () => {
    const s = await c.buyer('q1-missing-tin');
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    // config changed between quote and PAY, simulated on the row: the order now belongs to a jurisdiction without a TIN
    adminSql(
      `UPDATE commerce.order SET tax_jurisdiction = 'KZ' WHERE id = '${orderId}' AND vat_eur_cents > 0`,
    );
    const events = captureEvents();
    try {
      expect(await c.payStatus(intentId)).toBe('PAID');
    } finally {
      events.restore();
    }
    const missing = events.named('VAT_TIN_MISSING_AT_PAID').filter((e) => e['orderId'] === orderId);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ severity: 'P0', jurisdiction: 'KZ' });
    const row = await sql<{ tin: string | null }>`
      SELECT receipt_snapshot_json->>'vat_tin_used' AS tin FROM commerce."order" WHERE id = ${orderId}::uuid`.execute(
      h.runtime.db,
    );
    expect(row.rows[0]?.tin).toBeNull();
  });
});
