import { apiPath, ApiProblemError, failureView } from '@prometheus/api-client';
import type {
  AdminCampaign,
  AdminCampaignsResponse,
  CampaignLabelKey,
  CampaignProposalInput,
  CampaignRefusal,
  CampaignValidateInput,
  CampaignValidation,
  CampaignViolation,
  CampaignWarning,
} from '@prometheus/contracts';
import { queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';
import { isMarginBreach, MARGIN_FLOOR_MESSAGE, type OpsMessage } from '../../ui/problem';

/**
 * The price campaigns as the ops-api serves them (ENG-T8 ADR-S-T8-10; `packages/contracts` admin-campaigns.ts, type-only here: no zod in the
 * bundle). `seats_taken` and `seat_cap` are private to the back-office. Every figure is the server's; the lists below are mirrors of the
 * contract's, pinned to it by `test/t8-p12-campaigns.test.tsx`.
 */
export type { AdminCampaign, CampaignLabelKey, CampaignValidateInput, CampaignValidation };
export type CampaignReasonCode = CampaignProposalInput['reason_code'];
export type CampaignPhase = AdminCampaign['phase'];

export const CAMPAIGN_REASONS = [
  'LAUNCH',
  'SEASONAL_SALE',
  'DEADLINE_PUSH',
  'RECOVERY',
  'CORRECTION',
] as const;
/** What a proposal may be labelled: never the Founding Beta, whose terms and row are fixed (`CAMPAIGN_PROPOSABLE_LABEL_KEYS`). */
export const CAMPAIGN_LABELS = ['campaign.sale'] as const;
export const CAMPAIGN_CODE_SHAPE = /^[A-Z][A-Z0-9_]{2,31}$/;
export const SEAT_CAP_MAX = 100_000;
/** The catalogue a proposal is for: the Beta list is frozen (BETA_TERMS_FIXED). */
export const CAMPAIGN_CATALOG = 'OPTION_C_VAT_INCLUSIVE';

/** What each blocking rule means, in the back-office's words. */
export const CAMPAIGN_VIOLATION_TEXT: Readonly<Record<CampaignViolation, string>> = {
  PCT_OUT_OF_RANGE: 'The discount is a whole percentage from 1 to 90.',
  MARGIN_FLOOR: MARGIN_FLOOR_MESSAGE.body,
  WINDOW_REQUIRED: 'A campaign needs an end, a seat cap, or both.',
  WINDOW_ORDER: 'The end must be after the start.',
  OVERLAP: 'Another campaign already occupies part of this period: only one runs at a time.',
  EFFECTIVE_TOO_SOON: 'The start must be in the future.',
  BETA_TERMS_FIXED:
    'The Founding Beta terms are fixed (30%, 50 seats): a new campaign is a sale on the Option C list and never carries the Founding Beta label.',
};

/** Advice, shown to the proposer and again to the approver; it never blocks. */
export const CAMPAIGN_WARNING_TEXT: Readonly<Record<CampaignWarning, string>> = {
  PCT_OUTSIDE_15_50: 'The discount is outside the usual 15% to 50%.',
  WINDOW_OVER_60_DAYS_NO_SEAT_CAP: 'It runs longer than 60 days with no seat cap.',
  WORSE_THAN_BUNDLE:
    'Below 15% some carts pay more than with the ordinary bundle discount, which a campaign replaces.',
};

/** The refusals of propose / withdraw / reject / approve / cancel / end (`campaign-services.ts` REFUSAL_STATUS). */
export const BY_CAMPAIGN_CODE: Readonly<Record<CampaignRefusal, OpsMessage>> = {
  ID_CONFLICT: {
    title: 'Code or id already used',
    body: 'Another campaign already has this code or this id. Reload the campaigns, or choose another code.',
  },
  STATE: {
    title: 'Campaign changed state',
    body: 'The campaign is no longer in a state that allows this action (it was decided, withdrawn, has started or has ended). The list has been reloaded.',
  },
  ROLE: {
    title: 'Not part of your role',
    body: 'The database refused this campaign action for your role, or the proposal is not yours to withdraw.',
  },
  SELF_APPROVAL_TOO_SOON: {
    title: 'Own proposal: 24-hour rule',
    body: 'A SUPER_ADMIN may approve their own proposal only when it starts at least 24 hours after the approval.',
  },
  EFFECTIVE_TOO_SOON: {
    title: 'Too close to the start',
    body: 'A campaign is approved at least 5 minutes before it starts (24 hours for your own proposal), and can be cancelled until 60 seconds before.',
  },
  OVERLAP: { title: 'Another campaign in this period', body: CAMPAIGN_VIOLATION_TEXT.OVERLAP },
  MARGIN_FLOOR: MARGIN_FLOOR_MESSAGE,
  BETA_TERMS_FIXED: {
    title: 'Founding Beta terms are fixed',
    body: 'The Founding Beta (30%, 50 seats) cannot be changed, cancelled, replaced or proposed again; it can only be ended. Reject this proposal, or propose a sale.',
  },
  NOT_FOUND: { title: 'No such campaign', body: 'No campaign has this id. The list has been reloaded.' },
};

/** The words for a campaign route's refusal; `null` leaves it to the back-office's general table. */
export function campaignMessage(error: unknown): OpsMessage | null {
  if (!(error instanceof ApiProblemError)) return null;
  const fields = failureView(error).field_errors ?? [];
  const refusal = fields.find((f) => f.path === 'refusal')?.message;
  if (refusal !== undefined && Object.hasOwn(BY_CAMPAIGN_CODE, refusal))
    return BY_CAMPAIGN_CODE[refusal as CampaignRefusal];
  const broken = fields
    .filter((f) => f.path === 'violations' && Object.hasOwn(CAMPAIGN_VIOLATION_TEXT, f.message))
    .map((f) => f.message as CampaignViolation);
  if (broken.length > 1 || (broken.length === 1 && broken[0] !== 'MARGIN_FLOOR'))
    return {
      title: broken.includes('MARGIN_FLOOR') ? MARGIN_FLOOR_MESSAGE.title : 'The campaign breaks a rule',
      body: broken.map((v) => CAMPAIGN_VIOLATION_TEXT[v]).join(' '),
    };
  if (isMarginBreach(error)) return MARGIN_FLOOR_MESSAGE;
  // a malformed id is a 404 without a refusal entry
  return error.problem.status === 404 ? BY_CAMPAIGN_CODE.NOT_FOUND : null;
}

/** When a campaign stops or stopped, and in which words: the instant it was closed once it is, else the planned end. */
export function campaignEnd(c: Pick<AdminCampaign, 'status' | 'phase' | 'ends_at' | 'closed_at'>): {
  readonly label: string;
  readonly at: string | null;
} {
  // a campaign past its end keeps the status SCHEDULED (phase ENDED) and has no closing act
  if (c.closed_at === null || c.phase === 'ACTIVE' || c.phase === 'UPCOMING')
    return { label: c.phase === 'ENDED' ? 'ended' : 'planned end', at: c.ends_at };
  return { label: c.status === 'ENDED' ? 'ended' : c.status.toLowerCase(), at: c.closed_at };
}

export const CAMPAIGNS_KEY = ['m6', 'campaigns'] as const;

export const campaignsQuery = queryOptions({
  queryKey: [...CAMPAIGNS_KEY, 'list'] as const,
  queryFn: ({ signal }) =>
    api.get<AdminCampaignsResponse>(apiPath`/api/v1/admin/pricing/campaigns`, { signal }),
});

export const validateCampaignQuery = (terms: CampaignValidateInput | null) =>
  queryOptions({
    queryKey: [...CAMPAIGNS_KEY, 'validate', terms] as const,
    queryFn: ({ signal }) =>
      api.post<CampaignValidation>(apiPath`/api/v1/admin/pricing/campaigns/validate`, terms, { signal }),
    enabled: terms !== null,
    staleTime: 30_000,
  });
