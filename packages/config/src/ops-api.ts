import { z } from 'zod';
import { checkValkeyTls, ValkeyCaEnvShape } from './cache.js';
import { EdgeModeEnv } from './edge.js';
import { HttpUrl, Port } from './env-types.js';
import { ConfigError, Refusals } from './errors.js';
import { removedKeyRefusals } from './removed-keys.js';
import { InfraProfileEnv, isDevTestProfile, isProduction, type InfraProfile } from './profile.js';
import { PublicBaseDomain, resolvePublicBaseDomain } from './public-base-domain.js';
import { resolveOpsOrigin } from './public-origins.js';
import { loadDeployment, type DeploymentFacts } from './rehearsal.js';
import { loadOpsConfig, type OpsConfig } from './ops.js';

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
});

export interface OpsApiConfig {
  readonly infraProfile: InfraProfile;
  readonly postgres: OpsConfig['postgres'];
  readonly secretsDir: string;
  readonly httpPort: number;
  readonly valkeyUrl: string;
  readonly valkeyCaPath?: string;
  readonly publicBaseDomain: string;
  /** `ops.<publicBaseDomain>`. */
  readonly rpId: string;
  /** The only origin an admin assertion may come from. */
  readonly origin: string;
  readonly clientIpHeader: string | undefined;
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
  // without the header the address is the proxy's socket: every admin would share one rate-limit bucket and one audit ip_hmac (fail closed)
  if (isProduction(profile) && e.CLIENT_IP_HEADER === undefined)
    refusals.addPlain(
      `CLIENT_IP_HEADER: required when INFRA_PROFILE=${profile} (the header the trusted edge writes)`,
    );
  if (isProduction(profile) && e.ALLOW_LOCAL_FIXTURE_HOSTS !== 'false')
    refusals.add(
      'FIXTURE_HOSTS_FORBIDDEN',
      `ALLOW_LOCAL_FIXTURE_HOSTS: only 'false' is accepted when INFRA_PROFILE=${profile}`,
    );
  const deployment = isProduction(profile)
    ? loadDeployment(env, profile, refusals, { edgeModeRequired: false })
    : undefined;
  const origin = resolveOpsOrigin(profile, e.OPS_ORIGIN, domain, deployment?.edgeMode);
  if (!origin.ok) refusals.addPlain(origin.issue);
  refusals.throwIfAny();
  const ops = loadOpsConfig({ ...env, OPS_DATABASE_URL: e.OPS_API_SERVER_DATABASE_URL });
  if (['ops_local', 'ops_admin', 'ops_api_login'].includes(ops.postgres.user))
    throw new ConfigError([
      'OPS_API_SERVER_DATABASE_URL: the ops-api connects as its own LOGIN (ops_api_server), never as an ops_admin member',
    ]);
  if (!origin.ok) throw new ConfigError(['unreachable: a refusal is recorded whenever the origin is absent']);
  return {
    infraProfile: profile,
    postgres: ops.postgres,
    secretsDir: ops.secretsDir,
    httpPort: e.OPS_API_HTTP_PORT,
    valkeyUrl: e.VALKEY_URL,
    ...(e.VALKEY_CA_PATH === undefined ? {} : { valkeyCaPath: e.VALKEY_CA_PATH }),
    publicBaseDomain: domain,
    rpId: `ops.${domain}`,
    origin: origin.origin,
    clientIpHeader: e.CLIENT_IP_HEADER,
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
