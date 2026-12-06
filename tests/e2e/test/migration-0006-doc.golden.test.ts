import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const repo = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');

/**
 * SHA-256 of migration 0006 as merged with T4 (`8202ce2`), when it equalled the ENG-T4 DDL block byte for byte. The vault's
 * active tranche document is ENG-T5 since the T5 launch (the ENG-T4 block is no longer there to compare against), so the
 * frozen-migration property (ENG-T5 section 0 rule 6: applied migrations are never edited) is pinned to this digest.
 */
const FROZEN_0006_SHA256 = '0a1c2409e4883a6db4b560b9bbaefc832fb39d66c5c060f6aebdf1c0c8577fee';

/** [T4-G2][E-K][T5-H7] migration 0006 is frozen; schema.sql carries its objects. */
describe('[T4-G2][E-K] 0006 migration is frozen (formerly: vs the ENG-T4 DDL block)', () => {
  const file = repo('db/migrations/2026120100006_t4_settlement_driver_and_hardening.sql');
  it('the applied migration file still hashes to the digest it had when it equalled the ENG-T4 DDL; a one-byte alteration does not (control)', () => {
    expect(sha(file)).toBe(FROZEN_0006_SHA256);
    expect(sha(file.replace('15s', '16s'))).not.toBe(FROZEN_0006_SHA256);
  });
  it('db/schema.sql contains every 0006 object (L-1: it is regenerated at M-A)', () => {
    const schema = repo('db/schema.sql');
    for (const o of [
      'settlement_mutex',
      'settlement_obligation',
      'settlement_resolution_audit',
      'idx_order_quote',
      'credit_clawback_up_to',
      'credit_release_after_refund',
    ])
      expect(schema, o).toContain(o);
  });
});
