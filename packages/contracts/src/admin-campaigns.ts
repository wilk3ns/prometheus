import { z } from 'zod';
import { PriceInstant } from './admin-pricing-actions.js';

/**
 * Price campaigns (ADR-S-T7-23a, founder change 2026-12-14): one uniform whole percentage off the list in force, for a window and/or a number of seats, on INITIAL orders only.
 * A campaign replaces the bundle discount, blocks the Tier-2 code and pays no bounty (no stacking). One campaign at a time. The Founding Beta is the seeded first campaign.
 *
 * Size is flexible: the HARD range is 1..90 %. The 15..50 % guidance and the 60-day limit (without a seat cap) are WARNINGS the form shows and the approver sees; they never block.
 * What blocks is the margin floor (ENG-T4 Gate 3, proven over every cart of 2..8 applications), a missing window, an overlap, and an effective time too soon.
 *
 * This file is the CONTRACT the web-ops "Campaigns" tab (M6) and the landing card build against. `z.strictObject` everywhere; money is integer euro cents, an instant is an ISO-8601 UTC
 * instant with milliseconds (the shape the signed step-up payload and the SQL hash agree on).
 */
const Uuid = z.uuid();

export const CAMPAIGN_PCT_MIN = 1;
export const CAMPAIGN_PCT_MAX = 90;
/** Guidance only (warning): below or above is allowed. */
export const CAMPAIGN_PCT_GUIDE_MIN = 15;
export const CAMPAIGN_PCT_GUIDE_MAX = 50;
/** Guidance only (warning): a window longer than this with no seat cap. */
export const CAMPAIGN_WINDOW_GUIDE_DAYS = 60;

/** The label of a campaign is a KEY of the copy pack, never free text (the landing card renders it in the visitor's language). */
export const CAMPAIGN_LABEL_KEYS = ['campaign.founding_beta', 'campaign.sale'] as const;
export const CampaignLabelKey = z.enum(CAMPAIGN_LABEL_KEYS);
export type CampaignLabelKey = z.infer<typeof CampaignLabelKey>;
/** The labels a proposal may carry. `campaign.founding_beta` belongs to the seeded campaign alone: a proposal with it is refused `BETA_TERMS_FIXED`, whatever its terms. */
export const CAMPAIGN_PROPOSABLE_LABEL_KEYS = [
  'campaign.sale',
] as const satisfies readonly CampaignLabelKey[];

export const CAMPAIGN_STATUSES = [
  'PROPOSED',
  'SCHEDULED',
  'WITHDRAWN',
  'REJECTED',
  'CANCELLED',
  'ENDED',
] as const;
export const CampaignStatus = z.enum(CAMPAIGN_STATUSES);
export type CampaignStatus = z.infer<typeof CampaignStatus>;
/** Derived from the status and the clock: what the History / Current / Scheduled tabs group by. */
export const CAMPAIGN_PHASES = ['PENDING_APPROVAL', 'UPCOMING', 'ACTIVE', 'ENDED', 'CLOSED'] as const;
export type CampaignPhase = (typeof CAMPAIGN_PHASES)[number];

/** A campaign applies to ONE catalogue (its prices): proposals are for the Option C list; the Beta list is fixed (BETA_TERMS_FIXED). */
export const CAMPAIGN_CATALOGS = ['BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE'] as const;

export const CampaignCode = z.string().regex(/^[A-Z][A-Z0-9_]{2,31}$/);
export const CampaignReasonCode = z.enum([
  'LAUNCH',
  'SEASONAL_SALE',
  'DEADLINE_PUSH',
  'RECOVERY',
  'CORRECTION',
]);

/** `POST /pricing/campaigns/validate`: nothing is stored. */
export const CampaignValidateInput = z.strictObject({
  catalog: z.enum(CAMPAIGN_CATALOGS),
  percent: z.number().int(),
  starts_at: PriceInstant,
  ends_at: PriceInstant.nullable(),
  seat_cap: z.number().int().min(1).max(100_000).nullable(),
});
export type CampaignValidateInput = z.infer<typeof CampaignValidateInput>;

/** `POST /pricing/campaigns/proposals`: `id` is chosen by the client (the idempotency key of the proposal and the id the approver later signs). */
export const CampaignProposalInput = CampaignValidateInput.extend({
  id: Uuid,
  code: CampaignCode,
  label_key: CampaignLabelKey,
  reason_code: CampaignReasonCode,
});
export type CampaignProposalInput = z.infer<typeof CampaignProposalInput>;

/** Withdraw and reject carry no body. */
export const CampaignNoBody = z.strictObject({});

/** What is shown and signed when a proposal is approved (WYSIWYS): the terms, bound to the campaign's id. */
export const CampaignApprovePayload = z.strictObject({
  id: Uuid,
  code: CampaignCode,
  percent: z.number().int().min(CAMPAIGN_PCT_MIN).max(CAMPAIGN_PCT_MAX),
  starts_at: PriceInstant,
  ends_at: PriceInstant.nullable(),
  seat_cap: z.number().int().min(1).max(100_000).nullable(),
});
export type CampaignApprovePayload = z.infer<typeof CampaignApprovePayload>;
/** Reject (a proposal is refused, ENG-T8 ADR-S-T8-10), Cancel (a scheduled campaign never starts) and End (an active one stops now; open orders keep their price) sign the id alone. */
export const CampaignRejectPayload = z.strictObject({ id: Uuid });
export const CampaignCancelPayload = z.strictObject({ id: Uuid });
export const CampaignEndPayload = z.strictObject({ id: Uuid });

