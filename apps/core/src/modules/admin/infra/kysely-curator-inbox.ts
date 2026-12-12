import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type { CuratorInboxPort, CuratorRequestRow, CuratorRequestStatus } from '../app/ops-ports.js';

const STATUSES: readonly CuratorRequestStatus[] = [
  'APPLIED',
  'NOOP_ALREADY',
  'REJECTED_STEP_UP',
  'REJECTED_STALE_VERSION',
  'REJECTED_INVALID',
  'REJECTED_ROLE',
];
const asStatus = (outcome: string | null): CuratorRequestStatus =>
  STATUSES.find((s) => s === outcome) ?? 'QUEUED';

/**
 * The curator inbox from the ops-api side: `apps.wiki_curator_request` (INSERT through the inherited `app_core` grant) and the outcome table (SELECT). The signed
 * payload is stored verbatim; the row's CHECKs (`chk_wcr_payload_binds_columns`, `chk_wcr_step_up`) hold the columns to it.
 */
export class KyselyCuratorInbox implements CuratorInboxPort {
  async enqueue(tx: TxScope, row: CuratorRequestRow) {
    const db = toKysely(tx);
    const dedupe = `backoffice:${row.id}`;
    const inserted = await sql`
      INSERT INTO apps.wiki_curator_request
        (id, kind, source, layer, node_key, season, expected_version, payload_json, payload_sha256, reason, requested_by_admin_id,
         step_up_challenge_sha256, step_up_assertion_json, credential_id, asserted_sign_count, dedupe_key)
      VALUES (${row.id}::uuid, ${row.kind}, 'BACKOFFICE', ${row.layer}, ${row.nodeKey}, ${row.season}, ${row.expectedVersion},
              ${JSON.stringify(row.payload)}::jsonb, ${row.payloadSha256}, ${row.reason}, ${row.adminId}::uuid,
              ${row.challengeSha256}, ${JSON.stringify(row.assertion)}::jsonb, ${Buffer.from(row.credentialIdB64u, 'base64url')}, ${row.assertedSignCount},
              ${dedupe})
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id`.execute(db);
    if (inserted.rows.length > 0) return { inserted: true as const };
    const existing = (
      await sql<{ payload_sha256: string; outcome: string | null }>`
        SELECT r.payload_sha256, o.outcome FROM apps.wiki_curator_request r
          LEFT JOIN wiki.curator_request_outcome o ON o.request_id = r.id
         WHERE r.dedupe_key = ${dedupe}`.execute(db)
    ).rows[0];
    if (existing === undefined) throw new Error('a conflicting curator request vanished');
    return {
      inserted: false as const,
      existing: { payloadSha256: existing.payload_sha256, status: asStatus(existing.outcome) },
    };
  }

  async status(tx: TxScope, requestId: string) {
    const row = (
      await sql<{ outcome: string | null; detail_code: string | null }>`
        SELECT o.outcome, o.detail_code FROM apps.wiki_curator_request r
          LEFT JOIN wiki.curator_request_outcome o ON o.request_id = r.id
         WHERE r.id = ${requestId}::uuid`.execute(toKysely(tx))
    ).rows[0];
    return row === undefined ? undefined : { status: asStatus(row.outcome), detailCode: row.detail_code };
  }
}
