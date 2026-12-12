import type { WebAuthnAssertionJson, WebAuthnVerifierPort } from '@prometheus/infra-ports';
import { challengeSha256, clientChallengeOf } from '@prometheus/kernel';
import { incidentKey, type IncidentSinkPort } from './incident.js';

/**
 * The step-up proof auditor (architect M-C3 scope P2 item 2; R-STEPUP-1, the detective half of ADR-020). It lives in the OPS module, not the admin module: it runs in the public
 * core's process as `app_core` (a login that is not the ops-api's), and the privilege wall (fitness `t6-ops-api-separation`) forbids the public core from reaching any admin code. PostgreSQL cannot verify a WebAuthn signature, so the
 * in-transaction assertion of 0021 proves a well-formed assertion was recorded, not that a key signed it. Every stored `ops.admin_webauthn_assertion` is therefore
 * verified AGAIN here, outside the ops-api, against the stored public key, the relying party and the origin, by a login that is not the ops-api's. A signature that
 * does not hold is a P0: the only explanations are a compromised ops-api login or a database writer.
 *
 * The verdict is append-only (`ops.webauthn_assertion_verdict`, one row per challenge). Order per assertion: page, then record, so a crash between them repeats an
 * idempotent ticket instead of losing the page.
 */
export const AUDIT_BATCH = 50;

export type AuditReason =
  'SIGNATURE_VALID' | 'CREDENTIAL_UNKNOWN' | 'CHALLENGE_NOT_SIGNED' | 'SIGNATURE_INVALID';

export interface StoredAssertion {
  readonly challengeSha256: string;
  readonly purpose: string;
  readonly actionType: string | null;
  readonly credentialId: Uint8Array;
  readonly clientDataJson: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly signature: Uint8Array;
  /** `null` when no credential row holds this key any more. */
  readonly publicKeyCose: Uint8Array | null;
}

export interface AssertionAuditStore {
  /** Assertions with no verdict yet, oldest first. */
  unaudited(limit: number): Promise<readonly StoredAssertion[]>;
  /** Append-only; `false` when a verdict for the challenge already exists. */
  recordVerdict(challengeSha256: string, verdict: 'PASS' | 'FAIL', reason: AuditReason): Promise<boolean>;
}

export interface AssertionAuditorDeps {
  readonly store: AssertionAuditStore;
  readonly verifier: WebAuthnVerifierPort;
  readonly incidents: IncidentSinkPort;
  readonly rpId: string;
  readonly origin: string;
}

export interface AuditReport {
  readonly checked: number;
  readonly failed: number;
}

const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

export class AssertionAuditor {
  constructor(private readonly d: AssertionAuditorDeps) {}

  async run(): Promise<AuditReport> {
    const batch = await this.d.store.unaudited(AUDIT_BATCH);
    let failed = 0;
    for (const a of batch) {
      const reason = await this.audit(a);
      if (reason !== 'SIGNATURE_VALID') {
        failed += 1;
        await this.d.incidents.raise({
          priority: 'P0',
          category: 'STEP_UP_ASSERTION_INVALID',
          dedupeKey: incidentKey('stepup-assertion-fail', a.challengeSha256.slice(0, 16)),
          summary: {
            challengeSha256: a.challengeSha256,
            purpose: a.purpose,
            actionType: a.actionType,
            reason,
          },
        });
      }
      await this.d.store.recordVerdict(
        a.challengeSha256,
        reason === 'SIGNATURE_VALID' ? 'PASS' : 'FAIL',
        reason,
      );
    }
    return { checked: batch.length, failed };
  }

  private async audit(a: StoredAssertion): Promise<AuditReason> {
    if (a.publicKeyCose === null) return 'CREDENTIAL_UNKNOWN';
    const clientData = b64u(a.clientDataJson);
    const presented = clientChallengeOf(clientData);
    if (presented === undefined || challengeSha256(presented) !== a.challengeSha256)
      return 'CHALLENGE_NOT_SIGNED';
    const credentialId = b64u(a.credentialId);
    const assertion: WebAuthnAssertionJson = {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: clientData,
        authenticatorData: b64u(a.authenticatorData),
        signature: b64u(a.signature),
      },
      clientExtensionResults: {},
    };
    const verdict = await this.d.verifier.verifyAuthentication({
      assertion,
      isExpectedChallenge: (c) => challengeSha256(c) === a.challengeSha256,
      origin: this.d.origin,
      rpId: this.d.rpId,
      // the counter was advanced and checked inside the database at consumption; signCount 0 turns the library's monotonic check off
      credential: { credentialId, publicKeyCose: a.publicKeyCose, signCount: 0 },
    });
    return verdict.verified ? 'SIGNATURE_VALID' : 'SIGNATURE_INVALID';
  }
}
