import { ApiError, type FitTier, type MatchFlag, type ProgramMatch } from '@prometheus/contracts';
import type { ServerEventPort } from '@prometheus/infra-ports';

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

export interface PersistedMatchesPort {
  latestProfileVersion(applicantId: string): Promise<number | undefined>;
  list(applicantId: string, profileVersion: number, filter: MatchListFilter): Promise<PersistedMatchView[]>;
  setShortlisted(applicantId: string, matchId: string, on: boolean): Promise<boolean>;
}

export class PersistedMatchesService {
  /** `events` (funnel step 5, `match_shortlisted`) is told AFTER a shortlist commits; absent in compositions that run no analytics. */
  constructor(
    private readonly port: PersistedMatchesPort,
    private readonly events?: ServerEventPort,
  ) {}

  async list(applicantId: string, filter: MatchListFilter) {
    const version = await this.port.latestProfileVersion(applicantId);
    if (version === undefined) throw new ApiError('NOT_FOUND', 'intake not completed yet');
    const rows = await this.port.list(applicantId, version, filter);
    return {
      profile_version: version,
      matches: rows.map((r) => ({
        match_id: r.matchId,
        fit_tier: r.fitTier,
        match_score: r.matchScore,
        l3_boost: r.l3Boost,
        reasons: r.reasons,
        action_flags: r.actionFlags,
        is_shortlisted: r.isShortlisted,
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
      })),
    };
  }

  async shortlist(applicantId: string, matchId: string, on: boolean) {
    // ADR-026: a foreign or unknown match id is NOT_FOUND
    if (!(await this.port.setShortlisted(applicantId, matchId, on))) throw new ApiError('NOT_FOUND');
    if (on) this.events?.emit(applicantId, 'match_shortlisted');
    return { match_id: matchId, is_shortlisted: on };
  }
}
