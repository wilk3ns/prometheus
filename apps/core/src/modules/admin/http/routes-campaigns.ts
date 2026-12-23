import {
  ApiError,
  CampaignNoBody,
  CampaignProposalInput,
  CampaignValidateInput,
} from '@prometheus/contracts';
import type { CampaignTermsCandidate } from '../app/campaign-ports.js';
import type { CampaignAdminService } from '../app/campaign-services.js';
import type { StepUpProof } from '../app/ports.js';
import type { ActionCtx } from './admin-route-table.js';
import { stepUpHandler, type AdminHandlerPart } from './handler-kit.js';

export interface CampaignHandlerDeps {
  readonly campaigns: CampaignAdminService;
}

type CampaignId =
  | 'CAMPAIGNS_LIST'
  | 'CAMPAIGN_VALIDATE'
  | 'CAMPAIGN_PROPOSE'
  | 'CAMPAIGN_WITHDRAW'
  | 'CAMPAIGN_REJECT'
  | 'CAMPAIGN_APPROVE'
  | 'CAMPAIGN_CANCEL'
  | 'CAMPAIGN_END';

const proofOf = (ctx: ActionCtx): StepUpProof => {
  if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
  return ctx.stepUp;
};
const targetOf = (ctx: ActionCtx): string => {
  const id = ctx.pathParams['id'] ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError('NOT_FOUND');
  return id;
};

const terms = (v: CampaignValidateInput): CampaignTermsCandidate => ({
  catalog: v.catalog,
  percent: v.percent,
  startsAt: new Date(v.starts_at),
  endsAt: v.ends_at === null ? null : new Date(v.ends_at),
  seatCap: v.seat_cap,
});

/** The back-office price campaigns (ENG-T8 ADR-S-T8-10). The handlers never check a role: the table's capability rows did. */
export function campaignHandlers(d: CampaignHandlerDeps): AdminHandlerPart<CampaignId> {
  return {
    CAMPAIGNS_LIST: { kind: 'READ', query: (tx) => d.campaigns.list(tx) },
    CAMPAIGN_VALIDATE: {
      kind: 'READ',
      input: CampaignValidateInput,
      query: (tx, ctx) => d.campaigns.validate(tx, terms(ctx.body as CampaignValidateInput)),
    },
    CAMPAIGN_PROPOSE: {
      kind: 'MUTATION',
      input: CampaignProposalInput,
      successStatus: (result) => ((result as { created: boolean }).created ? 201 : 200),
      work: (tx, input, ctx) => {
        const p = input as CampaignProposalInput;
        return d.campaigns.propose(tx, ctx.principal, {
          id: p.id,
          code: p.code,
          labelKey: p.label_key,
          reasonCode: p.reason_code,
          terms: terms(p),
        });
      },
    },
    CAMPAIGN_WITHDRAW: {
      kind: 'MUTATION',
      input: CampaignNoBody,
      work: (tx, _input, ctx) => d.campaigns.withdraw(tx, ctx.principal, targetOf(ctx)),
    },
    CAMPAIGN_REJECT: stepUpHandler('CAMPAIGN_REJECT', (tx, _input, ctx) =>
      d.campaigns.reject(tx, ctx.principal, proofOf(ctx), targetOf(ctx)),
    ),
    CAMPAIGN_APPROVE: stepUpHandler('CAMPAIGN_APPROVE', (tx, _input, ctx) =>
      d.campaigns.approve(tx, ctx.principal, proofOf(ctx), targetOf(ctx)),
    ),
    CAMPAIGN_CANCEL: stepUpHandler('CAMPAIGN_CANCEL', (tx, _input, ctx) =>
      d.campaigns.cancel(tx, ctx.principal, proofOf(ctx), targetOf(ctx)),
    ),
    CAMPAIGN_END: stepUpHandler('CAMPAIGN_END', (tx, _input, ctx) =>
      d.campaigns.end(tx, ctx.principal, proofOf(ctx), targetOf(ctx)),
    ),
  };
}
