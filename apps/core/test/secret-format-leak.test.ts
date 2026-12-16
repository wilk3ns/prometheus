import { describe, expect, it } from 'vitest';
import { HttpSandboxClient } from '@prometheus/infra-adapters/sandbox';
import { SecretFormatError } from '@prometheus/infra-ports';
import { Es256OpsSessionTokens } from '../src/modules/admin/infra/jwt-ops-session.js';
import { Es256AccessTokens } from '../src/modules/identity/infra/jwt-es256.js';
import { describeBootFailure } from '../src/serve/entry.js';

/**
 * [R1 early read M-2][ADR-S-T8-02] a malformed key file must not put any character of its value into a log or an error. `JSON.parse` quotes the first characters of its input ("Unexpected token 'M',
 * "MHcCAQEEIG"... is not valid JSON"); each loader reduces every failure to a SecretFormatError that names the SECRET and the rule, and the boot line it becomes (exit 2) carries the same.
 */
const PEM_BODY = 'MHcCAQEEIGQZKXJWVYMATERIALzzyyxxwwvvuuttss0123456789ABCDEFGHIJKL';
const MALFORMED: readonly [string, string][] = [
  ['a pasted PEM body', `-----BEGIN EC PRIVATE KEY-----\n${PEM_BODY}\n-----END EC PRIVATE KEY-----`],
  ['a base64 blob', PEM_BODY],
  ['JSON cut short', '{"kty":"EC","crv":"P-256","d":"QZKXJWVDVALUE0123456789'],
  ['valid JSON of another shape', JSON.stringify({ secret: PEM_BODY })],
  [
    'a P-256 JWK whose numbers are not a key',
    JSON.stringify({ kty: 'EC', crv: 'P-256', d: PEM_BODY, x: PEM_BODY, y: PEM_BODY }),
  ],
];

const LOADERS: readonly [string, string, (value: string) => Promise<unknown>][] = [
  ['jwt_es256_private_jwk', 'core access tokens', (v) => Es256AccessTokens.fromPrivateJwk(v, () => 0)],
  [
    'ops_session_es256_private_jwk',
    'ops session tokens',
    (v) => Es256OpsSessionTokens.fromPrivateJwk(v, () => 0),
  ],
  [
    'sandbox_job_signing_private_jwk',
    'the sandbox client',
    (v) =>
      Promise.resolve().then(() => new HttpSandboxClient({ baseUrl: 'http://sbx.invalid', privateJwk: v })),
  ],
];

/** Every 6-character window of the value that appears in the text. */
function leakedWindows(text: string, value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 6 <= value.length; i += 1) {
    const window = value.slice(i, i + 6);
    if (window.trim() !== '' && text.includes(window)) out.push(window);
  }
  return out;
}

describe.each(LOADERS)('[R1 M-2] %s (%s)', (secretName, _who, load) => {
  it.each(MALFORMED)(
    '%s: a SecretFormatError that names the secret and carries no part of the value',
    async (_label, value) => {
      const error = await load(value).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(SecretFormatError);
      expect((error as SecretFormatError).secretName).toBe(secretName);
      expect(leakedWindows(String(error), value)).toEqual([]);
      const boot = describeBootFailure('core', error);
      expect(boot.code).toBe(2);
      expect(boot.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['SECRET_FORMAT'] });
      expect(leakedWindows(JSON.stringify(boot.line), value)).toEqual([]);
    },
  );
});

describe('[R1 M-2] the leak check can fail', () => {
  it('CONTROL: the raw parser message does carry the start of the value, and leakedWindows sees it', () => {
    let raw = '';
    try {
      JSON.parse(PEM_BODY);
    } catch (error) {
      raw = String(error);
    }
    expect(leakedWindows(raw, PEM_BODY).length).toBeGreaterThan(0);
  });
});
