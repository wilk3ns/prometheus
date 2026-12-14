import {
  ApiError,
  checkoutLockOf,
  MatchDetailResponse,
  type MatchProfileSummary,
  type FitTier,
  type MatchFlag,
  type ProgramMatch,
} from '@prometheus/contracts';
import type { ServerEventPort } from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import type { ListPricePort, ProgramSourcesPort } from './ports.js';

/**
 * Persisted matches (ENG-T3 §5). A `ProgramMatch` from the $0 engine maps onto one `eligibility_match` row:
 *  - `match_score` = the L2 field similarity (0..100), `l3_boost` = the clamped L3 soft boost (0..10);
 *  - `reasons_json` = the flags that set the tier (CONDITIONAL / REACH effect), `action_flags_json` = INFO flags.
 */
export function toEligibilityRow(m: ProgramMatch): {
  readonly matchScore: number;
  readonly l3Boost: number;
  readonly reasons: readonly MatchFlag[];
  readonly actionFlags: readonly MatchFlag[];
} {
  return {
    matchScore: Math.max(0, Math.min(100, Math.round(m.fieldScore))),
    l3Boost: Math.max(0, Math.min(10, Math.round(m.softBoost))),
    reasons: m.flags.filter((f) => f.effect !== 'INFO'),
    actionFlags: m.flags.filter((f) => f.effect === 'INFO'),
  };
}

export interface MatchListFilter {
  readonly fitTier: FitTier | undefined;
  readonly country: string | undefined;
  readonly shortlistedOnly: boolean;
}

export interface PersistedMatchView {
  readonly matchId: string;
  readonly fitTier: FitTier;
  readonly matchScore: number;
  readonly l3Boost: number;
  readonly reasons: unknown;
  readonly actionFlags: unknown;
  readonly isShortlisted: boolean;
  readonly profileVersion: number;
  readonly programId: string;
  readonly programNameEn: string;
  readonly degreeLevel: string;
  readonly instructionLanguage: string;
  readonly universityId: string;
  readonly universityNameEn: string;
  readonly countryIso2: string;
  readonly cityNameEn: string | null;
  readonly pricingTierCode: string;
  readonly admissionSeason: string;
  readonly tuitionAnnualEur: number;
  readonly appWindowCloseAt: string;
}

/** What commerce knows of a programme + season for an applicant (ENG-T7 M-Q): matching asks, commerce answers; matching never reads an order. */
export type PurchaseState = 'IN_OPEN_ORDER' | 'PURCHASED';

export interface PurchaseHoldView {
  readonly programId: string;
  readonly admissionSeason: string;
  readonly state: PurchaseState;
  readonly orderId: string;
}

export interface PurchaseStatePort {
  /** Every programme the applicant has in an open or paid order. */
  holds(applicantId: string): Promise<readonly PurchaseHoldView[]>;
}

const holdKey = (programId: string, admissionSeason: string): string => `${programId}|${admissionSeason}`;

/** The reads one match's list row needs beyond the match itself (ENG-T7 M-0.G2); commerce and the public wiki answer through structural ports. */
export interface MatchReadDeps {
  readonly prices: ListPricePort;
  readonly sources: ProgramSourcesPort;
  readonly clock: ClockPort;
}

export interface PersistedMatchesPort {
  /** The applicant's confirmed profile as the matches strip shows it (undefined before intake completes). */
  profileSummary(applicantId: string): Promise<MatchProfileSummary | undefined>;
  latestProfileVersion(applicantId: string): Promise<number | undefined>;
  list(applicantId: string, profileVersion: number, filter: MatchListFilter): Promise<PersistedMatchView[]>;
  setShortlisted(applicantId: string, matchId: string, on: boolean): Promise<boolean>;
  /** The programme + season of one of the applicant's matches (undefined for a foreign or unknown id). */
  programOf(
    applicantId: string,
    matchId: string,
  ): Promise<{ programId: string; admissionSeason: string } | undefined>;
}

export class PersistedMatchesService {
  /** `events` (funnel step 5, `match_shortlisted`) is told AFTER a shortlist commits; absent in compositions that run no analytics. */
  constructor(
    private readonly port: PersistedMatchesPort,
    private readonly purchases: PurchaseStatePort,
    private readonly reads: MatchReadDeps,
    private readonly events?: ServerEventPort,
  ) {}

