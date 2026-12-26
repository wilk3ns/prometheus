import { randomBytes, randomUUID } from 'node:crypto';
import { WIKI_ACTION_KIND, type AdminRole, type WikiRequestKind } from '@prometheus/contracts';
import { adminSql, corePassedStepUpSql } from '@prometheus/db/testing';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';

/**
 * REAL step-up rows for the curator ITs. Nothing here fakes what the curator READS: the admin, the enrolled credential (the key a software authenticator
 * really signs with), the core's verification of the assertion (0041), the challenge consumed through the production definer `ops.consume_webauthn_challenge` (which writes the retained assertion row and
 * advances the counter) and the queued `apps.wiki_curator_request`, all in ONE transaction as the migrator, exactly as the ops-api's runner leaves them. (The
 * ops-api's own INSERT and HTTP path are proved over HTTP by the core ITs and by `smoke:t6` s8.)
 */
export const RP_ID = 'ops.it.example.eu';
export const ORIGIN = 'https://ops.it.example.eu';
const verifier = new SimpleWebAuthnVerifier();

const lit = (s: string): string => `'${s.replaceAll("'", "''")}'`;
export const asMigrator = (statements: string): string =>
  adminSql(`SET LOCAL ROLE migrator; ${statements}`).replace(/^SET\s*/, '');

export interface StagedAdmin {
  readonly id: string;
  readonly role: AdminRole;
  readonly auth: SoftAuthenticator;
}

export async function enrollAdmin(role: AdminRole): Promise<StagedAdmin> {
  const id = randomUUID();
  const email = `${role.toLowerCase()}-${id.slice(0, 8)}@it.example.eu`;
  const auth = new SoftAuthenticator();
  const challenge = randomBytes(32);
  const options = await verifier.registrationOptions({
    rpId: RP_ID,
    rpName: 'Prometheus IT',
    userId: id,
    userName: email,
    challenge,
    excludeCredentialIds: [],
  });
  const verdict = await verifier.verifyRegistration({
    response: auth.register(options, ORIGIN),
    isExpectedChallenge: (c) => c === challenge.toString('base64url'),
    origin: ORIGIN,
    rpId: RP_ID,
  });
  if (!verdict.verified) throw new Error(`fixture registration refused: ${verdict.reason}`);
  const hex = (b64u: string): string => `decode('${Buffer.from(b64u, 'base64url').toString('hex')}', 'hex')`;
  asMigrator(
    `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES (${lit(id)}, ${lit(email)}, ${lit(`IT ${role}`)}, ${lit(role)});
     SELECT ops.enroll_admin_credential(${lit(randomUUID())}::uuid, ${lit(id)}::uuid, ${hex(verdict.credentialId)},
       decode('${Buffer.from(verdict.publicKeyCose).toString('hex')}', 'hex'), ${hex(verdict.aaguid)}, ARRAY[]::text[], ${verdict.signCount}::bigint)`,
  );
  return { id, role, auth };
}

const kindOf = (payload: Readonly<Record<string, unknown>>): WikiRequestKind =>
  payload['kind'] as WikiRequestKind;
const actionOfKind = (kind: WikiRequestKind): string =>
  Object.entries(WIKI_ACTION_KIND).find(([, k]) => k === kind)?.[0] ?? kind;

export interface StageOptions {
  /** The admin whose assertion consumed the challenge (default: the requester). */
  readonly consumedBy?: StagedAdmin;
  /** The action the challenge was issued for (default: the action of the payload's kind). */
  readonly challengeAction?: string;
  /** Hours the request has waited in the inbox. */
  readonly ageHours?: number;
}

export interface StagedRequest {
  readonly requestId: string;
  readonly payload: Record<string, unknown>;
  readonly challengeSha256: string;
}

const column = (v: unknown): string =>
  typeof v === 'string' ? lit(v) : typeof v === 'number' ? String(v) : 'NULL';

/**
 * Queues one backoffice request the way the ops-api's runner does: the challenge stored for the action and the payload hash, consumed by a real assertion of
 * `by` through the production definer, and the request row inserted in the same transaction (so `consumed_at = created_at`). `payload.request_id` becomes the row id.
 */
