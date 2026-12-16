import { AbsolutePath, HttpUrl } from './env-types.js';
import type { Refusals } from './errors.js';
import type { InfraProfile } from './profile.js';

/**
 * The S3-compatible vault store (MinIO) and its three audiences (ADR-S-T8-01 `storage.ts`, F-10): a SigV4 URL is valid for the host it was signed for, so
 * a browser, the server itself and the air-gapped sandbox each reach the store at their own endpoint.
 *   - public:   what a browser resolves (`https://blob.<domain>` behind the edge);
 *   - internal: what core, ops-api and the curator use for their own reads and writes (`https://minio:9000`);
 *   - sandbox:  what the doc-sandbox uses on `sbx_internal`.
 * Under dev-test all three default to one host reachable from the developer's machine.
 */
export const S3EndpointEnvShape = {
  S3_ENDPOINT: HttpUrl.optional(),
  S3_INTERNAL_ENDPOINT: HttpUrl.optional(),
  S3_SANDBOX_ENDPOINT: HttpUrl.optional(),
  S3_CA_PATH: AbsolutePath.optional(),
};

export interface S3Endpoints {
  readonly publicEndpoint: string;
  readonly internalEndpoint: string;
  readonly sandboxEndpoint: string;
  /** The CA of the store's certificate (PKI-STACK), for every server-side client. */
  readonly caPath?: string;
}

/** A production profile talks https to every store endpoint it uses (`S3_TLS_REQUIRED`), and self-hosted names the CA of the stack. */
export function checkS3Transport(
  profile: InfraProfile,
  endpoints: ReadonlyArray<readonly [name: string, url: string]>,
  caPath: string | undefined,
  refusals: Refusals,
): void {
  if (profile === 'dev-test') return;
  for (const [name, value] of endpoints)
    if (!value.startsWith('https://'))
      refusals.add('S3_TLS_REQUIRED', `${name}: https is required when INFRA_PROFILE=${profile}`);
  if (profile === 'self-hosted' && caPath === undefined)
    refusals.add('S3_TLS_REQUIRED', 'S3_CA_PATH: required when INFRA_PROFILE=self-hosted (the stack CA)');
}

/**
 * Resolves the three endpoints from the optional variables: `undefined` when the profile has no S3 at all (`azure` uses Blob Storage); the internal endpoint
 * defaults to the public one for dev-test only. A production profile talks https to all three (`S3_TLS_REQUIRED`) and self-hosted names the CA.
 */
export function resolveS3Endpoints(
  profile: InfraProfile,
  e: {
    readonly S3_ENDPOINT?: string | undefined;
    readonly S3_INTERNAL_ENDPOINT?: string | undefined;
    readonly S3_SANDBOX_ENDPOINT?: string | undefined;
    readonly S3_CA_PATH?: string | undefined;
  },
  refusals: Refusals,
): S3Endpoints | undefined {
  if (e.S3_ENDPOINT === undefined) {
    for (const stray of ['S3_INTERNAL_ENDPOINT', 'S3_SANDBOX_ENDPOINT', 'S3_CA_PATH'] as const)
      if (e[stray] !== undefined) refusals.addPlain(`${stray}: set without S3_ENDPOINT`);
    return undefined;
  }
  const production = profile !== 'dev-test';
  if (production && e.S3_INTERNAL_ENDPOINT === undefined)
    refusals.addPlain(`S3_INTERNAL_ENDPOINT: required when INFRA_PROFILE=${profile}`);
  // R1 early read M-13: the sandbox's own endpoint is never the public one by fallback (a host the air-gapped sandbox cannot reach)
  if (production && e.S3_SANDBOX_ENDPOINT === undefined)
    refusals.addPlain(
      `S3_SANDBOX_ENDPOINT: required when INFRA_PROFILE=${profile} (the endpoint the document sandbox reaches the store at)`,
    );
  const endpoints = {
    publicEndpoint: e.S3_ENDPOINT,
    internalEndpoint: e.S3_INTERNAL_ENDPOINT ?? e.S3_ENDPOINT,
    sandboxEndpoint: e.S3_SANDBOX_ENDPOINT ?? e.S3_ENDPOINT,
  };
  checkS3Transport(
    profile,
    [
      ['S3_ENDPOINT', endpoints.publicEndpoint],
      ['S3_INTERNAL_ENDPOINT', endpoints.internalEndpoint],
      ['S3_SANDBOX_ENDPOINT', endpoints.sandboxEndpoint],
    ],
    e.S3_CA_PATH,
    refusals,
  );
  return e.S3_CA_PATH === undefined ? endpoints : { ...endpoints, caPath: e.S3_CA_PATH };
}