/** Blocking: the proposal cannot be stored or approved. Every one is also a stable refusal code. */
export const CAMPAIGN_VIOLATIONS = [
  'PCT_OUT_OF_RANGE',
  'MARGIN_FLOOR',
  'WINDOW_REQUIRED',
  'WINDOW_ORDER',
  'OVERLAP',
  'EFFECTIVE_TOO_SOON',
  'BETA_TERMS_FIXED',
] as const;
export type CampaignViolation = (typeof CAMPAIGN_VIOLATIONS)[number];
/** Non-blocking: shown to the proposer and to the approver. */
export const CAMPAIGN_WARNINGS = [
  'PCT_OUTSIDE_15_50',
  'WINDOW_OVER_60_DAYS_NO_SEAT_CAP',
  'WORSE_THAN_BUNDLE',
] as const;
export type CampaignWarning = (typeof CAMPAIGN_WARNINGS)[number];

/** The refusals of a decision (propose, withdraw, reject, approve, cancel, end): `field_errors: [{ path: 'refusal', message: <code> }]` (the pricing convention, C-14). */
export const CAMPAIGN_REFUSALS = [
  'ID_CONFLICT',
  'STATE',
  'ROLE',
  'SELF_APPROVAL_TOO_SOON',
  'EFFECTIVE_TOO_SOON',
  'OVERLAP',
  'MARGIN_FLOOR',
  'BETA_TERMS_FIXED',
  'NOT_FOUND',
] as const;
export type CampaignRefusal = (typeof CAMPAIGN_REFUSALS)[number];

export const CampaignWorstMargin = z.strictObject({
  bps: z.number().int(),
  floor_bps: z.number().int(),
  basket: z.array(z.enum(['T1', 'T2', 'T3'])),
  scenario: z.string(),
});
export const CampaignValidation = z.strictObject({
  violations: z.array(z.enum(CAMPAIGN_VIOLATIONS)),
  warnings: z.array(z.enum(CAMPAIGN_WARNINGS)),
  /** `null` when the proof was not run (a violation made it pointless). */
  worst_margin: CampaignWorstMargin.nullable(),
});
export type CampaignValidation = z.infer<typeof CampaignValidation>;

/** One campaign of `GET /pricing/campaigns`. `seats_taken` is PRIVATE (the back-office only; the public read has none). */
export const AdminCampaign = z.strictObject({
  id: Uuid,
  code: CampaignCode,
  label_key: CampaignLabelKey,
  catalog: z.enum(CAMPAIGN_CATALOGS),
  percent: z.number().int(),
  starts_at: PriceInstant,
  ends_at: PriceInstant.nullable(),
  seat_cap: z.number().int().nullable(),
  seats_taken: z.number().int().min(0),
  status: CampaignStatus,
  phase: z.enum(CAMPAIGN_PHASES),
  source: z.enum(['SEED', 'BACKOFFICE']),
  reason_code: z.string(),
  proposed_by_admin_id: Uuid.nullable(),
  proposed_at: z.iso.datetime(),
  decided_by_admin_id: Uuid.nullable(),
  decided_at: z.iso.datetime().nullable(),
  /** When and by whom a scheduled campaign was closed by hand (ended or cancelled); null for one that never was. A close is not a decision: `decided_at` stays as it was. */
  closed_at: z.iso.datetime().nullable(),
  closed_by_admin_id: Uuid.nullable(),
  /** The warnings of the stored terms (so an approver sees them again). */
  warnings: z.array(z.enum(CAMPAIGN_WARNINGS)),
});
export type AdminCampaign = z.infer<typeof AdminCampaign>;
export const AdminCampaignsResponse = z.strictObject({ campaigns: z.array(AdminCampaign) });
export type AdminCampaignsResponse = z.infer<typeof AdminCampaignsResponse>;

/** The campaign a visitor or a student may see: no id, no seat numbers, no catalogue; whether places are limited is one flag. NEVER a "was" price (legal has not ruled). */
export const PublicCampaign = z.strictObject({
  code: CampaignCode,
  label_key: CampaignLabelKey,
  percent: z.number().int().min(CAMPAIGN_PCT_MIN).max(CAMPAIGN_PCT_MAX),
  ends_at: PriceInstant.nullable(),
  seat_limited: z.boolean(),
});
export type PublicCampaign = z.infer<typeof PublicCampaign>;
/** `GET /api/v1/public/campaign` (the landing card): cacheable for `min(60, seconds to the next start / end)`; no personal data, no seat count. */
export const PublicCampaignResponse = z.strictObject({ campaign: PublicCampaign.nullable() });
export type PublicCampaignResponse = z.infer<typeof PublicCampaignResponse>;
