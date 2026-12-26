import {
  proveAssertion,
  type AssertionBytes,
  type AssertionProofDeps,
  type AuditReason,
} from './assertion-proof.js';
import { incidentKey, type IncidentSinkPort } from './incident.js';

/**
 * The preventive half of R-STEPUP-1 (ENG-T8 M-2; ARCHITECT-R3-STEPUP-RULING). The ops-api submits the assertion of a step-up (`ops.step_up_submission`); the core, as `app_core`, checks its signature
 * against the stored public key, the relying party and the origin, and records the result (`ops.step_up_verification`); `ops.consume_webauthn_challenge` refuses a STEP_UP without a PASS for exactly
 * those bytes. So whoever holds the ops-api's database login alone cannot invent an approval. When this job does not run, no step-up action works, and nothing is consumed.
 *
 * A submission that does not verify is paged BEFORE it is recorded (a crash between them repeats an idempotent ticket, it does not lose the page): the ops-api checks an assertion before it submits it,
 * so an honest one never fails here.
 */
export const STEP_UP_VERIFY_BATCH = 50;
/** How often the core looks for submissions; the ops-api waits up to 5 s for the answer. */
export const STEP_UP_VERIFY_INTERVAL_MS = 250;

export interface SubmittedStepUp extends AssertionBytes {
  readonly actionType: string;
}

export interface StepUpSubmissionStore {
  /** Live submissions without a verification, oldest first. */
  pending(limit: number): Promise<readonly SubmittedStepUp[]>;
  /** Append-only, keyed by challenge, credential and the digest of the bytes of `submitted`; a second record of the same submission is a no-op (two core processes may both see it). */
  record(submitted: SubmittedStepUp, verdict: 'PASS' | 'FAIL', reason: AuditReason): Promise<void>;
  /** Deletes the submissions, with their verifications, whose minute was over more than 30 days ago (`ops.purge_step_up_submissions`, 0042). */
  purge(): Promise<number>;
}

export interface StepUpVerifierDeps extends AssertionProofDeps {
  readonly store: StepUpSubmissionStore;
  readonly incidents: IncidentSinkPort;
}

export class StepUpVerifier {
  constructor(private readonly d: StepUpVerifierDeps) {}

  async run(): Promise<{ readonly passed: number; readonly failed: number }> {
    let passed = 0;
    let failed = 0;
    for (const s of await this.d.store.pending(STEP_UP_VERIFY_BATCH)) {
      const reason = await proveAssertion(this.d, s);
      if (reason === 'SIGNATURE_VALID') passed += 1;
      else {
        failed += 1;
        await this.d.incidents.raise({
          priority: 'P0',
          category: 'STEP_UP_ASSERTION_INVALID',
          dedupeKey: incidentKey('stepup-submission-fail', 'ops-api'),
          summary: {
            challengeSha256: s.challengeSha256,
            purpose: 'STEP_UP',
            actionType: s.actionType,
            reason,
          },
        });
      }
      await this.d.store.record(s, reason === 'SIGNATURE_VALID' ? 'PASS' : 'FAIL', reason);
    }
    return { passed, failed };
  }

  /** Nobody else deletes them: a refused step-up stays as evidence even when the ops-api login deletes its challenge. */
  async purge(): Promise<{ readonly stepUpsPurged: number }> {
    return { stepUpsPurged: await this.d.store.purge() };
  }
}
