import type { DocumentReasonCode } from '@prometheus/contracts';
import type { Verdict } from '../domain/document-judge.js';

/**
 * A {@link Verdict} as a durable step output (TC-22 TQ4). The validity date of an identity document is data the model read: it is
 * parked in `vault.document.expires_on` (application database, erased with the applicant) by the step that judged, and the durable
 * value says only WHETHER one is parked. Nothing dated ever enters `dbos_core`.
 */
export type DurableVerdict =
  | { readonly status: 'VALIDATED'; readonly expiry: 'PARKED' | 'NONE' }
  | { readonly status: 'REJECTED' | 'NEEDS_HUMAN_GLANCE'; readonly reasons: readonly DocumentReasonCode[] };

/** A non-model VALIDATED verdict carried a validity date nobody parked. Constant message: `dbos_core.operation_outputs.error` is PII-free. */
export class ExpiryNotParked extends Error {
  override readonly name = 'ExpiryNotParked';
  constructor() {
    super('a validated verdict carried a validity date that was not parked');
  }
}

/** Verdicts decided WITHOUT the model (limits, framing, text, photo): none may carry a date, or the date would have to be parked first. */
export function toSettle(v: Verdict): DurableVerdict {
  if (v.status !== 'VALIDATED') return { status: v.status, reasons: v.reasons };
  if (v.expiresOn !== null) throw new ExpiryNotParked();
  return { status: 'VALIDATED', expiry: 'NONE' };
}

/** The durable shape of a verdict whose date (if any) the caller has just parked. */
export function parkedVerdict(v: Verdict): DurableVerdict {
  if (v.status !== 'VALIDATED') return { status: v.status, reasons: v.reasons };
  return { status: 'VALIDATED', expiry: v.expiresOn === null ? 'NONE' : 'PARKED' };
}
