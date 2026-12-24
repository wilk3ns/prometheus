import { sql, type Transaction } from 'kysely';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  PG_INVALID_PARAMETER_VALUE,
  PG_UNIQUE_VIOLATION,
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
  ConsumeInput,
  ConsumeResult,
  CredentialRow,
  NewChallenge,
  StepUpSubmission,
  StoredChallenge,
} from '../app/ports.js';
import type { CapabilityRow } from '../domain/capabilities.js';
import { ADMIN_SESSION_IDLE_SECONDS } from '../domain/step-up.js';
import { DB_DISAGREEMENT_CODES, type DbDisagreementCode } from '../domain/security-event.js';

const isRole = (value: string): value is AdminRole => (ADMIN_ROLES as readonly string[]).includes(value);

/** A credential id travels as base64url and is stored as bytea. */
const bytea = (credentialIdB64u: string): Buffer => Buffer.from(credentialIdB64u, 'base64url');

/**
 * The admin plane's persistence on the `ops_api_server` pool (inherits `app_core` and `ops_api`, never `ops_admin`). It reads `ops.admin_credential`
 * and never writes it, and it cannot write a challenge's `consumed_at` either: a challenge is consumed (and the signature counter advanced) only
 * through the migrator-owned `ops.consume_webauthn_challenge`, which also keeps the assertion write-once (reviewer M-1).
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

  async submitStepUp(s: StepUpSubmission): Promise<boolean> {
    const { response } = s.assertion;
    try {
      await sql`
        INSERT INTO ops.step_up_submission (challenge_sha256, credential_id, client_data_json, authenticator_data, signature)
        VALUES (${s.challengeSha256}, ${bytea(s.credentialIdB64u)}, ${bytea(response.clientDataJSON)}, ${bytea(response.authenticatorData)}, ${bytea(response.signature)})
        ON CONFLICT DO NOTHING`.execute(this.db);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === 'STEP_UP_SUBMISSION_NOT_LIVE') return false;
      throw error;
    }
  }

  async stepUpVerdict(s: StepUpSubmission): Promise<'PASS' | 'FAIL' | undefined> {
    const { response } = s.assertion;
    const { rows } = await sql<{ verdict: 'PASS' | 'FAIL' }>`
      SELECT verdict FROM ops.step_up_verification
       WHERE challenge_sha256 = ${s.challengeSha256} AND credential_id = ${bytea(s.credentialIdB64u)}
         AND assertion_sha256 = ops.assertion_sha256(${bytea(response.clientDataJSON)}, ${bytea(response.authenticatorData)}, ${bytea(response.signature)})`.execute(
      this.db,
    );
    return rows[0]?.verdict;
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
      await sql<{ id: string; admin_user_id: string; role: string; capabilities: string[] }>`
        SELECT s.id, s.admin_user_id, u.role,
               ARRAY(SELECT p.capability FROM ops.role_permission p WHERE u.role = ANY (p.roles) ORDER BY 1) AS capabilities
          FROM ops.admin_session s JOIN ops.admin_user u ON u.id = s.admin_user_id
         WHERE s.session_jti_hash = ${jtiSha256} AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'ACTIVE'
           AND s.last_seen_at > now() - make_interval(secs => ${ADMIN_SESSION_IDLE_SECONDS})`.execute(this.db)
    ).rows[0];
    if (row === undefined || !isRole(row.role)) return undefined;
    await sql`
      UPDATE ops.admin_session SET last_seen_at = now()
       WHERE id = ${row.id}::uuid AND last_seen_at < now() - interval '60 seconds'`.execute(this.db);
    return {
      adminId: row.admin_user_id,
      role: row.role,
      sessionId: row.id,
      capabilities: new Set(row.capabilities),
    };
  }

  async readCapabilityRows(): Promise<readonly CapabilityRow[]> {
    const { rows } = await sql<{
      capability: string;
      kind: string;
      default_roles: string[];
      ceiling: string[];
    }>`
      SELECT capability, kind, default_roles, ceiling FROM ops.role_permission ORDER BY capability COLLATE "C"`.execute(
      this.db,
    );
    return rows.map((r) => ({
      capability: r.capability,
      kind: r.kind,
      defaultRoles: r.default_roles,
      ceiling: r.ceiling,
    }));
  }
}

const isDisagreement = (message: string): message is DbDisagreementCode =>
  (DB_DISAGREEMENT_CODES as readonly string[]).includes(message);

class KyselyAdminTx implements AdminTx {
  readonly scope;
  constructor(private readonly trx: Transaction<DB>) {
    this.scope = asTxScope(trx);
  }

  async readChallenge(sha256: string, purpose: 'LOGIN' | 'STEP_UP'): Promise<StoredChallenge | undefined> {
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
         WHERE challenge_sha256 = ${sha256} AND purpose = ${purpose} AND consumed_at IS NULL AND expires_at > now()`.execute(
        this.trx,
      )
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

  async consumeChallenge(input: ConsumeInput): Promise<ConsumeResult> {
    const { response } = input.assertion;
    // a refusal raises 42501 (or 23505 for a replayed challenge) inside a SAVEPOINT, so it does not poison the transaction the caller still has to roll back
    await sql`SAVEPOINT consume_challenge`.execute(this.trx);
    try {
      const out = await sql<{ role: string }>`
        SELECT ops.consume_webauthn_challenge(${input.challengeSha256}::bpchar, ${input.purpose}, ${input.adminId}::uuid,
               ${bytea(input.credentialIdB64u)}, ${input.newSignCount}::bigint, ${bytea(response.clientDataJSON)},
               ${bytea(response.authenticatorData)}, ${bytea(response.signature)}) AS role`.execute(this.trx);
      await sql`RELEASE SAVEPOINT consume_challenge`.execute(this.trx);
      const role = out.rows[0]?.role;
      if (role === undefined || !isRole(role)) throw new Error('the consume definer returned no known role');
      return { consumed: true, role };
    } catch (error) {
      const code = pgErrorCode(error);
      if (
        code !== PG_INSUFFICIENT_PRIVILEGE &&
        code !== PG_UNIQUE_VIOLATION &&
        code !== PG_INVALID_PARAMETER_VALUE
      )
        throw error;
      await sql`ROLLBACK TO SAVEPOINT consume_challenge`.execute(this.trx);
      return refusalOf(code, error instanceof Error ? error.message : '');
    }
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

/** SQLSTATE 23505 on the assertion's primary key = the challenge was consumed before (a replay after the 30-day challenge purge). */
function refusalOf(code: string | undefined, message: string): ConsumeResult {
  if (code === PG_UNIQUE_VIOLATION) return { consumed: false, refusal: 'CHALLENGE_UNKNOWN_OR_SPENT' };
  switch (message) {
    case 'CHALLENGE_NOT_LIVE':
      return { consumed: false, refusal: 'CHALLENGE_UNKNOWN_OR_SPENT' };
    case 'CHALLENGE_ADMIN_MISMATCH':
      return { consumed: false, refusal: 'CHALLENGE_NOT_BOUND_TO_ACTION' };
    case 'CREDENTIAL_NOT_USABLE':
      return { consumed: false, refusal: 'CREDENTIAL_NOT_USABLE' };
    case 'STEP_UP_CAPABILITY_NOT_GRANTED':
      return { consumed: false, refusal: 'CAPABILITY_NOT_GRANTED' };
    case 'STEP_UP_NOT_VERIFIED':
      return { consumed: false, refusal: 'NOT_VERIFIED_BY_CORE' };
    case 'WEBAUTHN_COUNTER_REJECTED':
      return { consumed: false, refusal: 'COUNTER_REJECTED' };
    default:
      return isDisagreement(message)
        ? { consumed: false, refusal: 'ASSERTION_INVALID', dbDisagreement: message }
        : { consumed: false, refusal: 'ASSERTION_INVALID' };
  }
}
