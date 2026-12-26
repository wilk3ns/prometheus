import { z } from 'zod';
import { AzureBlobAccountUrl, checkS3Transport } from './storage.js';
import { AbsolutePath, HttpUrl } from './env-types.js';
import { ConfigError, Refusals } from './errors.js';
import { PgEnvShape, resolvePgTls, type PgTls } from './pg.js';
import { InfraProfileEnv, isProduction, type InfraProfile } from './profile.js';
import { LOCAL_PUBLIC_BASE_DOMAIN, PublicBaseDomain, resolvePublicBaseDomain } from './public-base-domain.js';
import { loadDeployment, type DeploymentFacts } from './rehearsal.js';

const BoolFlag = z.enum(['true', 'false']).transform((v) => v === 'true');

/** The wiki-curator's own variables (it is the single Wiki writer and connects only as `wiki_writer`). */
const Common = {
  ...PgEnvShape,
  CRAWLER_USER_AGENT: z.string().min(1).default('PrometheusWikiCurator/0.1 (official-source snapshotter)'),
  PROMETHEUS_VAULT_DIR: AbsolutePath.optional(),
  LIVE_CRAWL: z.enum(['0', '1']).default('0'),
  WIKI_SNAPSHOT_BUCKET: z.string().min(3).default('wiki-snapshots'),
};

const FileBackedShape = {
  SECRETS_DIR: AbsolutePath,
  S3_ENDPOINT: HttpUrl,
  S3_REGION: z.string().min(1).default('eu-central-1'),
  S3_ACCESS_KEY_ID: z.string().min(1),
  /** The CA of the store's certificate (self-hosted: the stack CA). */
  S3_CA_PATH: AbsolutePath.optional(),
};

const LocalEnv = z.object({
  ...Common,
  ...FileBackedShape,
  // a default only for the dev-test profile: a deployed process with the wrong domain would guard the wrong name and fail every ops proof
  PUBLIC_BASE_DOMAIN: PublicBaseDomain.default(LOCAL_PUBLIC_BASE_DOMAIN),
  ALLOW_LOCAL_FIXTURE_HOSTS: BoolFlag.default(false),
  // Hostnames the local exemption applies to (comma-separated). Only these may resolve to non-public
  // addresses or use non-default ports; every other host (incl. live official sites) stays strict.
  LOCAL_FIXTURE_HOSTS: z
    .string()
    .default('localhost')
    .transform((v) =>
      v
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter((h) => h !== ''),
    )
    .pipe(
      z.array(z.string().regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/, { message: 'must be hostnames' })).min(1),
    ),
});

const SelfHostedEnv = z.object({
  ...Common,
  ...FileBackedShape,
  PUBLIC_BASE_DOMAIN: PublicBaseDomain,
  ALLOW_LOCAL_FIXTURE_HOSTS: z.string().optional(),
});

const AzureEnv = z.object({
  ...Common,
  PUBLIC_BASE_DOMAIN: PublicBaseDomain,
  /** The snapshot account: the curator's own, never the vault's. */
  AZURE_BLOB_ACCOUNT_URL: AzureBlobAccountUrl,
  AZURE_KEY_VAULT_URL: z.url({ protocol: /^https$/ }),
  AZURE_CLIENT_ID: z.guid(),
  ALLOW_LOCAL_FIXTURE_HOSTS: z.string().optional(),
});

interface CommonConfig {
  readonly postgres: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    /** `disable` is the default only for the dev-test profile; both production profiles accept `verify-full` alone. */
    readonly sslmode: 'disable' | 'require' | 'verify-full';
    readonly caPath?: string;
  };
  readonly crawler: {
    readonly userAgent: string;
    readonly allowLocalFixtureHosts: boolean;
    /** Exempted fixture hostnames; always empty unless ALLOW_LOCAL_FIXTURE_HOSTS=true under dev-test. */
    readonly localFixtureHosts: readonly string[];
  };
  readonly publicBaseDomain: string;
  readonly snapshotBucket: string;
  readonly vaultDir: string | undefined;
  readonly liveCrawl: boolean;
  /** Production profiles only: the vendor mode the boot-time rehearsal-marker check compares with (`undefined` under dev-test). */
  readonly deployment: DeploymentFacts | undefined;
}

interface FileBackedConfig extends CommonConfig {
  readonly secretsDir: string;
  readonly s3: {
    readonly endpoint: string;
    readonly region: string;
    readonly accessKeyId: string;
    readonly caPath?: string;
  };
}

export interface LocalInfraConfig extends FileBackedConfig {
  readonly profile: 'dev-test';
}

export interface SelfHostedInfraConfig extends FileBackedConfig {
  readonly profile: 'self-hosted';
  readonly deployment: DeploymentFacts;
}

