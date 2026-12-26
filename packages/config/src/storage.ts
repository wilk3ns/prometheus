import { z } from 'zod';
import { AbsolutePath, HttpUrl } from './env-types.js';
import type { Refusals } from './errors.js';
import type { InfraProfile, ProductionProfile } from './profile.js';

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

/** The S3-compatible vault (dev-test and self-hosted): MinIO and its three audiences. */
export interface S3VaultConfig {
  readonly kind: 's3';
  /** The PUBLIC endpoint: the one a browser's presigned URL is signed for. */
  readonly endpoint: string;
  /** The endpoint this process uses for its own reads and writes (defaults to `endpoint` under dev-test). */
  readonly internalEndpoint: string;
  /** The endpoint the doc-sandbox reaches the store at (defaults to `endpoint` under dev-test). */
  readonly sandboxEndpoint: string;
  readonly caPath?: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly quarantineBucket: string;
  readonly cleanVaultBucket: string;
  readonly exportsBucket: string;
}

/** A blob account as a process of the azure profile reaches it: no key, only the managed identity. */
export interface AzureBlobAccount {
  /** `https://<account>.blob.core.windows.net`: the account's own name, answered by its private endpoint inside the VNet. */
  readonly accountUrl: string;
  /** `https://blob.<domain>`: the edge, the only way a browser reaches the account. */
  readonly publicEndpoint: string;
  readonly identityClientId: string;
}

export interface AzureVaultConfig extends AzureBlobAccount {
  readonly kind: 'azure-blob';
  readonly quarantineBucket: string;
  readonly cleanVaultBucket: string;
  readonly exportsBucket: string;
}

export type VaultConfig = S3VaultConfig | AzureVaultConfig;

/** The account name is part of every link's signature, so the URL has exactly one shape. */
export const AzureBlobAccountUrl = z.string().regex(/^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net$/, {
  message: 'must be https://<account>.blob.core.windows.net',
});

/** Where the core writes and a restore reads the exports of the erasure ledger (T8 P17.3): outside the database and the vault they protect. */
export type ErasuresExportConfig =
  | { readonly kind: 'folder'; readonly dir: string }
  | {
      readonly kind: 'azure-blob';
      readonly accountUrl: string;
      readonly identityClientId: string;
    };

export const ErasuresExportEnvShape = {
  /** self-hosted: the folder of the host, as the core sees it. */
  ERASURES_EXPORT_DIR: AbsolutePath.optional(),
  /** azure: the account that holds the container `erasures-export` (not the vault's). */
  AZURE_ERASURES_ACCOUNT_URL: AzureBlobAccountUrl.optional(),
};

/** Required on both production profiles, and only the one of the profile is an input. */
export function resolveErasuresExport(
  profile: ProductionProfile,
  e: {
    readonly ERASURES_EXPORT_DIR?: string | undefined;
    readonly AZURE_ERASURES_ACCOUNT_URL?: string | undefined;
    readonly AZURE_BLOB_ACCOUNT_URL?: string | undefined;
    readonly AZURE_CLIENT_ID?: string | undefined;
  },
  refusals: Refusals,
): ErasuresExportConfig | undefined {
  const [wanted, stray] =
    profile === 'azure'
      ? (['AZURE_ERASURES_ACCOUNT_URL', 'ERASURES_EXPORT_DIR'] as const)
      : (['ERASURES_EXPORT_DIR', 'AZURE_ERASURES_ACCOUNT_URL'] as const);
  if (e[stray] !== undefined) refusals.addPlain(`${stray}: not an input of INFRA_PROFILE=${profile}`);
  if (e[wanted] === undefined) refusals.addPlain(`${wanted}: required when INFRA_PROFILE=${profile}`);
  if (profile === 'self-hosted')
    return e.ERASURES_EXPORT_DIR === undefined ? undefined : { kind: 'folder', dir: e.ERASURES_EXPORT_DIR };
  if (e.AZURE_ERASURES_ACCOUNT_URL === undefined) return undefined;
  if (e.AZURE_ERASURES_ACCOUNT_URL === e.AZURE_BLOB_ACCOUNT_URL)
    refusals.addPlain('AZURE_ERASURES_ACCOUNT_URL: must not be the account of the vault');
  // a missing AZURE_CLIENT_ID is reported once, by the secrets location
  return e.AZURE_CLIENT_ID === undefined
    ? undefined
    : {
        kind: 'azure-blob',
        accountUrl: e.AZURE_ERASURES_ACCOUNT_URL,
        identityClientId: e.AZURE_CLIENT_ID,
      };
}

/** The blob account of the azure profile, or a plain refusal per missing variable. S3 variables are not inputs of that profile. */
export function resolveAzureBlobAccount(
  e: {
    readonly AZURE_BLOB_ACCOUNT_URL?: string | undefined;
    readonly AZURE_CLIENT_ID?: string | undefined;
    readonly S3_ENDPOINT?: string | undefined;
  },
  domain: string,
  refusals: Refusals,
): AzureBlobAccount | undefined {
  if (e.S3_ENDPOINT !== undefined)
    refusals.addPlain(
      'S3_ENDPOINT: not an input of INFRA_PROFILE=azure (its vault is AZURE_BLOB_ACCOUNT_URL)',
    );
  if (e.AZURE_BLOB_ACCOUNT_URL === undefined)
    refusals.addPlain('AZURE_BLOB_ACCOUNT_URL: required when INFRA_PROFILE=azure');
  // a missing AZURE_CLIENT_ID is reported once, by the secrets location
  if (e.AZURE_BLOB_ACCOUNT_URL === undefined || e.AZURE_CLIENT_ID === undefined) return undefined;
  return {
    accountUrl: e.AZURE_BLOB_ACCOUNT_URL,
    publicEndpoint: `https://blob.${domain}`,
    identityClientId: e.AZURE_CLIENT_ID,
  };
}
