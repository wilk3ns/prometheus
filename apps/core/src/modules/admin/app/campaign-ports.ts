import type {
  CampaignLabelKey,
  CampaignPhase,
  CampaignRefusal,
  CampaignStatus,
  CampaignViolation,
  CampaignWarning,
  PricingCatalog,
} from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';

/**
 * The port of the back-office price campaigns (ENG-T8 ADR-S-T8-10), implemented by the `commerce` module (it owns `commerce.price_campaign` and the pricing domain) and run INSIDE the admin
 * transaction. The admin module orchestrates routes, audit and status codes; the proof that a campaign is sellable and the decision lock are the module's.
 */
export interface CampaignRecord {
  readonly id: string;
  readonly code: string;
  readonly labelKey: CampaignLabelKey;
  readonly catalog: PricingCatalog;
  readonly percent: number;
  readonly startsAt: string;
  readonly endsAt: string | null;
  readonly seatCap: number | null;
  /** PRIVATE: back-office only (never a public or student response). */
  readonly seatsTaken: number;
  readonly status: CampaignStatus;
  readonly phase: CampaignPhase;
  readonly source: 'SEED' | 'BACKOFFICE';
  readonly reasonCode: string;
  readonly proposedByAdminId: string | null;
  readonly proposedAt: string;
  readonly decidedByAdminId: string | null;
  readonly decidedAt: string | null;
  readonly closedByAdminId: string | null;
  readonly closedAt: string | null;
  readonly warnings: readonly CampaignWarning[];
}

export interface CampaignTermsCandidate {
  readonly catalog: PricingCatalog;
  readonly percent: number;
  readonly startsAt: Date;
  readonly endsAt: Date | null;
  readonly seatCap: number | null;
}

export interface CampaignValidationRecord {
  readonly violations: readonly CampaignViolation[];
  readonly warnings: readonly CampaignWarning[];
  readonly worstMargin: {
    readonly bps: number;
    readonly floorBps: number;
    readonly basket: readonly ('T1' | 'T2' | 'T3')[];
    readonly scenario: string;
  } | null;
}

export type CampaignWrite =
  | { readonly kind: 'OK'; readonly created: boolean }
  | { readonly kind: 'VIOLATIONS'; readonly validation: CampaignValidationRecord }
  | { readonly kind: 'REFUSED'; readonly refusal: CampaignRefusal };

export interface CampaignAdminPort {
  /** Every campaign, newest start first (at most `limit`). */
  campaigns(tx: TxScope, limit: number): Promise<readonly CampaignRecord[]>;
  validate(tx: TxScope, candidate: CampaignTermsCandidate): Promise<CampaignValidationRecord>;
  /** Proves under the decision lock first; only a campaign without a violation reaches the definer. */
  propose(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly id: string;
      readonly code: string;
      readonly labelKey: CampaignLabelKey;
      readonly reasonCode: string;
      readonly terms: CampaignTermsCandidate;
    },
  ): Promise<CampaignWrite>;
  withdraw(tx: TxScope, adminId: string, id: string): Promise<CampaignWrite>;
  reject(tx: TxScope, adminId: string, challengeSha256: string, id: string): Promise<CampaignWrite>;
  approve(tx: TxScope, adminId: string, challengeSha256: string, id: string): Promise<CampaignWrite>;
  cancel(tx: TxScope, adminId: string, challengeSha256: string, id: string): Promise<CampaignWrite>;
  end(tx: TxScope, adminId: string, challengeSha256: string, id: string): Promise<CampaignWrite>;
}
