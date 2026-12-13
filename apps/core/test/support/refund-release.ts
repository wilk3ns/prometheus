/**
 * How a TEST FIXTURE releases an awaiting refund request now that the interim CLI function is gone (migration 0020): through the SAME definer
 * function the ops-api uses, `commerce.approve_refund_request`, with a SUPER_ADMIN row and a step-up challenge consumed in the fixture's own
 * transaction (`consumed_at = now()`, the in-transaction proof the function demands). The trigger is never loosened and nothing here is a second
 * approval path of the product: it is the product's path with the staff row and the challenge written by the fixture instead of a hardware key.
 * Since 0021 a pre-consumed challenge row can be inserted only as the `migrator` (the role of every definer): the fixture switches to it for that
 * one INSERT and back, it never touches the trigger.
 */
export const TESTKIT_APPROVER = '00000000-0000-4000-8000-0000000000a1';

export const ENSURE_TESTKIT_APPROVER_SQL = `INSERT INTO ops.admin_user (id, email, display_name, role)
  VALUES ('${TESTKIT_APPROVER}', 'testkit.approver@example.test', 'Testkit approver', 'SUPER_ADMIN') ON CONFLICT (id) DO NOTHING`;

/**
 * The staff member a seeded OPS_MANUAL request names as its creator (0025: a staff refund always has one, and its queued approval is never by that admin). It is NOT the
 * testkit approver, so the fixture's release is a genuine second-approver decision.
 */
export const TESTKIT_CREATOR = '00000000-0000-4000-8000-0000000000a2';

export const ENSURE_TESTKIT_CREATOR_SQL = `INSERT INTO ops.admin_user (id, email, display_name, role)
  VALUES ('${TESTKIT_CREATOR}', 'testkit.creator@example.test', 'Testkit creator', 'STUDENT_SUPPORT') ON CONFLICT (id) DO NOTHING`;

/**
 * plpgsql for the body of a loop over `commerce.refund_approval_request` rows named `r` (columns `id`, `group_key`, `amount_eur_cents`): records
 * the consumed challenge bound to the request, then releases it.
 */
export const RELEASE_REQUEST_PLPGSQL = `v_sha := encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex');
      SET LOCAL ROLE migrator;
      INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
        VALUES (v_sha, '${TESTKIT_APPROVER}', 'STEP_UP', 'REFUND_APPROVE',
                encode(sha256(convert_to(format('{"amount_eur_cents":%s,"group_key":%s,"request_id":%s}',
                  coalesce(r.amount_eur_cents::text, 'null'), to_json(r.group_key)::text, to_json(r.id::text)::text), 'UTF8')), 'hex'),
                now() + interval '60 seconds', now());
      PERFORM commerce.approve_refund_request(r.id, '${TESTKIT_APPROVER}', v_sha);
      RESET ROLE;`;

/** A DO block that releases every PENDING_APPROVAL request. */
export const APPROVE_ALL_PENDING_SQL = `${ENSURE_TESTKIT_APPROVER_SQL};
DO $$ DECLARE r record; v_sha text; BEGIN
  FOR r IN SELECT id, group_key, amount_eur_cents FROM commerce.refund_approval_request WHERE status = 'PENDING_APPROVAL' ORDER BY created_at, id LOOP
      ${RELEASE_REQUEST_PLPGSQL}
  END LOOP; END $$`;

/** The statements that release ONE request whose id, group key and amount the caller knows (a seed in one `adminSql` transaction). */
export function releaseOneSql(requestId: string, groupKey: string, amountCents: bigint | null): string {
  const payload = `{"amount_eur_cents":${amountCents === null ? 'null' : amountCents.toString()},"group_key":${JSON.stringify(groupKey)},"request_id":${JSON.stringify(requestId)}}`;
  const challenge = `encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex')`;
  return [
    ENSURE_TESTKIT_APPROVER_SQL,
    'SET LOCAL ROLE migrator',
    `WITH c AS (INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
       VALUES (${challenge}, '${TESTKIT_APPROVER}', 'STEP_UP', 'REFUND_APPROVE', encode(sha256(convert_to('${payload.replaceAll("'", "''")}', 'UTF8')), 'hex'), now() + interval '60 seconds', now())
       RETURNING challenge_sha256)
     SELECT commerce.approve_refund_request('${requestId}'::uuid, '${TESTKIT_APPROVER}'::uuid, challenge_sha256) FROM c`,
    'RESET ROLE',
  ].join(';\n');
}
