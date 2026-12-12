import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { sql } from 'kysely';
import { openHarness } from './support/core-it.js';
import { readInstanceEpoch } from '../src/modules/ops/index.js';

/**
 * [T6-M-B1][TC-19 F-12][TC-MA3B-C1] migration 0019 on a real database: the EU SKUs the counselor is priced from (retrieved from the vendors'
 * public price sources on 2026-12-09, cited in the migration) and the one-row instance epoch of the blueprint cache.
 */
describe('[T6-M-B1] 0019: counselor rate card and instance epoch', () => {
  const rate = (provider: string, sku: string, unit: string): string =>
    adminSql(
      `SELECT usd_per_unit::text FROM econ.rate_card WHERE provider = '${provider}' AND model_or_sku = '${sku}' AND unit = '${unit}' AND valid_from = '2026-12-09'`,
    );

  it('seeds exactly the 4 EU SKUs x input/output at the prices of the cited sources', () => {
    expect(
      adminSql(
        "SELECT count(*) FROM econ.rate_card WHERE valid_from = '2026-12-09' AND provider IN ('vertex-ai-eu','azure-openai-eu')",
      ),
    ).toBe('8');
    expect(rate('vertex-ai-eu', 'gemini-2.5-flash-lite', 'INPUT_1M_TOKENS')).toBe('0.100000');
    expect(rate('vertex-ai-eu', 'gemini-2.5-flash-lite', 'OUTPUT_1M_TOKENS')).toBe('0.400000');
    expect(rate('azure-openai-eu', 'gpt-4.1-mini', 'INPUT_1M_TOKENS')).toBe('0.440000');
    expect(rate('azure-openai-eu', 'gpt-4.1-mini', 'OUTPUT_1M_TOKENS')).toBe('1.760000');
    expect(rate('azure-openai-eu', 'gpt-4o-mini', 'INPUT_1M_TOKENS')).toBe('0.165000');
    expect(rate('azure-openai-eu', 'gpt-4o-mini', 'OUTPUT_1M_TOKENS')).toBe('0.660000');
  });

  it('CONTROL: the 2026-01-01 list-price rows of 0003 are untouched', () => {
    expect(adminSql("SELECT count(*) FROM econ.rate_card WHERE valid_from = '2026-01-01'")).toBe('12');
  });

  it('the instance epoch is one row; core reads it; the runtime role cannot write it, and a second row is impossible', async () => {
    expect(adminSql('SELECT count(*) FROM ops.instance_epoch')).toBe('1');
    expect(() => adminSql('INSERT INTO ops.instance_epoch (id) VALUES (gen_random_uuid())')).toThrow();
    const h = await openHarness();
    try {
      const epoch = await readInstanceEpoch(h.runtime.db);
      expect(epoch).toBe(adminSql('SELECT id::text FROM ops.instance_epoch'));
      expect(epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      for (const statement of [
        sql`INSERT INTO ops.instance_epoch (id) VALUES ('00000000-0000-4000-8000-000000000001')`,
        sql`UPDATE ops.instance_epoch SET id = '00000000-0000-4000-8000-000000000001'`,
        sql`DELETE FROM ops.instance_epoch`,
      ])
        await expect(statement.execute(h.runtime.db)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await h.close();
    }
  });
});
