import { describe, expect, it } from 'vitest';
import { CHECK_0037_QUERIES, runPreflight } from '../../../scripts/db-rollback-preflights.mjs';

/**
 * [ENG-T8 P10] the 0037 rollback preflight: any campaign state refuses the rollback, by name and count. The SQL itself is the `down` migration's own condition; `rollback-preflight.it.ts` runs the
 * rollback on a throwaway cluster.
 */
const VERSION = '2026121900037';

describe('[ENG-T8][P10] rollback preflight of 0037', () => {
  it('a database with no back-office campaign state may roll back', () => {
    expect(runPreflight(() => '0', 'db', VERSION)).toBeUndefined();
  });
  it('every condition on its own refuses with its name (control of each query)', () => {
    for (const [name, query] of CHECK_0037_QUERIES) {
      const refusal = runPreflight((_db: string, sql: string) => (sql === query ? '2' : '0'), 'db', VERSION);
      expect(refusal).toEqual({
        code: 'ROLLBACK_PREFLIGHT_0037_CAMPAIGN_STATE_EXISTS',
        detail: `${name}=2`,
      });
    }
  });
});
