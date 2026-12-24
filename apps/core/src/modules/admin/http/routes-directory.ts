import {
  AdminApplicantOrdersResponse,
  AdminApplicantsListQuery,
  AdminApplicantsSearchBody,
  AdminOrdersQuery,
  AdminOrdersResponse,
  ApiError,
} from '@prometheus/contracts';
import { z } from 'zod';
import { type ApplicantDirectoryService } from '../app/directory-service.js';
import type {
  ApplicantOrderRow,
  ApplicantOrdersReadPort,
  DirectoryReadPort,
  OrderSearch,
  OrderRow,
} from '../app/directory-ports.js';
import { auditState } from '../domain/audit.js';
import { param, type AdminHandlerPart } from './handler-kit.js';

export interface DirectoryHandlerDeps {
  readonly applicantDirectory: ApplicantDirectoryService;
  readonly directory: DirectoryReadPort;
  readonly applicantOrders: ApplicantOrdersReadPort;
}

type DirectoryId =
  | 'ORDERS_LIST'
  | 'APPLICANT_ORDERS'
  | 'APPLICANTS_LIST'
  | 'APPLICANTS_SEARCH'
  | 'PROMOS_LIST'
  | 'SETTLEMENT_OBLIGATIONS_LIST';

export const DIRECTORY_MAX_PAGE = 200;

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
    ORDERS_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => {
        const q = parsed(AdminOrdersQuery, ctx.query);
        const search = orderSearch(q);
        const rows = await d.directory.orders(tx.scope, search, q.limit);
        return {
          result: AdminOrdersResponse.parse({ orders: rows.map(orderView) }),
          // the KIND of the selector and the count, never an order, an applicant or a reference
          audit: {
            action: 'ORDER_DIRECTORY_SEARCHED',
            targetType: 'ORDER_DIRECTORY',
            targetId: 'VIEW:orders.search',
            after: auditState({ query_kind: search.kind, result_count: rows.length }),
            reason: 'order read (money and state, no payer or guardian detail)',
          },
        };
      },
    },
    APPLICANT_ORDERS: {
      kind: 'READ',
      query: async (tx, ctx) => {
        const applicantId = param(ctx, 'applicantId');
        const rows = await d.applicantOrders.ordersOf(tx.scope, applicantId);
        return {
          result: AdminApplicantOrdersResponse.parse({ orders: rows.map(applicantOrderView) }),
          audit: {
            action: 'APPLICANT_ORDERS_READ',
            targetType: 'APPLICANT',
            targetId: applicantId,
            after: auditState({ result_count: rows.length }),
            reason: 'orders of one student (money and state, no payer or guardian detail)',
          },
        };
      },
    },
    APPLICANTS_LIST: {
      kind: 'READ',
      query: (tx, ctx) => d.applicantDirectory.list(tx.scope, parsed(AdminApplicantsListQuery, ctx.query)),
    },
    APPLICANTS_SEARCH: {
      kind: 'READ',
      input: AdminApplicantsSearchBody,
      query: (tx, ctx) => d.applicantDirectory.list(tx.scope, ctx.body as AdminApplicantsSearchBody),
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
              consecutive_failures: o.consecutiveFailures,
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

function orderSearch(q: AdminOrdersQuery): OrderSearch {
  if (q.id !== undefined) return { kind: 'ID', id: q.id };
  if (q.ref !== undefined) return { kind: 'REF', ref: q.ref };
  if (q.applicant_id !== undefined) return { kind: 'APPLICANT', applicantId: q.applicant_id };
  return { kind: 'STATUS', status: q.status ?? '' };
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function applicantOrderView(o: ApplicantOrderRow): AdminApplicantOrdersResponse['orders'][number] {
  return {
    id: o.id,
    ref: o.ref,
    status: o.status,
    created_at: o.createdAt.toISOString(),
    paid_at: iso(o.paidAt),
    gross_cents: o.grossCents,
    paid_cents: o.paidCents,
    refundable_cents: o.refundableCents,
    items: o.items.map((i) => ({
      id: i.id,
      programme_name: i.programmeName,
      university_name: i.universityName,
      status: i.status,
    })),
    refunds: o.refunds.map((r) => ({
      kind: r.kind,
      status: r.status,
      amount_cents: r.amountCents,
      created_at: r.createdAt.toISOString(),
      settled_at: iso(r.settledAt),
    })),
  };
}

function orderView(o: OrderRow) {
  return {
    id: o.id,
    order_ref: o.orderRef,
    applicant_id: o.applicantId,
    status: o.status,
    order_kind: o.orderKind,
    paid_by_role: o.paidByRole,
    catalog_used: o.catalogUsed,
    promo_code: o.promoCode,
    list_subtotal_eur_cents: o.listSubtotalEurCents,
    promo_discount_eur_cents: o.promoDiscountEurCents,
    gross_eur_cents: o.grossEurCents,
    vat_eur_cents: o.vatEurCents,
    net_eur_cents: o.netEurCents,
    has_payment_intent: o.hasPaymentIntent,
    close_reason: o.closeReason,
    created_at: o.createdAt.toISOString(),
    paid_at: iso(o.paidAt),
    closed_at: iso(o.closedAt),
    payment_window_expires_at: o.paymentWindowExpiresAt.toISOString(),
    items: o.items.map((i) => ({
      id: i.id,
      program_id: i.programId,
      admission_season: i.admissionSeason,
      pricing_tier_code: i.pricingTierCode,
      unit_price_eur_cents: i.unitPriceEurCents,
      discount_eur_cents: i.discountEurCents,
      effective_cash_eur_cents: i.effectiveCashEurCents,
      refunded_eur_cents: i.refundedEurCents,
      entitled_value_eur_cents: i.entitledValueEurCents,
      item_status: i.itemStatus,
    })),
  };
}
