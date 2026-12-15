import { isEu27 } from '@prometheus/kernel';
import { PAID_LIKE_STATUSES } from './obligations.js';

/**
 * `decidePayment` (ENG-T4 §4.4 `T-PAID`, rules 0..13): the pure decision of what a succeeded charge means for its
 * order. The vendor's word and the order's state go in; one outcome comes out. All I/O (locks, reads, the commit) is
 * the store's; rules are numbered exactly as the spec so a reviewer can map each branch to its test.
 * Zero I/O, no clock, no randomness.
 */
export interface DecideFacts {
  readonly status: string;
  readonly amountCents: bigint;
  readonly currency: string;
  readonly metadataOrderId: string | undefined;
  readonly metadataPricedSha256: string | undefined;
  /** `undefined` means the vendor has not reported a payment method yet: a Transient failure, never a refund. */
  readonly paymentMethodType: string | undefined;
  readonly cardCountry: string | undefined;
  readonly amountRefundedCents: bigint;
}

export interface DecideOrder {
  readonly id: string;
  readonly status: string;
  readonly providerPaymentIntentId: string | null;
  readonly applicantId: string | null;
  readonly grossCents: bigint;
  readonly pricedSha256: string;
}

export interface DecideInput {
  readonly paymentIntentId: string;
  /** `undefined` for a zero-gross order (no PaymentIntent): the vendor rules (1, 3, 6, 7, 8) are skipped. */
  readonly facts: DecideFacts | undefined;
  /** The order carrying this PaymentIntent, else the order its metadata names (rule 3 attribution), else undefined. */
  readonly order: DecideOrder | undefined;
  readonly fullRefundExists: boolean;
  /** IP country of the order's ACCEPTED checkout evidence (`null` = unknown). */
  readonly checkoutIpCountry: string | null;
  /** Rule 12 / 11: whether the CANCELLED order's credit reservation can be re-made. */
  readonly lateFundingPossible: boolean;
  /** Rule 12 (R1b M-27): whether the CANCELLED order's programme holds can be re-made (no other open or paid order of the applicant holds them now). */
  readonly lateHoldsPossible: boolean;
  /**
   * Rule 12 (ADR-S-T7-23b): whether the CANCELLED order's campaign seat can be re-acquired (true: the order has no campaign, its campaign has no cap, or a seat is free under the campaign lock). An order
   * paid INSIDE its window already holds its seat and is never asked.
   */
  readonly lateSeatPossible: boolean;
}

export type FailReason =
  | 'MISMATCH'
  | 'EXTERNALLY_REFUNDED'
  | 'EU_RESIDENCY'
  | 'APPLICANT_ERASED'
  /** Rule 12: the campaign's seat of a CANCELLED order was taken while it was closed; the late payment is refunded (the stored reason keeps its pre-campaign name). */
  | 'BETA_CAP_EXCEEDED'
  | 'LATE_UNFUNDED'
  /** Rule 12: the programmes of a CANCELLED order were bought or taken by another order while it was closed; the late payment is refunded. */
  | 'HELD_ELSEWHERE'
  /** Rule 10: the application a SWAP_DELTA upgrades was locked / swapped / disputed while the order was open. */
  | 'SWAP_STALE';

export type VatEvidenceVerdict = 'ACCEPTED' | 'REJECTED';

export type Decision =
  | { readonly kind: 'DONE'; readonly reason: string; readonly severity?: 'P0' | 'P1' }
  | { readonly kind: 'TRANSIENT'; readonly reason: string }
  | { readonly kind: 'UNKNOWN_ORDER' }
  /** Rule 10, zero-gross order (credit-only delta): nothing to refund, the reserved credits go back and the order closes. */
  | { readonly kind: 'CANCEL_STALE_ZERO' }
  | {
      readonly kind: 'REFUND_ONLY';
      readonly refundReason: 'FOREIGN_INTENT' | 'FAILED_ORDER';
      readonly orderId: string;
    }
  | {
      readonly kind: 'FAIL';
      readonly reason: FailReason;
      readonly evidence:
        { readonly cardCountry: string | null; readonly verdict: VatEvidenceVerdict } | undefined;
    }
  | {
      readonly kind: 'PAY';
      readonly late: boolean;
      readonly evidence:
        { readonly cardCountry: string | null; readonly verdict: VatEvidenceVerdict } | undefined;
    };

/** `ip` / card country set that fails closed: an EU country, unknown, or the Tor sentinel `T1` (M-h). */
const euOrUnknown = (country: string | null | undefined): boolean =>
  country === null || country === undefined || country === 'T1' || isEu27(country);

