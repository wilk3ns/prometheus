import { sql } from 'kysely';
import { OpsRoleError, type Database } from './factory.js';

/** The only non-superuser that may hold `ops_admin` in production: the role that runs migrations (it owns the SECURITY DEFINER functions). */
export const OPS_ADMIN_ALLOWED_MEMBER = 'migrator';

export interface OpsAdminMember {
  readonly name: string;
  readonly superuser: boolean;
}

/**
 * Production boot check (TC-21 B-5, reviewer M-A3a-5): `ops_admin` can run the settlement-resolution and PII-redaction functions directly, so nothing that serves
 * traffic may be able to reach it, by INHERIT or by SET ROLE. Any member other than a superuser or `migrator` refuses the boot. Dev logins
 * (`ops_local`) are members only on a local database, where this check is not run.
 */
export function assertOpsAdminSealed(members: readonly OpsAdminMember[]): void {
  const stray = members.filter((m) => !m.superuser && m.name !== OPS_ADMIN_ALLOWED_MEMBER).map((m) => m.name);
  if (stray.length > 0)
    throw new OpsRoleError(
      `ops_admin must have no member other than superusers and '${OPS_ADMIN_ALLOWED_MEMBER}'; found: ${stray.sort().join(', ')}`,
    );
}

/** Reads every (direct) member of `ops_admin` from the catalog and applies {@link assertOpsAdminSealed}. */
export async function assertOpsAdminSealedIn(db: Database): Promise<void> {
  const { rows } = await sql<{ name: string; superuser: boolean }>`
    SELECT u.rolname AS name, u.rolsuper AS superuser
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
     WHERE m.roleid = 'ops_admin'::regrole`.execute(db);
  assertOpsAdminSealed(rows);
}
