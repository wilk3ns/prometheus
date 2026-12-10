import { sql } from 'kysely';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import type { ProvisioningStore } from '../app/enrollment-service.js';

const isRole = (value: string): value is AdminRole => (ADMIN_ROLES as readonly string[]).includes(value);

/** The provisioning writes, on the `migrator` pool of `pnpm ops:admin` only (`connectAsMigratorCli`). */
export class KyselyProvisioningStore implements ProvisioningStore {
  constructor(private readonly db: Database) {}

  async createAdmin(row: { id: string; email: string; displayName: string; role: AdminRole }): Promise<void> {
    await sql`
      INSERT INTO ops.admin_user (id, email, display_name, role)
      VALUES (${row.id}::uuid, ${row.email}, ${row.displayName}, ${row.role})`.execute(this.db);
  }

  async findAdminByEmail(
    email: string,
  ): Promise<{ id: string; role: AdminRole; status: string; mfaEnrolled: boolean } | undefined> {
    const row = (
      await sql<{ id: string; role: string; status: string; mfa_enrolled_at: Date | null }>`
        SELECT id, role, status, mfa_enrolled_at FROM ops.admin_user WHERE email = ${email}`.execute(this.db)
    ).rows[0];
    return row === undefined || !isRole(row.role)
      ? undefined
      : { id: row.id, role: row.role, status: row.status, mfaEnrolled: row.mfa_enrolled_at !== null };
  }

  async activeCredentialIds(adminId: string): Promise<string[]> {
    const { rows } = await sql<{ credential_id: Buffer }>`
      SELECT credential_id FROM ops.admin_credential WHERE admin_user_id = ${adminId}::uuid AND revoked_at IS NULL`.execute(
      this.db,
    );
    return rows.map((r) => r.credential_id.toString('base64url'));
  }

  async enrollCredential(row: Parameters<ProvisioningStore['enrollCredential']>[0]): Promise<void> {
    await sql`
      SELECT ops.enroll_admin_credential(${row.id}::uuid, ${row.adminId}::uuid, ${Buffer.from(row.credentialId, 'base64url')},
        ${Buffer.from(row.publicKeyCose)}, ${Buffer.from(row.aaguid, 'base64url')}, ${sql.val([...row.transports])}::text[], ${row.signCount}::bigint)`.execute(
      this.db,
    );
  }

  async suspend(adminId: string): Promise<void> {
    await runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`UPDATE ops.admin_user SET status = 'SUSPENDED' WHERE id = ${adminId}::uuid`.execute(trx);
      await sql`UPDATE ops.admin_session SET revoked_at = coalesce(revoked_at, now()) WHERE admin_user_id = ${adminId}::uuid`.execute(
        trx,
      );
    });
  }

  async revokeCredential(credentialIdB64u: string): Promise<boolean> {
    const credential = Buffer.from(credentialIdB64u, 'base64url');
    const found = await sql`SELECT 1 FROM ops.admin_credential WHERE credential_id = ${credential}`.execute(
      this.db,
    );
    if (found.rows.length === 0) return false;
    await sql`SELECT ops.revoke_admin_credential(${credential})`.execute(this.db);
    return true;
  }
}
