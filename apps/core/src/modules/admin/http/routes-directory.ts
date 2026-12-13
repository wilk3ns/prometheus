import { ApiError } from '@prometheus/contracts';
import { z } from 'zod';
import {
  APPLICANT_LIST_DEFAULT_PAGE,
  APPLICANT_LIST_MAX_PAGE,
  type ApplicantDirectoryService,
} from '../app/directory-service.js';
import type { DirectoryReadPort } from '../app/directory-ports.js';
import type { AdminHandlerPart } from './handler-kit.js';

export interface DirectoryHandlerDeps {
  readonly applicantDirectory: ApplicantDirectoryService;
  readonly directory: DirectoryReadPort;
}

type DirectoryId = 'APPLICANTS_LIST' | 'PROMOS_LIST' | 'SETTLEMENT_OBLIGATIONS_LIST';

export const DIRECTORY_MAX_PAGE = 200;

const ApplicantsQuery = z.strictObject({
  q: z.string().trim().min(3).max(64).optional(),
  status: z
    .string()
    .regex(/^[A-Z][A-Z_]{2,39}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(APPLICANT_LIST_MAX_PAGE).default(APPLICANT_LIST_DEFAULT_PAGE),
  cursor: z.string().min(10).max(256).optional(),
});
const PromosQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(DIRECTORY_MAX_PAGE).default(100),
});
const SettlementsQuery = z.strictObject({
  scope: z.enum(['NEEDS_HUMAN', 'ALL']).default('NEEDS_HUMAN'),
  limit: z.coerce.number().int().min(1).max(DIRECTORY_MAX_PAGE).default(100),
});

function parsed<S extends z.ZodType>(schema: S, query: Readonly<Record<string, string>>): z.output<S> {
  const r = schema.safeParse(query);
  if (!r.success) throw new ApiError('VALIDATION_FAILED');
  return r.data;
}

/**
 * The back-office directory reads (ENG-T7 M-0.2b): the applicant list (masked, audited without the query text), the ops-minted promo codes and the settlement obligations. A handler never checks a role: the
 * rows of `ADMIN_ROUTES` do (`APPLICANT_360_READ`, `REFUND_LEDGER_READ`).
 */
export function directoryHandlers(d: DirectoryHandlerDeps): AdminHandlerPart<DirectoryId> {
  return {
    APPLICANTS_LIST: {
      kind: 'READ',
      query: (tx, ctx) => d.applicantDirectory.list(tx.scope, parsed(ApplicantsQuery, ctx.query)),
    },
    PROMOS_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => ({
        result: {
          promos: (await d.directory.promos(tx.scope, parsed(PromosQuery, ctx.query).limit)).map((p) => ({
            code: p.code,
            kind: p.kind,
            beneficiary_ref: p.beneficiaryRef,
            partner_bounty_cents: p.partnerBountyCents,
            discount_eur_cents: p.discountEurCents,
            active: p.active,
            created_at: p.createdAt.toISOString(),
            paid_uses: p.paidUses,
          })),
        },
      }),
    },
    SETTLEMENT_OBLIGATIONS_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => {
        const q = parsed(SettlementsQuery, ctx.query);
        return {
          result: {
            scope: q.scope,
            obligations: (await d.directory.settlementObligations(tx.scope, q)).map((o) => ({
              id: o.id,
              kind: o.kind,
              status: o.status,
              order_id: o.orderId,
              amount_eur_cents: o.amountEurCents,
              reason_code: o.reasonCode,
              attempts: o.attempts,
              ops_resolution: o.opsResolution,
              dispute_status: o.disputeStatus,
              last_error: o.lastError,
              created_at: o.createdAt.toISOString(),
              updated_at: o.updatedAt.toISOString(),
            })),
          },
        };
      },
    },
  };
}
