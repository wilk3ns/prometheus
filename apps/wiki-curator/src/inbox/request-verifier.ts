import {
  STEP_UP_ACTIONS,
  WIKI_ACTION_KIND,
  WIKI_REJECTIONS_WITHOUT_TICKET,
  WIKI_WRITER_CEILING,
  type WebAuthnAssertion,
  type WikiActionName,
  type WikiRequestKind,
} from '@prometheus/contracts';
import type { WebAuthnVerifierPort } from '@prometheus/infra-ports';
import { challengeSha256, clientChallengeOf, payloadSha256 } from '@prometheus/kernel';

/**
 * The wiki-curator's INDEPENDENT re-verification of a backoffice request (architect C1 section 5.2, option-B memo section 1; TC-19 F-15 step 3; ADR-020). The ops-api
 * stores the signed payload and the WebAuthn proof; this module decides, from the database's own evidence and a fresh signature check, whether the request may be
 * acted on. It trusts nothing the ops-api wrote except the bytes it is asked to verify: a compromised ops-api can queue a request, it cannot make one pass.
 *
 * Pure: the evidence (admin, challenge, credential, live role table) is read by the caller inside the request's `wiki_writer` transaction and handed in.
 */
export const INBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface StoredRequest {
  readonly id: string;
  readonly kind: WikiRequestKind;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadSha256: string;
  readonly requestedByAdminId: string;
  readonly challengeSha256: string;
  readonly assertion: WebAuthnAssertion;
  readonly assertedSignCount: number;
  readonly createdAt: Date;
}

export interface RequestEvidence {
  readonly admin: { readonly status: string; readonly role: string } | undefined;
  /** `ops.role_may(role, action)` read in the same transaction: the LIVE founder-adjustable table. */
  readonly roleMayRunAction: boolean;
  readonly challenge:
    | {
        readonly purpose: string;
        readonly adminId: string | null;
        readonly actionType: string | null;
        readonly payloadSha256: string | null;
        readonly consumedAt: Date | null;
      }
    | undefined;
  /** The retained `ops.admin_webauthn_assertion` row of the request's challenge: what the database itself recorded when it consumed the proof (item 23 (d)). */
  readonly storedAssertion:
    | {
        readonly purpose: string;
        readonly adminId: string;
        readonly credentialId: Uint8Array;
        readonly assertedSignCount: number;
        readonly clientDataJson: Uint8Array;
        readonly authenticatorData: Uint8Array;
        readonly signature: Uint8Array;
      }
    | undefined;
  readonly credential:
    | {
        readonly adminId: string;
        readonly credentialIdB64u: string;
        readonly publicKeyCose: Uint8Array;
        readonly revoked: boolean;
        readonly storedSignCount: number;
      }
    | undefined;
}

export type RequestVerdict =
  | { readonly ok: true; readonly action: WikiActionName; readonly adminId: string; readonly role: string }
  | {
      readonly ok: false;
      readonly outcome: 'REJECTED_ROLE' | 'REJECTED_STEP_UP' | 'REJECTED_INVALID';
      readonly detail: string;
      /** A failed step-up check is a P1 ticket (somebody wrote a request the signature does not cover). */
      readonly raiseTicket: boolean;
    };

const ACTION_OF_KIND = new Map<WikiRequestKind, WikiActionName>(
  (Object.entries(WIKI_ACTION_KIND) as Array<[WikiActionName, WikiRequestKind]>).map(([action, kind]) => [
    kind,
    action,
  ]),
);
export const actionOfKind = (kind: string): WikiActionName | undefined =>
  ACTION_OF_KIND.get(kind as WikiRequestKind);

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

const reject = (
  outcome: 'REJECTED_ROLE' | 'REJECTED_STEP_UP' | 'REJECTED_INVALID',
  detail: string,
  raiseTicket = outcome === 'REJECTED_STEP_UP' &&
    !(WIKI_REJECTIONS_WITHOUT_TICKET as readonly string[]).includes(detail),
): RequestVerdict => ({ ok: false, outcome, detail, raiseTicket });

export interface VerifyOptions {
  readonly verifier: WebAuthnVerifierPort;
  /** `ops.<publicBaseDomain>` and `https://ops.<publicBaseDomain>`. */
  readonly rpId: string;
  readonly origin: string;
  readonly now: Date;
}

