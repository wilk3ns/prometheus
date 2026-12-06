import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const repo = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');

/** The `sql` fenced block of ENG-T4 that carries the 0006 DDL (the one that creates `commerce.settlement_mutex`). */
function specDdl(): string {
  const vault = process.env['PROMETHEUS_VAULT_DIR'];
  if (vault === undefined || !isAbsolute(vault)) throw new Error('PROMETHEUS_VAULT_DIR is required');
  const lines = readFileSync(join(vault, 'engineering', '02-active-tranche.md'), 'utf8').split('\n');
  const marker = lines.findIndex((l) => l.startsWith('CREATE TABLE commerce.settlement_mutex'));
  if (marker < 0) throw new Error('0006 DDL block not found in ENG-T4');
  let start = marker;
  while (!lines[start]?.startsWith('```sql')) start -= 1;
  let end = marker;
  while (!lines[end]?.startsWith('```')) end += 1;
  return `${lines.slice(start + 1, end).join('\n')}\n`;
}

/** [T4-G2][E-K] migration 0006 is the ENG-T4 DDL byte for byte; schema.sql carries its objects. */
describe('[T4-G2][E-K] 0006 migration vs ENG-T4 DDL', () => {
  const file = repo('db/migrations/2026120100006_t4_settlement_driver_and_hardening.sql');
  it('the spec DDL block hashes to the applied migration file; a one-byte alteration does not (control)', () => {
    const doc = specDdl();
    expect(sha(doc)).toBe(sha(file));
    expect(sha(doc.replace('15s', '16s'))).not.toBe(sha(file));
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
