import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { AssertionAuditStore, StoredAssertion } from '../app/assertion-auditor.js';
import type { AuditReason } from '../app/assertion-proof.js';

/**
 * The auditor's reads and its one write, under the `app_core` grants of 0023: SELECT on the stored assertions and on the credential's public key columns, INSERT on
 * the append-only verdict table (a trigger refuses any session that holds the `ops_api` role, so the ops-api login cannot pre-write a PASS).
 */
export class KyselyAssertionAuditStore implements AssertionAuditStore {
  constructor(private readonly db: Database) {}

  async unaudited(limit: number): Promise<readonly StoredAssertion[]> {
    const rows = (
      await sql<{
        challenge_sha256: string;
        purpose: string;
        action_type: string | null;
        credential_id: Buffer;
        client_data_json: Buffer;
        authenticator_data: Buffer;
        signature: Buffer;
        public_key_cose: Buffer | null;
      }>`
        SELECT a.challenge_sha256, a.purpose, a.action_type, a.credential_id, a.client_data_json, a.authenticator_data, a.signature, k.public_key_cose
          FROM ops.admin_webauthn_assertion a
          LEFT JOIN ops.admin_credential k ON k.credential_id = a.credential_id
         WHERE NOT EXISTS (SELECT 1 FROM ops.webauthn_assertion_verdict v WHERE v.challenge_sha256 = a.challenge_sha256)
         ORDER BY a.consumed_at, a.challenge_sha256
         LIMIT ${limit}`.execute(this.db)
    ).rows;
    return rows.map((r) => ({
      challengeSha256: r.challenge_sha256,
      purpose: r.purpose,
      actionType: r.action_type,
      credentialId: r.credential_id,
      clientDataJson: r.client_data_json,
      authenticatorData: r.authenticator_data,
      signature: r.signature,
      publicKeyCose: r.public_key_cose,
    }));
  }

  async recordVerdict(
    challengeSha256: string,
    verdict: 'PASS' | 'FAIL',
    reason: AuditReason,
  ): Promise<boolean> {
    const inserted = await sql`
      INSERT INTO ops.webauthn_assertion_verdict (challenge_sha256, verdict, reason_code)
      VALUES (${challengeSha256}, ${verdict}, ${reason}) ON CONFLICT (challenge_sha256) DO NOTHING
      RETURNING challenge_sha256`.execute(this.db);
    return inserted.rows.length > 0;
  }
}
