import type { ComplianceTable } from '@prometheus/contracts';
import type { Database, DB } from '@prometheus/db';
import { runTx } from '@prometheus/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { lockLiveApplicant } from './applicant-lock.js';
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
      evidence_phase: r.evidencePhase ?? 'CHECKOUT',
      field_digests_json: JSON.stringify(digester.digestAll(vatEvidenceFields(r))),
      prev_record_sha256: GENESIS_SHA256,
      record_sha256: GENESIS_SHA256,
    })
    .execute();
}

/**
 * The IP country of the order's ACCEPTED CHECKOUT evidence (the Rule 8 EU re-check), latest first. `evidence_phase`
 * keeps the post-payment RECORD_VAT_EVIDENCE row (whose card country may be NULL) from being read as the checkout
 * row (l-7, consult item 2).
 */
export async function acceptedCheckoutIpCountryIn(
  trx: Trx | Database,
  orderId: string,
): Promise<string | null> {
  const row = await trx
    .selectFrom('compliance.non_eu_vat_evidence')
    .select('ip_country')
    .where('order_id', '=', orderId)
    .where('outcome', '=', 'ACCEPTED')
    .where('evidence_phase', '=', 'CHECKOUT')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row?.ip_country ?? null;
}

/** Typed result of the autonomous REJECTED-evidence commit. */
export type RejectedEvidenceOutcome = 'WRITTEN' | 'APPLICANT_GONE' | 'LOCK_BUSY';

export class KyselyComplianceStore {
  constructor(
    private readonly db: Database,
    private readonly digester: FieldDigester,
  ) {}

  /**
   * A REJECTED attempt is evidence too: written in its OWN commit (class REJECTED_GATE: lock 2 s, 5 s total) before the
   * 403 is returned, strictly outside L0 (R-8 / M-o / F-3). The applicant is locked `FOR NO KEY UPDATE` (L1) and must not
   * be mid-deletion: `D3b`'s `FOR UPDATE` then excludes this writer, so no unredacted evidence can appear for an
   * erased applicant. An applicant already gone / being deleted, or a lock miss (55P03), writes NOTHING and the caller
   * answers 409 STATE_CONFLICT. `orderId` set (a parent's /pay/checkout) locks the applicant THROUGH the order;
   * unset (/orders) writes the `applicant_vat_evidence_link` row so a later erasure can redact the orphan.
   */
  async appendRejectedGate(
    applicantId: string,
    orderId: string | null,
    r: VatEvidenceRecord,
  ): Promise<RejectedEvidenceOutcome> {
    try {
      return await runTx(this.db, 'REJECTED_GATE', async (trx): Promise<RejectedEvidenceOutcome> => {
        if (!(await lockLiveApplicant(trx, applicantId, orderId))) return 'APPLICANT_GONE';
        await appendVatEvidenceIn(trx, this.digester, r);
        if (orderId === null) {
          await trx
            .insertInto('compliance.applicant_vat_evidence_link')
            .values({ evidence_id: r.id, applicant_id: applicantId })
            .execute();
        }
        return 'WRITTEN';
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'DbBusyError') return 'LOCK_BUSY';
      throw error;
    }
  }

  /** GDPR redaction through the SECURITY DEFINER `compliance.redact_order_pii` (personal columns NULLed, digests kept). */
  async redactOrderPii(orderId: string, reason: string): Promise<number> {
    const { rows } = await sql<{ n: number }>`
      SELECT compliance.redact_order_pii(${orderId}::uuid, ${reason}) AS n`.execute(this.db);
    return rows[0]?.n ?? 0;
  }

  /**
   * The head and every row of one chain from ONE snapshot (review MC2A M-9): a REPEATABLE READ, READ ONLY transaction. Two separate reads let an insert land between them,
   * so a verifier that ran while commerce was writing saw rows the head did not yet cover (or the reverse) and reported a break that was never there.
   */
  loadChain(table: ComplianceTable): Promise<{ readonly rows: ChainRow[]; readonly head: string }> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        await sql`SET TRANSACTION READ ONLY`.execute(trx);
        return this.readChain(trx, table);
      },
      { isolation: 'repeatable read', label: 'compliance-chain-verify' },
    );
  }

  /**
   * The head read and the row read on `q`, as TWO statements: consistent only when `q` is one snapshot. `loadChain` is the verifier path; this is public so the integration
   * test can run it on a plain handle (the pre-M-9 shape) as the failing control of the single-snapshot rule.
   */
  async readChain(
    q: Kysely<DB>,
    table: ComplianceTable,
  ): Promise<{ readonly rows: ChainRow[]; readonly head: string }> {
    const head = await q
      .selectFrom('compliance.chain_head')
      .select('record_sha256')
      .where('table_name', '=', table)
      .executeTakeFirstOrThrow();
    if (table === 'checkout_attestation_log') {
      const rows = await q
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
    const rows = await q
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
