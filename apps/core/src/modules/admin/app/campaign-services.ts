import { ApiError, type CampaignRefusal } from '@prometheus/contracts';
import type { ActionOutcome } from './action-runner.js';
import type {
  CampaignAdminPort,
  CampaignRecord,
  CampaignTermsCandidate,
  CampaignValidationRecord,
  CampaignWrite,
} from './campaign-ports.js';
import { withStepUpRefusal } from './db-refusal.js';
import type { AdminPrincipal, AdminReadTx, AdminTx, StepUpProof } from './ports.js';
import { auditState } from '../domain/audit.js';

export const CAMPAIGN_LIST_MAX_ROWS = 200;

export const campaignView = (r: CampaignRecord) => ({
  id: r.id,
  code: r.code,
  label_key: r.labelKey,
  catalog: r.catalog,
  percent: r.percent,
  starts_at: r.startsAt,
  ends_at: r.endsAt,
  seat_cap: r.seatCap,
  seats_taken: r.seatsTaken,
  status: r.status,
  phase: r.phase,
  source: r.source,
  reason_code: r.reasonCode,
  proposed_by_admin_id: r.proposedByAdminId,
  proposed_at: r.proposedAt,
  decided_by_admin_id: r.decidedByAdminId,
  decided_at: r.decidedAt,
  closed_at: r.closedAt,
  closed_by_admin_id: r.closedByAdminId,
  warnings: r.warnings,
});

export const campaignValidationView = (v: CampaignValidationRecord) => ({
  violations: v.violations,
  warnings: v.warnings,
  worst_margin:
    v.worstMargin === null
      ? null
      : {
          bps: v.worstMargin.bps,
          floor_bps: v.worstMargin.floorBps,
          basket: v.worstMargin.basket,
          scenario: v.worstMargin.scenario,
        },
});

const conflict = (detail: string) => new ApiError('STATE_CONFLICT', detail);
/** Every refusal answers with its stable code in `field_errors[{ path: 'refusal', message: <CAMPAIGN_REFUSAL> }]` (C-14, the pricing convention); clients switch on the code. */
const REFUSAL_STATUS: Readonly<Record<CampaignRefusal, () => ApiError>> = {
  ID_CONFLICT: () => new ApiError('DUPLICATE_REQUEST', 'the campaign id or code is already used'),
  STATE: () => conflict('the campaign is not in a state that allows this'),
  ROLE: () => new ApiError('FORBIDDEN'),
  SELF_APPROVAL_TOO_SOON: () =>
    conflict('a campaign you proposed yourself starts at least 24 hours after its approval'),
  EFFECTIVE_TOO_SOON: () => new ApiError('VALIDATION_FAILED', 'starts_at is too soon', { status: 422 }),
  OVERLAP: () => conflict('another campaign already occupies part of this period'),
  MARGIN_FLOOR: () => new ApiError('MARGIN_FLOOR_BREACH', 'the campaign would sell below the margin floor'),
  BETA_TERMS_FIXED: () => conflict('the Founding Beta terms are fixed; it can only be ended'),
  NOT_FOUND: () => new ApiError('NOT_FOUND'),
};

function refusal(code: CampaignRefusal): ApiError {
  const e = REFUSAL_STATUS[code]();
  return new ApiError(e.code, e.detail, { ...e.extras, fieldErrors: [{ path: 'refusal', message: code }] });
}

/** A write the database refused or the domain blocked becomes the route's error; `OK` is returned to the caller. */
function expectOk(w: CampaignWrite): { readonly created: boolean } {
  if (w.kind === 'OK') return { created: w.created };
  if (w.kind === 'REFUSED') throw refusal(w.refusal);
  const margin = w.validation.violations.includes('MARGIN_FLOOR');
  throw new ApiError(margin ? 'MARGIN_FLOOR_BREACH' : 'VALIDATION_FAILED', 'the campaign breaks a rule', {
    status: 422,
    fieldErrors: w.validation.violations.map((v) => ({ path: 'violations', message: v })),
  });
}

/**
 * The back-office price campaigns (ENG-T8 ADR-S-T8-10). Reads and the proof need no step-up; a proposal and its withdrawal are Finance's or the Super Admin's; reject, approve, cancel and end are
 * a SUPER_ADMIN step-up whose payload the SQL recomputes from the stored row. A handler never checks a role: the table's capability rows did; each definer re-checks the live role set.
 */
