import { sql, type Transaction } from 'kysely';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  asTxScope,
  pgErrorCode,
  runTx,
  type DB,
  type Database,
} from '@prometheus/db';
import type {
  AdminPrincipal,
  AdminStore,
  AdminTx,
  AuditRow,
  CredentialRow,
  LockedChallenge,
  NewChallenge,
} from '../app/ports.js';

const isRole = (value: string): value is AdminRole => (ADMIN_ROLES as readonly string[]).includes(value);

/** A credential id travels as base64url and is stored as bytea. */
const bytea = (credentialIdB64u: string): Buffer => Buffer.from(credentialIdB64u, 'base64url');

/**
 * The admin plane's persistence on the `ops_api_server` pool (inherits `app_core` and `ops_api`, never `ops_admin`). It reads `ops.admin_credential`
 * and never writes it: the signature counter moves only through the migrator-owned `ops.fn_advance_credential_counter`.
 */
export class KyselyAdminStore implements AdminStore {
  constructor(private readonly db: Database) {}

  atomically<T>(
    work: (tx: AdminTx) => Promise<T>,
    isolation: 'DEFAULT' | 'SERIALIZABLE' = 'DEFAULT',
  ): Promise<T> {
    return runTx(this.db, 'DEFAULT', (trx) => work(new KyselyAdminTx(trx)), {
      label: 'admin-action',
      ...(isolation === 'SERIALIZABLE' ? { isolation: 'serializable' as const } : {}),
    });
  }

  async insertChallenge(row: NewChallenge): Promise<void> {
    await sql`
      INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at)
      VALUES (${row.challengeSha256}, ${row.adminId}::uuid, ${row.purpose}, ${row.actionType}, ${row.payloadSha256},
              now() + make_interval(secs => ${row.ttlSeconds}))`.execute(this.db);
  }

  async purgeStaleChallenges(): Promise<number> {
    const deleted = await sql`
      DELETE FROM ops.admin_webauthn_challenge
       WHERE (consumed_at IS NULL AND expires_at < now() - interval '1 hour') OR consumed_at < now() - interval '30 days'`.execute(
      this.db,
    );
    return Number(deleted.numAffectedRows ?? 0);
  }

  async activeCredentialIds(adminId: string): Promise<string[]> {
    const { rows } = await sql<{ credential_id: Buffer }>`
      SELECT credential_id FROM ops.admin_credential
       WHERE admin_user_id = ${adminId}::uuid AND revoked_at IS NULL ORDER BY created_at, id`.execute(
      this.db,
    );
    return rows.map((r) => r.credential_id.toString('base64url'));
  }

  async findLiveSession(jtiSha256: string): Promise<AdminPrincipal | undefined> {
    const row = (
      await sql<{ id: string; admin_user_id: string; role: string }>`
        SELECT s.id, s.admin_user_id, u.role
          FROM ops.admin_session s JOIN ops.admin_user u ON u.id = s.admin_user_id
         WHERE s.session_jti_hash = ${jtiSha256} AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'ACTIVE'`.execute(
        this.db,
      )
    ).rows[0];
    if (row === undefined || !isRole(row.role)) return undefined;
    await sql`
      UPDATE ops.admin_session SET last_seen_at = now()
       WHERE id = ${row.id}::uuid AND last_seen_at < now() - interval '60 seconds'`.execute(this.db);
    return { adminId: row.admin_user_id, role: row.role, sessionId: row.id };
  }
}

class KyselyAdminTx implements AdminTx {
  readonly scope;
  constructor(private readonly trx: Transaction<DB>) {
    this.scope = asTxScope(trx);
  }

  async lockChallenge(sha256: string, purpose: 'LOGIN' | 'STEP_UP'): Promise<LockedChallenge | undefined> {
    const row = (
      await sql<{
        challenge_sha256: string;
        admin_user_id: string | null;
        purpose: 'LOGIN' | 'STEP_UP';
        action_type: string | null;
        payload_sha256: string | null;
      }>`
        SELECT challenge_sha256, admin_user_id, purpose, action_type, payload_sha256
          FROM ops.admin_webauthn_challenge
         WHERE challenge_sha256 = ${sha256} AND purpose = ${purpose} AND consumed_at IS NULL AND expires_at > now()
           FOR UPDATE`.execute(this.trx)
    ).rows[0];
    return row === undefined
      ? undefined
      : {
          challengeSha256: row.challenge_sha256,
          adminId: row.admin_user_id,
          purpose: row.purpose,
          actionType: row.action_type,
          payloadSha256: row.payload_sha256,
        };
  }

