/**
 * IdentityProviderPort (ENG-T3 §3.2): verifies a Google / Apple OIDC ID token against the provider's pinned
 * issuer and JWKS: signature, `iss`, `aud` (our client ids), `exp`/`iat`. Nonce single-use is enforced by the
 * caller (identity module) against `identity.oidc_nonce`; the port only returns the token's `nonce` claim.
 */
export interface VerifiedIdToken {
  readonly provider: 'GOOGLE' | 'APPLE';
  readonly subject: string;
  readonly email: string | undefined;
  readonly emailVerified: boolean;
  readonly nonce: string | undefined;
  readonly name: string | undefined;
}

export class IdTokenInvalidError extends Error {
  override readonly name = 'IdTokenInvalidError';
}

export interface IdentityProviderPort {
  readonly provider: 'GOOGLE' | 'APPLE';
  /** @throws IdTokenInvalidError for any signature / claim failure (never echoes token contents). */
  verifyIdToken(idToken: string): Promise<VerifiedIdToken>;
}
