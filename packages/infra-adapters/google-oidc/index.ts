import { OidcIdTokenVerifier } from '../oidc/oidc-verifier.js';

/** Google Sign-In: issuer and JWKS are compile-time pinned (ENG-T3 §1); only the client ids are configurable. */
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'] as const;
export const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';

export function googleIdentityProvider(clientIds: readonly string[]): OidcIdTokenVerifier {
  return new OidcIdTokenVerifier({
    provider: 'GOOGLE',
    issuers: GOOGLE_ISSUERS,
    jwksUri: GOOGLE_JWKS_URI,
    audiences: clientIds,
  });
}
