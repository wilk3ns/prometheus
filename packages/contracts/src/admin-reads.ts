import { z } from 'zod';

/**
 * Response schemas of the back-office READ routes (ENG-T7 M-R C-1). A reader builds its body with `.parse`, so the contract and the route cannot drift, and the web-ops client imports
 * the type instead of re-declaring it. Snake_case on the wire, like every admin body. Money is integer euro cents.
 */

// ---- C-12 GET /api/v1/admin/orders ------------------------------------------------------------------------------------------------------------------------
/** Exactly ONE selector per request (the route refuses none and two). */
export const AdminOrdersQuery = z
  .strictObject({
    id: z.uuid().optional(),
    ref: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]{4,32}$/)
      .optional(),
    applicant_id: z.uuid().optional(),
    status: z
      .string()
      .regex(/^[A-Z][A-Z_]{2,39}$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .refine((q) => [q.id, q.ref, q.applicant_id, q.status].filter((v) => v !== undefined).length === 1, {
    message: 'exactly one of id, ref, applicant_id, status',
  });
export type AdminOrdersQuery = z.output<typeof AdminOrdersQuery>;

export const AdminOrderItem = z.strictObject({
  id: z.uuid(),
  program_id: z.string(),
  admission_season: z.string(),
  pricing_tier_code: z.string(),
  unit_price_eur_cents: z.number().int(),
  discount_eur_cents: z.number().int(),
  effective_cash_eur_cents: z.number().int(),
  refunded_eur_cents: z.number().int(),
  entitled_value_eur_cents: z.number().int(),
  item_status: z.string(),
});
export const AdminOrder = z.strictObject({
  id: z.uuid(),
  order_ref: z.string(),
  applicant_id: z.uuid().nullable(),
  status: z.string(),
  order_kind: z.string(),
  paid_by_role: z.string().nullable(),
  catalog_used: z.string(),
  promo_code: z.string().nullable(),
  list_subtotal_eur_cents: z.number().int(),
  promo_discount_eur_cents: z.number().int(),
  gross_eur_cents: z.number().int(),
  vat_eur_cents: z.number().int(),
  net_eur_cents: z.number().int(),
  has_payment_intent: z.boolean(),
  close_reason: z.string().nullable(),
  created_at: z.iso.datetime(),
  paid_at: z.iso.datetime().nullable(),
  closed_at: z.iso.datetime().nullable(),
  payment_window_expires_at: z.iso.datetime(),
  items: z.array(AdminOrderItem),
});
export const AdminOrdersResponse = z.strictObject({ orders: z.array(AdminOrder) });
export type AdminOrdersResponse = z.infer<typeof AdminOrdersResponse>;

// ---- ENG-T8 H-11 GET /api/v1/admin/applicants/:applicantId/orders -------------------------------------------------------------------------------------------
/**
 * One student's orders as STUDENT_SUPPORT may read them: what was bought, paid and refunded. No card, VAT, promo, margin, campaign, payer or guardian field, ever (a key-set test pins it). `refundable_cents` is
 * the ceiling the staff refund itself applies.
 */
export const AdminApplicantOrder = z.strictObject({
  id: z.uuid(),
  ref: z.string(),
  status: z.string(),
  created_at: z.iso.datetime(),
  paid_at: z.iso.datetime().nullable(),
  gross_cents: z.number().int(),
  paid_cents: z.number().int(),
  refundable_cents: z.number().int().min(0),
  items: z.array(
    z.strictObject({
      id: z.uuid(),
      programme_name: z.string(),
      university_name: z.string(),
      status: z.string(),
    }),
  ),
  refunds: z.array(
    z.strictObject({
      kind: z.string(),
      status: z.string(),
      amount_cents: z.number().int(),
      created_at: z.iso.datetime(),
      settled_at: z.iso.datetime().nullable(),
    }),
  ),
});
export const AdminApplicantOrdersResponse = z.strictObject({ orders: z.array(AdminApplicantOrder) });
export type AdminApplicantOrdersResponse = z.infer<typeof AdminApplicantOrdersResponse>;

// ---- R7 H-2 the student directory: the search term is a BODY, never a URL ---------------------------------------------------------------------------------
const STATUS = z.string().regex(/^[A-Z][A-Z_]{2,39}$/);
/** `GET /api/v1/admin/applicants`: the page of the masked directory. NO search term: a name or an e-mail in a URL reaches access logs and proxies. */
export const AdminApplicantsListQuery = z.strictObject({
  status: STATUS.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(10).max(256).optional(),
});
export type AdminApplicantsListQuery = z.output<typeof AdminApplicantsListQuery>;
/** `POST /api/v1/admin/applicants/search` (read-only): one applicant by id, by the EXACT e-mail, or by a name PREFIX of at least 3 characters. */
export const AdminApplicantsSearchBody = z.strictObject({
  q: z.string().trim().min(3).max(64),
  status: STATUS.optional(),
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z.string().min(10).max(256).optional(),
});
export type AdminApplicantsSearchBody = z.output<typeof AdminApplicantsSearchBody>;