/** Rule 8 (NEW-3): non-card, or an EU/unknown/Tor checkout IP together with an EU/unknown/Tor card. */
export function euResidencyViolation(
  paymentMethodType: string | undefined,
  ipCountry: string | null,
  cardCountry: string | undefined,
): boolean {
  if (paymentMethodType !== 'card') return true;
  return euOrUnknown(ipCountry) && euOrUnknown(cardCountry ?? null);
}

export function decidePayment(i: DecideInput): Decision {
  const { facts, order } = i;
  // 0: a full refund for this PaymentIntent already exists: nothing left to decide
  if (i.fullRefundExists) return { kind: 'DONE', reason: 'REFUND_EXISTS' };
  if (facts !== undefined) {
    // vendor says nothing about the payment method yet: retry, never auto-refund (Annex C line 232)
    if (facts.status === 'succeeded' && facts.paymentMethodType === undefined)
      return { kind: 'TRANSIENT', reason: 'PAYMENT_METHOD_UNREPORTED' };
    // 1
    if (facts.status === 'canceled') return { kind: 'DONE', reason: 'PI_CANCELED', severity: 'P1' };
    if (facts.status !== 'succeeded') return { kind: 'TRANSIENT', reason: 'PI_NOT_SUCCEEDED' };
  }
  // 2
  if (order === undefined) return { kind: 'UNKNOWN_ORDER' };
  // 3: a succeeded intent that is not the order's attached one is refunded in full, the live order untouched
  if (facts !== undefined && order.providerPaymentIntentId !== i.paymentIntentId)
    return { kind: 'REFUND_ONLY', refundReason: 'FOREIGN_INTENT', orderId: order.id };
  // 4
  if ((PAID_LIKE_STATUSES as readonly string[]).includes(order.status))
    return { kind: 'DONE', reason: 'ALREADY_SETTLED' };
  // 5
  if (order.status === 'FAILED')
    return { kind: 'REFUND_ONLY', refundReason: 'FAILED_ORDER', orderId: order.id };
  let evidence: { cardCountry: string | null; verdict: VatEvidenceVerdict } | undefined;
  if (facts !== undefined) {
    // 6
    if (
      facts.amountCents !== order.grossCents ||
      facts.currency !== 'eur' ||
      facts.metadataOrderId !== order.id ||
      facts.metadataPricedSha256 !== order.pricedSha256
    )
      return { kind: 'FAIL', reason: 'MISMATCH', evidence: undefined };
    // 7
    if (facts.amountRefundedCents > 0n)
      return { kind: 'FAIL', reason: 'EXTERNALLY_REFUNDED', evidence: undefined };
    // 8
    const violation = euResidencyViolation(facts.paymentMethodType, i.checkoutIpCountry, facts.cardCountry);
    evidence = { cardCountry: facts.cardCountry ?? null, verdict: violation ? 'REJECTED' : 'ACCEPTED' };
    if (violation) return { kind: 'FAIL', reason: 'EU_RESIDENCY', evidence };
  }
  // 9
  if (order.applicantId === null) return { kind: 'FAIL', reason: 'APPLICANT_ERASED', evidence };
  // 11 / 12: the window closed before the payment landed
  if (order.status === 'CANCELLED') {
    if (!i.lateFundingPossible) return { kind: 'FAIL', reason: 'LATE_UNFUNDED', evidence };
    if (!i.lateHoldsPossible) return { kind: 'FAIL', reason: 'HELD_ELSEWHERE', evidence };
    if (!i.lateSeatPossible) return { kind: 'FAIL', reason: 'BETA_CAP_EXCEEDED', evidence };
    return { kind: 'PAY', late: true, evidence };
  }
  // 13
  return { kind: 'PAY', late: false, evidence };
}

/**
 * Rule 10 (ENG-T5 section 3.2): a `PAY` decision for a SWAP_DELTA order whose old application is no longer swappable.
 * `decideZero` (no charge): release the credits and cancel; `decidePayment` (a charge exists): fail the order and refund
 * the card in full. Every other decision passes through untouched.
 */
export function applySwapStaleness(
  d: Decision,
  order: { readonly grossCents: bigint },
  stale: boolean,
): Decision {
  if (!stale || d.kind !== 'PAY') return d;
  return order.grossCents === 0n
    ? { kind: 'CANCEL_STALE_ZERO' }
    : { kind: 'FAIL', reason: 'SWAP_STALE', evidence: d.evidence };
}
