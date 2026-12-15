import { ApiError } from '@prometheus/contracts';
import type { ActionOutcome } from './action-runner.js';
import { withStepUpRefusal } from './db-refusal.js';
import type { AdminPrincipal, AdminReadTx, AdminTx, StepUpProof } from './ports.js';
import type {
  PriceCandidate,
  PriceRefusal,
  PriceSetRecord,
  PriceValidation,
  PriceWrite,
  PricingAdminPort,
} from './pricing-ports.js';
import { auditState } from '../domain/audit.js';

export const PRICE_HISTORY_MAX_ROWS = 200;

export const priceSetView = (r: PriceSetRecord) => ({
  id: r.id,
  catalog: r.catalog,
  t1_eur_cents: r.t1EurCents,
  t2_eur_cents: r.t2EurCents,
  t3_eur_cents: r.t3EurCents,
  effective_from: r.effectiveFrom,
  status: r.status,
  source: r.source,
  reason_code: r.reasonCode,
  based_on_id: r.basedOnId,
  proposed_by_admin_id: r.proposedByAdminId,
  proposed_at: r.proposedAt,
  decided_by_admin_id: r.decidedByAdminId,
  decided_at: r.decidedAt,
  active: r.active,
});

export const priceValidationView = (v: PriceValidation) => ({
  ok: v.violations.length === 0,
  violations: v.violations,
  worst_margin:
    v.worstMargin === null
      ? null
      : {
          bps: v.worstMargin.bps,
          floor_bps: v.worstMargin.floorBps,
          basket: v.worstMargin.basket,
          scenario: v.worstMargin.scenario,
        },
  delta_pct: v.deltaPct,
  approx_azn: v.approxAzn,
});

/** Every refusal answers with its stable code in `field_errors[{ path: 'refusal', message: <PRICE_REFUSAL_CODE> }]` (the sentence in `detail` is a hint only; clients switch on the code). */
const REFUSAL_STATUS: Readonly<Record<PriceRefusal, () => ApiError>> = {
  ID_CONFLICT: () => refusal(new ApiError('DUPLICATE_REQUEST'), 'ID_CONFLICT'),
  SCHEDULE_CONFLICT: () =>
    refusal(
      new ApiError(
        'STATE_CONFLICT',
        'another price list is already scheduled to take effect at that instant',
      ),
      'SCHEDULE_CONFLICT',
    ),
  STATE: () =>
    refusal(new ApiError('STATE_CONFLICT', 'the price set is not in a state that allows this'), 'STATE'),
  SELF_APPROVAL_TOO_SOON: () =>
    refusal(
      new ApiError(
        'STATE_CONFLICT',
        'a proposal you made yourself takes effect at least 24 hours after its approval',
      ),
      'SELF_APPROVAL_TOO_SOON',
    ),
  EFFECTIVE_TOO_SOON: () =>
    refusal(
      new ApiError('VALIDATION_FAILED', 'effective_from is too soon', { status: 422 }),
      'EFFECTIVE_TOO_SOON',
    ),
  MAX_STEP_25: () =>
    refusal(
      new ApiError('VALIDATION_FAILED', 'a tier moves at most 25% per edit', { status: 422 }),
      'MAX_STEP_25',
    ),
  ROLE: () => refusal(new ApiError('FORBIDDEN'), 'ROLE'),
};

function refusal(error: ApiError, code: PriceRefusal): ApiError {
  return new ApiError(error.code, error.detail, {
    ...error.extras,
    fieldErrors: [{ path: 'refusal', message: code }],
  });
}

/** A write the database refused or the domain blocked becomes the route's error; `OK` is returned to the caller. */
function expectOk(w: PriceWrite): { readonly created: boolean } {
  if (w.kind === 'OK') return { created: w.created };
  if (w.kind === 'REFUSED') throw REFUSAL_STATUS[w.refusal]();
  throw new ApiError('VALIDATION_FAILED', 'the price list breaks a rule', {
    status: 422,
    fieldErrors: w.validation.violations.map((v) => ({ path: 'violations', message: v })),
  });
}

/**
 * The M6 price lists (ADR-S-T7-23). Reads need no step-up; a proposal is Finance's or the Super Admin's own, the decision (approve / cancel) is a SUPER_ADMIN step-up whose payload the SQL
 * recomputes from the stored row. A handler never checks a role: the table's capability rows did; the database re-checks the live role set inside each definer.
 */
