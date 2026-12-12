import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { asMigratorRolledBack } from './support/migrator-sql.js';

/**
 * [T6 M-C2b][reviewer C2-L-2][guardrails: G8 step-up, 0021 W "write-once challenge"] the migrator exemption of `ops.guard_webauthn_challenge` rests on "no
 * migrator-owned code inserts a challenge". That is a catalogue fact, so it is a catalogue scan: no function body names an INSERT into
 * `ops.admin_webauthn_challenge` (the ops-api's own INSERT is a plain statement from the application, never a stored function). The scan is reported, and a
 * probe function that DOES insert one is caught by the same scan (non-vacuous), inside a transaction that is rolled back.
 */
const SCAN = String.raw`SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosrc ~* 'insert\s+into\s+("?ops"?\.)?"?admin_webauthn_challenge"?'
   ORDER BY 1`;

describe('[T6-M-C2b][C2-L-2] no stored function inserts an ops.admin_webauthn_challenge row', () => {
  it('the catalogue scan finds none, over every non-system schema', () => {
    const scanned = Number(
      adminSql(
        "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')",
      ),
    );
    expect(scanned).toBeGreaterThan(100);
    expect(adminSql(SCAN)).toBe('');
  });

  it('CONTROL: a probe function that inserts a challenge IS found by the same scan (and leaves nothing behind)', () => {
    const found = asMigratorRolledBack(`
      CREATE FUNCTION ops.zz_probe_challenge_insert() RETURNS void LANGUAGE sql AS $$
        INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, purpose, expires_at) VALUES (repeat('a', 64), 'LOGIN', now()) $$;
      ${SCAN}`);
    expect(found).toEqual(['ops.zz_probe_challenge_insert()']);
    expect(adminSql(SCAN)).toBe('');
  });

  it('the probe is caught however the statement is spelled (case, line breaks, a quoted schema)', () => {
    const spellings = [
      'INSERT   INTO\n  ops.admin_webauthn_challenge',
      'insert into "ops"."admin_webauthn_challenge"',
      'Insert Into admin_webauthn_challenge',
    ];
    for (const spelling of spellings) {
      const found = asMigratorRolledBack(`
        CREATE FUNCTION ops.zz_probe_spelling() RETURNS void LANGUAGE plpgsql AS $$ BEGIN ${spelling} (challenge_sha256) VALUES ('x'); END $$;
        ${SCAN}`);
      expect(found, spelling).toEqual(['ops.zz_probe_spelling()']);
    }
  });
});
