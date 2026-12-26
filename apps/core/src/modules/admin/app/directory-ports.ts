import type { TxScope } from '@prometheus/db';

/**
 * The directory reads of the back-office (ENG-T7 M-0.2b; docs/08 Modules 3 and 6): who is in the system, which promo codes exist, which settlement obligations wait for a human. Reads only, on the
 * `ops_api_server` pool (SELECT inherited from `app_core`), implemented by the admin plane's own reader the way the economics and studio readers are (admin imports no module). Nothing here
 * is a document, a message or a payment instrument; a person appears as a MASKED identity (`Applicant360Service`'s masking, applied by the service, not by the reader).
 */
/**
 * What the directory looks up (R1: no substring search over the masked identity, which was a letter-by-letter oracle that sidestepped the masking and the break-glass grant): one applicant by id, one by the
 * EXACT HMAC of the canonical e-mail (`email_canonical_hmac`), or the names that START with a prefix of at least `NAME_PREFIX_MIN_CHARS` characters.
 */
export type ApplicantSearch =
  | { readonly kind: 'ID'; readonly id: string }
  | { readonly kind: 'EMAIL'; readonly emailHmac: string }
  | { readonly kind: 'NAME_PREFIX'; readonly prefix: string };

export interface ApplicantListQuery {
  readonly search: ApplicantSearch | undefined;
  readonly status: string | undefined;
  /** Rows to return PLUS ONE (the service uses the extra row to say whether a next page exists). */
  readonly fetch: number;
  readonly after: { readonly createdAt: Date; readonly id: string } | undefined;
}

export interface ApplicantListRow {
  readonly id: string;
  readonly fullNameLatin: string | null;
  readonly personalEmail: string;
  readonly status: string;
  readonly citizenshipCountry: string | null;
  readonly residenceCountry: string | null;
  readonly preferredLanguage: string;
  readonly profileCompleted: boolean;
  readonly applicationsCount: number;
  readonly createdAt: Date;
}

/** The ops-minted codes only (`IELTS_PARTNER`, `AMBASSADOR`): a student's own `PRM-` code is theirs and is never a row of the staff's list. */
export interface PromoListRow {
  readonly code: string;
  readonly kind: string;
  readonly beneficiaryRef: string | null;
  readonly partnerBountyCents: number | null;
  readonly discountEurCents: number;
  readonly active: boolean;
  readonly createdAt: Date;
  /** Paid orders that used the code (a count; never an order or a person). */
  readonly paidUses: number;
}

export type SettlementListScope = 'NEEDS_HUMAN' | 'ALL';

export interface SettlementListRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly orderId: string | null;
  readonly amountEurCents: number | null;
  readonly reasonCode: string;
  readonly attempts: number;
  /** Failures since the last success: above zero the obligation is in backoff, and `retry-now` applies. */
  readonly consecutiveFailures: number;
  readonly opsResolution: string | null;
  readonly disputeStatus: string | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** What the order search looks up: one order by id or by its reference, the orders of one applicant, or the latest orders in a status. Exactly one selector (the route enforces it). */
export type OrderSearch =
  | { readonly kind: 'ID'; readonly id: string }
  | { readonly kind: 'REF'; readonly ref: string }
  | { readonly kind: 'APPLICANT'; readonly applicantId: string }
  | { readonly kind: 'STATUS'; readonly status: string };

export interface OrderItemRow {
  readonly id: string;
  readonly programId: string;
  readonly admissionSeason: string;
  readonly pricingTierCode: string;
  readonly unitPriceEurCents: number;
  readonly discountEurCents: number;
  readonly effectiveCashEurCents: number;
  readonly refundedEurCents: number;
  readonly entitledValueEurCents: number;
  readonly itemStatus: string;
}

/** An order as the ops console reads it: money, state and items. No payer e-mail, no guardian name or e-mail, no card detail: those are PII and stay behind the break-glass reads. */
export interface OrderRow {
  readonly id: string;
  readonly orderRef: string;
  readonly applicantId: string | null;
  readonly status: string;
  readonly orderKind: string;
  readonly paidByRole: string | null;
  readonly catalogUsed: string;
  readonly promoCode: string | null;
  readonly listSubtotalEurCents: number;
  readonly promoDiscountEurCents: number;
  readonly grossEurCents: number;
  readonly vatEurCents: number;
  readonly netEurCents: number;
  readonly hasPaymentIntent: boolean;
  readonly closeReason: string | null;
  readonly createdAt: Date;
  readonly paidAt: Date | null;
  readonly closedAt: Date | null;
  readonly paymentWindowExpiresAt: Date;
  readonly items: readonly OrderItemRow[];
}

/** One order of one student as support reads it: names, states and three amounts, and nothing of the card, the price build-up or who paid. */
export interface ApplicantOrderRow {
  readonly id: string;
  readonly ref: string;
  readonly status: string;
  readonly createdAt: Date;
  readonly paidAt: Date | null;
  readonly grossCents: number;
  readonly paidCents: number;
  readonly refundableCents: number;
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly programmeName: string;
    readonly universityName: string;
    readonly status: string;
  }>;
  readonly refunds: ReadonlyArray<{
    readonly kind: string;
    readonly status: string;
    readonly amountCents: number;
    readonly createdAt: Date;
    readonly settledAt: Date | null;
  }>;
}

/** Owned by commerce: what is still refundable is its rule, not a second formula here. */
export interface ApplicantOrdersReadPort {
  ordersOf(tx: TxScope, applicantId: string): Promise<readonly ApplicantOrderRow[]>;
}

export interface DirectoryReadPort {
  orders(tx: TxScope, search: OrderSearch, limit: number): Promise<readonly OrderRow[]>;
  applicants(tx: TxScope, query: ApplicantListQuery): Promise<readonly ApplicantListRow[]>;
  promos(tx: TxScope, limit: number): Promise<readonly PromoListRow[]>;
  settlementObligations(
    tx: TxScope,
    query: { readonly scope: SettlementListScope; readonly limit: number },
  ): Promise<readonly SettlementListRow[]>;
}
