import { z } from 'zod';
import { AbsolutePath } from './env-types.js';
import { ConfigError, Refusals } from './errors.js';
import { PgEnvShape, resolvePgTls } from './pg.js';
import { InfraProfileEnv, type InfraProfile } from './profile.js';

/**
 * Configuration of the ops CLIs (`ops:resolve-obligation`). The CLI never uses the application's database role: it
 * connects through `OPS_DATABASE_URL` as a dedicated LOGIN role that is a member of `ops_admin` (ENG-T4 §4.4).
 */
const OpsEnv = z.object({
  /** Required (no default): the TLS policy depends on it, and a forgotten value must not silently mean dev-test. */
  INFRA_PROFILE: InfraProfileEnv,
  OPS_DATABASE_URL: z.string().min(1),
  SECRETS_DIR: AbsolutePath,
  /** Default `disable` for dev-test only; both production profiles default to `verify-full` and accept nothing else. */
  PG_SSLMODE: PgEnvShape.PG_SSLMODE,
  PG_SSLROOTCERT: PgEnvShape.PG_SSLROOTCERT,
});

export interface OpsConfig {
  readonly profile: InfraProfile;
  readonly postgres: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly user: string;
    readonly password: string;
    readonly sslmode: 'disable' | 'require' | 'verify-full';
    readonly caPath?: string;
  };
  readonly secretsDir: string;
}

export interface OpsDatabaseInput {
  /** The variable the URL came from (named in every message). */
  readonly variable: string;
  readonly url: string;
  readonly profile: InfraProfile;
  readonly sslmode: z.infer<typeof PgEnvShape.PG_SSLMODE>;
  readonly sslrootcert: string | undefined;
  /** `false` on the production ops-api: its password is a secret file, and a password in the URL is `PG_PASSWORD_IN_URL` (M-4). */
  readonly passwordInUrl: boolean;
}

/** The ops login's connection settings from a `postgres://` URL: shape, login name, TLS policy of the profile and (on request) the refusal of a password in the URL. */
export function parseOpsDatabase(input: OpsDatabaseInput): OpsConfig['postgres'] {
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new ConfigError([`${input.variable}: must be a postgres:// URL`]);
  }
  const database = url.pathname.replace(/^\//, '');
  if (
    !/^postgres(ql)?:$/.test(url.protocol) ||
    url.hostname === '' ||
    database === '' ||
    url.username === ''
  ) {
    throw new ConfigError([
      input.passwordInUrl
        ? `${input.variable}: must be postgres://user:password@host:port/database`
        : `${input.variable}: must be postgres://user@host:port/database (the password is the secret file of this login, never part of the URL)`,
    ]);
  }
  const user = decodeURIComponent(url.username);
  if (user === 'app_core') throw new ConfigError([`${input.variable}: the login must not be app_core`]);
  const refusals = new Refusals();
  if (!input.passwordInUrl && url.password !== '')
    refusals.add(
      'PG_PASSWORD_IN_URL',
      `${input.variable}: no password in the URL (it would sit in the container environment); the login's password is its secret file`,
    );
  const tls = resolvePgTls(
    input.profile,
    { sslmode: input.sslmode, sslrootcert: input.sslrootcert },
    refusals,
  );
  refusals.throwIfAny();
  return {
    host: url.hostname,
    port: url.port === '' ? 5432 : Number(url.port),
    database,
    user,
    password: decodeURIComponent(url.password),
    sslmode: tls.sslmode,
    ...(tls.caPath === undefined ? {} : { caPath: tls.caPath }),
  };
}

export function loadOpsConfig(env: Readonly<Record<string, string | undefined>>): OpsConfig {
  const parsed = OpsEnv.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`));
  }
  return {
    profile: parsed.data.INFRA_PROFILE,
    postgres: parseOpsDatabase({
      variable: 'OPS_DATABASE_URL',
      url: parsed.data.OPS_DATABASE_URL,
      profile: parsed.data.INFRA_PROFILE,
      sslmode: parsed.data.PG_SSLMODE,
      sslrootcert: parsed.data.PG_SSLROOTCERT,
      passwordInUrl: true,
    }),
    secretsDir: parsed.data.SECRETS_DIR,
  };
}
