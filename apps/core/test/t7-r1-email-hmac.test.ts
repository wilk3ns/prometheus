import { describe, expect, it } from 'vitest';
import { directorySearchKeys } from '../src/composition/ops-api.js';
import { IdentityCrypto, canonicalEmail, emailCanonicalHmac } from '../src/modules/identity/index.js';

/**
 * [T7 R1 C2 MED-2][guardrails: U-5 zero-PII directory search] the back-office lookup and the identity module derive `email_canonical_hmac` through ONE primitive: byte equality with the path that writes it, and the
 * same pepper length refusal. A change to the derivation moves both or turns these red.
 */
const PEPPER = 'p'.repeat(48);
const identity = new IdentityCrypto({ email: PEPPER, anchor: 'a'.repeat(40), ip: 'i'.repeat(40) });

describe('[T7 R1 C2 MED-2] one e-mail canonical-HMAC primitive', () => {
  const keys = directorySearchKeys({ emailPepper: PEPPER, auditKey: 'k'.repeat(40) });

  it('the directory search derives exactly the value the identity module stores, for every spelling of one address', () => {
    for (const typed of [
      'Ada.Lovelace@Example.TEST',
      '  ada.lovelace@example.test ',
      'ADA.LOVELACE@EXAMPLE.TEST',
    ]) {
      expect(keys.emailHmac(keys.canonicalEmail(typed))).toBe(identity.emailHmac(canonicalEmail(typed)));
    }
    expect(keys.emailHmac('x@y.test')).toBe(emailCanonicalHmac(PEPPER, 'x@y.test'));
  });

  it('FAILING CONTROL: another address or another pepper is another digest', () => {
    expect(keys.emailHmac('a@y.test')).not.toBe(keys.emailHmac('b@y.test'));
    expect(emailCanonicalHmac('q'.repeat(48), 'a@y.test')).not.toBe(emailCanonicalHmac(PEPPER, 'a@y.test'));
  });

  it('a pepper under 32 characters is refused by the primitive: the identity module and the directory search alike', () => {
    expect(() => emailCanonicalHmac('short', 'a@y.test')).toThrow(RangeError);
    expect(() =>
      directorySearchKeys({ emailPepper: 'short', auditKey: 'k'.repeat(40) }).emailHmac('a@y.test'),
    ).toThrow(RangeError);
    // CONTROL: exactly 32 characters is accepted
    expect(emailCanonicalHmac('s'.repeat(32), 'a@y.test')).toMatch(/^[0-9a-f]{64}$/);
  });
});
