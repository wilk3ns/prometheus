import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import type {
  ApplicantListQuery,
  ApplicantListRow,
  DirectoryReadPort,
  PromoListRow,
  OrderRow,
  OrderSearch,
  SettlementListRow,
  SettlementListScope,
} from '../app/directory-ports.js';

/** `%`, `_` and `\` are LIKE metacharacters: a search for `a_b` finds `a_b`, never `axb`. */
const likeEscape = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The back-office directory (applicants, ops-minted promo codes, settlement obligations) on the `ops_api_server` pool: column-level SELECT granted to `ops_api` (migration 0034). Every value is a bound parameter. The applicant
 * list returns the raw identity (`personal_email`, `full_name_latin`) because masking is the SERVICE's job (one place, `maskName` / `maskEmail`); this reader names no document, message or
 * payment column.
 */
export class KyselyDirectoryReader implements DirectoryReadPort {
  async applicants(tx: TxScope, query: ApplicantListQuery): Promise<readonly ApplicantListRow[]> {
    const s = query.search;
    // an exact e-mail is the keyed HMAC of it: the login cannot read the column, so the SQL definer resolves it to an id and the rest is an id search (no match: no row)
    let id = s?.kind === 'ID' ? s.id : null;
    if (s?.kind === 'EMAIL') {
      const found = await sql<{ id: string | null }>`
        SELECT identity.api_find_applicant_by_email_hmac(${s.emailHmac}::text) AS id`.execute(toKysely(tx));
      id = found.rows[0]?.id ?? null;
      if (id === null) return [];
    }
    const prefix = s?.kind === 'NAME_PREFIX' ? `${likeEscape(s.prefix)}%` : null;
    const rows = await sql<{
      id: string;
      full_name_latin: string | null;
      personal_email: string;
      status: string;
      citizenship_country: string | null;
      residence_country: string | null;
      preferred_language: string;
      profile_completed_at: Date | null;
      applications_count: number;
      created_at: Date;
    }>`
      SELECT a.id, a.full_name_latin, a.personal_email, a.status, a.citizenship_country, a.residence_country, a.preferred_language,
             a.profile_completed_at, a.created_at,
             (SELECT count(*)::int FROM apps.application x WHERE x.applicant_id = a.id) AS applications_count
        FROM identity.applicant a
       WHERE (${id}::uuid IS NULL OR a.id = ${id}::uuid)
         AND (${prefix}::text IS NULL OR lower(coalesce(a.full_name_latin, '')) LIKE ${prefix} ESCAPE '\\')
         AND (${query.status ?? null}::text IS NULL OR a.status = ${query.status ?? null})
         AND (${query.after?.createdAt ?? null}::timestamptz IS NULL
              OR (a.created_at, a.id) < (${query.after?.createdAt ?? null}::timestamptz, ${query.after?.id ?? null}::uuid))
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ${query.fetch}`.execute(toKysely(tx));
    return rows.rows.map((r) => ({
      id: r.id,
      fullNameLatin: r.full_name_latin,
      personalEmail: r.personal_email,
      status: r.status,
      citizenshipCountry: r.citizenship_country,
      residenceCountry: r.residence_country,
      preferredLanguage: r.preferred_language,
      profileCompleted: r.profile_completed_at !== null,
      applicationsCount: r.applications_count,
      createdAt: r.created_at,
    }));
  }

  async promos(tx: TxScope, limit: number): Promise<readonly PromoListRow[]> {
    const rows = await sql<{
      code: string;
      kind: string;
      beneficiary_ref: string | null;
      partner_bounty_cents: string | null;
      discount_eur_cents: string;
      active: boolean;
      created_at: Date;
      paid_uses: number;
    }>`
      SELECT p.code, p.kind, p.beneficiary_ref, p.partner_bounty_cents, p.discount_eur_cents, p.active, p.created_at,
             (SELECT count(*)::int FROM commerce."order" o WHERE o.promo_code = p.code AND o.paid_at IS NOT NULL) AS paid_uses
        FROM commerce.promo_code p
       WHERE p.kind IN ('IELTS_PARTNER', 'AMBASSADOR')
       ORDER BY p.created_at DESC, p.code
       LIMIT ${limit}`.execute(toKysely(tx));
    return rows.rows.map((r) => ({
      code: r.code,
      kind: r.kind,
      beneficiaryRef: r.beneficiary_ref,
      partnerBountyCents: r.partner_bounty_cents === null ? null : Number(r.partner_bounty_cents),
      discountEurCents: Number(r.discount_eur_cents),
      active: r.active,
      createdAt: r.created_at,
      paidUses: r.paid_uses,
    }));
  }

