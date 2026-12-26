/**
 * Pure rules of the two-step manual resolution of a `MANUAL_PAYOUT_REQUIRED` obligation (ENG-T4 §4.4, R-2 / R-6 /
 * R-7 / R-11 / M-s). Zero I/O: the Stripe facts and the database snapshot are inputs, a refusal code is the output.
 * The same formats are enforced by CHECK constraints on `commerce.settlement_resolution_audit`; this module refuses
 * early (before any lock) with a readable code, the constraints remain the last line.
 */
export const RESOLUTIONS = [
  'PAID_MANUALLY',
  'SETTLED_VIA_CHARGEBACK',
  'DISPUTE_WON_REFUND_ISSUED',
  'UNKNOWN_ORDER_REFUNDED',
  'UNKNOWN_ORDER_RETAINED',
] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const SETTLE_NOTE_CODES = [
  'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
  'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD',
  'CHARGEBACK_LOSS_ACCEPTED',
  'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
] as const;
export type SettleNoteCode = (typeof SETTLE_NOTE_CODES)[number];

/**
 * Consult-3 Q2: ONE table pins, per resolution, the only settle note code, the external-reference prefixes and the
 * vendor facts that must hold. A mismatch is an operator error, never a data fix.
 */
interface ResolutionRule {
  readonly noteCode: SettleNoteCode;
  readonly refPrefixes: readonly string[];
  readonly vendorFacts: (f: VendorFacts) => boolean;
  /** Obligation kinds the resolution is legitimate for; absent = no kind restriction. */
  readonly kinds?: readonly string[];
}
const hasDispute = (f: VendorFacts, status: string): boolean => f.disputes.some((d) => d.status === status);
const RULES: Readonly<Record<Resolution, ResolutionRule>> = {
  PAID_MANUALLY: {
    noteCode: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
    refPrefixes: ['wise:', 'lhv:'],
    vendorFacts: (f) => vendorBlock(f) === undefined,
    // only a refund owes money to a person: attesting a wire against e.g. a CANCEL_INTENT would mark an order paid
    kinds: ['FULL_REFUND', 'PARTIAL_REFUND'],
  },
  SETTLED_VIA_CHARGEBACK: {
    noteCode: 'CHARGEBACK_LOSS_ACCEPTED',
    refPrefixes: ['dp_'],
    vendorFacts: (f) => hasDispute(f, 'lost'),
  },
  DISPUTE_WON_REFUND_ISSUED: {
    noteCode: 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD',
    refPrefixes: ['re_'],
    vendorFacts: (f) => hasDispute(f, 'won'),
  },
  UNKNOWN_ORDER_REFUNDED: {
    noteCode: 'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
    refPrefixes: ['re_'],
    vendorFacts: () => true,
  },
  UNKNOWN_ORDER_RETAINED: {
    noteCode: 'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
    refPrefixes: ['pi_'],
    vendorFacts: () => true,
  },
};

export const CLAIM_NOTE_CODE = 'CLAIM_FOR_WIRE_EXECUTION';
export const ABORT_NOTE_CODE = 'CLAIM_RELEASED_BY_OPERATOR';

export const OPERATOR_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const TICKET_RE = /^OPS-[0-9]{1,8}$/;
/** The same shapes as the DB CHECK (0011, `[A-Za-z0-9_-]` for `lhv:`); the IBAN guards below are what stays stricter. */
const EXTERNAL_REF_RE =
  /^(wise:[0-9]{6,32}|lhv:[A-Za-z0-9_-]{6,64}|re_[A-Za-z0-9]{8,64}|dp_[A-Za-z0-9]{8,64}|pi_[A-Za-z0-9]{8,64})$/;
/** An IBAN-shaped payload after the first colon is refused: the audit table must never hold bank identifiers (M-s). */
const IBAN_SHAPE_RE = /^[a-z]{2}[0-9]{2}[a-z0-9]{11,30}$/i;

/** Every non-alphanumeric is stripped before the IBAN test, so `EE38-2200-2210-2014-5685` is recognised as an IBAN. */
const alnumOnly = (payload: string): string => payload.replace(/[^A-Za-z0-9]/g, '');

