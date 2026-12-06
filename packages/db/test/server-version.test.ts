import { describe, expect, it } from 'vitest';
import { PostgresVersionError, assertServerVersionNum } from '../src/index.js';

/** [T4-ANNEX-H][L-5] the boot refuses a PostgreSQL older than 17 (no `transaction_timeout` before 17). */
describe('[L-5] PostgreSQL >= 17 boot assertion', () => {
  it.each(['170000', '170004', '180001'])('accepts server_version_num %s', (v) => {
    expect(() => assertServerVersionNum(v)).not.toThrow();
  });
  it.each(['160009', '150000', '90600', 'abc', ''])(
    'refuses server_version_num %s (failing control)',
    (v) => {
      expect(() => assertServerVersionNum(v)).toThrow(PostgresVersionError);
    },
  );
  it('refuses a missing value', () => {
    expect(() => assertServerVersionNum(undefined)).toThrow(PostgresVersionError);
  });
});
