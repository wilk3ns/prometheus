import {
  CAMPAIGN_PCT_GUIDE_MAX,
  CAMPAIGN_PCT_GUIDE_MIN,
  CAMPAIGN_PROPOSABLE_LABEL_KEYS,
  CAMPAIGN_WINDOW_GUIDE_DAYS,
  type CampaignLabelKey,
  type CampaignViolation,
  type CampaignWarning,
  type PricingCatalog,
} from '@prometheus/contracts';
import { isValidCampaignPct, proofCampaignTerms } from './campaign.js';
import type { MarginAssumptions } from './margin.js';
import { proveWorstMargin, type WorstMargin } from './price-policy.js';
import type { PriceTable } from './pricing.js';

/**
 * ENG-T8 ADR-S-T8-10: what a campaign must satisfy before it may be proposed and before it may be approved, and what a price list must satisfy while campaigns wait on it. Pure: no I/O, no clock.
 * The database repeats the structural rules (CHECKs, the exclusion constraint, the definers' lead times and step-up); this module adds the margin proof and the copy gate SQL cannot state.
 */

/** The copy a `campaign.sale` landing card and quote render from (marketing/04 wording, imported verbatim as COPY-U1 keys): a sale is never scheduled without all three. */
export const SALE_COPY_KEYS = ['campaign.sale', 'campaign.sale.headline', 'campaign.sale.body'] as const;

/** A campaign replaces the bundle discount, so below the largest bundle some multi-application cart pays MORE than without it (pricing.ts tier1: 15 % at five or more lines). */
const LARGEST_BUNDLE_PCT = 15;

const DAY_MS = 86_400_000;

const isProposableLabel = (key: CampaignLabelKey): boolean =>
  CAMPAIGN_PROPOSABLE_LABEL_KEYS.some((k) => k === key);

export interface CampaignCandidate {
  readonly catalog: PricingCatalog;
  readonly percent: number;
  readonly startsAt: Date;
  readonly endsAt: Date | null;
  readonly seatCap: number | null;
  /** Absent in the form's validation call (the label is chosen with the proposal). */
  readonly labelKey?: CampaignLabelKey;
}

/** A campaign that already occupies a period: SCHEDULED or ENDED rows (the ones `ex_pc_one_at_a_time` counts). */
export interface OccupiedPeriod {
  readonly startsAt: Date;
  readonly endsAt: Date | null;
  readonly endedAt: Date | null;
}

/** A SCHEDULED price list of the campaign's catalogue. */
export interface ScheduledPriceList {
  readonly prices: PriceTable;
  readonly effectiveFrom: Date;
}

export interface CampaignPolicyContext {
  /** The OPTION_C list in force now. */
  readonly activePrices: PriceTable;
  /** Every SCHEDULED OPTION_C list (past and future). */
  readonly scheduledPrices: readonly ScheduledPriceList[];
  /** The periods other SCHEDULED / ENDED campaigns occupy (never the candidate itself). */
  readonly others: readonly OccupiedPeriod[];
  readonly now: Date;
  /** True when the copy key exists in az, ru and en. */
  readonly copyKeys: (key: string) => boolean;
  /** The cost model of the proof; absent: the stated ENG-T4 assumption. */
  readonly margin?: MarginAssumptions;
}

export interface CampaignPolicyResult {
  readonly violations: readonly CampaignViolation[];
  readonly warnings: readonly CampaignWarning[];
  /** `null` when the proof was not run (a violation made it pointless). */
  readonly worstMargin: WorstMargin | null;
  /** False for a `campaign.sale` label whose copy is not all present: a proposal or approval is then refused. */
  readonly copyReady: boolean;
}

/** The instant a period stops: the earlier of the planned and the manual end; null: it runs open-ended (mirrors `commerce.campaign_period`). */
export function periodEnd(p: { readonly endsAt: Date | null; readonly endedAt?: Date | null }): Date | null {
  const ends = [p.endsAt, p.endedAt ?? null].filter((d): d is Date => d !== null);
  return ends.length === 0 ? null : new Date(Math.min(...ends.map((d) => d.getTime())));
}

const before = (instant: Date, end: Date | null): boolean =>
  end === null || instant.getTime() < end.getTime();