  async orders(tx: TxScope, search: OrderSearch, limit: number): Promise<readonly OrderRow[]> {
    const id = search.kind === 'ID' ? search.id : null;
    const ref = search.kind === 'REF' ? search.ref : null;
    const applicant = search.kind === 'APPLICANT' ? search.applicantId : null;
    const status = search.kind === 'STATUS' ? search.status : null;
    const { rows } = await sql<{
      id: string;
      order_ref: string;
      applicant_id: string | null;
      status: string;
      order_kind: string;
      paid_by_role: string | null;
      catalog_used: string;
      promo_code: string | null;
      list_subtotal_eur_cents: string;
      promo_discount_eur_cents: string;
      gross_eur_cents: string;
      vat_eur_cents: string;
      net_eur_cents: string;
      has_intent: boolean;
      close_reason: string | null;
      created_at: Date;
      paid_at: Date | null;
      closed_at: Date | null;
      payment_window_expires_at: Date;
      items: ReadonlyArray<{
        id: string;
        program_id: string;
        admission_season: string;
        pricing_tier_code: string;
        unit_price_eur_cents: string;
        discount_eur_cents: string;
        effective_cash_eur_cents: string;
        refunded_eur_cents: string;
        entitled_value_eur_cents: string;
        item_status: string;
      }>;
    }>`
      SELECT o.id, o.order_ref, o.applicant_id, o.status, o.order_kind, o.paid_by_role, o.catalog_used, o.promo_code,
             o.list_subtotal_eur_cents, o.promo_discount_eur_cents, o.gross_eur_cents, o.vat_eur_cents, o.net_eur_cents,
             (o.provider_payment_intent_id IS NOT NULL) AS has_intent, o.close_reason, o.created_at, o.paid_at, o.closed_at, o.payment_window_expires_at,
             coalesce((SELECT json_agg(json_build_object(
                         'id', i.id, 'program_id', i.program_id, 'admission_season', i.admission_season, 'pricing_tier_code', i.pricing_tier_code,
                         'unit_price_eur_cents', i.unit_price_eur_cents, 'discount_eur_cents', i.discount_eur_cents,
                         'effective_cash_eur_cents', i.effective_cash_eur_cents, 'refunded_eur_cents', i.refunded_eur_cents,
                         'entitled_value_eur_cents', i.entitled_value_eur_cents, 'item_status', i.item_status) ORDER BY i.created_at, i.id)
                         FROM commerce.order_item i WHERE i.order_id = o.id), '[]'::json) AS items
        FROM commerce."order" o
       WHERE (${id}::uuid IS NULL OR o.id = ${id}::uuid)
         AND (${ref}::text IS NULL OR o.order_ref = ${ref}::text)
         AND (${applicant}::uuid IS NULL OR o.applicant_id = ${applicant}::uuid)
         AND (${status}::text IS NULL OR o.status = ${status}::text)
       ORDER BY o.created_at DESC, o.id
       LIMIT ${limit}`.execute(toKysely(tx));
    return rows.map((r) => ({
      id: r.id,
      orderRef: r.order_ref,
      applicantId: r.applicant_id,
      status: r.status,
      orderKind: r.order_kind,
      paidByRole: r.paid_by_role,
      catalogUsed: r.catalog_used,
      promoCode: r.promo_code,
      listSubtotalEurCents: Number(r.list_subtotal_eur_cents),
      promoDiscountEurCents: Number(r.promo_discount_eur_cents),
      grossEurCents: Number(r.gross_eur_cents),
      vatEurCents: Number(r.vat_eur_cents),
      netEurCents: Number(r.net_eur_cents),
      hasPaymentIntent: r.has_intent,
      closeReason: r.close_reason,
      createdAt: r.created_at,
      paidAt: r.paid_at,
      closedAt: r.closed_at,
      paymentWindowExpiresAt: r.payment_window_expires_at,
      items: r.items.map((i) => ({
        id: i.id,
        programId: i.program_id,
        admissionSeason: i.admission_season,
        pricingTierCode: i.pricing_tier_code,
        unitPriceEurCents: Number(i.unit_price_eur_cents),
        discountEurCents: Number(i.discount_eur_cents),
        effectiveCashEurCents: Number(i.effective_cash_eur_cents),
        refundedEurCents: Number(i.refunded_eur_cents),
        entitledValueEurCents: Number(i.entitled_value_eur_cents),
        itemStatus: i.item_status,
      })),
    }));
  }

  async settlementObligations(
    tx: TxScope,
    query: { readonly scope: SettlementListScope; readonly limit: number },
  ): Promise<readonly SettlementListRow[]> {
    const needsHuman = query.scope === 'NEEDS_HUMAN';
    const rows = await sql<{
      id: string;
      kind: string;
      status: string;
      order_id: string | null;
      amount_eur_cents: string | null;
      reason_code: string;
      attempts: number;
      consecutive_failures: number;
      ops_resolution: string | null;
      dispute_status: string | null;
      last_error: string | null;
      created_at: Date;
      updated_at: Date;
    }>`
      SELECT id, kind, status, order_id, amount_eur_cents, reason_code, attempts, consecutive_failures, ops_resolution, dispute_status, last_error, created_at, updated_at
        FROM commerce.settlement_obligation
       WHERE (NOT ${needsHuman}
              OR status IN ('MANUAL_PAYOUT_REQUIRED', 'AWAITING_APPROVAL')
              OR ops_resolution = 'CLAIM_IN_PROGRESS'
              OR (kind = 'DISPUTE' AND status <> 'SUCCEEDED'))
       ORDER BY CASE WHEN ${needsHuman} THEN created_at END ASC, CASE WHEN NOT ${needsHuman} THEN created_at END DESC, id
       LIMIT ${query.limit}`.execute(toKysely(tx));
    return rows.rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      orderId: r.order_id,
      amountEurCents: r.amount_eur_cents === null ? null : Number(r.amount_eur_cents),
      reasonCode: r.reason_code,
      attempts: r.attempts,
      consecutiveFailures: r.consecutive_failures,
      opsResolution: r.ops_resolution,
      disputeStatus: r.dispute_status,
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }
}
