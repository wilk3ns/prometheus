import { apiPath } from '@prometheus/api-client';
import type { FitTier, MatchFlag, OrderTotals, PricingTier } from '@prometheus/contracts';
import { session } from '../session/app-session';

/**
 * The Stage 2 / 3 calls of the matches view (apps/core modules/matching + commerce http routes). The answers have no contracts response
 * schema (CONTRACT_GAP, hand-back): the types below mirror `PersistedMatchesService.list` and `CheckoutService.persistQuote` at the branch
 * head. The client never computes a price, a discount or a tier: every figure it shows is a field of the server's quote.
 */

export interface MatchRow {
  readonly match_id: string;
  readonly fit_tier: FitTier;
  readonly match_score: number;
  readonly l3_boost: number;
  readonly reasons: readonly MatchFlag[];
  readonly action_flags: readonly MatchFlag[];
  readonly is_shortlisted: boolean;
  readonly program_id: string;
  readonly program_name_en: string;
  readonly degree_level: string;
  readonly instruction_language: string;
  readonly university_id: string;
  readonly university_name_en: string;
  readonly country_iso2: string;
  readonly city_name_en: string | null;
  readonly pricing_tier_code: string;
  readonly admission_season: string;
  readonly tuition_annual_eur: number;
  readonly app_window_close_at: string;
  /** ENG-T7 M-Q: the programme is already paid (`PURCHASED`) or in an open order (`IN_OPEN_ORDER`); a purchased one is never cart-eligible. */
  readonly purchase_state?: 'NONE' | 'IN_OPEN_ORDER' | 'PURCHASED';
  readonly purchase_order_id?: string | null;
  readonly cart_eligible?: boolean;
}

export interface MatchList {
  readonly profile_version: number;
  readonly matches: readonly MatchRow[];
}

export interface QuoteLine {
  readonly program_id: string;
  readonly admission_season: string;
  readonly program_name: string;
  readonly university_name: string;
  readonly pricing_tier: PricingTier;
  readonly unit_price_eur_cents: number;
  readonly tier1_discount_eur_cents: number;
  readonly promo_discount_eur_cents: number;
  readonly effective_cash_eur_cents: number;
  readonly official_portal_fee_eur_cents: number | null;
}

export type Tier1Kind = 'FOUNDING_BETA' | 'BUNDLE_10' | 'BUNDLE_15' | 'NONE';

export interface CartQuote extends OrderTotals {
  readonly quote_id: string;
  readonly lines: readonly QuoteLine[];
  readonly tier1_kind: Tier1Kind;
  readonly founding_beta_applied: boolean;
  readonly promo_code: string | null;
  readonly promo_status: string;
  readonly official_portal_fees: {
    readonly paid_separately: boolean;
    readonly known_total_eur_cents: number;
    readonly programs_without_fee_data: number;
  };
  readonly priced_sha256: string;
  readonly expires_at: string;
}

export const MATCHES_KEY = ['matches'] as const;

export const listMatches = (): Promise<MatchList> => session.api.get<MatchList>(apiPath`/api/v1/matches`);

/** `POST /matches/:id/shortlist`: the server owns the flag (and emits `match_shortlisted`); the answer is the stored state. */
export const setShortlisted = (
  matchId: string,
  on: boolean,
): Promise<{ readonly match_id: string; readonly is_shortlisted: boolean }> =>
  session.api.post(
    apiPath`/api/v1/matches/${matchId}/shortlist`,
    { on },
    { idempotencyKey: crypto.randomUUID() },
  );

/** `POST /cart/quote` over the shortlisted programs: the server prices the cart (or refuses it, e.g. MIN_CART_2_APPS_115_EUR). */
export const quoteCart = (rows: readonly MatchRow[]): Promise<CartQuote> =>
  session.api.post<CartQuote>(
    apiPath`/api/v1/cart/quote`,
    {
      kind: 'CART',
      items: rows.map((r) => ({ program_id: r.program_id, admission_season: r.admission_season })),
    },
    { idempotencyKey: crypto.randomUUID() },
  );

/** R4c N-U 4: an allow-list (contracts `ProfileView.status`): an unknown future status asks nothing until it is listed here. */
const WITH_MATCHES: ReadonlySet<string> = new Set(['PROFILE_READY', 'ACTIVE_APPLICANT']);

/**
 * Whether the applicant has matches to ask for: the server answers `GET /matches` 404 until a Stage 1 intake completed (profile status
 * PROFILE_READY or later). The views ask only then, so a student who has not done the intake causes no failing request (the guard of the
 * journeys counts every one); until then they show the designed "no matches yet" state.
 */
export const hasMatches = (status: string | undefined): boolean =>
  status !== undefined && WITH_MATCHES.has(status);
