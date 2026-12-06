import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ConfigError } from './env.js';
import { tlsPolicyIssue } from './tls.js';

/**
 * Configuration of the ops CLIs (`ops:resolve-obligation`). The CLI never uses the application's database role: it
 * connects through `OPS_DATABASE_URL` as a dedicated LOGIN role that is a member of `ops_admin` (ENG-T4 §4.4).
 */
const OpsEnv = z.object({
  /** Required (no default): the TLS policy depends on it, and a forgotten value must not silently mean `local`. */
  INFRA_PROFILE: z.enum(['local', 'azure']),
  OPS_DATABASE_URL: z.string().min(1),
  SECRETS_DIR: z.string().refine((p) => isAbsolute(p), { message: 'must be an absolute path' }),
  /** Default `disable` for the local profile only; any other profile defaults to `verify-full` and refuses `disable`. */
  PG_SSLMODE: z.enum(['disable', 'require', 'verify-full']).optional(),
});

export interface OpsConfig {
  readonly postgres: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly user: string;
    readonly password: string;
    readonly sslmode: 'disable' | 'require' | 'verify-full';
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
  const sslmode =
    parsed.data.PG_SSLMODE ?? (parsed.data.INFRA_PROFILE === 'local' ? 'disable' : 'verify-full');
  const tls = tlsPolicyIssue(parsed.data.INFRA_PROFILE, sslmode);
  if (tls !== undefined) throw new ConfigError([tls]);
  return {
    postgres: {
      host: url.hostname,
      port: url.port === '' ? 5432 : Number(url.port),
      database,
      user,
      password: decodeURIComponent(url.password),
      sslmode,
    },
    secretsDir: parsed.data.SECRETS_DIR,
  };
}
