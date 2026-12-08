import { canonicalJson, sha256Hex } from '@prometheus/kernel';

/** What was true at payment (TC-26 section 1): only the PII-free fields the paid-commit transaction wrote. */
export interface ReceiptSource {
  readonly snapshot: unknown;
  readonly orderRef: string;
  readonly grossEurCents: string | number | bigint;
}

/**
 * `src_sha256` of a receipt row: stored in the outbox payload at enqueue, recomputed by the renderer at every send. A different value
 * means the order's receipt facts changed after the promise (the provider would answer 409 to a different body under the same
 * idempotency key), so the row fails loudly instead of sending different bytes.
 */
export function receiptSourceSha256(source: ReceiptSource): string {
  return sha256Hex(
    canonicalJson({
      snapshot: source.snapshot ?? null,
      order_ref: source.orderRef,
      gross: String(source.grossEurCents),
    }),
  );
}

/** The outbox template keys commerce owns: ONE role-keyed receipt per distinct address, and the order / outcome mails. */
export const RECEIPT_TEMPLATE = {
  VOS55: 'receipt.vos55',
  SWAP_DELTA_WAIVED: 'receipt.swap_delta_waived',
  ORDER_FAILED_REFUND: 'receipt.order_failed_refund',
  ORDER_FOREIGN_REFUND: 'receipt.order_foreign_refund',
  ORDER_MANUAL_PAYOUT: 'receipt.order_manual_payout',
  OUTCOME_SWAP_CREDIT: 'receipt.outcome_swap_credit',
  OUTCOME_CARD_REFUND: 'receipt.outcome_card_refund',
} as const;

export type ReceiptTemplateKey = (typeof RECEIPT_TEMPLATE)[keyof typeof RECEIPT_TEMPLATE];
export const RECEIPT_TEMPLATE_KEYS: readonly ReceiptTemplateKey[] = Object.values(RECEIPT_TEMPLATE);

/** Order-bound mails the portal cannot replace: a permanent bounce of one is a P1 on its own (T4 parity: `ORDER_MAIL_BOUNCED`). */
export const P1_ON_BOUNCE_KEYS: readonly ReceiptTemplateKey[] = [
  RECEIPT_TEMPLATE.ORDER_FAILED_REFUND,
  RECEIPT_TEMPLATE.ORDER_FOREIGN_REFUND,
  RECEIPT_TEMPLATE.ORDER_MANUAL_PAYOUT,
  RECEIPT_TEMPLATE.OUTCOME_SWAP_CREDIT,
  RECEIPT_TEMPLATE.OUTCOME_CARD_REFUND,
];

/**
 * The dedupe keys of the mails a refund obligation owes (failed-order refund, foreign-intent refund, manual payout): ONE constructor and
 * ONE parser, so the receipt handler reads the refund obligation's id from a typed result instead of splitting a string (TC-26 L-4).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type RefundMailKind = 'failed-refund' | 'foreign-refund' | 'manual';
export const refundMailKey = (kind: RefundMailKind, refundObligationId: string): string =>
  `mail:${kind}:${refundObligationId}`;
export function refundObligationIdOf(dedupeKey: string): string | undefined {
  const m = /^mail:(?:failed-refund|foreign-refund|manual):(.+)$/.exec(dedupeKey);
  const id = m?.[1];
  return id !== undefined && UUID.test(id) ? id : undefined;
}
