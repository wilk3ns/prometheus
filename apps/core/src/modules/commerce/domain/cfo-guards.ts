import { payoutTierOf } from '@prometheus/contracts';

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
/** A guard-2 hold that outlives 14 days pages ops once (P1); at 30 days the poll becomes event-driven with a weekly backstop. */
export const VEST_STALL_P1_MS = 14 * 86_400_000;
export const VEST_STALL_EVENT_MS = 30 * 86_400_000;
export const VEST_BACKSTOP_MS = 7 * 86_400_000;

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

export type VestStallRaise = 'REWARD_VEST_STALLED_OPS_14D' | 'REWARD_VEST_STALLED_30D';

/** What the vest does next while guard 2 holds it: when to look again, whether to page now, and how it waits. */
export interface VestStall {
  readonly nextRunInMs: number;
  readonly raise: VestStallRaise | null;
  /** `POLL`: look again every 24 h. `EVENT`: wait for a head-resolution event, with a 7-day backstop poll. */
  readonly mode: 'POLL' | 'EVENT';
}

/**
 * The bounded alerting of the unbounded guard-2 hold (architect ruling 4). ELAPSED TIME NEVER VESTS OR CLAWS BACK: the money decision stays
 * with WF-02 / Ops; time only decides who is told and how often the hold is re-read. `alerted` says which pages already went out, so each is
 * raised once; a 30-day hold that never paged at 14 days raises only the 30-day page.
 */
export function vestStallStep(
  stalledSinceMs: number,
  nowMs: number,
  alerted: { readonly d14: boolean; readonly d30: boolean },
): VestStall {
  const elapsed = nowMs - stalledSinceMs;
  const eventMode = elapsed >= VEST_STALL_EVENT_MS;
  let raise: VestStallRaise | null = null;
  if (eventMode) {
    if (!alerted.d30) raise = 'REWARD_VEST_STALLED_30D';
  } else if (elapsed >= VEST_STALL_P1_MS && !alerted.d14) raise = 'REWARD_VEST_STALLED_OPS_14D';
  return {
    nextRunInMs: eventMode ? VEST_BACKSTOP_MS : VEST_REARM_MS,
    raise,
    mode: eventMode ? 'EVENT' : 'POLL',
  };
}

/** Unresolved: WF-02 not finished, parked for Ops review (`OPS_REVIEW_REQ`, M-4), or a Scenario A choice still pending. */
export const isUnresolved = (h: LineageHead): boolean =>
  h.applicationStatus === 'PAID_RESOLVING_REQ' ||
  h.applicationStatus === 'OPS_REVIEW_REQ' ||
  h.scenarioAChoicePending;

/**
 * Guard 1's price basis (TECH_CONSULT-10 Q2, finance to confirm): the head tier's list price in the ORIGIN catalogue
 * (`order_item.unit_price_eur_cents`, which every swap kind rewrites from the origin catalogue). A downgraded head
 * therefore counts at its LOWER tier price: two applications at exactly EUR 115 fall below the minimum once one drops a tier.
 */
export const listBasis = (h: LineageHead): bigint => h.unitPriceCents;

/**
 * What a reward needs from the order to stay earned (finance U-6, 2026-12-13): `GUARD_1` is the Beta minimum above (2 applications, EUR 115); `SINGLE_ITEM` is the
 * rule of a partner payout of at most EUR 15 (`payoutTierOf`), which stays earned while at least ONE lineage is not refunded to the card.
 */
export type GuardBasis = 'GUARD_1' | 'SINGLE_ITEM';

export const guardBasisOfPayout = (payoutCents: number): GuardBasis =>
  payoutTierOf(payoutCents) === 'SINGLE_ITEM' ? 'SINGLE_ITEM' : 'GUARD_1';

function standsAtMinimum(heads: readonly LineageHead[], basis: GuardBasis): boolean {
  if (basis === 'SINGLE_ITEM') return heads.length >= 1;
  return (
    heads.length >= CFO_MIN_APPLICATIONS && heads.reduce((a, h) => a + listBasis(h), 0n) >= CFO_MIN_LIST_CENTS
  );
}

/** Guard 1: true when the retained lineages no longer reach the minimum (the unvested rewards are clawed back). */
export function guard1Violated(heads: readonly LineageHead[], basis: GuardBasis = 'GUARD_1'): boolean {
  return !standsAtMinimum(
    heads.filter((h) => !isCardRefunding(h)),
    basis,
  );
}

/** Guard 2: true when counting unresolved lineages away would drop the order below the minimum (re-arm, do not vest). */
export function guard2Violated(heads: readonly LineageHead[], basis: GuardBasis = 'GUARD_1'): boolean {
  return !standsAtMinimum(
    heads.filter((h) => !isCardRefunding(h) && !isUnresolved(h)),
    basis,
  );
}
