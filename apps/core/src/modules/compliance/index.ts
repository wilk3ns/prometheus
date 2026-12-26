/**
 * Public API of the `compliance` module (ENG-T4 §1, §2.5): append-only, keyed-digest hash-chained
 * `checkout_attestation_log` (VÕS § 53(4) p 7¹ waiver, <18 guardian, VÕS § 55 delivery proof) and
 * `non_eu_vat_evidence`, ops redaction through `compliance.redact_order_pii`, and the chain verifier. Zero GUCs.
 */
export { FieldDigester, type DigestValue } from './app/digests.js';
export {
  REDACTABLE,
  GENESIS_SHA256,
  attestationFields,
  vatEvidenceFields,
  type AttestationRecord,
  type VatEvidenceRecord,
} from './app/records.js';
export { verifyChain, verifyComplianceChains, type ChainRow, type ChainSource } from './app/chain-verify.js';
export {
  EXPORT_ALERT_COOLDOWN_MS,
  EXPORT_RETRY_MS,
  ErasuresExporter,
  writeErasuresExport,
  type ErasuresExportAccess,
  type ErasuresSource,
} from './app/erasures-exporter.js';
export { KyselyErasuresSource } from './infra/kysely-erasures-source.js';
export {
  KyselyRestoreWindow,
  seedErasedAccountIn,
  type RestoreState,
} from './infra/kysely-restore-window.js';
export {
  KyselyComplianceStore,
  appendAttestationIn,
  appendVatEvidenceIn,
} from './infra/kysely-compliance-store.js';
