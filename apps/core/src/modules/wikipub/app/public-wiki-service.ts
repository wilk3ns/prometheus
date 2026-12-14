import {
  ApiError,
  PublicCountriesResponse,
  PublicProgramDetail,
  PublicProgramIndexResponse,
  PublicProgramSeason,
  PublicUniversitiesResponse,
  PublicUniversityDetail,
} from '@prometheus/contracts';
import { assignSlugs, publicCitations, publicDisplayNames, resolveSlugOrKey } from '../domain/public-view.js';
import type {
  CountryRow,
  HousingRow,
  ProgramRow,
  PublicWikiReader,
  SpecRow,
  UniversityRow,
} from './ports.js';

export const PUBLIC_UNIVERSITIES_DEFAULT_PAGE = 50;
export const PUBLIC_UNIVERSITIES_MAX_PAGE = 100;
export const PUBLIC_PROGRAM_INDEX_DEFAULT_PAGE = 500;
export const PUBLIC_PROGRAM_INDEX_MAX_PAGE = 1000;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

const countryView = (r: CountryRow) => ({
  iso2: r.iso2,
  season: r.season,
  citations: publicCitations(r.citations),
  verified_at: r.verifiedAt.toISOString(),
  universities_count: r.universitiesCount,
  programs_count: r.programsCount,
});

const housingView = (h: HousingRow) => ({
  rates_season: h.ratesSeason,
  official_info_url: h.officialInfoUrl,
  monthly_min_eur: h.monthlyMinEur,
  monthly_max_eur: h.monthlyMaxEur,
  total_places: h.totalPlaces,
  citations: publicCitations(h.citations),
  verified_at: h.verifiedAt.toISOString(),
});

const specView = (s: SpecRow) => ({
  season: s.season,
  tuition_annual_eur: s.tuitionAnnualEur,
  scholarship_waiver_codes: s.scholarshipWaiverCodes,
  min_english_requirements: s.minEnglishRequirements,
  required_entrance_exams: s.requiredEntranceExams,
  app_window_open_at: iso(s.appWindowOpenAt),
  app_window_close_at: s.appWindowCloseAt.toISOString(),
  qualified_docs_deadline_at: iso(s.qualifiedDocsDeadlineAt),
  classes_start_date: s.classesStartDate,
  official_portal_fee_eur_cents: s.officialPortalFeeEurCents,
  verification_depth: s.verificationDepth,
  citations: publicCitations(s.citations),
  verified_at: s.verifiedAt.toISOString(),
});

/**
 * The public, read-only Wiki (ENG-T7 M-0 item 3, ADR-S-T7-03). Every method answers only what the reader calls SERVABLE (ACTIVE and not QUARANTINED); a node that is not servable is a 404, exactly as
 * an unknown key is, so the route never says whether a quarantined node exists. A response carries official `source_url` citations and `verified_at`, never a quote, a score, a lock or a slot map.
 */
export class PublicWikiService {
  constructor(private readonly reader: PublicWikiReader) {}

  async countries(season: string | undefined) {
    return PublicCountriesResponse.parse({
      countries: (await this.reader.countries(season)).map(countryView),
    });
  }

  async universities(q: { country: string | undefined; after: string | undefined; limit: number }) {
    const catalogue = await this.reader.universityCatalogue();
    const slugs = assignSlugs(catalogue);
    const page = catalogue
      .filter(
        (u) =>
          (q.country === undefined || u.countryIso2 === q.country) &&
          (q.after === undefined || u.id > q.after),
      )
      .slice(0, q.limit + 1);
    const ids = page.slice(0, q.limit).map((u) => u.id);
    const rows = await this.reader.universities(ids);
    return PublicUniversitiesResponse.parse({
      universities: rows.map((r) => this.universityListView(r, slugs.get(r.id) ?? r.id)),
      next_after: page.length > q.limit ? (ids.at(-1) ?? null) : null,
    });
  }

  /** The sitemap index: every servable program with its slug, its university's slug and when it was last verified, keyset-paged by key. */
  async programIndex(q: { after?: string | undefined; limit: number }) {
    const [index, universitySlugs] = await Promise.all([
      this.reader.programIndex(),
      this.reader.universityCatalogue().then(assignSlugs),
    ]);
    const programSlugs = assignProgramSlugs(index.map((p) => p.id));
    const page = index.filter((p) => q.after === undefined || p.id > q.after).slice(0, q.limit + 1);
    const shown = page.slice(0, q.limit);
    return PublicProgramIndexResponse.parse({
      programs: shown.map((p) => ({
        key: p.id,
        slug: programSlugs.get(p.id) ?? p.id,
        university_key: p.universityId,
        university_slug: universitySlugs.get(p.universityId) ?? p.universityId,
        verified_at: p.verifiedAt.toISOString(),
      })),
      next_after: page.length > q.limit ? (shown.at(-1)?.id ?? null) : null,
    });
  }

