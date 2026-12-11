import { describe, expect, it } from 'vitest';
import { validateAllowlistHost } from '../src/index.js';
import { PSL_ICANN_RULES, PSL_PRIVATE_RULES, PSL_SOURCE } from '../src/psl/psl-data.js';

/**
 * [T6 M-C2b][R3] the vendored list itself. Skipped while public_suffix_list.dat is not vendored (psl-data.ts is the placeholder); the day it is generated
 * these rows measure the real list against the false negatives of the embedded approximation.
 */
const vendored = PSL_ICANN_RULES.length > 0;
const refusal = (host: string): string | undefined => {
  const v = validateAllowlistHost(host, { publicBaseDomain: 'prometheus.example.org' });
  return v.ok ? undefined : v.code;
};

describe.skipIf(!vendored)('[T6-M-C2b][G8] the vendored Public Suffix List', () => {
  it('has both sections and a header', () => {
    expect(PSL_ICANN_RULES.length).toBeGreaterThan(5000);
    expect(PSL_PRIVATE_RULES.length).toBeGreaterThan(1000);
    expect(PSL_SOURCE.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(['krakow.pl', 'waw.pl', 'milano.it', 'lombardia.it', 'agrar.hu'])(
    '%s is a public suffix',
    (host) => {
      expect(refusal(host)).toBe('HOST_PUBLIC_SUFFIX');
    },
  );

  it.each(['herokuapp.com', 'web.app', 'firebaseapp.com', 'blogspot.com', 'r2.dev', 'onrender.com'])(
    'a tenant under %s is shared hosting',
    (suffix) => {
      expect(refusal(`tenant.${suffix}`)).toBe('HOST_SHARED_HOSTING');
    },
  );

  it.each(['pw.edu.pl', 'polimi.it', 'tum.de', 'elte.hu', 'itu.edu.tr'])(
    'CONTROL: %s is accepted',
    (host) => {
      expect(refusal(host)).toBeUndefined();
    },
  );
});
