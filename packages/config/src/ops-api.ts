import { z } from 'zod';
import { checkValkeyTls, ValkeyCaEnvShape } from './cache.js';
import { checkClientIpHeader, EdgeModeEnv } from './edge.js';
import { AbsolutePath, HttpUrl, Port } from './env-types.js';
import { ConfigError, Refusals } from './errors.js';
import { removedKeyRefusals } from './removed-keys.js';
import { InfraProfileEnv, isDevTestProfile, isProduction, type InfraProfile } from './profile.js';
import { PublicBaseDomain, resolvePublicBaseDomain } from './public-base-domain.js';
import { resolveOpsOrigin } from './public-origins.js';
import { loadDeployment, type DeploymentFacts } from './rehearsal.js';
import { loadOpsConfig, parseOpsDatabase, type OpsConfig } from './ops.js';
import { PgEnvShape } from './pg.js';
import { AzureBlobAccountUrl, resolveAzureBlobAccount, type AzureBlobAccount } from './storage.js';
import { resolveSecretsLocation, type SecretsLocation } from './secrets-location.js';

/**
 * Configuration of the ops-api process (`apps/core/src/ops-server.ts`, TC-19 F-04). Its own LOGIN (`ops_api_server`: inherits `app_core` and
 * `ops_api`, holds NO membership of `ops_admin`) comes from `OPS_API_SERVER_DATABASE_URL`; it shares NOTHING with the public core's
 * `DATABASE_URL`. The WebAuthn relying party is `ops.<PUBLIC_BASE_DOMAIN>` and the one allowed origin is `https://ops.<PUBLIC_BASE_DOMAIN>`.
 */
const OpsApiEnv = z.object({
  INFRA_PROFILE: InfraProfileEnv,
  OPS_API_SERVER_DATABASE_URL: z.string().min(1),
  OPS_API_HTTP_PORT: Port.min(1024).default(8788),
  VALKEY_URL: z.url({ protocol: /^rediss?$/ }),
  ...ValkeyCaEnvShape,
  PG_SSLMODE: PgEnvShape.PG_SSLMODE,
  PG_SSLROOTCERT: PgEnvShape.PG_SSLROOTCERT,
  /** Where the secrets are: a directory (dev-test, self-hosted) or, on `azure`, a Key Vault. */
  SECRETS_DIR: AbsolutePath.optional(),
  AZURE_KEY_VAULT_URL: z.url({ protocol: /^https$/ }).optional(),
  AZURE_CLIENT_ID: z.guid().optional(),
  /** azure: the account the vault reader signs its links for. */
  AZURE_BLOB_ACCOUNT_URL: AzureBlobAccountUrl.optional(),
  PUBLIC_BASE_DOMAIN: PublicBaseDomain.optional(),
  /** Overrides the allowed origin (`https://ops.<domain>`); a local browser console on another port needs it. */
  OPS_ORIGIN: HttpUrl.optional(),
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/i)
    .optional(),
  /** The same strict switch and name list as the wiki-curator: the crawler allow-list admin accepts a fixture host only with both, under dev-test. */
  ALLOW_LOCAL_FIXTURE_HOSTS: z.enum(['true', 'false']).default('false'),
  LOCAL_FIXTURE_HOSTS: z.string().default('localhost'),
  EDGE_MODE: EdgeModeEnv.optional(),
  /**
   * The back office's READ-ONLY reader of the vault (ADR-S-T8-06, user `ops-read`): composed only when `S3_OPS_READ_USER` is set; its key is the secret `s3_ops_read_secret_access_key`. `S3_ENDPOINT`
   * is the PUBLIC host the operator's browser reaches, because a presigned link is valid only for the host it was signed for.
   */
  S3_OPS_READ_USER: z.string().min(1).optional(),
  S3_ENDPOINT: HttpUrl.optional(),
  S3_REGION: z.string().min(1).default('eu-central-1'),
  VAULT_CLEAN_BUCKET: z.string().min(1).default('clean-vault'),
});

export interface S3VaultReaderConfig {
  readonly kind: 's3';
  /** The public host a download link is signed for. */
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly cleanVaultBucket: string;
}

export interface AzureVaultReaderConfig extends AzureBlobAccount {
  readonly kind: 'azure-blob';
  readonly cleanVaultBucket: string;
}

