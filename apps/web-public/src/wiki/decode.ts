import { safeHttpsHref } from '../content/inline';

/**
 * The public Wiki read model as web-public renders it (T7 M-A2), decoded from the JSON of `GET /api/v1/wiki/{countries, universities,
 * universities/:slugOrKey, programs/:slugOrKey}` (apps/core wikipub, BUILDER-M02A hand-back). `@prometheus/contracts` exports no schema
 * for these responses (CONTRACT_GAP), so this module is the boundary: the response is untrusted input, decoded field by field.
 *
 *  - An identity field the page cannot exist without (a key, a slug, a name, a season) missing or malformed is an `UpstreamShapeError`:
 *    the page answers 503, never a guess.
 *  - Every other field is optional: absent, null or malformed means NOT RENDERED. Nothing is defaulted or invented.
 *  - Every URL that becomes a link is `https` without credentials (`safeHttpsHref`), or it is dropped.
 *  - The wire shapes are contracts `public-wiki` (R1: core parses every answer through them and strips any other key; `rules` /
 *    `general_rules` are gone). This decoder stays the untrusted-input boundary: it reads only the fields the pages render, by those
 *    contract names, and refuses or drops what does not fit. `display_names` is not rendered yet.
 */
export class UpstreamShapeError extends Error {
  constructor(what: string) {
    super(`public wiki response: ${what}`);
    this.name = 'UpstreamShapeError';
  }
}

export interface Citation {
  readonly fieldPath: string;
  readonly url: string;
  /** The source's host name (the pill label): `www.polimi.it`. */
  readonly host: string;
  /** ISO 8601 instant the curator retrieved the source. */
  readonly retrievedAt: string;
}

export interface CountrySummary {
  readonly iso2: string;
  readonly season: string;
  readonly universitiesCount: number;
  readonly programsCount: number;
  readonly verifiedAt: string | undefined;
  readonly citations: readonly Citation[];
}

export interface UniversitySummary {
  readonly key: string;
  readonly slug: string;
  readonly nameEn: string;
  readonly nameLocal: string | undefined;
  readonly countryIso2: string;
  readonly cityName: string | undefined;
  readonly institutionType: string | undefined;
  readonly officialDomain: string | undefined;
  readonly programsCount: number | undefined;
  readonly verifiedAt: string | undefined;
}

export interface Housing {
  readonly ratesSeason: string | undefined;
  readonly officialInfoUrl: string | undefined;
  readonly monthlyMinEur: number | undefined;
  readonly monthlyMaxEur: number | undefined;
  readonly totalPlaces: number | undefined;
  readonly citations: readonly Citation[];
}

export interface ProgramSummary {
  readonly key: string;
  readonly slug: string;
  readonly nameEn: string;
  readonly nameLocal: string | undefined;
  readonly degreeLevel: string | undefined;
  readonly instructionLanguage: string | undefined;
  readonly durationSemesters: number | undefined;
  readonly ectsTotal: number | undefined;
  readonly officialProgramUrl: string | undefined;
}

export interface UniversityDetail extends UniversitySummary {
  readonly city:
    | {
        readonly name: string | undefined;
        readonly livingMinEur: number | undefined;
        readonly livingMaxEur: number | undefined;
      }
    | undefined;
  readonly housing: readonly Housing[];
  readonly programs: readonly ProgramSummary[];
  readonly citations: readonly Citation[];
}

export interface EnglishTest {
  readonly exam: string;
  readonly minScore: number;
  readonly validFrom: string | undefined;
  readonly validUntil: string | undefined;
}

export interface EntranceExam {
  readonly code: string;
  readonly kind: string | undefined;
  readonly mandatory: boolean | undefined;
}

export interface Season {
  readonly season: string;
  readonly tuitionAnnualEur: number | undefined;
  readonly scholarshipCodes: readonly string[];
  readonly english:
    | {
        readonly minCefr: string | undefined;
        readonly tests: readonly EnglishTest[];
        readonly other: readonly string[];
      }
    | undefined;
  readonly entranceExams: readonly EntranceExam[];
  readonly windowOpenAt: string | undefined;
  readonly windowCloseAt: string | undefined;
  readonly docsDeadlineAt: string | undefined;
  /** `YYYY-MM-DD` */
  readonly classesStart: string | undefined;
  readonly portalFeeEurCents: number | undefined;
  readonly verificationDepth: string | undefined;
  readonly citations: readonly Citation[];
  readonly verifiedAt: string | undefined;
}

export interface ProgramDetail extends ProgramSummary {
  readonly university: {
    readonly slug: string;
    readonly nameEn: string;
    readonly countryIso2: string;
    readonly cityName: string | undefined;
  };
  readonly seasons: readonly Season[];
}

type Json = Record<string, unknown>;

