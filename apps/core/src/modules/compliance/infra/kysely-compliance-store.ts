import type { ComplianceTable } from '@prometheus/contracts';
import type { Database, DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';
import type { ChainRow } from '../app/chain-verify.js';
import type { FieldDigester } from '../app/digests.js';
import {
  GENESIS_SHA256,
  attestationFields,
  vatEvidenceFields,
  type AttestationRecord,
  type VatEvidenceRecord,
} from '../app/records.js';

/**
 * Append-only writers / readers of `compliance.*` over app_core (INSERT + SELECT only; UPDATE / DELETE / TRUNCATE are
 * revoked and blocked by the WORM triggers). The chain hash is computed by the SECURITY DEFINER BEFORE INSERT trigger
 * under an advisory lock: the placeholder hashes written here are always overwritten. Zero session GUCs.
 * The `*In(trx, ...)` writers join the caller's transaction (commerce writes the checkout logs in the same
 * SERIALIZABLE transaction as the order).
 */
type Trx = Transaction<DB>;

export async function appendAttestationIn(
  trx: Trx,
  digester: FieldDigester,
  r: AttestationRecord,
): Promise<void> {
  await trx
    .insertInto('compliance.checkout_attestation_log')
    .values({
      id: r.id,
      order_id: r.orderId,
      kind: r.kind,
      items_json: JSON.stringify(r.items),
      locale: r.locale,
      signed_at_utc: r.signedAtUtc,
      client_ip: r.clientIp,
      user_agent: r.userAgent,
      cardholder_email: r.cardholderEmail,
      guardian_name: r.guardianName,
      guardian_email: r.guardianEmail,
      vos_55_email_delivered_at: r.vos55EmailDeliveredAt,
      field_digests_json: JSON.stringify(digester.digestAll(attestationFields(r))),
      prev_record_sha256: GENESIS_SHA256,
      record_sha256: GENESIS_SHA256,
    })
    .execute();
}

export async function appendVatEvidenceIn(
  trx: Trx | Database,
  digester: FieldDigester,
  r: VatEvidenceRecord,
): Promise<void> {
  await trx
    .insertInto('compliance.non_eu_vat_evidence')
    .values({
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
      field_digests_json: JSON.stringify(digester.digestAll(vatEvidenceFields(r))),
      prev_record_sha256: GENESIS_SHA256,
      record_sha256: GENESIS_SHA256,
    })
    .execute();
}

/** The IP country of the order's ACCEPTED checkout evidence (WF-01 step 1 EU re-check), latest first. */
export async function acceptedCheckoutIpCountryIn(
  trx: Trx | Database,
  orderId: string,
): Promise<string | null> {
  const row = await trx
    .selectFrom('compliance.non_eu_vat_evidence')
    .select('ip_country')
    .where('order_id', '=', orderId)
    .where('outcome', '=', 'ACCEPTED')
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row?.ip_country ?? null;
}

export class KyselyComplianceStore {
  constructor(
    private readonly db: Database,
    private readonly digester: FieldDigester,
  ) {}

  /** A REJECTED attempt is evidence too: written in its OWN commit before the 403 is returned (ENG-T4 §4.1). */
  async appendVatEvidence(r: VatEvidenceRecord): Promise<void> {
    await this.db.transaction().execute((trx) => appendVatEvidenceIn(trx, this.digester, r));
  }

  /** GDPR redaction through the SECURITY DEFINER `compliance.redact_order_pii` (personal columns NULLed, digests kept). */
  async redactOrderPii(orderId: string, reason: string): Promise<number> {
    const { rows } = await sql<{ n: number }>`
      SELECT compliance.redact_order_pii(${orderId}::uuid, ${reason}) AS n`.execute(this.db);
    return rows[0]?.n ?? 0;
  }

  async loadChain(table: ComplianceTable): Promise<{ readonly rows: ChainRow[]; readonly head: string }> {
    const head = await this.db
      .selectFrom('compliance.chain_head')
      .select('record_sha256')
      .where('table_name', '=', table)
      .executeTakeFirstOrThrow();
    if (table === 'checkout_attestation_log') {
      const rows = await this.db
        .selectFrom('compliance.checkout_attestation_log')
        .selectAll()
        .select(sql<string>`field_digests_json::text`.as('digests_text'))
        .execute();
      return {
        head: head.record_sha256,
        rows: rows.map((r) => ({
          id: r.id,
          prevRecordSha256: r.prev_record_sha256,
          recordSha256: r.record_sha256,
          digestsText: r.digests_text,
          redactedAt: r.redacted_at,
          values: {
            id: r.id,
            order_id: r.order_id,
            kind: r.kind,
            items_json: r.items_json as readonly unknown[],
            locale: r.locale,
            signed_at_utc: r.signed_at_utc,
            client_ip: r.client_ip,
            user_agent: r.user_agent,
            cardholder_email: r.cardholder_email,
            guardian_name: r.guardian_name,
            guardian_email: r.guardian_email,
            vos_55_email_delivered_at: r.vos_55_email_delivered_at,
          },
        })),
      };
    }
    const rows = await this.db
      .selectFrom('compliance.non_eu_vat_evidence')
      .selectAll()
      .select(sql<string>`field_digests_json::text`.as('digests_text'))
      .execute();
    return {
      head: head.record_sha256,
      rows: rows.map((r) => ({
        id: r.id,
        prevRecordSha256: r.prev_record_sha256,
        recordSha256: r.record_sha256,
        digestsText: r.digests_text,
        redactedAt: r.redacted_at,
        values: {
          id: r.id,
          order_id: r.order_id,
          attempt_id: r.attempt_id,
          ip_country: r.ip_country,
          card_bin_country: r.card_bin_country,
          declared_residency: r.declared_residency,
          vpn_detected: r.vpn_detected,
          asn: r.asn,
          fx_rate_source: r.fx_rate_source,
          fx_rate: r.fx_rate,
          outcome: r.outcome,
          client_ip: r.client_ip,
          created_at: r.created_at,
        },
      })),
    };
  }
}
