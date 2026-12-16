import { describe, expect, it } from 'vitest';
import {
  assertGeoSourceForPayments,
  ConfigError,
  EDGE_MODES,
  edgeSuppliesCountry,
  type EdgeMode,
} from '../src/index.js';

/**
 * [P5b-2 geo][GEO-AZURE s1] which edge tells the core the client country, and the boot rule that follows: payments with a live key need such an edge. Table: edge mode x payments x key prefix.
 */
const KEYS = [
  ['sk_test_abc', false],
  ['rk_test_abc', false],
  ['sk_live_abc', true],
  ['rk_live_abc', true],
  ['pk_test_abc', true],
  ['whatever', true],
  ['', true],
] as const;

describe('[P5b-2 geo] edgeSuppliesCountry', () => {
  it.each(EDGE_MODES)('%s', (mode) => {
    expect(edgeSuppliesCountry(mode)).toBe(mode === 'cloudflare');
  });
});

describe('[P5b-2 geo] assertGeoSourceForPayments', () => {
  const refused = (edgeMode: EdgeMode, payments: boolean, key: string): boolean => {
    try {
      assertGeoSourceForPayments({ payments, edgeMode }, key);
      return false;
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      expect(error.codes).toEqual(['GEO_SOURCE_REQUIRED_FOR_PAYMENTS']);
      expect(error.message).not.toContain(key === '' ? '\u0000' : key);
      return true;
    }
  };

  it('refuses exactly: payments on, no country source, and a key that is not a test key (an unknown prefix is live)', () => {
    let refusals = 0;
    for (const edge of EDGE_MODES)
      for (const payments of [true, false])
        for (const [key, isLive] of KEYS) {
          const want = payments && edge !== 'cloudflare' && isLive;
          expect(refused(edge, payments, key), `${edge} payments=${String(payments)} key=${key}`).toBe(want);
          if (want) refusals += 1;
        }
    // the table is not vacuous: acme and localhost refuse the five live-looking keys with payments on
    expect(refusals).toBe(10);
  });

  it('a key with surrounding whitespace (a secret file newline) is read trimmed', () => {
    expect(refused('acme', true, 'sk_test_abc\n')).toBe(false);
    expect(refused('acme', true, '\nsk_live_abc\n')).toBe(true);
  });
});
