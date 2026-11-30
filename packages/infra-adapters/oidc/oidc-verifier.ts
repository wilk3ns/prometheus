import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import {
  IdTokenInvalidError,
  type IdentityProviderPort,
  type VerifiedIdToken,
} from '@prometheus/infra-ports';

/**
 * Generic OIDC ID-token verifier (the only adapter file that may import `jose`): signature against the issuer's
 * JWKS (cached + rotated by jose), `iss` against the PINNED issuer list, `aud` against our client ids, `exp` /
 * `iat` / `nbf` with a small clock tolerance, and an asymmetric-only algorithm allowlist (no `none`, no HMAC).
 */
export interface OidcVerifierOptions {
  readonly provider: 'GOOGLE' | 'APPLE';
  readonly issuers: readonly string[];
  readonly jwksUri: string;
  readonly audiences: readonly string[];
  readonly clockToleranceSeconds?: number;
}

const ALGORITHMS = ['RS256', 'ES256'];

function claimString(payload: JWTPayload, name: string): string | undefined {
  const v = payload[name];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

export class OidcIdTokenVerifier implements IdentityProviderPort {
  readonly provider: 'GOOGLE' | 'APPLE';
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly options: OidcVerifierOptions) {
    if (options.audiences.length === 0)
      throw new RangeError(`${options.provider}: no OIDC client id configured`);
    if (options.issuers.length === 0) throw new RangeError(`${options.provider}: no pinned issuer`);
    this.provider = options.provider;
    this.jwks = createRemoteJWKSet(new URL(options.jwksUri), { timeoutDuration: 5_000 });
  }

  async verifyIdToken(idToken: string): Promise<VerifiedIdToken> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(idToken, this.jwks, {
        issuer: [...this.options.issuers],
        audience: [...this.options.audiences],
        algorithms: ALGORITHMS,
        clockTolerance: this.options.clockToleranceSeconds ?? 5,
        requiredClaims: ['sub', 'exp', 'iat'],
      }));
    } catch (error) {
      // never echo the token or its claims; the error class name is enough for diagnostics
      throw new IdTokenInvalidError(
        `${this.provider} id_token rejected (${error instanceof Error ? error.name : 'unknown'})`,
      );
    }
    const subject = claimString(payload, 'sub');
    if (subject === undefined) throw new IdTokenInvalidError(`${this.provider} id_token has no subject`);
    const verified = payload['email_verified'];
    return {
      provider: this.provider,
      subject,
      email: claimString(payload, 'email')?.toLowerCase(),
      // Apple sends the boolean as a string
      emailVerified: verified === true || verified === 'true',
      nonce: claimString(payload, 'nonce'),
      name: claimString(payload, 'name'),
    };
  }
}