  async list(applicantId: string, filter: MatchListFilter) {
    const version = await this.port.latestProfileVersion(applicantId);
    if (version === undefined) throw new ApiError('NOT_FOUND', 'intake not completed yet');
    const rows = await this.port.list(applicantId, version, filter);
    const held = await this.heldMap(applicantId);
    const tierPrices = await this.reads.prices.tierPrices();
    const now = this.reads.clock.now();
    return {
      profile_version: version,
      matches: rows.map((r) => {
        const hold = held.get(holdKey(r.programId, r.admissionSeason));
        return {
          match_id: r.matchId,
          fit_tier: r.fitTier,
          match_score: r.matchScore,
          l3_boost: r.l3Boost,
          reasons: r.reasons,
          action_flags: r.actionFlags,
          // a purchased programme is out of the shortlist (the payment clears the star; nothing re-lights it)
          is_shortlisted: r.isShortlisted && hold?.state !== 'PURCHASED',
          program_id: r.programId,
          program_name_en: r.programNameEn,
          degree_level: r.degreeLevel,
          instruction_language: r.instructionLanguage,
          university_id: r.universityId,
          university_name_en: r.universityNameEn,
          country_iso2: r.countryIso2,
          city_name_en: r.cityNameEn,
          pricing_tier_code: r.pricingTierCode,
          admission_season: r.admissionSeason,
          tuition_annual_eur: r.tuitionAnnualEur,
          app_window_close_at: r.appWindowCloseAt,
          purchase_state: hold?.state ?? ('NONE' as const),
          purchase_order_id: hold?.orderId ?? null,
          cart_eligible: hold?.state !== 'PURCHASED',
          unit_list_price_eur_cents: tierPrices[r.pricingTierCode] ?? null,
          checkout_lock: checkoutLockOf(new Date(r.appWindowCloseAt), now),
        };
      }),
    };
  }

  /** The sources behind one of the applicant's matches (ENG-T7 M-0.G2); a foreign, unknown or no-longer-servable match is NOT_FOUND, indistinguishably. */
  async detail(applicantId: string, matchId: string) {
    const program = await this.port.programOf(applicantId, matchId);
    if (program === undefined) throw new ApiError('NOT_FOUND');
    const sources = await this.reads.sources.programSeason(program.programId, program.admissionSeason);
    if (sources === undefined) throw new ApiError('NOT_FOUND');
    return MatchDetailResponse.parse({ match_id: matchId, ...sources });
  }

  async profileSummary(applicantId: string) {
    const summary = await this.port.profileSummary(applicantId);
    if (summary === undefined) throw new ApiError('NOT_FOUND', 'intake not completed yet');
    return summary;
  }

  /** One hold per programme + season; a purchase is the stronger fact. */
  private async heldMap(applicantId: string): Promise<Map<string, PurchaseHoldView>> {
    const held = new Map<string, PurchaseHoldView>();
    for (const h of await this.purchases.holds(applicantId)) {
      const key = holdKey(h.programId, h.admissionSeason);
      if (held.get(key)?.state !== 'PURCHASED') held.set(key, h);
    }
    return held;
  }

  async shortlist(applicantId: string, matchId: string, on: boolean) {
    // ADR-026: a foreign or unknown match id is NOT_FOUND
    if (on) await this.assertNotPurchased(applicantId, matchId);
    if (!(await this.port.setShortlisted(applicantId, matchId, on))) throw new ApiError('NOT_FOUND');
    if (on) this.events?.emit(applicantId, 'match_shortlisted');
    return { match_id: matchId, is_shortlisted: on };
  }

  /** ENG-T7 M-Q: a programme that is already bought cannot be put back on the shortlist (409 PROGRAM_ALREADY_PURCHASED). */
  private async assertNotPurchased(applicantId: string, matchId: string): Promise<void> {
    const program = await this.port.programOf(applicantId, matchId);
    if (program === undefined) return;
    const hold = (await this.heldMap(applicantId)).get(holdKey(program.programId, program.admissionSeason));
    if (hold?.state !== 'PURCHASED') return;
    throw new ApiError('PROGRAM_ALREADY_PURCHASED', undefined, {
      purchaseConflicts: [
        {
          programId: program.programId,
          admissionSeason: program.admissionSeason,
          orderId: hold.orderId,
          state: 'PURCHASED',
        },
      ],
    });
  }
}