export async function verifyRequest(
  request: StoredRequest,
  evidence: RequestEvidence,
  options: VerifyOptions,
): Promise<RequestVerdict> {
  const action = actionOfKind(request.kind);
  if (action === undefined) return reject('REJECTED_INVALID', 'UNKNOWN_KIND', false);
  if (options.now.getTime() - request.createdAt.getTime() > INBOX_MAX_AGE_MS)
    return reject('REJECTED_STEP_UP', 'INBOX_EXPIRED');

  // (b1) integrity, REJECTED_STEP_UP + P1 (COMM-ARCH-T6-OPTION-B section 4 G8): the stored bytes hash to what the row claims and the row is the
  // request the payload names. It runs BEFORE the role checks, so a row that was re-pointed to a suspended admin still raises its P1. A mismatch means the payload
  // or the row was changed after it was signed (the challenge half of the proof is (c)).
  const hash = payloadSha256(request.payload);
  if (hash !== request.payloadSha256) return reject('REJECTED_STEP_UP', 'PAYLOAD_HASH_MISMATCH');
  if (request.payload['request_id'] !== request.id) return reject('REJECTED_STEP_UP', 'REQUEST_ID_MISMATCH');

  // (a) the admin is ACTIVE and may run the action: the writers' ceiling and the allow-list's SUPER_ADMIN lock are hard-coded here (a table edit cannot widen
  // them), and the LIVE permission table must still grant the role
  const admin = evidence.admin;
  if (admin === undefined || admin.status !== 'ACTIVE')
    return reject('REJECTED_ROLE', 'ADMIN_NOT_ACTIVE', false);
  if (!(WIKI_WRITER_CEILING as readonly string[]).includes(admin.role))
    return reject('REJECTED_ROLE', 'ROLE_OUTSIDE_CEILING', false);
  if (action === 'WIKI_ALLOWLIST_UPSERT' && admin.role !== 'SUPER_ADMIN')
    return reject('REJECTED_ROLE', 'ALLOWLIST_IS_SUPER_ADMIN_ONLY', false);
  if (!evidence.roleMayRunAction) return reject('REJECTED_ROLE', 'CAPABILITY_NOT_GRANTED', false);

  // (c) the challenge: it exists, was made for THIS admin, action and payload, and was consumed in the very transaction that queued the request
  const challenge = evidence.challenge;
  if (
    challenge === undefined ||
    challenge.purpose !== 'STEP_UP' ||
    challenge.adminId !== request.requestedByAdminId ||
    challenge.actionType !== action ||
    challenge.payloadSha256 !== hash ||
    challenge.consumedAt === null ||
    challenge.consumedAt.getTime() !== request.createdAt.getTime()
  )
    return reject('REJECTED_STEP_UP', 'CHALLENGE_MISMATCH');

  // (b2) validity, REJECTED_INVALID and no ticket: the hashes agree and the signature covers these bytes, but they are not a payload the action accepts
  const parsed = STEP_UP_ACTIONS[action].payload.safeParse(request.payload);
  if (!parsed.success) return reject('REJECTED_INVALID', 'PAYLOAD_SCHEMA', false);
  if (payloadSha256(parsed.data) !== hash) return reject('REJECTED_INVALID', 'PAYLOAD_NOT_CANONICAL', false);

  // (d0) the stored assertion row byte-matches the assertion JSON the request carries: the ops-api cannot present a proof the database never recorded
  const stored = evidence.storedAssertion;
  if (
    stored === undefined ||
    stored.purpose !== 'STEP_UP' ||
    stored.adminId !== request.requestedByAdminId ||
    stored.assertedSignCount !== request.assertedSignCount ||
    !sameBytes(stored.credentialId, Buffer.from(request.assertion.rawId, 'base64url')) ||
    !sameBytes(stored.clientDataJson, Buffer.from(request.assertion.response.clientDataJSON, 'base64url')) ||
    !sameBytes(
      stored.authenticatorData,
      Buffer.from(request.assertion.response.authenticatorData, 'base64url'),
    ) ||
    !sameBytes(stored.signature, Buffer.from(request.assertion.response.signature, 'base64url'))
  )
    return reject('REJECTED_STEP_UP', 'ASSERTION_ROW_MISMATCH');

  // (d) the signature, checked again against the stored public key: the credential is the admin's own, not revoked, and the assertion is for this challenge,
  // this relying party and this origin (the verifier port requires UP and UV). The curator never advances the counter: it only refuses an assertion that
  // claims a counter above the stored one.
  const credential = evidence.credential;
  if (credential === undefined || credential.revoked || credential.adminId !== request.requestedByAdminId)
    return reject('REJECTED_STEP_UP', 'CREDENTIAL_NOT_USABLE');
  if (request.assertion.id !== credential.credentialIdB64u)
    return reject('REJECTED_STEP_UP', 'CREDENTIAL_MISMATCH');
  if (request.assertedSignCount > credential.storedSignCount)
    return reject('REJECTED_STEP_UP', 'COUNTER_AHEAD_OF_STORE');
  const presented = clientChallengeOf(request.assertion.response.clientDataJSON);
  if (presented === undefined || challengeSha256(presented) !== request.challengeSha256)
    return reject('REJECTED_STEP_UP', 'CHALLENGE_NOT_SIGNED');
  const verdict = await options.verifier.verifyAuthentication({
    assertion: request.assertion,
    isExpectedChallenge: (c) => challengeSha256(c) === request.challengeSha256,
    origin: options.origin,
    rpId: options.rpId,
    // signCount 0 turns the library's monotonic counter check off: the counter was advanced by the ops-api's consumption and is compared above
    credential: {
      credentialId: credential.credentialIdB64u,
      publicKeyCose: credential.publicKeyCose,
      signCount: 0,
    },
  });
  if (!verdict.verified) return reject('REJECTED_STEP_UP', 'ASSERTION_INVALID');
  return { ok: true, action, adminId: request.requestedByAdminId, role: admin.role };
}
