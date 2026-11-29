import { OidcIdTokenVerifier } from '../oidc/oidc-verifier.js';

/** Sign in with Apple: issuer and JWKS are compile-time pinned (ENG-T3 §1); only the client ids are configurable. */
export const APPLE_ISSUER = 'https://appleid.apple.com';
export const APPLE_JWKS_URI = 'https://appleid.apple.com/auth/keys';

export function appleIdentityProvider(clientIds: readonly string[]): OidcIdTokenVerifier {
  return new OidcIdTokenVerifier({
    provider: 'APPLE',
    issuers: [APPLE_ISSUER],
    jwksUri: APPLE_JWKS_URI,
    audiences: clientIds,
  });
}
