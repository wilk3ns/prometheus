import { apiPath } from '@prometheus/api-client';
import type { CartQuoteResponse, PersistedMatch, PersistedMatchesResponse } from '@prometheus/contracts';
import { session } from '../session/app-session';

/**
 * The Stage 2 / 3 calls of the matches view (apps/core modules/matching + commerce http routes). The answers have no contracts response
 * schema (CONTRACT_GAP, hand-back): the types below mirror `PersistedMatchesService.list` and `CheckoutService.persistQuote` at the branch
 * head. The client never computes a price, a discount or a tier: every figure it shows is a field of the server's quote.
 */

/** The persisted matches (ENG-T7 M-Q item 8): the contracts' own response types, types only (no zod in the bundle). */
export type MatchRow = PersistedMatch;
export type MatchList = PersistedMatchesResponse;
export type CartQuote = CartQuoteResponse;
export type QuoteLine = CartQuoteResponse['lines'][number];
export type Tier1Kind = CartQuoteResponse['tier1_kind'];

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
