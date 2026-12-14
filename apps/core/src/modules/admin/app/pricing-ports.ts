import type { TxScope } from '@prometheus/db';

/**
 * The port of the back-office price lists (ADR-S-T7-23), implemented by the `commerce` module (it owns `commerce.price_set` and the pricing domain) and run INSIDE the admin
 * transaction. The admin module imports neither: it orchestrates the routes, the audit and the status codes; the proof that a list is sellable (margin, bounds) is the module's.
 */
export type PriceSetStatus = 'PROPOSED' | 'SCHEDULED' | 'WITHDRAWN' | 'REJECTED' | 'CANCELLED';

export interface PriceSetRecord {
  readonly id: string;
  readonly catalog: 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE';
  readonly t1EurCents: number;
  readonly t2EurCents: number;
  readonly t3EurCents: number;
  readonly effectiveFrom: string;
  readonly status: PriceSetStatus;
  readonly source: 'SEED' | 'BACKOFFICE';
  readonly reasonCode: string;
  readonly basedOnId: string | null;
  readonly proposedByAdminId: string | null;
  readonly proposedAt: string;
  readonly decidedByAdminId: string | null;
  readonly decidedAt: string | null;
  /** True for the one set per catalogue the database reports as in force right now. */
  readonly active: boolean;
}

export interface PriceCandidate {
  readonly catalog: string;
  readonly t1EurCents: number;
  readonly t2EurCents: number;
  readonly t3EurCents: number;
  readonly effectiveFrom: Date;
}

export interface PriceValidation {
  readonly violations: readonly string[];
  readonly worstMargin: {
    readonly bps: number;
    readonly floorBps: number;
    readonly basket: readonly string[];
    readonly scenario: string;
  } | null;
  readonly deltaPct: Readonly<Record<'T1' | 'T2' | 'T3', number>>;
  readonly approxAzn: Readonly<Record<'T1' | 'T2' | 'T3', number>>;
}

/** What the database refuses beyond the structural CHECKs: the caller maps each to a status. */
export type PriceRefusal =
  | 'ID_CONFLICT'
  | 'SCHEDULE_CONFLICT'
  | 'STATE'
  | 'SELF_APPROVAL_TOO_SOON'
  | 'EFFECTIVE_TOO_SOON'
  | 'MAX_STEP_25'
  | 'ROLE';

export type PriceWrite =
  | { readonly kind: 'OK'; readonly created: boolean }
  | { readonly kind: 'VIOLATIONS'; readonly validation: PriceValidation }
  | { readonly kind: 'REFUSED'; readonly refusal: PriceRefusal };

export interface PricingAdminPort {
  /** Every price set, newest first (at most `limit`). */
  sets(tx: TxScope, limit: number): Promise<readonly PriceSetRecord[]>;
  setById(tx: TxScope, id: string): Promise<PriceSetRecord | undefined>;
  validate(tx: TxScope, candidate: PriceCandidate): Promise<PriceValidation>;
  /** Validates first; only a list without a blocking violation reaches the definer. */
  propose(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly id: string;
      readonly reasonCode: string;
      readonly candidate: PriceCandidate;
    },
  ): Promise<PriceWrite>;
  withdraw(tx: TxScope, adminId: string, id: string): Promise<PriceWrite>;
  reject(tx: TxScope, adminId: string, id: string): Promise<PriceWrite>;
  approve(tx: TxScope, adminId: string, challengeSha256: string, id: string): Promise<PriceWrite>;
  cancel(tx: TxScope, adminId: string, challengeSha256: string, id: string): Promise<PriceWrite>;
}
