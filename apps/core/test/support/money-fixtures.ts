import { randomUUID } from 'node:crypto';
import { adminSql } from '@prometheus/db/testing';
import { seedRefundObligations } from './refund-approval.js';

/**
 * Database fixtures of the economics route ITs (T6 M-C3 P3), written as the superuser the IT already holds (`adminSql`): an order that was PAID, a settlement
 * obligation, an applicant with a fraud signal, a credit reward held for sibling review. `Fixtures.cleanup` retires what a later test could pick up.
 */
export const hex64 = (): string => (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64);
export const piId = (): string => `pi_it_${randomUUID().replaceAll('-', '')}`;

export class Fixtures {
  readonly orders: string[] = [];
  readonly applicants: string[] = [];
  readonly obligations: string[] = [];

  applicant(): string {
    const id = randomUUID();
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${id}', 'fx.${id.slice(0, 8)}@example.test', '${id.replaceAll('-', '')}${'e'.repeat(32)}', '${id.replaceAll('-', '')}${'f'.repeat(32)}')`,
    );
    this.applicants.push(id);
    return id;
  }

  /** A card order: PAID with a PaymentIntent by default. */
  order(
    over: {
      status?: string;
      grossCents?: number;
      pi?: string | null;
      applicantId?: string;
      season?: string;
    } = {},
  ): string {
    const id = randomUUID();
    const pi = over.pi === undefined ? piId() : over.pi;
    adminSql(
      `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id)
       VALUES ('${id}', 'PRM-2026-' || upper(substr(md5('${id}'), 1, 10)), ${over.applicantId === undefined ? 'NULL' : `'${over.applicantId}'`},
               '${over.season ?? 'S2026'}', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64), '${over.status ?? 'PAID'}', 'AZ', 'POST_STS_INCLUSIVE',
               ${over.grossCents ?? 40_000}, ${over.grossCents ?? 40_000}, ${over.grossCents ?? 40_000}, now() + interval '1 hour',
               ${pi === null ? 'NULL' : `'${pi}'`})`,
    );
    this.orders.push(id);
    return id;
  }

  /** The state a Stage-3 reward is in when sibling review holds it: the referrer's head for the referee's order is HELD_SIBLING_REVIEW. */
  heldReward(referrer: string, orderId: string): string {
    const root = randomUUID();
    const mid = randomUUID();
    const held = randomUUID();
    adminSql(
      `SELECT commerce.credit_earn('${root}', '${referrer}', 'PROMO_CREDIT', 'PENDING_VEST', 2000, 'S2026', 'REFERRAL_EARNED', '${orderId}', NULL, NULL);
       SELECT commerce.credit_transition('${root}', '${mid}', 'PENDING_PASSPORT_MRZ', 'VEST_RESULT', NULL);
       SELECT commerce.credit_transition('${mid}', '${held}', 'HELD_SIBLING_REVIEW', 'VEST_RESULT', NULL)`,
    );
    return root;
  }

  signal(applicantId: string, card: string, mrz: string): void {
    adminSql(
      `INSERT INTO commerce.fraud_identity_signal (applicant_id, email_canonical_hmac, card_fingerprint_hmac, icao_mrz_hmac, pepper_version)
         VALUES ('${applicantId}', '${hex64()}', '${card}', '${mrz}', 1)`,
    );
  }

  /** A manual-payout obligation (the state `ops:resolve-obligation` works on): a PARTIAL_REFUND that went through the approval gate and could not be paid by the card. */
  manualPayout(over: { orderId?: string; pi?: string; kind?: 'PARTIAL_REFUND' | 'FULL_REFUND' } = {}): {
    obligationId: string;
    orderId: string;
    pi: string;
  } {
    const pi = over.pi ?? piId();
    const orderId = over.orderId ?? this.order({ pi });
    const kind = over.kind ?? 'PARTIAL_REFUND';
    // a FULL_REFUND moves whatever the vendor holds on the intent: its request is the payment-integrity one (no amount); a PARTIAL_REFUND is an ops-manual leg of a known amount
    const seeded =
      kind === 'FULL_REFUND'
        ? seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId, amountCents: null }, [
            { kind, paymentIntentId: pi, status: 'MANUAL_PAYOUT_REQUIRED' },
          ])
        : seedRefundObligations({ category: 'OPS_MANUAL', orderId, amountCents: 5_000 }, [
            { kind, paymentIntentId: pi, amountCents: 5_000, status: 'MANUAL_PAYOUT_REQUIRED' },
          ]);
    const obligationId = seeded.obligationIds[0] ?? '';
    this.obligations.push(obligationId);
    return { obligationId, orderId, pi };
  }

  /**
   * What a file may retire when it is done. The refund tables are append-only (a request, a leg, a resolution-audit row and the order they hang off cannot be deleted,
   * and a test never loosens that guard: fitness `t6-refund-gate`), so those rows stay in the scratch database; what must NOT stay is anything a LATER test could pick
   * up: the armed drive timers of the legs (a settlement driver would claim them) and the open approval tickets (an alert dispatcher would page them).
   */
  cleanup(): string[] {
    if (this.orders.length === 0) return [];
    const orders = `ANY ('{${this.orders.join(',')}}'::uuid[])`;
    return [
      `DELETE FROM apps.due_timer WHERE target_id IN (SELECT id FROM commerce.settlement_obligation WHERE order_id = ${orders})`,
      `DELETE FROM ops.discrepancy_ticket WHERE dedupe_key IN (SELECT 'refund-approval:' || id FROM commerce.refund_approval_request WHERE order_id = ${orders})`,
    ];
  }
}
