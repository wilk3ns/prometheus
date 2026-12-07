import { z } from 'zod';

/**
 * ENG-T4 §2.5 compliance DTOs: the append-only, keyed-digest hash-chained `compliance.*` logs and the report of the
 * `chain-verify` CLI (verified before AND after GDPR redaction).
 */
export const ComplianceTable = z.enum(['checkout_attestation_log', 'non_eu_vat_evidence']);
export type ComplianceTable = z.infer<typeof ComplianceTable>;

export const AttestationKind = z.enum(['ATTESTATION', 'DELIVERY_PROOF', 'STAGE6_SUBMITTED']);
export type AttestationKind = z.infer<typeof AttestationKind>;

export const VatEvidenceOutcome = z.enum(['ACCEPTED', 'REJECTED']);
export type VatEvidenceOutcome = z.infer<typeof VatEvidenceOutcome>;

export const ChainVerifyReport = z.strictObject({
  table: ComplianceTable,
  records: z.int().min(0),
  redacted: z.int().min(0),
  /** Fields whose keyed digest no longer matches the stored (non-redacted) value. */
  digest_mismatches: z.array(z.strictObject({ id: z.uuid(), field: z.string() })),
  /** First record whose link or record hash does not verify, if any. */
  broken_at: z.uuid().nullable(),
  /** The last verified record hash equals `compliance.chain_head`. */
  head_matches: z.boolean(),
  ok: z.boolean(),
});
export type ChainVerifyReport = z.infer<typeof ChainVerifyReport>;