  async university(slugOrKey: string) {
    const slugs = assignSlugs(await this.reader.universityCatalogue());
    const id = resolveSlugOrKey(slugOrKey, slugs);
    if (id === undefined) throw new ApiError('NOT_FOUND');
    const [row] = await this.reader.universities([id]);
    if (row === undefined) throw new ApiError('NOT_FOUND');
    const [housing, programs, programSlugs] = await Promise.all([
      this.reader.housing(id),
      this.reader.programsOf(id),
      this.reader.programCatalogue().then((ids) => assignProgramSlugs(ids)),
    ]);
    return PublicUniversityDetail.parse({
      ...this.universityListView(row, slugs.get(id) ?? id),
      city: {
        key: row.cityId,
        name: row.cityName,
        monthly_living_min_eur: row.cityLivingMinEur,
        monthly_living_max_eur: row.cityLivingMaxEur,
      },
      housing: housing.map(housingView),
      programs: programs.map((p) => programListView(p, programSlugs.get(p.id) ?? p.id)),
      citations: publicCitations(row.citations),
    });
  }

  async program(slugOrKey: string) {
    const programSlugs = assignProgramSlugs(await this.reader.programCatalogue());
    const id = resolveSlugOrKey(slugOrKey, programSlugs);
    if (id === undefined) throw new ApiError('NOT_FOUND');
    const program = await this.reader.program(id);
    if (program === undefined) throw new ApiError('NOT_FOUND');
    const [specs, universitySlugs] = await Promise.all([
      this.reader.specsOf(id),
      this.reader.universityCatalogue().then(assignSlugs),
    ]);
    if (specs.length === 0) throw new ApiError('NOT_FOUND');
    const [university] = await this.reader.universities([program.universityId]);
    if (university === undefined) throw new ApiError('NOT_FOUND');
    return PublicProgramDetail.parse({
      ...programListView(program, programSlugs.get(id) ?? id),
      university: {
        key: university.id,
        slug: universitySlugs.get(university.id) ?? university.id,
        name_en: university.nameEn,
        display_names: publicDisplayNames(university.displayNames),
        country_iso2: university.countryIso2,
        city_name: university.cityName,
      },
      seasons: specs.map(specView),
    });
  }

  /**
   * One servable programme-season, by key: the public view of the programme, its university and that season's spec (ENG-T7 M-0.G2: the sources behind a student's match). `undefined` when the programme,
   * its university or that season is not servable, exactly as the public routes treat it.
   */
  async programSeason(programId: string, season: string) {
    const program = await this.reader.program(programId);
    if (program === undefined) return undefined;
    const spec = (await this.reader.specsOf(programId)).find((s) => s.season === season);
    if (spec === undefined) return undefined;
    const [university] = await this.reader.universities([program.universityId]);
    if (university === undefined) return undefined;
    return {
      program: { key: program.id, name_en: program.nameEn, official_program_url: program.officialProgramUrl },
      university: {
        key: university.id,
        name_en: university.nameEn,
        official_domain: university.officialDomain,
      },
      season: PublicProgramSeason.parse(specView(spec)),
    };
  }

  private universityListView(r: UniversityRow, slug: string) {
    return {
      key: r.id,
      slug,
      name_en: r.nameEn,
      name_local: r.nameLocal,
      display_names: publicDisplayNames(r.displayNames),
      country_iso2: r.countryIso2,
      city_name: r.cityName,
      institution_type: r.institutionType,
      official_domain: r.officialDomain,
      programs_count: r.programsCount,
      verified_at: r.verifiedAt.toISOString(),
    };
  }
}

/** A program's slug is its key's own slug form (`polimi-cs`), made unique like a university's. */
function assignProgramSlugs(ids: readonly string[]): ReadonlyMap<string, string> {
  return assignSlugs(ids.map((id) => ({ id, name: id })));
}

function programListView(p: ProgramRow, slug: string) {
  return {
    key: p.id,
    slug,
    university_key: p.universityId,
    name_en: p.nameEn,
    name_local: p.nameLocal,
    degree_level: p.degreeLevel,
    field_code: p.fieldCode,
    instruction_language: p.instructionLanguage,
    duration_semesters: p.durationSemesters,
    ects_total: p.ectsTotal,
    official_program_url: p.officialProgramUrl,
  };
}
