import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import type {
  ApplicantListQuery,
  ApplicantListRow,
  DirectoryReadPort,
  PromoListRow,
  SettlementListRow,
  SettlementListScope,
} from '../app/directory-ports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `%`, `_` and `\` are LIKE metacharacters: a search for `a_b` finds `a_b`, never `axb`. */
const likeEscape = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The back-office directory (applicants, ops-minted promo codes, settlement obligations) on the `ops_api_server` pool: SELECT inherited from `app_core`. Every value is a bound parameter. The applicant
 * list returns the raw identity (`personal_email`, `full_name_latin`) because masking is the SERVICE's job (one place, `maskName` / `maskEmail`); this reader names no document, message or
 * payment column.
 */
export class KyselyDirectoryReader implements DirectoryReadPort {
  async applicants(tx: TxScope, query: ApplicantListQuery): Promise<readonly ApplicantListRow[]> {
    const q = query.q?.trim();
    const byId = q !== undefined && UUID.test(q);
    const pattern = q === undefined || byId || q === '' ? undefined : `%${likeEscape(q.toLowerCase())}%`;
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
       WHERE (${byId ? q : null}::uuid IS NULL OR a.id = ${byId ? q : null}::uuid)
         AND (${pattern ?? null}::text IS NULL
              OR lower(a.personal_email) LIKE ${pattern ?? null} ESCAPE '\\'
              OR lower(coalesce(a.full_name_latin, '')) LIKE ${pattern ?? null} ESCAPE '\\')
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
      ops_resolution: string | null;
      dispute_status: string | null;
      last_error: string | null;
      created_at: Date;
      updated_at: Date;
    }>`
      SELECT id, kind, status, order_id, amount_eur_cents, reason_code, attempts, ops_resolution, dispute_status, last_error, created_at, updated_at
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
      opsResolution: r.ops_resolution,
      disputeStatus: r.dispute_status,
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }
}