export type OpsVaultReaderConfig = S3VaultReaderConfig | AzureVaultReaderConfig;

export interface OpsApiConfig {
  readonly infraProfile: InfraProfile;
  readonly postgres: OpsConfig['postgres'];
  readonly secrets: SecretsLocation;
  readonly httpPort: number;
  readonly valkeyUrl: string;
  readonly valkeyCaPath?: string;
  readonly publicBaseDomain: string;
  /** `ops.<publicBaseDomain>`. */
  readonly rpId: string;
  /** The only origin an admin assertion may come from. */
  readonly origin: string;
  readonly clientIpHeader: string | undefined;
  /** `undefined` when the process has no vault reader: the break-glass document view then answers `download_url: null`. */
  readonly vaultReader: OpsVaultReaderConfig | undefined;
  /** Exact fixture hostnames the Option B host policy exempts; empty unless `INFRA_PROFILE=dev-test` and `ALLOW_LOCAL_FIXTURE_HOSTS=true`. */
  readonly fixtureHosts: readonly string[];
  /** Production profiles only: the vendor mode the boot-time rehearsal-marker check compares with. */
  readonly deployment: DeploymentFacts | undefined;
}

function resolvedDomain(profile: string, value: string | undefined): string {
  const resolved = resolvePublicBaseDomain(profile, value);
  if (!resolved.ok) throw new ConfigError([resolved.issue]);
  return resolved.domain;
}

/**
 * The vault reader of the back office. R2 M-4: without it a break-glass view answers a silent `download_url: null`, so a production ops-api does not start without one; dev-test may.
 */
function resolveVaultReader(
  e: z.output<typeof OpsApiEnv>,
  domain: string,
  refusals: Refusals,
): OpsVaultReaderConfig | undefined {
  const profile = e.INFRA_PROFILE;
  if (profile === 'azure') {
    if (e.AZURE_BLOB_ACCOUNT_URL === undefined) {
      refusals.add(
        'VAULT_READER_REQUIRED',
        'AZURE_BLOB_ACCOUNT_URL: required when INFRA_PROFILE=azure (the account the vault reader signs for)',
      );
      return undefined;
    }
    const account = resolveAzureBlobAccount(e, domain, refusals);
    return account && { kind: 'azure-blob', ...account, cleanVaultBucket: e.VAULT_CLEAN_BUCKET };
  }
  if (e.S3_OPS_READ_USER === undefined) {
    if (profile === 'self-hosted')
      refusals.add(
        'VAULT_READER_REQUIRED',
        'S3_OPS_READ_USER: required when INFRA_PROFILE=self-hosted (the read-only user of the vault)',
      );
    return undefined;
  }
  if (e.S3_ENDPOINT === undefined) {
    refusals.addPlain(
      'S3_ENDPOINT: required with S3_OPS_READ_USER (the public host a download link is signed for)',
    );
    return undefined;
  }
  if (isProduction(profile) && !e.S3_ENDPOINT.startsWith('https://'))
    refusals.add('S3_TLS_REQUIRED', `S3_ENDPOINT: https is required when INFRA_PROFILE=${profile}`);
  return {
    kind: 's3',
    endpoint: e.S3_ENDPOINT,
    region: e.S3_REGION,
    accessKeyId: e.S3_OPS_READ_USER,
    cleanVaultBucket: e.VAULT_CLEAN_BUCKET,
  };
}

