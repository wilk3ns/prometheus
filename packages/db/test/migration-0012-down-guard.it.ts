import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { adminSql } from './admin-sql.js';

const MIGRATION = readFileSync(
  fileURLToPath(
    new URL('../../../db/migrations/2026120700012_t5_mc_application_priced_version.sql', import.meta.url),
  ),
  'utf8',
);
const DOWN = MIGRATION.slice(MIGRATION.indexOf('-- migrate:down'));
const GUARD = /DO \$\$\s*BEGIN\s*IF EXISTS[\s\S]*?END \$\$;/.exec(DOWN)?.[0] ?? '';

const A = '00000000-0000-4000-8000-0000000000a1';
const O = '00000000-0000-4000-8000-0000000000b1';
const H = 'a'.repeat(64);
const CREATED = '2026-12-01 10:00:00+00';

/** An order priced at `matched_profile_version = 3`, created at {@link CREATED} (every NOT NULL / CHECK column; FKs are bypassed). */
const ORDER = `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, created_at) VALUES ('${O}', 'PRM-2026-AAAAAAAAAA', 's', 'BETA_PRE_VAT', (SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'), '{"matched_profile_version": 3}', '${H}', 'PENDING_PAYMENT', 'EE', 'PRE_STS_BETA', 100, 100, 100, now(), '${CREATED}')`;
const app = (version: number, at: string, order: string) =>
  `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, priced_profile_version, priced_at) VALUES ('${A}', '${A}', '${order}', '${A}', 'p', '${A}', 's', ${version}, '${at}')`;

/** One seed per refusing branch of the guard, and the rows the order CAN give back (they must pass). */
const REFUSED: Record<string, string[]> = {
  'the order is gone': [app(3, CREATED, A)],
  'a free swap: its own version differs from the order': [ORDER, app(4, CREATED, O)],
  'a free swap: its own time differs from the order': [ORDER, app(3, '2026-12-02 10:00:00+00', O)],
};
const DERIVABLE: string[] = [ORDER, app(3, CREATED, O)];

const CLEAN = [
  'UPDATE apps.application SET priced_profile_version = NULL, priced_at = NULL',
  `DELETE FROM commerce."order" WHERE id = '${O}'`,
];

function run(seeds: readonly string[]): string {
  return adminSql(
    ['BEGIN', 'SET LOCAL session_replication_role = replica', ...CLEAN, ...seeds, GUARD, 'ROLLBACK'].join(
      '; ',
    ),
  );
}

describe('[A6][TC-13 Q1] 0012 down guard (23514) refuses what the order cannot give back', () => {
  it('extracts the guard block from the migration text', () => {
    expect(GUARD).toContain('MIGRATION_0012_DOWN_UNSAFE_DATA_PRESENT');
  });

  it('control: empty and order-derivable data pass', () => {
    expect(() => run([])).not.toThrow();
    expect(() => run(DERIVABLE)).not.toThrow();
  });

  it.each(Object.entries(REFUSED))('%s: refuses the rollback', (_name, seeds) => {
    let message = '';
    try {
      run(seeds);
    } catch (error) {
      message = String((error as { stderr?: string }).stderr ?? error);
    }
    expect(message).toContain('MIGRATION_0012_DOWN_UNSAFE_DATA_PRESENT');
  });

  it('the up section runs as migrator and restores the session role last (H2)', () => {
    const up = MIGRATION.slice(MIGRATION.indexOf('-- migrate:up'), MIGRATION.indexOf('-- migrate:down'));
    const statements = up
      .replace(/--.*$/gm, '')
      .split(/;\s*$/m)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements[0]).toBe('SET LOCAL ROLE migrator');
    expect(statements.at(-1)).toBe('RESET ROLE');
    expect(adminSql("SELECT count(*) FROM public.schema_migrations WHERE version = '2026120700012'")).toBe(
      '1',
    );
  });
});
