import type { GateFailure } from './publish-gate.js';
import type { LockConflict, ValidationError, ValidationErrorCode } from './validators.js';

/**
 * Why a node was quarantined, as the closed set stored in `wiki.node_revision.quarantine_reason_code` (ENG-T5 4.2). Pure:
 * the same validator errors, lock conflicts and gate failures always map to the same code, in a fixed priority.
 */
export type QuarantineReasonCode =
  | 'QUOTE_MISSING'
  | 'ENTAILMENT_FAILED'
  | 'VERIFIER_DISCREPANCY'
  | 'SCORE_BELOW_THRESHOLD'
  | 'WRONG_SEASON'
  | 'EU_VS_NONEU_MISMATCH'
  | 'LOCK_CONFLICT'
  | 'MANUAL_QUARANTINE'
  | 'CB04_REFUND_SIGNAL'
  | 'OTHER';

const QUOTE_CODES: ReadonlySet<ValidationErrorCode> = new Set([
  'NO_CITATIONS',
  'CITATION_NOT_ALLOWLISTED',
  'CITATION_UNKNOWN_SNAPSHOT',
  'CITATION_URL_MISMATCH',
  'CITATION_SNAPSHOT_WITHOUT_TEXT',
  'CITATION_UNKNOWN_FIELD',
  'QUOTE_TOO_SHORT',
  'QUOTE_NOT_FOUND',
  'REQUIRED_PATH_UNCITED',
]);

export function quarantineReasonCode(input: {
  readonly errors: readonly ValidationError[];
  readonly lockConflicts: readonly LockConflict[];
  readonly gateFailures: readonly GateFailure[];
}): QuarantineReasonCode {
  if (input.lockConflicts.length > 0) return 'LOCK_CONFLICT';
  if (input.errors.some((e) => e.code === 'VALUE_NOT_ENTAILED')) return 'ENTAILMENT_FAILED';
  if (input.errors.some((e) => QUOTE_CODES.has(e.code))) return 'QUOTE_MISSING';
  if (input.gateFailures.includes('DISCREPANCIES')) return 'VERIFIER_DISCREPANCY';
  if (input.gateFailures.includes('SCORE_BELOW_THRESHOLD')) return 'SCORE_BELOW_THRESHOLD';
  return 'OTHER';
}
