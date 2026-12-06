/**
 * The CFO's two `WF-09` guards (ENG-T5 section 3.3, pure): the referral reward of an initial order stays earned only while
 * the order still stands at the Beta minimum (2 applications and EUR 115 of origin-catalogue list price).
 *
 *  - Guard 1 (card refunds): lineages that are being / were refunded to the CARD leave the count. A Scenario A choice of
 *    SWAP_CREDIT (`refunded_eur_cents = 0`) does NOT: the cash stayed on the platform, so the application still counts.
 *  - Guard 2 (72 h hold): lineages that are still unresolved (WF-02 not finished, or a Scenario A choice pending) must not
 *    be counted away; vesting is re-armed instead of deciding on a half-known order.
 */
export const CFO_MIN_APPLICATIONS = 2;
export const CFO_MIN_LIST_CENTS = 11_500n;
export const VEST_REARM_MS = 24 * 3_600_000;

/** One lineage HEAD of an origin order: the item that currently represents one of its applications. */
export interface LineageHead {
  readonly itemId: string;
  readonly itemStatus: string;
  readonly refundedCents: bigint;
  /** List price of the item's tier in the origin catalogue (`order_item.unit_price_eur_cents`). */
  readonly unitPriceCents: bigint;
  /** `apps.application.status` of the item's application (`null`: none yet). */
  readonly applicationStatus: string | null;
  readonly scenarioAChoicePending: boolean;
}

export const isCardRefunding = (h: LineageHead): boolean =>
  h.itemStatus === 'REFUND_PENDING' || h.refundedCents > 0n;

export const isUnresolved = (h: LineageHead): boolean =>
  h.applicationStatus === 'PAID_RESOLVING_REQ' || h.scenarioAChoicePending;

function standsAtMinimum(heads: readonly LineageHead[]): boolean {
  return (
    heads.length >= CFO_MIN_APPLICATIONS &&
    heads.reduce((a, h) => a + h.unitPriceCents, 0n) >= CFO_MIN_LIST_CENTS
  );
}

/** Guard 1: true when the retained lineages no longer reach the minimum (the unvested rewards are clawed back). */
export function guard1Violated(heads: readonly LineageHead[]): boolean {
  return !standsAtMinimum(heads.filter((h) => !isCardRefunding(h)));
}

/** Guard 2: true when counting unresolved lineages away would drop the order below the minimum (re-arm, do not vest). */
export function guard2Violated(heads: readonly LineageHead[]): boolean {
  return !standsAtMinimum(heads.filter((h) => !isCardRefunding(h) && !isUnresolved(h)));
}