  async findCredential(credentialIdB64u: string): Promise<CredentialRow | undefined> {
    const row = (
      await sql<{
        admin_user_id: string;
        role: string;
        status: string;
        credential_id: Buffer;
        public_key_cose: Buffer;
        transports: string[] | null;
        revoked_at: Date | null;
        sign_count: string;
      }>`
        SELECT c.admin_user_id, u.role, u.status, c.credential_id, c.public_key_cose, c.transports, c.revoked_at, k.sign_count
          FROM ops.admin_credential c
          JOIN ops.admin_user u ON u.id = c.admin_user_id
          JOIN ops.admin_credential_counter k ON k.credential_id = c.credential_id
         WHERE c.credential_id = ${bytea(credentialIdB64u)}`.execute(this.trx)
    ).rows[0];
    if (row === undefined || !isRole(row.role)) return undefined;
    return {
      adminId: row.admin_user_id,
      adminRole: row.role,
      adminActive: row.status === 'ACTIVE',
      credentialId: row.credential_id.toString('base64url'),
      publicKeyCose: new Uint8Array(row.public_key_cose),
      signCount: Number(row.sign_count),
      transports: row.transports ?? [],
      revoked: row.revoked_at !== null,
    };
  }

  async advanceCounter(credentialIdB64u: string, newCount: number): Promise<boolean> {
    // a rejected advance (the counter did not move forward, the key is revoked) raises 42501 inside a SAVEPOINT, so the refusal does not poison the transaction
    await sql`SAVEPOINT advance_counter`.execute(this.trx);
    try {
      await sql`SELECT ops.fn_advance_credential_counter(${bytea(credentialIdB64u)}, ${newCount}::bigint)`.execute(
        this.trx,
      );
      await sql`RELEASE SAVEPOINT advance_counter`.execute(this.trx);
      return true;
    } catch (error) {
      if (pgErrorCode(error) !== PG_INSUFFICIENT_PRIVILEGE) throw error;
      await sql`ROLLBACK TO SAVEPOINT advance_counter`.execute(this.trx);
      return false;
    }
  }

  async consumeChallenge(sha256: string): Promise<void> {
    await sql`UPDATE ops.admin_webauthn_challenge SET consumed_at = now() WHERE challenge_sha256 = ${sha256}`.execute(
      this.trx,
    );
  }

  async insertSession(row: {
    readonly id: string;
    readonly adminId: string;
    readonly jtiSha256: string;
    readonly ttlSeconds: number;
  }): Promise<Date> {
    const inserted = await sql<{ expires_at: Date }>`
      INSERT INTO ops.admin_session (id, admin_user_id, session_jti_hash, expires_at)
      VALUES (${row.id}::uuid, ${row.adminId}::uuid, ${row.jtiSha256}, now() + make_interval(secs => ${row.ttlSeconds}))
      RETURNING expires_at`.execute(this.trx);
    return inserted.rows[0]?.expires_at ?? new Date();
  }

  async recordLogin(adminId: string): Promise<void> {
    await sql`UPDATE ops.admin_user SET last_login_at = now() WHERE id = ${adminId}::uuid`.execute(this.trx);
  }

  async revokeSession(sessionId: string): Promise<void> {
    await sql`UPDATE ops.admin_session SET revoked_at = coalesce(revoked_at, now()) WHERE id = ${sessionId}::uuid`.execute(
      this.trx,
    );
  }

  async insertAudit(row: AuditRow): Promise<void> {
    await sql`
      INSERT INTO ops.admin_audit_log (event_uuid, admin_user_id, admin_role, action, target_type, target_id, before_json, after_json,
                                       reason, step_up_challenge_sha256, ip_hmac)
      VALUES (${row.eventUuid}::uuid, ${row.adminId}::uuid, ${row.adminRole}, ${row.action}, ${row.targetType}, ${row.targetId},
              ${row.before === null ? null : JSON.stringify(row.before)}::jsonb, ${row.after === null ? null : JSON.stringify(row.after)}::jsonb,
              ${row.reason}, ${row.stepUpChallengeSha256}, ${row.ipHmac})`.execute(this.trx);
  }
}
