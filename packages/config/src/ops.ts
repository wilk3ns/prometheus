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

export function loadOpsConfig(env: Readonly<Record<string, string | undefined>>): OpsConfig {
  const parsed = OpsEnv.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`));
  }
  let url: URL;
  try {
    url = new URL(parsed.data.OPS_DATABASE_URL);
  } catch {
    throw new ConfigError(['OPS_DATABASE_URL: must be a postgres:// URL']);
  }
  const database = url.pathname.replace(/^\//, '');
  if (
    !/^postgres(ql)?:$/.test(url.protocol) ||
    url.hostname === '' ||
    database === '' ||
    url.username === ''
  ) {
    throw new ConfigError(['OPS_DATABASE_URL: must be postgres://user:password@host:port/database']);
  }
  const user = decodeURIComponent(url.username);
  if (user === 'app_core')
    throw new ConfigError(['OPS_DATABASE_URL: the CLI must not use the app_core role']);
  const refusals = new Refusals();
  const tls = resolvePgTls(
    parsed.data.INFRA_PROFILE,
    { sslmode: parsed.data.PG_SSLMODE, sslrootcert: parsed.data.PG_SSLROOTCERT },
    refusals,
  );
  refusals.throwIfAny();
  return {
    profile: parsed.data.INFRA_PROFILE,
    postgres: {
      host: url.hostname,
      port: url.port === '' ? 5432 : Number(url.port),
      database,
      user,
      password: decodeURIComponent(url.password),
      sslmode: tls.sslmode,
      ...(tls.caPath === undefined ? {} : { caPath: tls.caPath }),
    },
    secretsDir: parsed.data.SECRETS_DIR,
  };
}
