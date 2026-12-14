import {
  ApiError,
  PriceSetNoBody,
  PriceSetProposalInput,
  PriceSetValidateInput,
} from '@prometheus/contracts';
import type { PricingAdminService } from '../app/pricing-services.js';
import type { StepUpProof } from '../app/ports.js';
import type { ActionCtx } from './admin-route-table.js';
import { stepUpHandler, type AdminHandlerPart } from './handler-kit.js';

export interface PricingHandlerDeps {
  readonly pricing: PricingAdminService;
}

type PricingId =
  | 'PRICING_CATALOGS'
  | 'PRICING_HISTORY'
  | 'PRICING_VALIDATE'
  | 'PRICE_SET_PROPOSE'
  | 'PRICE_SET_WITHDRAW'
  | 'PRICE_SET_REJECT'
  | 'PRICE_SET_APPROVE'
  | 'PRICE_SET_CANCEL';

const proofOf = (ctx: ActionCtx): StepUpProof => {
  if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
  return ctx.stepUp;
};
const targetOf = (ctx: ActionCtx): string => {
  const id = ctx.pathParams['id'] ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError('NOT_FOUND');
  return id;
};

/** M6 "Commercial Controls" price lists (ADR-S-T7-23). The handlers never check a role: the table's capability rows did. */
export function pricingHandlers(d: PricingHandlerDeps): AdminHandlerPart<PricingId> {
  return {
    PRICING_CATALOGS: { kind: 'READ', query: (tx) => d.pricing.catalogs(tx) },
    PRICING_HISTORY: { kind: 'READ', query: (tx) => d.pricing.history(tx) },
    PRICING_VALIDATE: {
      kind: 'READ',
      query: (tx, ctx) => {
        const parsed = PriceSetValidateInput.safeParse({
          ...ctx.query,
          ...(ctx.query['t1_eur_cents'] === undefined
            ? {}
            : { t1_eur_cents: Number(ctx.query['t1_eur_cents']) }),
          ...(ctx.query['t2_eur_cents'] === undefined
            ? {}
            : { t2_eur_cents: Number(ctx.query['t2_eur_cents']) }),
          ...(ctx.query['t3_eur_cents'] === undefined
            ? {}
            : { t3_eur_cents: Number(ctx.query['t3_eur_cents']) }),
        });
        if (!parsed.success)
          throw new ApiError('VALIDATION_FAILED', 'invalid price query', {
            fieldErrors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          });
        const q = parsed.data;
        return d.pricing.validate(tx, {
          catalog: q.catalog,
          t1EurCents: q.t1_eur_cents,
          t2EurCents: q.t2_eur_cents,
          t3EurCents: q.t3_eur_cents,
          effectiveFrom: new Date(q.effective_from),
        });
      },
    },
    PRICE_SET_PROPOSE: {
      kind: 'MUTATION',
      input: PriceSetProposalInput,
      successStatus: (result) => ((result as { created: boolean }).created ? 201 : 200),
      work: (tx, input, ctx) => {
        const p = input as PriceSetProposalInput;
        return d.pricing.propose(tx, ctx.principal, {
          id: p.id,
          reasonCode: p.reason_code,
          candidate: {
            catalog: p.catalog,
            t1EurCents: p.t1_eur_cents,
            t2EurCents: p.t2_eur_cents,
            t3EurCents: p.t3_eur_cents,
            effectiveFrom: new Date(p.effective_from),
          },
        });
      },
    },
    PRICE_SET_WITHDRAW: {
      kind: 'MUTATION',
      input: PriceSetNoBody,
      work: (tx, _input, ctx) => d.pricing.withdraw(tx, ctx.principal, targetOf(ctx)),
    },
    PRICE_SET_REJECT: {
      kind: 'MUTATION',
      input: PriceSetNoBody,
      work: (tx, _input, ctx) => d.pricing.reject(tx, ctx.principal, targetOf(ctx)),
    },
    PRICE_SET_APPROVE: stepUpHandler('PRICE_SET_APPROVE', (tx, _input, ctx) =>
      d.pricing.approve(tx, ctx.principal, proofOf(ctx), targetOf(ctx)),
    ),
    PRICE_SET_CANCEL: stepUpHandler('PRICE_SET_CANCEL', (tx, _input, ctx) =>
      d.pricing.cancel(tx, ctx.principal, proofOf(ctx), targetOf(ctx)),
    ),
  };
}
