export type PgSslMode = 'disable' | 'require' | 'verify-full';

/**
 * Encryption in transit for Postgres (docs/06): `disable` is a local-development convenience only. Every other
 * profile refuses to start with it, so a deployment can never run unencrypted by omission or by mistake.
 * Returns the configuration issue to report, or `undefined` when the combination is allowed.
 */
export function tlsPolicyIssue(profile: string, sslmode: PgSslMode): string | undefined {
  return profile !== 'local' && sslmode === 'disable'
    ? `PG_SSLMODE: 'disable' is refused for INFRA_PROFILE=${profile} (use require or verify-full)`
    : undefined;
}
