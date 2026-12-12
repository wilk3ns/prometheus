import { sql } from 'kysely';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { OpsRoleError, runTx, type DB, type Database } from '@prometheus/db';
import type { Transaction } from 'kysely';
import {
  PROVISIONING_IP_HMAC,
  PROVISIONING_ROLE,
  type ProvisioningAudit,
  type ProvisioningStore,
} from '../app/enrollment-service.js';

const isRole = (value: string): value is AdminRole => (ADMIN_ROLES as readonly string[]).includes(value);

/**
 * The provisioning writes, on the `migrator` pool of `pnpm ops:admin` only (`connectAsMigratorCli`). Every write is one transaction with its audit
 * row. The pool takes `SET ROLE migrator` when a connection opens and ignores a refusal there, so each transaction RE-ASSERTS `current_user`
 * before writing anything: a recycled connection that is not the migrator fails closed (architect M-C1 C1 A-7).
 */
export class KyselyProvisioningStore implements ProvisioningStore {
  constructor(private readonly db: Database) {}

  private provisioning<T>(work: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const who = (await sql<{ current_user: string }>`SELECT current_user`.execute(trx)).rows[0]
        ?.current_user;
      if (who !== 'migrator') throw new OpsRoleError('provisioning runs as the migrator role only');
      return work(trx);
    });
  }

  private async audit(trx: Transaction<DB>, adminId: string, a: ProvisioningAudit): Promise<void> {
    await sql`
      INSERT INTO ops.admin_audit_log (event_uuid, admin_user_id, admin_role, action, target_type, target_id, before_json, after_json,
                                       reason, step_up_challenge_sha256, ip_hmac)
      VALUES (${a.eventUuid}::uuid, ${adminId}::uuid, ${PROVISIONING_ROLE}, ${a.action}, ${a.targetType}, ${a.targetId},
              ${a.before === null ? null : JSON.stringify(a.before)}::jsonb, ${a.after === null ? null : JSON.stringify(a.after)}::jsonb,
              ${a.reason}, NULL, ${PROVISIONING_IP_HMAC})`.execute(trx);
  }

  createAdmin(
    row: { id: string; email: string; displayName: string; role: AdminRole },
    audit: ProvisioningAudit,
  ): Promise<void> {
    return this.provisioning(async (trx) => {
      await sql`
        INSERT INTO ops.admin_user (id, email, display_name, role)
        VALUES (${row.id}::uuid, ${row.email}, ${row.displayName}, ${row.role})`.execute(trx);
      await this.audit(trx, row.id, audit);
    });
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

  enrollCredential(
    row: Parameters<ProvisioningStore['enrollCredential']>[0],
    audit: ProvisioningAudit,
  ): Promise<void> {
    return this.provisioning(async (trx) => {
      await sql`
        SELECT ops.enroll_admin_credential(${row.id}::uuid, ${row.adminId}::uuid, ${Buffer.from(row.credentialId, 'base64url')},
          ${Buffer.from(row.publicKeyCose)}, ${Buffer.from(row.aaguid, 'base64url')}, ${sql.val([...row.transports])}::text[], ${row.signCount}::bigint)`.execute(
        trx,
      );
      await this.audit(trx, row.adminId, audit);
    });
  }

  suspend(adminId: string, audit: ProvisioningAudit): Promise<void> {
    return this.provisioning(async (trx) => {
      await sql`UPDATE ops.admin_user SET status = 'SUSPENDED' WHERE id = ${adminId}::uuid`.execute(trx);
      await sql`UPDATE ops.admin_session SET revoked_at = coalesce(revoked_at, now()) WHERE admin_user_id = ${adminId}::uuid`.execute(
        trx,
      );
      await this.audit(trx, adminId, audit);
    });
  }

  async findCredential(credentialIdB64u: string): Promise<{ id: string; adminId: string } | undefined> {
    const row = (
      await sql<{ id: string; admin_user_id: string }>`
        SELECT id, admin_user_id FROM ops.admin_credential WHERE credential_id = ${Buffer.from(credentialIdB64u, 'base64url')}`.execute(
        this.db,
      )
    ).rows[0];
    return row === undefined ? undefined : { id: row.id, adminId: row.admin_user_id };
  }

  revokeCredential(
    credentialIdB64u: string,
    audit: ProvisioningAudit & { readonly adminId: string },
  ): Promise<void> {
    return this.provisioning(async (trx) => {
      await sql`SELECT ops.revoke_admin_credential(${Buffer.from(credentialIdB64u, 'base64url')})`.execute(
        trx,
      );
      await this.audit(trx, audit.adminId, audit);
    });
  }
}