const SLUG = /^[a-z0-9][a-z0-9-]{0,199}$/;
const ISO2 = /^[A-Z]{2}$/;
const SEASON = /^\d{4}-(FALL|SPRING)$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** an enum-like code from the API (`MASTER`, `DEEP_VERIFIED`, `IELTS_ACADEMIC`) */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** A bare host name (`polimi.it`): letters, digits, dots, hyphens and a 2+ letter TLD; never a scheme, path, port or credentials. */
export const OFFICIAL_DOMAIN = /^[a-z0-9.-]+\.[a-z]{2,}$/i;

const text = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' || t.length > 500 ? undefined : t;
};
const matching = (v: unknown, re: RegExp): string | undefined => {
  const t = text(v);
  return t !== undefined && re.test(t) ? t : undefined;
};
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const amount = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const instant = (v: unknown): string | undefined => {
  const t = matching(v, INSTANT);
  return t !== undefined && !Number.isNaN(Date.parse(t)) ? t : undefined;
};
const day = (v: unknown): string | undefined => {
  const t = matching(v, DAY);
  return t !== undefined && !Number.isNaN(Date.parse(`${t}T00:00:00Z`)) ? t : undefined;
};
const link = (v: unknown): string | undefined => {
  const t = text(v);
  return t === undefined ? undefined : (safeHttpsHref(t) ?? undefined);
};
const required = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new UpstreamShapeError(`${what} is missing or malformed`);
  return value;
};
const object = (v: unknown, what: string): Json => {
  if (!isObject(v)) throw new UpstreamShapeError(`${what} is not an object`);
  return v;
};

export function decodeCitations(v: unknown): Citation[] {
  return list(v).flatMap((raw) => {
    if (!isObject(raw)) return [];
    const url = link(raw['source_url']);
    const fieldPath = text(raw['field_path']);
    const retrievedAt = instant(raw['retrieved_at']);
    if (url === undefined || fieldPath === undefined || retrievedAt === undefined) return [];
    return [{ fieldPath, url, host: new URL(url).hostname, retrievedAt }];
  });
}

export function decodeCountries(body: unknown): CountrySummary[] {
  return list(object(body, 'countries')['countries']).flatMap((raw) => {
    if (!isObject(raw)) return [];
    const iso2 = matching(raw['iso2'], ISO2);
    const season = matching(raw['season'], SEASON);
    if (iso2 === undefined || season === undefined) return [];
    return [
      {
        iso2,
        season,
        universitiesCount: count(raw['universities_count']) ?? 0,
        programsCount: count(raw['programs_count']) ?? 0,
        verifiedAt: instant(raw['verified_at']),
        citations: decodeCitations(raw['citations']),
      },
    ];
  });
}

function universitySummary(raw: Json, what: string): UniversitySummary {
  return {
    key: required(text(raw['key']), `${what}.key`),
    slug: required(matching(raw['slug'], SLUG), `${what}.slug`),
    nameEn: required(text(raw['name_en']), `${what}.name_en`),
    nameLocal: text(raw['name_local']),
    countryIso2: required(matching(raw['country_iso2'], ISO2), `${what}.country_iso2`),
    cityName: text(raw['city_name']),
    institutionType: matching(raw['institution_type'], CODE),
    // R3b c2 NIT-F: a host name or nothing, checked once here so every renderer (card text, page link, JSON-LD) gets the same value
    officialDomain: matching(raw['official_domain'], OFFICIAL_DOMAIN),
    programsCount: count(raw['programs_count']),
    verifiedAt: instant(raw['verified_at']),
  };
}

export interface UniversityPage {
  readonly universities: readonly UniversitySummary[];
  readonly nextAfter: string | undefined;
}

export function decodeUniversities(body: unknown): UniversityPage {
  const o = object(body, 'universities');
  if (!Array.isArray(o['universities'])) throw new UpstreamShapeError('universities is not a list');
  return {
    universities: o['universities'].map((raw, i) =>
      universitySummary(object(raw, `universities[${String(i)}]`), `universities[${String(i)}]`),
    ),
    nextAfter: text(o['next_after']),
  };
}

function programSummary(raw: Json, what: string): ProgramSummary {
  return {
    key: required(text(raw['key']), `${what}.key`),
    slug: required(matching(raw['slug'], SLUG), `${what}.slug`),
    nameEn: required(text(raw['name_en']), `${what}.name_en`),
    nameLocal: text(raw['name_local']),
    degreeLevel: matching(raw['degree_level'], CODE),
    instructionLanguage: matching(raw['instruction_language'], /^[a-z]{2,3}$/),
    durationSemesters: count(raw['duration_semesters']) || undefined,
    ectsTotal: count(raw['ects_total']) || undefined,
    officialProgramUrl: link(raw['official_program_url']),
  };
}

/**
 * `GET /api/v1/wiki/program-index` (contracts `PublicProgramIndexResponse`): slugs only, each checked as any slug the pages link to; a
 * malformed entry is dropped (a sitemap never lists a URL the pages would 404), a malformed envelope is an upstream shape error.
 */
