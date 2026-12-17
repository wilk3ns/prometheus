import { describe, expect, it } from 'vitest';
import { runPreflight } from '../../../scripts/db-rollback-preflights.mjs';

/**
 * [ENG-T8 P8a] the 0035 down drops `compliance.erasure_ledger`, the only evidence that an erasure happened. Its preflight refuses the rollback once the ledger holds a row or an Art. 9 withdrawal
 * is on record, unless the database is a scratch one (an `_it` / `_migcheck` name AND no order: reviewer P2 N-1). A fake query function stands in for the database.
 */
const V0035 = '2026121900035';
const counts =
  (ledger: number, withdrawals: number, orders = 0) =>
  (_db: string, sql: string) =>
    sql.includes('commerce."order"')
      ? String(orders)
      : sql.includes('erasure_ledger')
        ? String(ledger)
        : String(withdrawals);

describe('[ENG-T8 P8a] the 0035 rollback preflight', () => {
  it('refuses a real database holding erasure evidence, naming each source with its count and nothing else', () => {
    expect(runPreflight(counts(3, 0), 'prometheus', V0035)).toEqual({
      code: 'ROLLBACK_PREFLIGHT_0035_ERASURE_EVIDENCE_EXISTS',
      detail: 'ERASURE_LEDGER_ROWS=3',
    });
    expect(runPreflight(counts(0, 2), 'prometheus', V0035)?.detail).toBe('ART9_WITHDRAWALS=2');
    expect(runPreflight(counts(1, 4), 'prometheus', V0035)?.detail).toBe(
      'ERASURE_LEDGER_ROWS=1, ART9_WITHDRAWALS=4',
    );
  });
  it('CONTROL: allows an empty real database, and a scratch database holding evidence', () => {
    expect(runPreflight(counts(0, 0), 'prometheus', V0035)).toBeUndefined();
    expect(runPreflight(counts(9, 9), 'prometheus_it', V0035)).toBeUndefined();
    expect(runPreflight(counts(9, 9), 'prometheus_t8p8a_it_migcheck_at0034', V0035)).toBeUndefined();
    // N-1: a scratch NAME with an order in it is a real database
    expect(runPreflight(counts(9, 0, 1), 'prometheus_it', V0035)?.detail).toBe('ERASURE_LEDGER_ROWS=9');
  });
});
