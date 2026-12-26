import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { AuditReason } from '../app/assertion-proof.js';
import type { StepUpSubmissionStore, SubmittedStepUp } from '../app/step-up-verifier.js';

/** The verifier's reads and its one write, under the `app_core` grants of 0041. The digest is taken by the database over the very bytes that were checked, never copied from the submission's row. */
export class KyselyStepUpSubmissionStore implements StepUpSubmissionStore {
  constructor(private readonly db: Database) {}

  async pending(limit: number): Promise<readonly SubmittedStepUp[]> {
    const { rows } = await sql<{
      challenge_sha256: string;
      action_type: string;
      credential_id: Buffer;
      client_data_json: Buffer;
      authenticator_data: Buffer;
      signature: Buffer;
      public_key_cose: Buffer | null;
    }>`
      SELECT s.challenge_sha256, s.action_type, s.credential_id, s.client_data_json, s.authenticator_data, s.signature, k.public_key_cose
        FROM ops.step_up_submission s
        LEFT JOIN ops.admin_credential k ON k.credential_id = s.credential_id AND k.revoked_at IS NULL
       WHERE s.expires_at > now()
         AND NOT EXISTS (SELECT 1 FROM ops.step_up_verification v
                          WHERE v.challenge_sha256 = s.challenge_sha256 AND v.credential_id = s.credential_id AND v.assertion_sha256 = s.assertion_sha256)
       ORDER BY s.submitted_at, s.challenge_sha256
       LIMIT ${limit}`.execute(this.db);
    return rows.map((r) => ({
      challengeSha256: r.challenge_sha256,
      actionType: r.action_type,
      credentialId: r.credential_id,
      clientDataJson: r.client_data_json,
      authenticatorData: r.authenticator_data,
      signature: r.signature,
      publicKeyCose: r.public_key_cose,
    }));
  }

  async record(s: SubmittedStepUp, verdict: 'PASS' | 'FAIL', reason: AuditReason): Promise<void> {
    await sql`
      INSERT INTO ops.step_up_verification (challenge_sha256, credential_id, assertion_sha256, verdict, reason_code)
      VALUES (${s.challengeSha256}, ${s.credentialId}, ops.assertion_sha256(${s.clientDataJson}, ${s.authenticatorData}, ${s.signature}), ${verdict}, ${reason})
      ON CONFLICT DO NOTHING`.execute(this.db);
  }

  async purge(): Promise<number> {
    const { rows } = await sql<{ n: number }>`SELECT ops.purge_step_up_submissions() AS n`.execute(this.db);
    return rows[0]?.n ?? 0;
  }
}