export function stageRequest(
  by: StagedAdmin,
  payloadIn: Record<string, unknown>,
  options: StageOptions = {},
): StagedRequest {
  const requestId = typeof payloadIn['request_id'] === 'string' ? payloadIn['request_id'] : randomUUID();
  const payload: Record<string, unknown> = { ...payloadIn, request_id: requestId };
  const signer = options.consumedBy ?? by;
  const action = options.challengeAction ?? actionOfKind(kindOf(payload));
  const challenge = randomBytes(32);
  const sha = sha256Hex(challenge);
  const assertion = signer.auth.assert(
    {
      challenge: challenge.toString('base64url'),
      rpId: RP_ID,
      timeout: 60_000,
      userVerification: 'required',
      allowCredentials: [],
    },
    ORIGIN,
  );
  const bytes = (b64u: string): Buffer => Buffer.from(b64u, 'base64url');
  const hex = (b64u: string): string => `decode('${bytes(b64u).toString('hex')}', 'hex')`;
  const passed = corePassedStepUpSql({
    challengeSha256: sha,
    credentialId: bytes(assertion.rawId),
    clientDataJson: bytes(assertion.response.clientDataJSON),
    authenticatorData: bytes(assertion.response.authenticatorData),
    signature: bytes(assertion.response.signature),
  });
  const hash = payloadSha256(payload);
  asMigrator(
    `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at)
       VALUES (${lit(sha)}, ${lit(signer.id)}::uuid, 'STEP_UP', ${lit(action)}, ${lit(hash)}, now() + interval '60 seconds');
     ${passed};
     SELECT ops.consume_webauthn_challenge(${lit(sha)}::bpchar, 'STEP_UP', ${lit(signer.id)}::uuid, ${hex(assertion.rawId)},
       ${signer.auth.signCount}::bigint, ${hex(assertion.response.clientDataJSON)}, ${hex(assertion.response.authenticatorData)},
       ${hex(assertion.response.signature)});
     INSERT INTO apps.wiki_curator_request
       (id, kind, source, layer, node_key, season, expected_version, payload_json, payload_sha256, reason, requested_by_admin_id,
        step_up_challenge_sha256, step_up_assertion_json, credential_id, asserted_sign_count, dedupe_key)
     VALUES (${lit(requestId)}::uuid, ${lit(kindOf(payload))}, 'BACKOFFICE', ${column(payload['layer'])}, ${column(payload['node_key'])},
       ${column(payload['season'])}, ${column(payload['expected_version'])}, ${lit(JSON.stringify(payload))}::jsonb, ${lit(hash)},
       ${lit(String(payload['reason']))}, ${lit(by.id)}::uuid, ${lit(sha)}, ${lit(JSON.stringify(assertion))}::jsonb,
       ${hex(assertion.rawId)}, ${signer.auth.signCount}, ${lit(`backoffice:${requestId}`)});
     ${options.ageHours === undefined ? '' : `UPDATE apps.wiki_curator_request SET created_at = created_at - interval '${options.ageHours} hours' WHERE id = ${lit(requestId)}::uuid;`}`,
  );
  return { requestId, payload, challengeSha256: sha };
}

/** The breaker's own urgent quarantine: no proof, `source = CB04_BREAKER` (the row's CHECKs bind the two). */
export function stageBreakerQuarantine(payloadIn: Record<string, unknown>): string {
  const requestId = randomUUID();
  const payload: Record<string, unknown> = { ...payloadIn, request_id: requestId, kind: 'QUARANTINE_URGENT' };
  asMigrator(
    `INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key)
     VALUES (${lit(requestId)}::uuid, 'QUARANTINE_URGENT', 'CB04_BREAKER', ${column(payload['layer'])}, ${column(payload['node_key'])},
       ${column(payload['season'])}, ${lit(JSON.stringify(payload))}::jsonb, ${lit(payloadSha256(payload))}, ${lit(String(payload['reason']))},
       ${lit(`cb04:${requestId}`)})`,
  );
  return requestId;
}

/** The breaker's own paid-flag re-audit (CB-04, T7 M-0.2): no proof, `source = CB04_BREAKER`, kind `PAID_FLAG_REAUDIT`. */
export function stageBreakerPaidFlag(payloadIn: Record<string, unknown>): string {
  const requestId = randomUUID();
  const payload: Record<string, unknown> = { ...payloadIn, request_id: requestId, kind: 'PAID_FLAG_REAUDIT' };
  asMigrator(
    `INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key)
     VALUES (${lit(requestId)}::uuid, 'PAID_FLAG_REAUDIT', 'CB04_BREAKER', ${column(payload['layer'])}, ${column(payload['node_key'])},
       ${column(payload['season'])}, ${lit(JSON.stringify(payload))}::jsonb, ${lit(payloadSha256(payload))}, ${lit(String(payload['reason']))},
       ${lit(`cb04-paid-flag:${requestId}`)})`,
  );
  return requestId;
}

export const outcomeOf = (requestId: string): string =>
  adminSql(
    `SELECT outcome || ':' || coalesce(detail_code, '-') FROM wiki.curator_request_outcome WHERE request_id = '${requestId}'`,
  );
export const outcomeCount = (requestId: string): number =>
  Number(adminSql(`SELECT count(*) FROM wiki.curator_request_outcome WHERE request_id = '${requestId}'`));
export const receiptCount = (requestId: string): number =>
  Number(adminSql(`SELECT count(*) FROM wiki.human_edit_receipt WHERE request_id = '${requestId}'`));