export function loadOpsApiConfig(env: Readonly<Record<string, string | undefined>>): OpsApiConfig {
  const parsed = OpsApiEnv.safeParse(env);
  if (!parsed.success)
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`));
  const e = parsed.data;
  const profile = e.INFRA_PROFILE;
  const domain = resolvedDomain(profile, e.PUBLIC_BASE_DOMAIN);
  const refusals = new Refusals();
  removedKeyRefusals(env, refusals);
  checkValkeyTls(profile, { url: e.VALKEY_URL, caPath: e.VALKEY_CA_PATH }, refusals);
  checkClientIpHeader(profile, e.CLIENT_IP_HEADER, refusals);
  if (isProduction(profile) && e.ALLOW_LOCAL_FIXTURE_HOSTS !== 'false')
    refusals.add(
      'FIXTURE_HOSTS_FORBIDDEN',
      `ALLOW_LOCAL_FIXTURE_HOSTS: only 'false' is accepted when INFRA_PROFILE=${profile}`,
    );
  const deployment = isProduction(profile)
    ? loadDeployment(env, profile, refusals, { edgeModeRequired: true })
    : undefined;
  const origin = resolveOpsOrigin(profile, e.OPS_ORIGIN, domain, deployment?.edgeMode);
  if (!origin.ok) refusals.addPlain(origin.issue);
  const secrets = resolveSecretsLocation(profile, e, refusals);
  const vaultReader = resolveVaultReader(e, domain, refusals);
  refusals.throwIfAny();
  const postgres = parseOpsDatabase({
    variable: 'OPS_API_SERVER_DATABASE_URL',
    url: e.OPS_API_SERVER_DATABASE_URL,
    profile,
    sslmode: e.PG_SSLMODE,
    sslrootcert: e.PG_SSLROOTCERT,
    passwordInUrl: !isProduction(profile),
  });
  if (['ops_local', 'ops_admin', 'ops_api_login'].includes(postgres.user))
    throw new ConfigError([
      'OPS_API_SERVER_DATABASE_URL: the ops-api connects as its own LOGIN (ops_api_server), never as an ops_admin member',
    ]);
  if (secrets === undefined)
    throw new ConfigError(['unreachable: a refusal is recorded whenever the secrets location is absent']);
  if (!origin.ok) throw new ConfigError(['unreachable: a refusal is recorded whenever the origin is absent']);
  return {
    infraProfile: profile,
    postgres,
    secrets,
    httpPort: e.OPS_API_HTTP_PORT,
    valkeyUrl: e.VALKEY_URL,
    ...(e.VALKEY_CA_PATH === undefined ? {} : { valkeyCaPath: e.VALKEY_CA_PATH }),
    publicBaseDomain: domain,
    rpId: `ops.${domain}`,
    origin: origin.origin,
    clientIpHeader: e.CLIENT_IP_HEADER,
    vaultReader,
    fixtureHosts:
      isDevTestProfile(profile) && e.ALLOW_LOCAL_FIXTURE_HOSTS === 'true'
        ? e.LOCAL_FIXTURE_HOSTS.split(',')
            .map((h) => h.trim().toLowerCase())
            .filter((h) => h !== '')
        : [],
    deployment,
  };
}

const OpsAdminCliEnv = z.object({
  INFRA_PROFILE: InfraProfileEnv,
  OPS_ADMIN_DATABASE_URL: z.string().min(1),
  PUBLIC_BASE_DOMAIN: OpsApiEnv.shape.PUBLIC_BASE_DOMAIN,
  OPS_ORIGIN: OpsApiEnv.shape.OPS_ORIGIN,
  EDGE_MODE: OpsApiEnv.shape.EDGE_MODE,
});

export interface OpsAdminCliConfig {
  readonly postgres: OpsConfig['postgres'];
  readonly rpId: string;
  readonly origin: string;
}

/**
 * Configuration of `pnpm ops:admin` (TC-19 F-15): the provisioning LOGIN (`OPS_ADMIN_DATABASE_URL`, `migrator_local` under dev-test: it may SET ROLE
 * migrator and holds nothing else) and the same relying party and origin as the ops-api, so an enrolled key verifies at login.
 */
export function loadOpsAdminCliConfig(env: Readonly<Record<string, string | undefined>>): OpsAdminCliConfig {
  const parsed = OpsAdminCliEnv.safeParse(env);
  if (!parsed.success)
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`));
  const e = parsed.data;
  const domain = resolvedDomain(e.INFRA_PROFILE, e.PUBLIC_BASE_DOMAIN);
  const origin = resolveOpsOrigin(e.INFRA_PROFILE, e.OPS_ORIGIN, domain, e.EDGE_MODE);
  if (!origin.ok) throw new ConfigError([origin.issue]);
  const ops = loadOpsConfig({
    ...env,
    OPS_DATABASE_URL: e.OPS_ADMIN_DATABASE_URL,
    SECRETS_DIR: env['SECRETS_DIR'] ?? '/',
  });
  return {
    postgres: ops.postgres,
    rpId: `ops.${domain}`,
    origin: origin.origin,
  };
}