/**
 * True when a price list taking effect at `effectiveFrom` can serve any instant of a campaign ending at `end`. Deliberately not "is in force at some instant": a later list can be cancelled, which
 * puts an earlier one back in force, so every list that takes effect before the campaign ends is proven.
 */
export const canServe = (effectiveFrom: Date, end: Date | null): boolean => before(effectiveFrom, end);

export function campaignWarnings(c: {
  readonly percent: number;
  readonly startsAt: Date;
  readonly endsAt: Date | null;
  readonly seatCap: number | null;
}): CampaignWarning[] {
  const out: CampaignWarning[] = [];
  if (c.percent < CAMPAIGN_PCT_GUIDE_MIN || c.percent > CAMPAIGN_PCT_GUIDE_MAX) out.push('PCT_OUTSIDE_15_50');
  if (
    c.seatCap === null &&
    c.endsAt !== null &&
    c.endsAt.getTime() - c.startsAt.getTime() > CAMPAIGN_WINDOW_GUIDE_DAYS * DAY_MS
  )
    out.push('WINDOW_OVER_60_DAYS_NO_SEAT_CAP');
  if (c.percent < LARGEST_BUNDLE_PCT) out.push('WORSE_THAN_BUNDLE');
  return out;
}

/**
 * ENG-T4 Gate 3 under a campaign: every INITIAL cart of 2..8 lines (a campaign never applies to an add-on and blocks the code), in the three tax scenarios, over each of `lists`. The worst
 * headroom wins.
 */
export function campaignWorstMargin(
  percent: number,
  lists: readonly PriceTable[],
  margin?: MarginAssumptions,
): WorstMargin | null {
  let worst: WorstMargin | null = null;
  for (const prices of lists) {
    const m = proveWorstMargin(prices, {
      minLines: 2,
      maxLines: 8,
      orders: [{ isAddOn: false, withCode: false }],
      campaign: proofCampaignTerms(percent),
      ...(margin === undefined ? {} : { margin }),
    });
    if (m !== null && (worst === null || m.bps - m.floorBps < worst.bps - worst.floorBps)) worst = m;
  }
  return worst;
}

export const belowFloor = (m: WorstMargin | null): boolean => m !== null && m.bps < m.floorBps;

export function validateCampaign(c: CampaignCandidate, ctx: CampaignPolicyContext): CampaignPolicyResult {
  const violations = new Set<CampaignViolation>();
  // the Beta list and the Beta label belong to the seeded campaign (founder directive): the approver's step-up signs the terms, not the label a student reads
  const fixedBeta =
    c.catalog !== 'OPTION_C_VAT_INCLUSIVE' || (c.labelKey !== undefined && !isProposableLabel(c.labelKey));
  const pctOk = isValidCampaignPct(c.percent);
  if (fixedBeta) violations.add('BETA_TERMS_FIXED');
  if (!pctOk) violations.add('PCT_OUT_OF_RANGE');
  if (c.endsAt === null && c.seatCap === null) violations.add('WINDOW_REQUIRED');
  if (c.endsAt !== null && c.endsAt.getTime() <= c.startsAt.getTime()) violations.add('WINDOW_ORDER');
  if (c.startsAt.getTime() <= ctx.now.getTime()) violations.add('EFFECTIVE_TOO_SOON');
  if (ctx.others.some((o) => before(c.startsAt, periodEnd(o)) && before(o.startsAt, c.endsAt)))
    violations.add('OVERLAP');
  let margin: WorstMargin | null = null;
  if (!fixedBeta && pctOk) {
    const lists = ctx.scheduledPrices
      .filter((l) => l.effectiveFrom.getTime() > ctx.now.getTime() && canServe(l.effectiveFrom, c.endsAt))
      .map((l) => l.prices);
    margin = campaignWorstMargin(c.percent, [ctx.activePrices, ...lists], ctx.margin);
    if (belowFloor(margin)) violations.add('MARGIN_FLOOR');
  }
  return {
    violations: [...violations],
    warnings: campaignWarnings(c),
    worstMargin: margin,
    copyReady: c.labelKey !== 'campaign.sale' || SALE_COPY_KEYS.every((k) => ctx.copyKeys(k)),
  };
}