/** ISO 13616 check: the four leading characters move to the end, letters become 10..35, the number is 1 mod 97. */
function iban97(candidate: string): boolean {
  const rearranged = candidate.slice(4) + candidate.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const digits = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

/**
 * L1 (TECH_CONSULT-9): an `lhv:` payload may carry the LHV `arhiveerimistunnus`, never an IBAN, even one hidden behind a
 * prefix (`wire-EE38...`). Strips every non-alphanumeric and refuses when ANY 15..34 character window shaped
 * `[A-Z]{2}[0-9]{2}...` passes the ISO 13616 mod-97 check.
 */
export function containsValidIban(payload: string): boolean {
  const s = alnumOnly(payload).toUpperCase();
  for (let i = 0; i + 15 <= s.length; i += 1) {
    for (let len = 15; len <= 34 && i + len <= s.length; len += 1) {
      const w = s.slice(i, i + len);
      if (/^[A-Z]{2}[0-9]{2}[A-Z0-9]+$/.test(w) && iban97(w)) return true;
    }
  }
  return false;
}

export const isValidExternalRef = (ref: string): boolean => {
  if (!EXTERNAL_REF_RE.test(ref)) return false;
  const payload = ref.replace(/^(wise:|lhv:|re_|dp_|pi_)/, '');
  if (IBAN_SHAPE_RE.test(alnumOnly(payload))) return false;
  return !(ref.startsWith('lhv:') && containsValidIban(payload));
};

export type RefusalCode =
  | 'NOT_MANUAL_PAYOUT_REQUIRED'
  | 'ALREADY_CLAIMED'
  | 'NOT_CLAIMED'
  | 'ALREADY_RESOLVED'
  | 'BLOCKED_BY_DISPUTE'
  | 'BLOCKED_BY_COVERING_REFUND'
  | 'PAYEE_NOT_VERIFIED'
  | 'RESOLUTION_REQUIRES_NO_ORDER'
  | 'RESOLUTION_REQUIRES_ORDER'
  | 'RESOLUTION_KIND_MISMATCH'
  | 'NOTE_CODE_MISMATCH'
  | 'EXTERNAL_REF_PREFIX_MISMATCH'
  | 'VENDOR_FACTS_MISMATCH'
  | 'EXTERNAL_REF_INVALID'
  | 'OPERATOR_INVALID'
  | 'TICKET_REF_INVALID'
  | 'NOT_OPEN'
  | 'NOT_IN_BACKOFF';

/** The committed state an operator command was decided on (also the CAS value inside the transaction). */
export interface ObligationSnapshot {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly orderId: string | null;
  readonly paymentIntentId: string | null;
  readonly opsResolution: string | null;
  readonly attempts: number;
  /** Failed attempts in a row: above zero the obligation waits out a backoff. */
  readonly consecutiveFailures: number;
  /** `updated_at::text` (microsecond precision survives; a JS Date would not). */
  readonly updatedAtText: string;
}

/** The only vendor facts the rules read: the Stripe `status` of every dispute and refund of the PaymentIntent. */
export interface VendorFacts {
  readonly disputes: ReadonlyArray<{ readonly status: string }>;
  readonly refunds: ReadonlyArray<{ readonly status: string }>;
}

const NON_BLOCKING_DISPUTE = new Set(['won', 'warning_closed']);
const NON_COVERING_REFUND = new Set(['failed', 'canceled']);

/** R-7: an open OR `lost` dispute, or any refund that is not failed / canceled, means money may already be on its way. */
export function vendorBlock(f: VendorFacts): 'BLOCKED_BY_DISPUTE' | 'BLOCKED_BY_COVERING_REFUND' | undefined {
  if (f.disputes.some((d) => !NON_BLOCKING_DISPUTE.has(d.status))) return 'BLOCKED_BY_DISPUTE';
  if (f.refunds.some((r) => !NON_COVERING_REFUND.has(r.status))) return 'BLOCKED_BY_COVERING_REFUND';
  return undefined;
}

export function evaluateClaim(snap: ObligationSnapshot, facts: VendorFacts): RefusalCode | undefined {
  if (snap.opsResolution === 'CLAIM_IN_PROGRESS') return 'ALREADY_CLAIMED';
  if (snap.opsResolution !== null) return 'ALREADY_RESOLVED';
  if (snap.status !== 'MANUAL_PAYOUT_REQUIRED') return 'NOT_MANUAL_PAYOUT_REQUIRED';
  return vendorBlock(facts);
}

export function evaluateAbort(snap: ObligationSnapshot): RefusalCode | undefined {
  if (snap.opsResolution === 'CLAIM_IN_PROGRESS') return undefined;
  return snap.opsResolution === null ? 'NOT_CLAIMED' : 'ALREADY_RESOLVED';
}

/**
 * "The cause is fixed, try again now": only for an open obligation that is waiting out a backoff. It decides nothing about the obligation, so it needs no vendor fact and no compare-and-swap; the same three
 * refusals stand in `commerce.api_retry_obligation_now`, under the row lock.
 */
export function evaluateRetryNow(
  snap: Pick<ObligationSnapshot, 'status' | 'opsResolution' | 'consecutiveFailures'>,
): RefusalCode | undefined {
  if (snap.status !== 'PENDING' && snap.status !== 'VENDOR_PENDING') return 'NOT_OPEN';
  if (snap.opsResolution !== null) return 'ALREADY_CLAIMED';
  return snap.consecutiveFailures === 0 ? 'NOT_IN_BACKOFF' : undefined;
}

export interface SettleArgs {
  readonly resolution: Resolution;
  readonly externalRef: string;
  readonly noteCode: SettleNoteCode;
  readonly ticketRef: string | undefined;
  readonly payeeVerifiedSameAsPayer: boolean;
}

export function evaluateSettle(
  snap: ObligationSnapshot,
  args: SettleArgs,
  facts: VendorFacts,
): RefusalCode | undefined {
  if (snap.opsResolution === null) return 'NOT_CLAIMED';
  if (snap.opsResolution !== 'CLAIM_IN_PROGRESS') return 'ALREADY_RESOLVED';
  if (snap.status !== 'MANUAL_PAYOUT_REQUIRED') return 'NOT_MANUAL_PAYOUT_REQUIRED';
  if (!isValidExternalRef(args.externalRef)) return 'EXTERNAL_REF_INVALID';
  if (args.ticketRef !== undefined && !TICKET_RE.test(args.ticketRef)) return 'TICKET_REF_INVALID';
  const rule = RULES[args.resolution];
  if (rule.noteCode !== args.noteCode) return 'NOTE_CODE_MISMATCH';
  if (!rule.refPrefixes.some((p) => args.externalRef.startsWith(p))) return 'EXTERNAL_REF_PREFIX_MISMATCH';
  const unknownOrder = args.resolution.startsWith('UNKNOWN_ORDER_');
  if (unknownOrder && snap.orderId !== null) return 'RESOLUTION_REQUIRES_NO_ORDER';
  if (!unknownOrder && snap.orderId === null) return 'RESOLUTION_REQUIRES_ORDER';
  if (rule.kinds !== undefined && !rule.kinds.includes(snap.kind)) return 'RESOLUTION_KIND_MISMATCH';
  if (args.resolution === 'PAID_MANUALLY') {
    if (!args.payeeVerifiedSameAsPayer) return 'PAYEE_NOT_VERIFIED';
    return vendorBlock(facts);
  }
  return rule.vendorFacts(facts) ? undefined : 'VENDOR_FACTS_MISMATCH';
}

/** Resolutions after which the customer HAS been repaid (the credits of a FAILED order may be released, R-3). */
export function customerRepaid(resolution: Resolution): boolean {
  return (
    resolution === 'PAID_MANUALLY' ||
    resolution === 'SETTLED_VIA_CHARGEBACK' ||
    resolution === 'DISPUTE_WON_REFUND_ISSUED'
  );
}