export interface AzureInfraConfig extends CommonConfig {
  readonly profile: 'azure';
  readonly deployment: DeploymentFacts;
  readonly azure: {
    readonly blobAccountUrl: string;
    readonly keyVaultUrl: string;
    readonly identityClientId: string;
  };
}

export type WikiCuratorConfig = LocalInfraConfig | SelfHostedInfraConfig | AzureInfraConfig;

export { ConfigError } from './errors.js';

function zodIssues(error: z.ZodError, fallback: string): ConfigError {
  return new ConfigError(
    error.issues.map((issue) => `${issue.path.join('.') || fallback}: ${issue.message}`),
  );
}

/**
 * Parses and validates the wiki-curator environment. Error messages name variables, never values. `refusals` lets the production loader (`loadProdCuratorConfig`) report its own violations together
 * with these.
 */
export function loadWikiCuratorConfig(
  env: Readonly<Record<string, string | undefined>>,
  refusals: Refusals = new Refusals(),
): WikiCuratorConfig {
  const profileParsed = InfraProfileEnv.safeParse(env['INFRA_PROFILE']);
  if (!profileParsed.success) throw zodIssues(profileParsed.error, 'INFRA_PROFILE');
  const profile: InfraProfile = profileParsed.data;
  const schema = profile === 'dev-test' ? LocalEnv : profile === 'self-hosted' ? SelfHostedEnv : AzureEnv;
  const parsed = schema.safeParse(env);
  if (!parsed.success) throw zodIssues(parsed.error, 'INFRA_PROFILE');
  const e = parsed.data;
  const tls: PgTls = resolvePgTls(
    profile,
    { sslmode: e.PG_SSLMODE, sslrootcert: e.PG_SSLROOTCERT },
    refusals,
  );
  const domain = resolvePublicBaseDomain(profile, e.PUBLIC_BASE_DOMAIN);
  if (!domain.ok) refusals.addPlain(domain.issue);
  const fixtureFlag = e.ALLOW_LOCAL_FIXTURE_HOSTS;
  if (isProduction(profile) && fixtureFlag !== undefined && fixtureFlag !== 'false')
    refusals.add(
      'FIXTURE_HOSTS_FORBIDDEN',
      `ALLOW_LOCAL_FIXTURE_HOSTS: only 'false' (or unset) is accepted when INFRA_PROFILE=${profile}`,
    );
  const deployment = isProduction(profile)
    ? loadDeployment(env, profile, refusals, { edgeModeRequired: false })
    : undefined;
  if ('S3_ENDPOINT' in e) checkS3Transport(profile, [['S3_ENDPOINT', e.S3_ENDPOINT]], e.S3_CA_PATH, refusals);
  refusals.throwIfAny();

  const fixtures = 'LOCAL_FIXTURE_HOSTS' in e && e.ALLOW_LOCAL_FIXTURE_HOSTS === true;
  const common = {
    postgres: {
      host: e.PG_HOST,
      port: e.PG_PORT,
      database: e.PG_DATABASE,
      sslmode: tls.sslmode,
      ...(tls.caPath === undefined ? {} : { caPath: tls.caPath }),
    },
    crawler: {
      userAgent: e.CRAWLER_USER_AGENT,
      allowLocalFixtureHosts: fixtures,
      localFixtureHosts: 'LOCAL_FIXTURE_HOSTS' in e && fixtures ? e.LOCAL_FIXTURE_HOSTS : [],
    },
    publicBaseDomain: domain.ok ? domain.domain : e.PUBLIC_BASE_DOMAIN,
    snapshotBucket: e.WIKI_SNAPSHOT_BUCKET,
    vaultDir: e.PROMETHEUS_VAULT_DIR,
    liveCrawl: e.LIVE_CRAWL === '1',
  };
  if ('AZURE_BLOB_ACCOUNT_URL' in e && deployment !== undefined)
    return {
      ...common,
      profile: 'azure',
      deployment,
      azure: {
        blobAccountUrl: e.AZURE_BLOB_ACCOUNT_URL,
        keyVaultUrl: e.AZURE_KEY_VAULT_URL,
        identityClientId: e.AZURE_CLIENT_ID,
      },
    };
  if (!('S3_ENDPOINT' in e)) throw new ConfigError(['unreachable: the azure branch returned above']);
  const fileBacked = {
    ...common,
    secretsDir: e.SECRETS_DIR,
    s3: {
      endpoint: e.S3_ENDPOINT,
      region: e.S3_REGION,
      accessKeyId: e.S3_ACCESS_KEY_ID,
      ...(e.S3_CA_PATH === undefined ? {} : { caPath: e.S3_CA_PATH }),
    },
  };
  return deployment === undefined
    ? { ...fileBacked, profile: 'dev-test', deployment: undefined }
    : { ...fileBacked, profile: 'self-hosted', deployment: deployment };
}