export class PricingAdminService {
  constructor(private readonly pricing: PricingAdminPort) {}

  async catalogs(tx: Pick<AdminReadTx, 'scope'>) {
    const sets = await this.pricing.sets(tx.scope, PRICE_HISTORY_MAX_ROWS);
    const now = Date.now();
    return {
      result: {
        current: sets.filter((s) => s.active).map(priceSetView),
        scheduled: sets
          .filter((s) => s.status === 'SCHEDULED' && Date.parse(s.effectiveFrom) > now)
          .map(priceSetView),
        proposals: sets.filter((s) => s.status === 'PROPOSED').map(priceSetView),
      },
    };
  }

  async history(tx: Pick<AdminReadTx, 'scope'>) {
    const sets = await this.pricing.sets(tx.scope, PRICE_HISTORY_MAX_ROWS);
    return { result: { entries: sets.map(priceSetView) } };
  }

  async validate(tx: Pick<AdminReadTx, 'scope'>, candidate: PriceCandidate) {
    return { result: priceValidationView(await this.pricing.validate(tx.scope, candidate)) };
  }

  async propose(
    tx: AdminTx,
    principal: AdminPrincipal,
    input: { readonly id: string; readonly reasonCode: string; readonly candidate: PriceCandidate },
  ): Promise<ActionOutcome<{ id: string; status: 'PROPOSED'; created: boolean }>> {
    const written = expectOk(await this.pricing.propose(tx.scope, { adminId: principal.adminId, ...input }));
    const c = input.candidate;
    return {
      result: { id: input.id, status: 'PROPOSED', created: written.created },
      audit: {
        action: written.created ? 'PRICE_SET_PROPOSE' : 'PRICE_SET_PROPOSE_REPLAY',
        targetType: 'PRICE_SET',
        targetId: input.id,
        after: auditState({
          t1_eur_cents: c.t1EurCents,
          t2_eur_cents: c.t2EurCents,
          t3_eur_cents: c.t3EurCents,
          effective_at: c.effectiveFrom.toISOString(),
        }),
        reason: `price list proposed (${input.reasonCode})`,
      },
    };
  }

  async withdraw(
    tx: AdminTx,
    principal: AdminPrincipal,
    id: string,
  ): Promise<ActionOutcome<{ id: string; status: 'WITHDRAWN' }>> {
    expectOk(await this.pricing.withdraw(tx.scope, principal.adminId, id));
    return {
      result: { id, status: 'WITHDRAWN' },
      audit: {
        action: 'PRICE_SET_WITHDRAW',
        targetType: 'PRICE_SET',
        targetId: id,
        reason: 'price list proposal withdrawn by its proposer',
      },
    };
  }

  async reject(
    tx: AdminTx,
    principal: AdminPrincipal,
    id: string,
  ): Promise<ActionOutcome<{ id: string; status: 'REJECTED' }>> {
    expectOk(await this.pricing.reject(tx.scope, principal.adminId, id));
    return {
      result: { id, status: 'REJECTED' },
      audit: {
        action: 'PRICE_SET_REJECT',
        targetType: 'PRICE_SET',
        targetId: id,
        reason: 'price list proposal rejected',
      },
    };
  }

  async approve(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    id: string,
  ): Promise<ActionOutcome<{ id: string; status: 'SCHEDULED' }>> {
    await withStepUpRefusal(async () =>
      expectOk(await this.pricing.approve(tx.scope, principal.adminId, proof.challengeSha256, id)),
    );
    return {
      result: { id, status: 'SCHEDULED' },
      audit: {
        action: 'PRICE_SET_APPROVE',
        targetType: 'PRICE_SET',
        targetId: id,
        reason: 'price list approved and scheduled',
      },
    };
  }

  async cancel(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    id: string,
  ): Promise<ActionOutcome<{ id: string; status: 'CANCELLED' }>> {
    await withStepUpRefusal(async () =>
      expectOk(await this.pricing.cancel(tx.scope, principal.adminId, proof.challengeSha256, id)),
    );
    return {
      result: { id, status: 'CANCELLED' },
      audit: {
        action: 'PRICE_SET_CANCEL',
        targetType: 'PRICE_SET',
        targetId: id,
        reason: 'scheduled price list cancelled',
      },
    };
  }
}
