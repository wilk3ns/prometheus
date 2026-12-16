import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { type Refusals } from './errors.js';
import type { InfraProfile } from './profile.js';

export type PgSslMode = 'disable' | 'require' | 'verify-full';

const Port = z.coerce.number().int().min(1).max(65535);

/** The Postgres variables every database-facing process reads (ADR-S-T8-01 `pg.ts`). */
export const PgEnvShape = {
  PG_HOST: z.string().min(1),
  PG_PORT: Port,
  PG_DATABASE: z.string().min(1),
  /** Default by profile: `disable` for dev-test, `verify-full` for both production profiles, which accept nothing else. */
  PG_SSLMODE: z.enum(['disable', 'require', 'verify-full']).optional(),
  /** The CA that signed the server certificate (mandatory on self-hosted, where the CA is our own PKI-STACK root). */
  PG_SSLROOTCERT: z
    .string()
    .refine((p) => isAbsolute(p), { message: 'must be an absolute path' })
    .optional(),
};

export interface PgTls {
  readonly sslmode: PgSslMode;
  /** Only with `verify-full`: the file the pool, the DBOS URL and the migrator trust. */
  readonly caPath?: string;
}

/**
 * Encryption in transit for Postgres (docs/06, ADR-S-T8-01): `disable` is a dev-test convenience; both production profiles accept `verify-full` only (a `require`
 * connection encrypts without knowing who answered), and self-hosted must say which CA to trust. Every violation is `PG_TLS_REQUIRED`.
 */
export function resolvePgTls(
  profile: InfraProfile,
  input: { readonly sslmode: PgSslMode | undefined; readonly sslrootcert: string | undefined },
  refusals: Refusals,
): PgTls {
  const production = profile !== 'dev-test';
  const sslmode = input.sslmode ?? (production ? 'verify-full' : 'disable');
  if (production && sslmode !== 'verify-full')
    refusals.add(
      'PG_TLS_REQUIRED',
      `PG_SSLMODE: '${sslmode}' is refused for INFRA_PROFILE=${profile} (only verify-full is accepted)`,
    );
  if (profile === 'self-hosted' && input.sslrootcert === undefined)
    refusals.add('PG_TLS_REQUIRED', 'PG_SSLROOTCERT: required when INFRA_PROFILE=self-hosted (the stack CA)');
  if (input.sslrootcert !== undefined && sslmode !== 'verify-full')
    refusals.addPlain('PG_SSLROOTCERT: only meaningful with PG_SSLMODE=verify-full');
  return input.sslrootcert === undefined || sslmode !== 'verify-full'
    ? { sslmode }
    : { sslmode, caPath: input.sslrootcert };
}

/**
 * The query string of a Postgres URL built from a resolved {@link PgTls} (DBOS takes a URL, not a pool): `pg-connection-string` reads `sslrootcert` from the file
 * (probe PB-3: DBOS launches with it, and a wrong CA is refused).
 */
export function pgUrlSslQuery(tls: PgTls): string {
  return tls.caPath === undefined
    ? `sslmode=${tls.sslmode}`
    : `sslmode=${tls.sslmode}&sslrootcert=${encodeURIComponent(tls.caPath)}`;
}
