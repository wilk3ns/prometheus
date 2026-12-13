import { z } from 'zod';
import { AdmissionSeason, EnglishRequirements, EntranceRequirement, Iso2 } from './wiki.js';

/**
 * The PUBLIC Wiki responses (`GET /api/v1/wiki/*`, ENG-T7 M-0 item 3, ADR-S-T7-03), as the routes return them. The web surfaces use these as TYPES (and may parse with them); the core builds the answers
 * from an allow-list of fields AND parses every answer through these schemas before it leaves (Zod objects STRIP unknown keys), so a field that is not here is not on the wire (R1: no `verbatim_quote`, no snapshot id, no free-form `rules` / `general_rules` JSON).
 *
 * TIME. Every `*_at` is an ISO-8601 UTC INSTANT (`...Z`). A deadline is therefore ONE instant, never a wall-clock time in an unnamed zone; the wiki stores no IANA zone for a university, so a client that
 * shows a local time names its own zone. `classes_start_date` and the `valid_*` dates are calendar dates (`YYYY-MM-DD`) with no zone.
 */
const Instant = z.iso.datetime();

export const PublicCitation = z.object({
  field_path: z.string().min(1),
  source_url: z.url({ protocol: /^https$/ }),
  retrieved_at: z.iso.datetime({ offset: true }),
});
export type PublicCitation = z.infer<typeof PublicCitation>;

/** The university's names in the three site languages that exist; a language without a stored name is absent. */
export const PublicDisplayNames = z.object({
  az: z.string().optional(),
  ru: z.string().optional(),
  en: z.string().optional(),
});

export const PublicCountry = z.object({
  iso2: Iso2,
  season: AdmissionSeason,
  citations: z.array(PublicCitation),
  verified_at: Instant,
  universities_count: z.number().int().min(0),
  programs_count: z.number().int().min(0),
});
export const PublicCountriesResponse = z.object({ countries: z.array(PublicCountry) });

export const PublicUniversityListItem = z.object({
  key: z.string().min(1),
  slug: z.string().min(1),
  name_en: z.string(),
  name_local: z.string().nullable(),
  display_names: PublicDisplayNames,
  country_iso2: Iso2,
  city_name: z.string().nullable(),
  institution_type: z.string(),
  official_domain: z.string(),
  programs_count: z.number().int().min(0),
  verified_at: Instant,
});
export const PublicUniversitiesResponse = z.object({
  universities: z.array(PublicUniversityListItem),
  next_after: z.string().nullable(),
});

export const PublicProgramListItem = z.object({
  key: z.string().min(1),
  slug: z.string().min(1),
  university_key: z.string().min(1),
  name_en: z.string(),
  name_local: z.string().nullable(),
  degree_level: z.string(),
  field_code: z.string(),
  instruction_language: z.string(),
  duration_semesters: z.number().int(),
  ects_total: z.number().int().nullable(),
  official_program_url: z.url({ protocol: /^https$/ }),
});

export const PublicHousing = z.object({
  rates_season: z.string(),
  official_info_url: z.url({ protocol: /^https$/ }),
  monthly_min_eur: z.number().nullable(),
  monthly_max_eur: z.number().nullable(),
  total_places: z.number().int().nullable(),
  citations: z.array(PublicCitation),
  verified_at: Instant,
});

export const PublicUniversityDetail = PublicUniversityListItem.extend({
  city: z.object({
    key: z.string(),
    name: z.string().nullable(),
    monthly_living_min_eur: z.number().nullable(),
    monthly_living_max_eur: z.number().nullable(),
  }),
  housing: z.array(PublicHousing),
  programs: z.array(PublicProgramListItem),
  citations: z.array(PublicCitation),
});

export const PublicProgramSeason = z.object({
  season: AdmissionSeason,
  tuition_annual_eur: z.number(),
  scholarship_waiver_codes: z.array(z.string()),
  min_english_requirements: EnglishRequirements,
  required_entrance_exams: z.array(EntranceRequirement),
  app_window_open_at: Instant.nullable(),
  /** The deadline: a UTC instant (see TIME above). */
  app_window_close_at: Instant,
  qualified_docs_deadline_at: Instant.nullable(),
  classes_start_date: z.iso.date().nullable(),
  official_portal_fee_eur_cents: z.number().int().nullable(),
  verification_depth: z.string(),
  citations: z.array(PublicCitation),
  verified_at: Instant,
});

export const PublicProgramDetail = PublicProgramListItem.extend({
  university: z.object({
    key: z.string(),
    slug: z.string(),
    name_en: z.string(),
    display_names: PublicDisplayNames,
    country_iso2: Iso2,
    city_name: z.string().nullable(),
  }),
  seasons: z.array(PublicProgramSeason),
});

/** `GET /api/v1/wiki/program-index?after=&limit=`: every servable program, for sitemaps (keyset by `key`, `next_after` is the last key of a full page). */
export const PublicProgramIndexItem = z.object({
  key: z.string().min(1),
  slug: z.string().min(1),
  university_key: z.string().min(1),
  university_slug: z.string().min(1),
  verified_at: Instant,
});
export const PublicProgramIndexResponse = z.object({
  programs: z.array(PublicProgramIndexItem),
  next_after: z.string().nullable(),
});

export type PublicCountriesResponse = z.infer<typeof PublicCountriesResponse>;
export type PublicUniversitiesResponse = z.infer<typeof PublicUniversitiesResponse>;
export type PublicUniversityDetail = z.infer<typeof PublicUniversityDetail>;
export type PublicProgramDetail = z.infer<typeof PublicProgramDetail>;
export type PublicProgramIndexResponse = z.infer<typeof PublicProgramIndexResponse>;
