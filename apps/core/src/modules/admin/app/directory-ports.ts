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
  readonly opsResolution: string | null;
  readonly disputeStatus: string | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DirectoryReadPort {
  applicants(tx: TxScope, query: ApplicantListQuery): Promise<readonly ApplicantListRow[]>;
  promos(tx: TxScope, limit: number): Promise<readonly PromoListRow[]>;
  settlementObligations(
    tx: TxScope,
    query: { readonly scope: SettlementListScope; readonly limit: number },
  ): Promise<readonly SettlementListRow[]>;
}