export function decodeProgramIndex(body: unknown): {
  readonly programs: readonly { readonly slug: string; readonly universitySlug: string }[];
  readonly nextAfter: string | undefined;
} {
  const o = object(body, 'program-index');
  if (!Array.isArray(o['programs'])) throw new UpstreamShapeError('program-index.programs is not a list');
  return {
    programs: o['programs'].flatMap((raw: unknown) => {
      if (!isObject(raw)) return [];
      const slug = matching(raw['slug'], SLUG);
      const universitySlug = matching(raw['university_slug'], SLUG);
      return slug === undefined || universitySlug === undefined ? [] : [{ slug, universitySlug }];
    }),
    nextAfter: text(o['next_after']),
  };
}

export function decodeUniversity(body: unknown): UniversityDetail {
  const o = object(body, 'university');
  const city = isObject(o['city'])
    ? {
        name: text(o['city']['name']),
        livingMinEur: amount(o['city']['monthly_living_min_eur']),
        livingMaxEur: amount(o['city']['monthly_living_max_eur']),
      }
    : undefined;
  return {
    ...universitySummary(o, 'university'),
    city,
    housing: list(o['housing']).flatMap((raw) =>
      isObject(raw)
        ? [
            {
              ratesSeason: text(raw['rates_season']),
              officialInfoUrl: link(raw['official_info_url']),
              monthlyMinEur: amount(raw['monthly_min_eur']),
              monthlyMaxEur: amount(raw['monthly_max_eur']),
              totalPlaces: count(raw['total_places']) || undefined,
              citations: decodeCitations(raw['citations']),
            },
          ]
        : [],
    ),
    programs: list(o['programs']).map((raw, i) =>
      programSummary(object(raw, `programs[${String(i)}]`), `programs[${String(i)}]`),
    ),
    citations: decodeCitations(o['citations']),
  };
}

function english(v: unknown): Season['english'] {
  if (!isObject(v)) return undefined;
  const tests = list(v['accepted_tests']).flatMap((raw) => {
    if (!isObject(raw)) return [];
    const exam = matching(raw['exam'], CODE);
    const minScore = amount(raw['min_score']);
    if (exam === undefined || minScore === undefined) return [];
    return [{ exam, minScore, validFrom: day(raw['valid_from']), validUntil: day(raw['valid_until']) }];
  });
  const other = list(v['other_accepted']).flatMap((raw) => {
    const t = text(raw);
    return t === undefined ? [] : [t];
  });
  const minCefr = matching(v['min_cefr'], /^(A1|A2|B1|B2|C1|C2)$/);
  return tests.length === 0 && other.length === 0 && minCefr === undefined
    ? undefined
    : { minCefr, tests, other };
}

function season(raw: Json, what: string): Season {
  return {
    season: required(matching(raw['season'], SEASON), `${what}.season`),
    tuitionAnnualEur: amount(raw['tuition_annual_eur']),
    scholarshipCodes: list(raw['scholarship_waiver_codes']).flatMap((c) => {
      const t = matching(c, CODE);
      return t === undefined ? [] : [t];
    }),
    english: english(raw['min_english_requirements']),
    entranceExams: list(raw['required_entrance_exams']).flatMap((e) => {
      if (!isObject(e)) return [];
      const code = matching(e['code'], CODE);
      if (code === undefined) return [];
      return [
        {
          code,
          kind: matching(e['kind'], CODE),
          mandatory: typeof e['mandatory'] === 'boolean' ? e['mandatory'] : undefined,
        },
      ];
    }),
    windowOpenAt: instant(raw['app_window_open_at']),
    windowCloseAt: instant(raw['app_window_close_at']),
    docsDeadlineAt: instant(raw['qualified_docs_deadline_at']),
    classesStart: day(raw['classes_start_date']),
    portalFeeEurCents: count(raw['official_portal_fee_eur_cents']),
    verificationDepth: matching(raw['verification_depth'], CODE),
    citations: decodeCitations(raw['citations']),
    verifiedAt: instant(raw['verified_at']),
  };
}

export function decodeProgram(body: unknown): ProgramDetail {
  const o = object(body, 'program');
  const u = object(o['university'], 'program.university');
  const seasons = list(o['seasons']).map((raw, i) =>
    season(object(raw, `seasons[${String(i)}]`), `seasons[${String(i)}]`),
  );
  if (seasons.length === 0) throw new UpstreamShapeError('program.seasons is empty');
  return {
    ...programSummary(o, 'program'),
    university: {
      slug: required(matching(u['slug'], SLUG), 'program.university.slug'),
      nameEn: required(text(u['name_en']), 'program.university.name_en'),
      countryIso2: required(matching(u['country_iso2'], ISO2), 'program.university.country_iso2'),
      cityName: text(u['city_name']),
    },
    // newest season first (`2028-FALL` before `2027-FALL`): the season a student plans for leads the page
    seasons: [...seasons].sort((a, b) => seasonOrder(b.season) - seasonOrder(a.season)),
  };
}

/** `2027-SPRING` < `2027-FALL` < `2028-SPRING` */
export const seasonOrder = (season: string): number =>
  Number(season.slice(0, 4)) * 2 + (season.endsWith('FALL') ? 1 : 0);
