import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Es256OpsSessionTokens } from '../src/modules/admin/index.js';

/**
 * [T6 M-C1 cycle 2][reviewer N-a][guardrails: TC-19 F-15 ops session token, 5-tier RBAC] the verifier refuses a token signed by the RIGHT key whose claims
 * are wrong: another audience, no audience, another `amr`, another issuer. Forged by hand with node:crypto (jose is confined to the adapter).
 */
const NOW = 1_800_000_000;
const b64 = (value: object | Buffer): string =>
  Buffer.from(value instanceof Buffer ? value : JSON.stringify(value)).toString('base64url');

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = JSON.stringify({ ...privateKey.export({ format: 'jwk' }), kid: 'unit' });

/** An ES256 JWS over `claims`, signed with the real key. */
function forge(claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const head = b64({ alg: 'ES256', typ: 'JWT', kid: 'unit', ...header });
  const body = b64(claims);
  const signature = createSign('SHA256')
    .update(`${head}.${body}`)
    .sign({ key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64(signature)}`;
}

const adminId = randomUUID();
const good = (): Record<string, unknown> => ({
  iss: 'prometheus-ops',
  aud: 'ops',
  sub: adminId,
  jti: randomUUID(),
  iat: NOW,
  exp: NOW + 600,
  amr: ['webauthn'],
});

describe('[T6-M-C1][N-a] Es256OpsSessionTokens refuses wrong claims signed with the SAME key', async () => {
  const tokens = await Es256OpsSessionTokens.fromPrivateJwk(jwk, () => NOW);

  it('CONTROL: the hand-made token with the right claims verifies, so a refusal below is the claim, not the forgery', async () => {
    const claims = good();
    expect(await tokens.verify(forge(claims))).toEqual({ adminId, jti: claims['jti'] });
  });

  it('issue then verify round-trips', async () => {
    const jti = randomUUID();
    expect(await tokens.verify(await tokens.issue(adminId, jti, 600))).toEqual({ adminId, jti });
  });

  it.each<[string, (claims: Record<string, unknown>) => Record<string, unknown>]>([
    ['a wrong audience', (c) => ({ ...c, aud: 'app' })],
    ['an audience array that adds one', (c) => ({ ...c, aud: ['ops', 'app'] })],
    ['a missing audience', ({ aud: _aud, ...c }) => c],
    ['a wrong amr', (c) => ({ ...c, amr: ['pwd'] })],
    ['an amr with a second method', (c) => ({ ...c, amr: ['webauthn', 'pwd'] })],
    ['an empty amr', (c) => ({ ...c, amr: [] })],
    ['a missing amr', ({ amr: _amr, ...c }) => c],
    ['a wrong issuer', (c) => ({ ...c, iss: 'prometheus' })],
    ['a non-UUID subject', (c) => ({ ...c, sub: 'admin' })],
    ['an expired token', (c) => ({ ...c, exp: NOW - 60 })],
  ])('refuses %s', async (_name, mutate) => {
    expect(await tokens.verify(forge(mutate(good())))).toBeUndefined();
  });

  it('refuses alg none and a token signed by another key', async () => {
    expect(await tokens.verify(`${b64({ alg: 'none', typ: 'JWT' })}.${b64(good())}.`)).toBeUndefined();
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    const head = b64({ alg: 'ES256', typ: 'JWT' });
    const body = b64(good());
    const signature = createSign('SHA256')
      .update(`${head}.${body}`)
      .sign({ key: other, dsaEncoding: 'ieee-p1363' });
    expect(await tokens.verify(`${head}.${body}.${b64(signature)}`)).toBeUndefined();
  });
});