export class CampaignAdminService {
  constructor(private readonly campaigns: CampaignAdminPort) {}

  async list(tx: Pick<AdminReadTx, 'scope'>) {
    const rows = await this.campaigns.campaigns(tx.scope, CAMPAIGN_LIST_MAX_ROWS);
    return { result: { campaigns: rows.map(campaignView) } };
  }

  async validate(tx: Pick<AdminReadTx, 'scope'>, candidate: CampaignTermsCandidate) {
    return { result: campaignValidationView(await this.campaigns.validate(tx.scope, candidate)) };
  }

  async propose(
    tx: AdminTx,
    principal: AdminPrincipal,
    input: Omit<Parameters<CampaignAdminPort['propose']>[1], 'adminId'>,
  ): Promise<ActionOutcome<{ id: string; status: 'PROPOSED'; created: boolean }>> {
    const written = expectOk(
      await this.campaigns.propose(tx.scope, { adminId: principal.adminId, ...input }),
    );
    const t = input.terms;
    return {
      result: { id: input.id, status: 'PROPOSED', created: written.created },
      audit: {
        action: written.created ? 'CAMPAIGN_PROPOSE' : 'CAMPAIGN_PROPOSE_REPLAY',
        targetType: 'PRICE_CAMPAIGN',
        targetId: input.id,
        // the audit state is an allow-list by key suffix: the campaign's code is its target row, not state
        after: auditState({
          campaign_pct: t.percent,
          starts_at: t.startsAt.toISOString(),
          ends_at: t.endsAt === null ? null : t.endsAt.toISOString(),
          seat_cap_count: t.seatCap,
        }),
        reason: `price campaign proposed (${input.reasonCode})`,
      },
    };
  }

  async withdraw(
    tx: AdminTx,
    principal: AdminPrincipal,
    id: string,
  ): Promise<ActionOutcome<{ id: string; status: 'WITHDRAWN' }>> {
    expectOk(await this.campaigns.withdraw(tx.scope, principal.adminId, id));
    return this.decided(id, 'WITHDRAWN', 'CAMPAIGN_WITHDRAW', 'price campaign withdrawn by its proposer');
  }

  async reject(tx: AdminTx, principal: AdminPrincipal, proof: StepUpProof, id: string) {
    await withStepUpRefusal(async () =>
      expectOk(await this.campaigns.reject(tx.scope, principal.adminId, proof.challengeSha256, id)),
    );
    return this.decided(id, 'REJECTED' as const, 'CAMPAIGN_REJECT', 'price campaign proposal rejected');
  }

  async approve(tx: AdminTx, principal: AdminPrincipal, proof: StepUpProof, id: string) {
    await withStepUpRefusal(async () =>
      expectOk(await this.campaigns.approve(tx.scope, principal.adminId, proof.challengeSha256, id)),
    );
    return this.decided(
      id,
      'SCHEDULED' as const,
      'CAMPAIGN_APPROVE',
      'price campaign approved and scheduled',
    );
  }

  async cancel(tx: AdminTx, principal: AdminPrincipal, proof: StepUpProof, id: string) {
    await withStepUpRefusal(async () =>
      expectOk(await this.campaigns.cancel(tx.scope, principal.adminId, proof.challengeSha256, id)),
    );
    return this.decided(id, 'CANCELLED' as const, 'CAMPAIGN_CANCEL', 'scheduled price campaign cancelled');
  }

  async end(tx: AdminTx, principal: AdminPrincipal, proof: StepUpProof, id: string) {
    await withStepUpRefusal(async () =>
      expectOk(await this.campaigns.end(tx.scope, principal.adminId, proof.challengeSha256, id)),
    );
    return this.decided(id, 'ENDED' as const, 'CAMPAIGN_END', 'running price campaign ended');
  }

  private decided<S extends string>(
    id: string,
    status: S,
    action: string,
    reason: string,
  ): ActionOutcome<{ id: string; status: S }> {
    return { result: { id, status }, audit: { action, targetType: 'PRICE_CAMPAIGN', targetId: id, reason } };
  }
}
