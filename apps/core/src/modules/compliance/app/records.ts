import type { AttestationKind, ComplianceTable, Locale, VatEvidenceOutcome } from '@prometheus/contracts';
import type { DigestValue } from './digests.js';

/**
 * The two append-only compliance logs (ENG-T4 §2.5) as typed records. `*_FIELDS` is the single definition of which
 * columns are digested (and in which form), shared by the writer and by `chain-verify`; `REDACTABLE` lists the
 * personal columns `compliance.redact_order_pii` may NULL (their digests stay).
 */
export interface AttestationRecord {
  readonly id: string;
  readonly orderId: string;
  readonly kind: AttestationKind;
  /** The attested COPY-U1 items `[{ copy_key, copy_sha256 }]` (ATTESTATION) or the delivered receipt (DELIVERY_PROOF). */
  readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly locale: Locale;
  readonly signedAtUtc: Date;
  readonly clientIp: string | null;
  readonly userAgent: string | null;
  readonly cardholderEmail: string | null;
  readonly guardianName: string | null;
  readonly guardianEmail: string | null;
  readonly vos55EmailDeliveredAt: Date | null;
}

export interface VatEvidenceRecord {
  readonly id: string;
  readonly orderId: string | null;
  readonly attemptId: string;
  readonly ipCountry: string | null;
  readonly cardBinCountry: string | null;
  readonly declaredResidency: string;
  readonly vpnDetected: boolean;
  readonly asn: number | null;
  readonly fxRateSource: 'CBAR' | 'ECB';
  /** numeric(10,4) as its exact decimal string (e.g. `1.8800`). */
  readonly fxRate: string;
  readonly outcome: VatEvidenceOutcome;
  readonly clientIp: string | null;
  readonly createdAt: Date;
  /** `CHECKOUT` (default) vs. the single exactly-once `POST_PAYMENT` row of RECORD_VAT_EVIDENCE (0007). */
  readonly evidencePhase?: 'CHECKOUT' | 'POST_PAYMENT';
}

export function attestationFields(r: AttestationRecord): Record<string, DigestValue> {
  return {
    id: r.id,
    order_id: r.orderId,
    kind: r.kind,
    items_json: r.items,
    locale: r.locale,
    signed_at_utc: r.signedAtUtc,
    client_ip: r.clientIp,
    user_agent: r.userAgent,
    cardholder_email: r.cardholderEmail,
    guardian_name: r.guardianName,
    guardian_email: r.guardianEmail,
    vos_55_email_delivered_at: r.vos55EmailDeliveredAt,
  };
}

export function vatEvidenceFields(r: VatEvidenceRecord): Record<string, DigestValue> {
  return {
    id: r.id,
    order_id: r.orderId,
    attempt_id: r.attemptId,
    ip_country: r.ipCountry,
    card_bin_country: r.cardBinCountry,
    declared_residency: r.declaredResidency,
    vpn_detected: r.vpnDetected,
    asn: r.asn,
    fx_rate_source: r.fxRateSource,
    fx_rate: r.fxRate,
    outcome: r.outcome,
    client_ip: r.clientIp,
    created_at: r.createdAt,
  };
}

/** Personal columns NULLed by `compliance.redact_order_pii` (must match the SQL function of migration 0005). */
export const REDACTABLE: Readonly<Record<ComplianceTable, readonly string[]>> = {
  checkout_attestation_log: [
    'client_ip',
    'user_agent',
    'cardholder_email',
    'guardian_name',
    'guardian_email',
  ],
  non_eu_vat_evidence: ['client_ip'],
};

/** Digest map + the exact jsonb text the chain trigger hashes is produced by Postgres (`field_digests_json::text`). */
export const GENESIS_SHA256 = '0'.repeat(64);
