import {
  proveAssertion,
  type AssertionBytes,
  type AssertionProofDeps,
  type AuditReason,
} from './assertion-proof.js';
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

export interface StoredAssertion extends AssertionBytes {
  readonly purpose: string;
  readonly actionType: string | null;
}

export interface AssertionAuditStore {
  /** Assertions with no verdict yet, oldest first. */
  unaudited(limit: number): Promise<readonly StoredAssertion[]>;
  /** Append-only; `false` when a verdict for the challenge already exists. */
  recordVerdict(challengeSha256: string, verdict: 'PASS' | 'FAIL', reason: AuditReason): Promise<boolean>;
}

export interface AssertionAuditorDeps extends AssertionProofDeps {
  readonly store: AssertionAuditStore;
  readonly incidents: IncidentSinkPort;
}

export interface AuditReport {
  readonly checked: number;
  readonly failed: number;
}

export class AssertionAuditor {
  constructor(private readonly d: AssertionAuditorDeps) {}

  async run(): Promise<AuditReport> {
    const batch = await this.d.store.unaudited(AUDIT_BATCH);
    let failed = 0;
    for (const a of batch) {
      const reason = await proveAssertion(this.d, a);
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
}
