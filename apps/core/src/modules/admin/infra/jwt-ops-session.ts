import { SignJWT, importJWK, jwtVerify, type CryptoKey, type JWK } from 'jose';
import type { AdminSessionTokens } from '../app/ports.js';

/**
 * The admin session token (TC-19 F-15): ES256 JWT, `iss = prometheus-ops`, `aud = 'ops'`, `amr = ['webauthn']`, `sub = admin id`, `jti` = the
 * session's random id (only its SHA-256 is stored). A student token (`aud = 'app'`, another key) can never verify here, and an ops token can never
 * verify as a student's. The private JWK is its own secret (`ops_session_es256_private_jwk`).
 */
const ISSUER = 'prometheus-ops';
const AUDIENCE = 'ops';
const AMR = ['webauthn'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function asymmetric(key: CryptoKey | Uint8Array): CryptoKey {
  if (key instanceof Uint8Array) throw new RangeError('expected an asymmetric ES256 key');
  return key;
}

export class Es256OpsSessionTokens implements AdminSessionTokens {
  private constructor(
    private readonly privateKey: CryptoKey,
    private readonly publicKey: CryptoKey,
    private readonly kid: string,
    private readonly nowSeconds: () => number,
  ) {}

  static async fromPrivateJwk(jwkJson: string, nowSeconds: () => number): Promise<Es256OpsSessionTokens> {
    const jwk = JSON.parse(jwkJson) as JWK;
    if (
      jwk.kty !== 'EC' ||
      jwk.crv !== 'P-256' ||
      typeof jwk.d !== 'string' ||
      typeof jwk.x !== 'string' ||
      typeof jwk.y !== 'string'
    )
      throw new RangeError('ops_session_es256_private_jwk must be a P-256 private JWK');
    const publicJwk: JWK = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
    return new Es256OpsSessionTokens(
      asymmetric(await importJWK({ ...jwk, alg: 'ES256' }, 'ES256')),
      asymmetric(await importJWK({ ...publicJwk, alg: 'ES256' }, 'ES256')),
      jwk.kid ?? 'ops',
      nowSeconds,
    );
  }

  async issue(adminId: string, jti: string, ttlSeconds: number): Promise<string> {
    const now = this.nowSeconds();
    return new SignJWT({ amr: AMR })
      .setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: this.kid })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(adminId)
      .setJti(jti)
      .setIssuedAt(now)
      .setExpirationTime(now + ttlSeconds)
      .sign(this.privateKey);
  }

  async verify(token: string): Promise<{ adminId: string; jti: string } | undefined> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['ES256'],
        clockTolerance: 5,
        currentDate: new Date(this.nowSeconds() * 1000),
        requiredClaims: ['sub', 'exp', 'iat', 'jti', 'amr'],
      });
      const amr = payload['amr'];
      if (
        // exactly this audience: a token that also names another audience is not an ops-only session
        !(
          payload.aud === AUDIENCE ||
          (Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === AUDIENCE)
        ) ||
        typeof payload.sub !== 'string' ||
        !UUID.test(payload.sub) ||
        typeof payload.jti !== 'string' ||
        !Array.isArray(amr) ||
        amr.length !== 1 ||
        amr[0] !== 'webauthn'
      )
        return undefined;
      return { adminId: payload.sub, jti: payload.jti };
    } catch {
      return undefined;
    }
  }
}
