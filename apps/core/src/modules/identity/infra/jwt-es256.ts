import { SignJWT, importJWK, jwtVerify, type CryptoKey, type JWK } from 'jose';
import { SecretFormatError, parseSecretJson } from '@prometheus/infra-ports';
import type { AccessTokenPort } from '../app/ports.js';

/**
 * Student access tokens (ENG-T3 §3.1): ES256 JWT, `iss = prometheus-core`, `aud = app`, `sub = applicant.id`,
 * `sid = auth_session.id`, 15 min TTL. Only ES256 is accepted on verification (no alg confusion), with a small
 * clock tolerance. The private JWK comes from SecretsPort (`jwt_es256_private_jwk`).
 */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const ISSUER = 'prometheus-core';
const AUDIENCE = 'app';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The key of a JWK; an importer failure is reduced to the secret's name (its message is not the operator's to read from a boot log). */
async function importKey(secretName: string, jwk: JWK): Promise<CryptoKey> {
  try {
    return asymmetric(await importJWK(jwk, 'ES256'));
  } catch {
    throw new SecretFormatError(secretName, 'is not a usable ES256 key');
  }
}

function asymmetric(key: CryptoKey | Uint8Array): CryptoKey {
  if (key instanceof Uint8Array) throw new RangeError('expected an asymmetric ES256 key');
  return key;
}

export class Es256AccessTokens implements AccessTokenPort {
  private constructor(
    private readonly privateKey: CryptoKey,
    private readonly publicKey: CryptoKey,
    private readonly kid: string,
    private readonly nowSeconds: () => number,
  ) {}

  static async fromPrivateJwk(jwkJson: string, nowSeconds: () => number): Promise<Es256AccessTokens> {
    const jwk = parseSecretJson('jwt_es256_private_jwk', jwkJson) as JWK;
    if (
      jwk.kty !== 'EC' ||
      jwk.crv !== 'P-256' ||
      typeof jwk.d !== 'string' ||
      typeof jwk.x !== 'string' ||
      typeof jwk.y !== 'string'
    ) {
      throw new SecretFormatError('jwt_es256_private_jwk', 'must be a P-256 private JWK');
    }
    const publicJwk: JWK = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
    const privateKey = await importKey('jwt_es256_private_jwk', { ...jwk, alg: 'ES256' });
    const publicKey = await importKey('jwt_es256_private_jwk', { ...publicJwk, alg: 'ES256' });
    return new Es256AccessTokens(privateKey, publicKey, jwk.kid ?? 'core', nowSeconds);
  }

  async issue(applicantId: string, sessionId: string): Promise<{ token: string; expiresIn: number }> {
    const now = this.nowSeconds();
    const token = await new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: this.kid })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(applicantId)
      .setIssuedAt(now)
      .setExpirationTime(now + ACCESS_TOKEN_TTL_SECONDS)
      .sign(this.privateKey);
    return { token, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
  }

  async verify(token: string): Promise<{ applicantId: string; sessionId: string } | undefined> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['ES256'],
        clockTolerance: 5,
        currentDate: new Date(this.nowSeconds() * 1000),
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      const sid = payload['sid'];
      if (
        typeof payload.sub !== 'string' ||
        !UUID.test(payload.sub) ||
        typeof sid !== 'string' ||
        !UUID.test(sid)
      ) {
        return undefined;
      }
      return { applicantId: payload.sub, sessionId: sid };
    } catch {
      return undefined;
    }
  }
}
