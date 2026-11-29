import { OidcIdTokenVerifier } from '../oidc/oidc-verifier.js';

/**
 * LOCAL ONLY (FORBIDDEN in prod composition, dependency-cruiser enforced): verifies ID tokens minted by the compose
 * `mock-oidc` service (`deploy/compose/mock-oidc`), which publishes one issuer + JWKS per provider at
 * `<base>/google` and `<base>/apple`. Same verifier code path as production, different pinned issuer.
 */
export function mockOidcIssuer(baseUrl: string, provider: 'GOOGLE' | 'APPLE'): string {
  return `${baseUrl.replace(/\/$/, '')}/${provider.toLowerCase()}`;
}

export function mockOidcIdentityProvider(
  baseUrl: string,
  provider: 'GOOGLE' | 'APPLE',
  clientIds: readonly string[],
): OidcIdTokenVerifier {
  const issuer = mockOidcIssuer(baseUrl, provider);
  return new OidcIdTokenVerifier({
    provider,
    issuers: [issuer],
    jwksUri: `${issuer}/jwks`,
    audiences: clientIds,
  });
}
